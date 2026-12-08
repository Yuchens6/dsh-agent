"""Design-first production. Copy and geometry exist before any image request.

No OCR, inpainting, generated code, or model-driven filesystem discovery.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sys
import uuid

VERSION = 'ppt-design/v1'

def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True).encode()).hexdigest()

def read(path):
    return json.loads(Path(path).read_text(encoding='utf-8'))

def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + '.tmp')
    temp.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding='utf-8')
    os.replace(temp, path)

def confined(root, name):
    path = (root / name).resolve()
    if not path.is_relative_to(root.resolve()):
        raise ValueError('Project-relative path required')
    return path

def color(value):
    if not isinstance(value, str) or not re.fullmatch(r'[0-9a-fA-F]{6}', value):
        raise ValueError('Color must be six hexadecimal digits')
    return value

def rect(value):
    if not isinstance(value, list) or len(value) != 4 or any(type(v) not in (int, float) or not math.isfinite(v) for v in value):
        raise ValueError('box must be [x,y,width,height] in the 1920x1080 canvas')
    x,y,w,h = value
    if x < 0 or y < 0 or w <= 0 or h <= 0 or x+w > 1920 or y+h > 1080:
        raise ValueError('Object exceeds the 1920x1080 canvas')
    return value

def intersects(a,b):
    return a[0] < b[0]+b[2] and b[0] < a[0]+a[2] and a[1] < b[1]+b[3] and b[1] < a[1]+a[3]

def validate(spec):
    if spec.get('format') != VERSION or not isinstance(spec.get('pages'),list) or not spec['pages']:
        raise ValueError('Expected ppt-design/v1 with nonempty pages; see DESIGN.md')
    if not isinstance(spec.get('style'),str) or not spec['style'].strip():
        raise ValueError('Shared visual style required')
    reference=spec.get('visualReference')
    if reference is not None and (not isinstance(reference,dict) or len(reference)!=1 or not set(reference)<= {'path','assetId'} or not isinstance(next(iter(reference.values())),str) or not next(iter(reference.values())).strip()):
        raise ValueError('visualReference must contain exactly one path or assetId')
    ids=set(); assets={}
    for page in spec['pages']:
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}',page.get('id','')) or page['id'] in ids:
            raise ValueError('Unique page id required')
        ids.add(page['id']);color(page.get('background','FFFFFF'))
        if not isinstance(page.get('elements'),list) or not page['elements']:
            raise ValueError('Each page needs elements in back-to-front order')
        names=set();text_boxes=[];art_boxes=[]
        if page.get('backgroundImage'):
            bg=page['backgroundImage'];aid=bg.get('assetId','')
            if not reference:raise ValueError('Full-page backgrounds require a shared visualReference')
            if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}',aid) or not isinstance(bg.get('prompt'),str) or not bg['prompt'].strip():raise ValueError('Background needs assetId and visual prompt')
            if aid in assets:raise ValueError('Each background needs a unique assetId')
            assets[aid]={'id':aid,'prompt':bg['prompt'],'ratio':round(1920/1080,6),'purpose':'slide-background','pageId':page['id'],
                         'textRegions':[{'box':e['box'],'color':e.get('color','222222')} for e in page['elements'] if e.get('type')=='text']}
        for e in page['elements']:
            if not isinstance(e.get('id'),str) or not e['id'] or e['id'] in names:
                raise ValueError('Unique element id required per page')
            names.add(e['id']);rect(e['box'])
            kind=e.get('type')
            if kind=='text':
                if not isinstance(e.get('text'),str) or not e['text'].strip():raise ValueError('Exact text required')
                if not isinstance(e.get('font'),str) or not e['font'].strip():raise ValueError('Explicit font required')
                if type(e.get('fontSize')) not in (int,float) or not math.isfinite(e['fontSize']) or e['fontSize']<=0:raise ValueError('Positive fontSize in canvas pixels required')
                if e.get('align','left') not in ('left','center','right'):raise ValueError('Invalid text alignment')
                color(e.get('color','222222'));text_boxes.append(e['box'])
                # Explicit line breaks are part of the design, never guessed from an image.
                if len(e['text'].splitlines())*e['fontSize']*1.2 > e['box'][3]:raise ValueError(f"Text height insufficient: {page['id']}/{e['id']}")
            elif kind=='image':
                aid=e.get('assetId','')
                if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}',aid):raise ValueError('Invalid assetId')
                if not isinstance(e.get('prompt'),str) or not e['prompt'].strip():raise ValueError('Visual-only prompt required')
                if e.get('fit','contain') not in ('contain','cover'):raise ValueError('Invalid image fit')
                task={'id':aid,'prompt':e['prompt'],'ratio':round(e['box'][2]/e['box'][3],6)}
                if aid in assets and assets[aid]!=task:raise ValueError('Shared assets must have identical prompts and aspect ratios')
                assets[aid]=task;art_boxes.append(e['box'])
            elif kind=='rect':
                color(e.get('fill','FFFFFF'))
            else:raise ValueError('Supported objects: text, image, rect')
        if any(intersects(t,a) for t in text_boxes for a in art_boxes):
            raise ValueError(f"Separate image and editable text regions on {page['id']}; use page.background for the base")
    if reference and 'assetId' in reference and reference['assetId'] not in assets:raise ValueError('Unknown visualReference assetId')
    return assets

def layout_guide(page,path):
    # Structural input, not a rendered design. Never sends the actual copy to the image model.
    from PIL import Image,ImageDraw
    image=Image.new('RGB',(1920,1080),'#EAEAEA');draw=ImageDraw.Draw(image)
    for e in page['elements']:
        if e['type'] not in ('text','image'):continue
        x,y,w,h=e['box'];fill='#CFE9FA' if e['type']=='text' else '#E5D8BF'
        draw.rectangle((x,y,x+w,y+h),fill=fill,outline='#608090',width=3)
    path.parent.mkdir(parents=True,exist_ok=True);image.save(path)

class Pipeline:
    def __init__(self, root):
        self.root=Path(root).resolve();self.file=self.root/'design/state.json'
        self.state=read(self.file) if self.file.exists() else {}

    def persist(self):save(self.file,self.state)

    def status(self):
        s=self.state
        if not s:return {'stage':'needs_design','next':{'action':'plan','spec':'inbox/design.json'},'schema':'PPT模板规划/DESIGN.md'}
        pending=[]
        for aid,t in s['tasks'].items():
            if aid in s['assets']:continue
            refs=[];waiting=[];reference=s['spec'].get('visualReference',{})
            if 'path' in reference:refs.append({'role':'style','path':reference['path']})
            if reference.get('assetId') and reference['assetId']!=aid:
                anchor=reference['assetId']
                if anchor in s['assets']:refs.append({'role':'style','path':s['assets'][anchor]['path']})
                else:waiting.append(anchor)
            prompt=f"Shared visual style: {s['spec']['style']}\nVisual asset: {t['prompt']}\nGenerate artwork only. No text, letters, numerals, captions, labels, logos or watermarks. All typography is rendered separately by the presentation engine."
            if refs:prompt+='\nImage 1 is the fixed style reference for the entire deck. Match its palette, texture, brushwork and atmosphere, not its text or exact layout.'
            if t.get('purpose')=='slide-background':
                guide=s['layouts'][t['pageId']];refs.append({'role':'layout','path':guide['path']})
                prompt+=f"\nImage {len(refs)} is a schematic layout guide, NOT an aesthetic reference. Blue boxes are quiet text regions; tan boxes reserve optional foreground artwork. Do not reproduce boxes, outlines or flat guide colors. Create one cohesive edge-to-edge 16:9 scene with integrated artwork and texture. Keep important subjects outside text regions. Use smooth low-detail backgrounds with sufficient contrast for the specified future text colors. Do not add cards unless explicitly requested. Coordinates use a 1920x1080 canvas. Text regions: {json.dumps(t['textRegions'])}"
            pending.append({**t,'state':'blocked' if waiting else 'uncertain' if aid in s['claims'] else 'ready',
                            'token':s['claims'].get(aid),'references':refs,'blockedBy':waiting,'prompt':prompt})
        stage='awaiting_design_approval' if not s.get('approved') else 'awaiting_assets' if pending else 'awaiting_preview_approval' if s.get('preview') and not s.get('published') else 'done' if s.get('published') else 'ready_to_build'
        result={'stage':stage,'fingerprint':s['fingerprint'],'page_count':len(s['spec']['pages']),
                'pending_assets':pending,'next':{'action':{'awaiting_design_approval':'approve-design','awaiting_assets':'claim','ready_to_build':'build','awaiting_preview_approval':'approve-preview','done':'export'}[stage]},
                'design':'design/plan.json'}
        if s.get('preview'):result.update(s['preview'])
        if s.get('published'):result['pptx']=s['preview']['pptx']
        return result

    def plan(self,spec):
        tasks=validate(spec);references={}
        if spec.get('visualReference',{}).get('path'):
            from PIL import Image
            name=spec['visualReference']['path'];source=confined(self.root,name)
            with Image.open(source) as im:im.verify()
            references[name]=hashlib.sha256(source.read_bytes()).hexdigest()
        fp=digest([spec,references]) if references else digest(spec)
        if self.state.get('fingerprint')==fp:return self.status()
        layouts={}
        for page in spec['pages']:
            if page.get('backgroundImage'):
                name=f"design/layouts/{fp}/{page['id']}.png";path=confined(self.root,name);layout_guide(page,path)
                layouts[page['id']]={'path':name,'sha256':hashlib.sha256(path.read_bytes()).hexdigest()}
        self.state={'fingerprint':fp,'spec':spec,'tasks':tasks,'assets':{},'claims':{},'references':references,'layouts':layouts}
        save(self.root/'design/plan.json',spec);self.persist();return self.status()

    def approve(self,fp,preview=False):
        expected=self.state.get('preview',{}).get('preview_fingerprint') if preview else self.state.get('fingerprint')
        if not expected or fp!=expected:raise ValueError('Approval fingerprint is stale')
        if preview:
            self.check_assets()
            if self.state['preview']['pptx_sha256']!=hashlib.sha256(confined(self.root,self.state['preview']['pptx']).read_bytes()).hexdigest():raise ValueError('PPT changed after preview')
            for p,h in self.state['preview']['page_hashes'].items():
                if hashlib.sha256(confined(self.root,p).read_bytes()).hexdigest()!=h:raise ValueError('Preview changed')
        self.state['published' if preview else 'approved']=True;self.persist();return self.status()

    def claim(self,aid):
        if not self.state.get('approved'):raise ValueError('Approve the current design first')
        if aid not in self.state['tasks']:raise ValueError('Unknown asset')
        if aid in self.state['assets']:return {'action':'reuse','asset':self.state['assets'][aid]}
        if aid in self.state['claims']:return {'action':'recover_existing_response','id':aid,'token':self.state['claims'][aid],'generate':False}
        self.check_assets()
        task=next(t for t in self.status()['pending_assets'] if t['id']==aid)
        if task['blockedBy']:return {'action':'await_reference','generate':False,**task}
        token=uuid.uuid4().hex;self.state['claims'][aid]=token;self.persist()
        task=next(t for t in self.status()['pending_assets'] if t['id']==aid)
        return {'action':'generate_asset','generate':True,**task}

    def assets(self,rows):
        from PIL import Image
        accepted={}
        if not self.state.get('approved'):raise ValueError('Approve the current design first')
        self.check_assets(check_registered=False)
        for row in rows:
            aid=row['id']
            if aid not in self.state['tasks'] or row.get('token')!=self.state['claims'].get(aid) or not row.get('token'):raise ValueError('Asset claim does not match')
            source=confined(self.root,row['path']);raw=source.read_bytes()
            with Image.open(source) as im:
                im.verify()
            accepted[aid]={'path':source.relative_to(self.root).as_posix(),'sha256':hashlib.sha256(raw).hexdigest()}
            if aid==self.state['spec'].get('visualReference',{}).get('assetId') and aid in self.state['assets'] and accepted[aid]!=self.state['assets'][aid] and set(self.state['claims'])-{aid}:
                raise ValueError('Style anchor already used; revise the design before replacing it')
        if any(self.state['assets'].get(k)!=v for k,v in accepted.items()):
            self.state.pop('preview',None);self.state.pop('published',None)
        self.state['assets'].update(accepted);self.persist();return self.status()

    def check_assets(self,check_registered=True):
        for name,sha in self.state.get('references',{}).items():
            if hashlib.sha256(confined(self.root,name).read_bytes()).hexdigest()!=sha:raise ValueError('Visual reference changed; plan and approve the updated design')
        for guide in self.state.get('layouts',{}).values():
            if hashlib.sha256(confined(self.root,guide['path']).read_bytes()).hexdigest()!=guide['sha256']:raise ValueError('Layout guide changed')
        for a in self.state['assets'].values() if check_registered else []:
            if hashlib.sha256(confined(self.root,a['path']).read_bytes()).hexdigest()!=a['sha256']:raise ValueError('Asset changed; register its current bytes again')

    def build(self,renderer=None):
        if not self.state.get('approved') or set(self.state['tasks'])!=set(self.state['assets']):raise ValueError('Design approval and all assets required')
        self.check_assets()
        basis=digest([VERSION,self.state['fingerprint'],self.state['assets'],hashlib.sha256(Path(__file__).read_bytes()).hexdigest()])
        folder=self.root/'design/output'/basis
        deck=folder/'content.pptx';folder.mkdir(parents=True,exist_ok=True)
        if not deck.exists():render_deck(self.state['spec'],self.state['assets'],self.root,deck)
        if self.state.get('preview',{}).get('basis')==basis:
            self.approve_check();return self.status()
        if renderer is None:renderer=office_preview
        pages=renderer(deck,folder/'preview',len(self.state['spec']['pages']))
        if len(pages)!=len(self.state['spec']['pages']):raise ValueError('Renderer returned incomplete preview; retry build, not image generation')
        page_hashes={str(Path(p).relative_to(self.root)):hashlib.sha256(Path(p).read_bytes()).hexdigest() for p in pages}
        sha=hashlib.sha256(deck.read_bytes()).hexdigest()
        self.state['preview']={'basis':basis,'pptx':str(deck.relative_to(self.root)),'pptx_sha256':sha,'rendered_pages':list(page_hashes),
                               'page_hashes':page_hashes,'preview_fingerprint':digest([basis,sha,page_hashes])}
        self.state.pop('published',None);self.persist();return self.status()

    def approve_check(self):
        p=self.state['preview']
        for name,sha in {p['pptx']:p['pptx_sha256'],**p['page_hashes']}.items():
            if hashlib.sha256(confined(self.root,name).read_bytes()).hexdigest()!=sha:raise ValueError('Cached output modified; do not approve stale preview')

def render_deck(spec,assets,root,output):
    from pptx import Presentation
    from pptx.util import Inches, Pt
    from pptx.dml.color import RGBColor
    from pptx.enum.text import PP_ALIGN, MSO_AUTO_SIZE
    from pptx.enum.shapes import MSO_SHAPE
    from PIL import Image
    deck=Presentation();deck.slide_width=Inches(13.333333);deck.slide_height=Inches(7.5)
    unit=lambda v: round(v*int(deck.slide_width)/1920)
    for page in spec['pages']:
        slide=deck.slides.add_slide(deck.slide_layouts[6]);slide.background.fill.solid();slide.background.fill.fore_color.rgb=RGBColor.from_string(page.get('background','FFFFFF'))
        backdrop=([{'id':'page-background','type':'image','box':[0,0,1920,1080],'fit':'cover','assetId':page['backgroundImage']['assetId']}] if page.get('backgroundImage') else [])
        for e in backdrop+page['elements']:
            x,y,w,h=e['box'];coords=[unit(v) for v in (x,y,w,h)]
            if e['type']=='text':
                shape=slide.shapes.add_textbox(*coords);frame=shape.text_frame;frame.clear();frame.word_wrap=True;frame.auto_size=MSO_AUTO_SIZE.NONE
                frame.margin_left=frame.margin_right=frame.margin_top=frame.margin_bottom=0
                for i,line in enumerate(e['text'].split('\n')):
                    para=frame.paragraphs[0] if i==0 else frame.add_paragraph();para.text=line;para.alignment={'left':PP_ALIGN.LEFT,'center':PP_ALIGN.CENTER,'right':PP_ALIGN.RIGHT}[e.get('align','left')]
                    para.space_before=para.space_after=Pt(0);para.line_spacing=1.2
                    para.font.name=e['font'];para.font.size=Pt(e['fontSize']/2);para.font.bold=e.get('bold',False);para.font.color.rgb=RGBColor.from_string(e.get('color','222222'))
                    # Set East Asian font explicitly; do not let Office choose a different CJK face.
                    from pptx.oxml.xmlchemy import OxmlElement
                    ea=OxmlElement('a:ea');ea.set('typeface',e['font']);para.font._element.append(ea)
            elif e['type']=='rect':
                shape=slide.shapes.add_shape(MSO_SHAPE.RECTANGLE,*coords);shape.fill.solid();shape.fill.fore_color.rgb=RGBColor.from_string(e.get('fill','FFFFFF'));shape.line.fill.background()
                from pptx.oxml.xmlchemy import OxmlElement
                shape._element.spPr.append(OxmlElement('a:effectLst'))
            else:
                path=confined(root,assets[e['assetId']]['path'])
                with Image.open(path) as im:iw,ih=im.size
                if e.get('fit','contain')=='contain':
                    scale=min(w/iw,h/ih);aw,ah=iw*scale,ih*scale
                    shape=slide.shapes.add_picture(str(path),unit(x+(w-aw)/2),unit(y+(h-ah)/2),unit(aw),unit(ah))
                else:
                    shape=slide.shapes.add_picture(str(path),*coords)
                    if iw/ih>w/h:
                        crop=(1-(w/h)/(iw/ih))/2;shape.crop_left=shape.crop_right=crop
                    else:
                        crop=(1-(iw/ih)/(w/h))/2;shape.crop_top=shape.crop_bottom=crop
            shape.name=e['id']
    temp=output.with_suffix('.tmp.pptx');deck.save(temp);os.replace(temp,output)

def office_preview(deck,destination,count):
    sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'skills/ppt-layout-analyzer/scripts'))
    from render import Renderers
    destination.mkdir(parents=True,exist_ok=True)
    renderer=Renderers(pixels=1920)
    if not renderer.probe_com():raise ValueError('PowerPoint renderer unavailable; PPT saved. Install renderer and retry build; do not regenerate assets')
    renderer.office('-Source',str(deck),'-Destination',str(destination),'-Pixels','1920',timeout=300)
    report=read(destination/'render.json')
    if report.get('errors') or report.get('count')!=count:raise ValueError('PowerPoint rendering incomplete')
    return [destination/f'page-{i}.png' for i in range(1,count+1)]

def arguments():
    parser=argparse.ArgumentParser(description='Design-first PPT; see DESIGN.md for the single layout schema')
    parser.add_argument('--project',required=True)
    sub=parser.add_subparsers(dest='action',required=True)
    sub.add_parser('status')
    p=sub.add_parser('plan');p.add_argument('--spec',type=Path,required=True)
    for name in ('approve-design','approve-preview'):
        p=sub.add_parser(name);p.add_argument('--fingerprint',required=True);p.add_argument('--user-confirmed',action='store_true')
    p=sub.add_parser('claim');p.add_argument('--id',required=True)
    p=sub.add_parser('assets');p.add_argument('--manifest',type=Path,required=True)
    sub.add_parser('build')
    return parser.parse_args()

def main():
    args=arguments()
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}',args.project):raise ValueError('Invalid project')
    root=Path(__file__).parent/'runs'/args.project;pipeline=Pipeline(root)
    if args.action=='plan':result=pipeline.plan(read(args.spec))
    elif args.action=='status':result=pipeline.status()
    elif args.action.startswith('approve-'):
        if not args.user_confirmed:raise ValueError('Explicit current fingerprint confirmation required')
        result=pipeline.approve(args.fingerprint,args.action=='approve-preview')
    elif args.action=='claim':result=pipeline.claim(args.id)
    elif args.action=='assets':result=pipeline.assets(read(args.manifest))
    else:result=pipeline.build()
    print(json.dumps(result,ensure_ascii=False))

if __name__=='__main__':main()
