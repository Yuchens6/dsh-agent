import copy
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from PIL import Image
from pptx import Presentation

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'PPT-Workflow/PPT模板规划'))
from design_pipeline import Pipeline,validate

def fixture():
    return {'format':'ppt-design/v1','style':'green ink illustrations without lettering','pages':[
        {'id':f'P{i}','background':'F8F4EA','elements':[
            {'id':'title','type':'text','box':[100,100,1000,180],'text':f'测试页面 {i}','font':'Microsoft YaHei','fontSize':72},
            {'id':'body','type':'text','box':[100,350,1000,300],'text':'确定文字\n然后生成视觉素材','font':'Microsoft YaHei','fontSize':48},
            {'id':'art','type':'image','box':[1200,100,600,800],'assetId':'shared','prompt':'bamboo','fit':'contain'}]} for i in (1,2)]}

def background_fixture():
    spec=fixture();spec['visualReference']={'assetId':'bg1'}
    for i,page in enumerate(spec['pages'],1):
        page['elements']=page['elements'][:2]
        page['backgroundImage']={'assetId':f'bg{i}','prompt':'ink landscape, blended paper texture, sage on the right'}
    return spec

class DesignTests(unittest.TestCase):
    def setUp(self):
        self.temp=TemporaryDirectory();self.root=Path(self.temp.name);self.p=Pipeline(self.root)
    def tearDown(self):self.temp.cleanup()
    def ready(self):
        state=self.p.plan(fixture());self.p.approve(state['fingerprint']);token=self.p.claim('shared')['token']
        (self.root/'inbox').mkdir();Image.new('RGB',(60,80),'green').save(self.root/'inbox/art.png')
        self.p.assets([{'id':'shared','token':token,'path':'inbox/art.png'}])
    def renderer(self,deck,destination,count):
        destination.mkdir(parents=True,exist_ok=True);paths=[]
        for i in range(count):
            p=destination/f'{i}.png';Image.new('RGB',(192,108),'white').save(p);paths.append(p)
        return paths
    def test_text_precedes_assets_and_shared_asset_generated_once(self):
        state=self.p.plan(fixture());self.assertEqual(len(state['pending_assets']),1)
        with self.assertRaises(ValueError):self.p.claim('shared')
        self.p.approve(state['fingerprint']);first=self.p.claim('shared');second=Pipeline(self.root).claim('shared')
        self.assertTrue(first['generate']);self.assertFalse(second['generate']);self.assertEqual(first['token'],second['token'])
        self.assertIn('No text',first['prompt']);self.assertNotIn('测试页面',first['prompt'])
    def test_native_text_and_geometry_are_preserved_without_ocr(self):
        self.ready()
        with patch.dict(sys.modules,{'text_repair':None,'rapidocr_onnxruntime':None}):result=self.p.build(self.renderer)
        deck=Presentation(self.root/result['pptx']);self.assertEqual(len(deck.slides),2)
        text=deck.slides[0].shapes[0];self.assertEqual(text.text,'测试页面 1');self.assertEqual(text.text_frame.paragraphs[0].font.name,'Microsoft YaHei')
        self.assertAlmostEqual(text.left/int(deck.slide_width),100/1920,places=6)
        self.assertAlmostEqual(text.text_frame.paragraphs[0].font.size.pt,36)
        self.assertEqual(result['stage'],'awaiting_preview_approval')
        published=self.p.approve(result['preview_fingerprint'],True);self.assertEqual(published['stage'],'done')
    def test_resume_build_reuses_output_and_rejects_tampering(self):
        self.ready();result=self.p.build(self.renderer)
        def unexpected(*args):raise AssertionError('Renderer called twice')
        self.assertEqual(Pipeline(self.root).build(unexpected)['preview_fingerprint'],result['preview_fingerprint'])
        (self.root/result['pptx']).write_bytes(b'changed')
        with self.assertRaises(ValueError):self.p.approve(result['preview_fingerprint'],True)
    def test_plan_revision_invalidates_approval(self):
        self.ready();before=self.p.status();self.p.plan(fixture());self.assertEqual(self.p.status(),before)
        changed=fixture();changed['pages'][0]['elements'][0]['text']='修改标题'
        state=self.p.plan(changed);self.assertEqual(state['stage'],'awaiting_design_approval')
        with self.assertRaises(ValueError):self.p.approve(before['fingerprint'])
    def test_registration_is_atomic_and_rejects_outside_files(self):
        state=self.p.plan(fixture());self.p.approve(state['fingerprint']);token=self.p.claim('shared')['token']
        with self.assertRaises(ValueError):self.p.assets([{'id':'shared','token':token,'path':'../outside.png'}])
        self.assertEqual(self.p.state['assets'],{})
    def test_geometry_and_text_image_overlap_rejected_before_generation(self):
        spec=fixture();spec['pages'][0]['elements'][2]['box']=[100,100,600,800]
        with self.assertRaisesRegex(ValueError,'Separate image'):validate(spec)
        spec=fixture();spec['pages'][0]['elements'][0]['box']=[0,0,float('nan'),100]
        with self.assertRaises(ValueError):validate(spec)
    def test_renderer_failure_preserves_deck_and_assets(self):
        self.ready()
        def broken(*args):raise RuntimeError('PowerPoint unavailable')
        with self.assertRaises(RuntimeError):self.p.build(broken)
        self.assertEqual(len(list(self.root.rglob('content.pptx'))),1)
        self.assertEqual(self.p.status()['pending_assets'],[])
        self.assertEqual(self.p.build(self.renderer)['stage'],'awaiting_preview_approval')

    def register(self,aid):
        task=self.p.claim(aid);self.assertTrue(task['generate'])
        (self.root/'inbox').mkdir(exist_ok=True)
        name=f'inbox/{aid}.png';Image.new('RGB',(160,90),'green').save(self.root/name)
        self.p.assets([{'id':aid,'token':task['token'],'path':name}]);return task

    def test_anchor_dependency_reference_order_and_full_bleed_native_text(self):
        state=self.p.plan(background_fixture());self.p.approve(state['fingerprint'])
        blocked=self.p.claim('bg2');self.assertFalse(blocked['generate']);self.assertEqual(blocked['blockedBy'],['bg1'])
        self.assertNotIn('bg2',self.p.state['claims'])
        first=self.register('bg1');self.assertEqual([r['role'] for r in first['references']],['layout'])
        second=self.register('bg2');self.assertEqual([r['role'] for r in second['references']],['style','layout'])
        self.assertEqual(second['references'][0]['path'],'inbox/bg1.png')
        self.assertTrue((self.root/second['references'][1]['path']).exists())
        self.assertIn('Image 2 is a schematic',second['prompt']);self.assertNotIn('确定文字',second['prompt'])
        result=self.p.build(self.renderer);deck=Presentation(self.root/result['pptx'])
        shapes=deck.slides[0].shapes
        self.assertEqual(shapes[0].name,'page-background');self.assertEqual(shapes[0].width,deck.slide_width)
        self.assertEqual(shapes[1].text,'测试页面 1');self.assertEqual(len(shapes),3)

    def test_external_reference_bytes_are_pinned_and_replanned(self):
        (self.root/'inbox').mkdir();source=self.root/'inbox/reference.png';Image.new('RGB',(30,20),'red').save(source)
        spec=background_fixture();spec['visualReference']={'path':'inbox/reference.png'}
        state=self.p.plan(spec);self.p.approve(state['fingerprint']);first=self.p.claim('bg1')
        self.assertEqual([r['role'] for r in first['references']],['style','layout'])
        Image.new('RGB',(30,20),'blue').save(source)
        with self.assertRaisesRegex(ValueError,'Visual reference changed'):self.p.claim('bg2')
        changed=self.p.plan(spec);self.assertNotEqual(changed['fingerprint'],state['fingerprint'])
        self.assertEqual(changed['stage'],'awaiting_design_approval')
        with self.assertRaises(ValueError):self.p.approve(state['fingerprint'])

    def test_background_requires_real_reference_and_layout_is_pinned(self):
        spec=background_fixture();del spec['visualReference']
        with self.assertRaisesRegex(ValueError,'visualReference'):validate(spec)
        spec['visualReference']={'assetId':'missing'}
        with self.assertRaisesRegex(ValueError,'Unknown visualReference'):validate(spec)
        spec['visualReference']={'assetId':'bg1'};state=self.p.plan(spec);self.p.approve(state['fingerprint'])
        guide=self.root/state['pending_assets'][0]['references'][0]['path'];guide.write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError,'Layout guide changed'):self.p.claim('bg1')

    def test_used_anchor_cannot_be_replaced_under_downstream_assets(self):
        state=self.p.plan(background_fixture());self.p.approve(state['fingerprint']);self.register('bg1');self.register('bg2')
        Image.new('RGB',(160,90),'red').save(self.root/'inbox/new.png')
        with self.assertRaisesRegex(ValueError,'Style anchor already used'):
            self.p.assets([{'id':'bg1','token':self.p.state['claims']['bg1'],'path':'inbox/new.png'}])

if __name__=='__main__':unittest.main()
