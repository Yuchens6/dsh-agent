import copy
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from PIL import Image, ImageDraw
from pptx import Presentation
import io

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'PPT-Workflow/PPT模板规划'))
from design_pipeline import Pipeline, apply_feathered_readability_veil, rel_luminance, validate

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

    def v2_narrative_fixture(self):
        return {
            'format': 'ppt-design/v2',
            'style': 'Warm Xuan paper, Song dynasty ink wash, bamboo green and ochre accents',
            'visualReference': {'assetId': 'cover'},
            'pages': [
                {
                    'id': 'P01',
                    'background': 'F8F4EA',
                    'composition': 'split-right-stage',
                    'visualMetaphor': '军帐烛火下的竹简奏章与佩剑羽扇',
                    'focalZones': [
                        {
                            'id': 'hero',
                            'box': [1040, 120, 760, 840],
                            'subject': 'Candlelit desk with blank bamboo slips, feather fan, and bronze sword',
                            'anchorTextId': 'title',
                        }
                    ],
                    'backgroundImage': {
                        'assetId': 'cover',
                        'prompt': 'Song dynasty ink wash scene with candlelit desk on the right and plain paper on the left',
                    },
                    'elements': [
                        {
                            'id': 'title',
                            'type': 'text',
                            'box': [120, 220, 820, 160],
                            'text': '出师表',
                            'font': 'Microsoft YaHei',
                            'fontSize': 92,
                            'bold': True,
                            'color': '183D37',
                        },
                        {
                            'id': 'sub',
                            'type': 'text',
                            'box': [120, 430, 820, 220],
                            'text': '剖析劝谏脉络\n体悟忠贞担当',
                            'font': 'Microsoft YaHei',
                            'fontSize': 44,
                            'color': '333333',
                        },
                    ],
                },
                {
                    'id': 'P02',
                    'background': 'F8F4EA',
                    'composition': 'dual-realm',
                    'visualMetaphor': '清朗书案玉佩与幽暗残爵的亲贤远佞左右对照',
                    'focalZones': [
                        {
                            'id': 'sage',
                            'box': [1020, 160, 780, 360],
                            'subject': 'Bright scholar desk with jade pendant and neat scrolls',
                            'anchorTextId': 't1',
                        },
                        {
                            'id': 'decline',
                            'box': [1020, 560, 780, 360],
                            'subject': 'Dim overturned bronze cup behind a shadowed screen',
                            'anchorTextId': 't2',
                        },
                    ],
                    'backgroundImage': {
                        'assetId': 'bg2',
                        'prompt': 'Two vertically stacked historical contrast vignettes on the right, quiet cream paper on the left',
                    },
                    'elements': [
                        {
                            'id': 't1',
                            'type': 'text',
                            'box': [120, 180, 820, 260],
                            'text': '亲贤臣，远小人\n此先汉所以兴隆也',
                            'font': 'Microsoft YaHei',
                            'fontSize': 42,
                            'color': '183D37',
                        },
                        {
                            'id': 't2',
                            'type': 'text',
                            'box': [120, 580, 820, 260],
                            'text': '亲小人，远贤臣\n此后汉所以倾颓也',
                            'font': 'Microsoft YaHei',
                            'fontSize': 42,
                            'color': '5A2E22',
                        },
                    ],
                },
            ],
        }

    def test_v2_enforces_unique_visual_metaphor_non_overlap_and_stage_budget(self):
        missing = self.v2_narrative_fixture()
        del missing['pages'][1]['visualMetaphor']
        with self.assertRaisesRegex(ValueError, 'visualMetaphor'):
            validate(missing)

        dup = self.v2_narrative_fixture()
        dup['pages'][1]['visualMetaphor'] = '军帐、烛火下的：竹简奏章与佩剑羽扇！'
        with self.assertRaisesRegex(ValueError, 'Duplicate visualMetaphor'):
            validate(dup)

        overlap = self.v2_narrative_fixture()
        overlap['pages'][0]['focalZones'][0]['box'] = [500, 200, 700, 600]
        with self.assertRaisesRegex(ValueError, 'overlaps an editable text region'):
            validate(overlap)

        tiny_stage = self.v2_narrative_fixture()
        tiny_stage['pages'][0]['focalZones'] = [
            {'id': 'tiny', 'box': [1400, 200, 300, 300], 'subject': 'Small corner bamboo branch'}
        ]
        with self.assertRaisesRegex(ValueError, 'below 18% of canvas'):
            validate(tiny_stage)

    def test_v2_rejects_topological_mismatch_between_text_and_focal_zones(self):
        # 1. Exact P07 failure mode: vertical text rows on the left anchored to horizontal focal zones on the right.
        perp = self.v2_narrative_fixture()
        perp['pages'][1]['focalZones'] = [
            {
                'id': 'left_scene',
                'box': [1000, 240, 400, 600],
                'subject': 'First historical stage',
                'anchorTextId': 't1',
            },
            {
                'id': 'right_scene',
                'box': [1440, 240, 400, 600],
                'subject': 'Second historical stage',
                'anchorTextId': 't2',
            },
        ]
        with self.assertRaisesRegex(ValueError, 'top-to-bottom order'):
            validate(perp)

        # 2. Inverted vertical order (top text anchored to bottom focal zone, bottom text anchored to top focal zone).
        inv_vert = self.v2_narrative_fixture()
        inv_vert['pages'][1]['focalZones'][0]['box'] = [1020, 560, 780, 340]
        inv_vert['pages'][1]['focalZones'][1]['box'] = [1020, 160, 780, 340]
        with self.assertRaisesRegex(ValueError, 'top-to-bottom order'):
            validate(inv_vert)

        # 3. Horizontal text columns anchored to inverted horizontal focal zones.
        horiz = self.v2_narrative_fixture()
        horiz['pages'][1]['elements'] = [
            {'id': 'c1', 'type': 'text', 'box': [120, 640, 760, 260], 'text': '左栏要点', 'font': 'Microsoft YaHei', 'fontSize': 40},
            {'id': 'c2', 'type': 'text', 'box': [1040, 640, 760, 260], 'text': '右栏要点', 'font': 'Microsoft YaHei', 'fontSize': 40},
        ]
        horiz['pages'][1]['focalZones'] = [
            {'id': 'f1', 'box': [1040, 120, 760, 460], 'subject': 'Scene for left column placed on right', 'anchorTextId': 'c1'},
            {'id': 'f2', 'box': [120, 120, 760, 460], 'subject': 'Scene for right column placed on left', 'anchorTextId': 'c2'},
        ]
        with self.assertRaisesRegex(ValueError, 'left-to-right order'):
            validate(horiz)

    def test_v2_dual_color_layout_guide_and_debiased_narrative_prompt(self):
        spec = self.v2_narrative_fixture()
        state = self.p.plan(spec)
        self.p.approve(state['fingerprint'])
        self.register('cover')
        second = self.p.claim('bg2')
        self.assertTrue(second['generate'])

        guide_path = self.root / second['references'][1]['path']
        with Image.open(guide_path) as guide:
            # Focal zone 1 center (1410, 340) is warm amber #FDE6B8 = (253, 230, 184)
            self.assertEqual(guide.getpixel((1410, 340)), (253, 230, 184))
            # Multi-zone dot marker inside Zone 2 at (1020 + 22, 560 + 22) is #C97A2B = (201, 122, 43)
            self.assertEqual(guide.getpixel((1042, 582)), (201, 122, 43))
            self.assertEqual(guide.getpixel((1062, 582)), (201, 122, 43))
            # Text box t1 center (530, 310) is cool blue #CFE9FA = (207, 233, 250)
            self.assertEqual(guide.getpixel((530, 310)), (207, 233, 250))

        self.assertIn('清朗书案玉佩与幽暗残爵的亲贤远佞左右对照', second['prompt'])
        self.assertIn('Editorial composition archetype (dual-realm)', second['prompt'])
        self.assertIn('PRIMARY NARRATIVE FOCAL STAGES', second['prompt'])
        self.assertIn('Zone 1', second['prompt'])
        self.assertIn('Zone 2', second['prompt'])
        self.assertIn('DO NOT copy or repeat Image 1', second['prompt'])
        self.assertNotIn('此先汉所以兴隆也', second['prompt'])

    def test_shared_decorative_backdrop_and_paper_blended_foreground(self):
        spec = {
            'format': 'ppt-design/v2',
            'style': 'Warm Xuan paper watercolor ink wash',
            'visualReference': {'assetId': 'cover'},
            'pages': [
                self.v2_narrative_fixture()['pages'][0],
                {
                    'id': 'P02',
                    'background': 'F8F4EA',
                    'composition': 'horizon-bleed',
                    'visualMetaphor': '广开言路与赏罚严明两组治国器物并列',
                    'backgroundImage': {
                        'assetId': 'paper-base',
                        'decorativeOnly': True,
                        'prompt': 'Seamless warm antique Xuan paper grain without objects',
                    },
                    'elements': [
                        {
                            'id': 'v1',
                            'type': 'image',
                            'assetId': 'bell',
                            'box': [160, 180, 720, 320],
                            'fit': 'contain',
                            'blend': 'paper-ink',
                            'prompt': 'Bronze court bell on plain light paper',
                        },
                        {
                            'id': 'v2',
                            'type': 'image',
                            'assetId': 'seal',
                            'box': [1040, 180, 720, 320],
                            'fit': 'contain',
                            'blend': 'paper-ink',
                            'prompt': 'Official bronze seal and bamboo slips on plain light paper',
                        },
                        {
                            'id': 'c1',
                            'type': 'text',
                            'box': [160, 560, 720, 300],
                            'text': '广开言路\n开张圣听，恢弘志士之气',
                            'font': 'Microsoft YaHei',
                            'fontSize': 38,
                        },
                        {
                            'id': 'c2',
                            'type': 'text',
                            'box': [1040, 560, 720, 300],
                            'text': '赏罚严明\n宫中府中，俱为一体',
                            'font': 'Microsoft YaHei',
                            'fontSize': 38,
                        },
                    ],
                },
                {
                    'id': 'P03',
                    'background': 'F8F4EA',
                    'composition': 'split-right-stage',
                    'visualMetaphor': '北伐戎装甲胄与粮草木牛流马行军意象',
                    'backgroundImage': {
                        'assetId': 'paper-base',
                        'decorativeOnly': True,
                        'prompt': 'Seamless warm antique Xuan paper grain without objects',
                    },
                    'elements': [
                        {
                            'id': 'v3',
                            'type': 'image',
                            'assetId': 'armor',
                            'box': [1100, 180, 680, 680],
                            'fit': 'contain',
                            'blend': 'paper-multiply',
                            'prompt': 'Han dynasty armor helmet and spear vignette on light paper',
                        },
                        {
                            'id': 'c3',
                            'type': 'text',
                            'box': [140, 240, 820, 420],
                            'text': '北伐准备\n兵甲已足，当奖率三军',
                            'font': 'Microsoft YaHei',
                            'fontSize': 44,
                        },
                    ],
                },
            ],
        }
        state = self.p.plan(spec)
        # cover + 1 shared paper-base + 3 foreground vignettes = 5 unique assets across 3 pages.
        self.assertEqual({t['id'] for t in state['pending_assets']}, {'cover', 'paper-base', 'bell', 'seal', 'armor'})
        self.assertEqual(set(self.p.state['layouts']), {'P01'})

        self.p.approve(state['fingerprint'])
        (self.root / 'inbox').mkdir(exist_ok=True)
        for aid in ('cover', 'paper-base', 'bell', 'seal', 'armor'):
            claimed = self.p.claim(aid)
            self.assertTrue(claimed['generate'])
            if aid in ('bell', 'seal', 'armor'):
                self.assertIn('seamless background blending', claimed['prompt'])
                # Draw dark ink circle centered on warm paper (248, 244, 234).
                im = Image.new('RGB', (240, 140), (248, 244, 234))
                ImageDraw.Draw(im).ellipse((70, 25, 170, 115), fill=(24, 58, 52))
            else:
                im = Image.new('RGB', (320, 180), (248, 244, 234))
            out = self.root / f'inbox/{aid}.png'
            im.save(out)
            self.p.assets([{'id': aid, 'token': claimed['token'], 'path': f'inbox/{aid}.png'}])

        result = self.p.build(self.renderer)
        deck = Presentation(self.root / result['pptx'])
        fg_shape = next(s for s in deck.slides[1].shapes if s.name == 'v1')
        with Image.open(io.BytesIO(fg_shape.image.blob)) as blended:
            self.assertEqual(blended.mode, 'RGBA')
            # Paper corner becomes fully transparent; central ink remains opaque.
            self.assertEqual(blended.getpixel((2, 2))[3], 0)
            self.assertGreater(blended.getpixel((120, 70))[3], 220)

    def test_feathered_readability_veil_protects_intruded_text_and_skips_clean_backdrop(self):
        page = {
            'id': 'P05',
            'background': 'F8F4EA',
            'elements': [
                {
                    'id': 'body',
                    'type': 'text',
                    'box': [140, 200, 620, 320],
                    'text': '侍卫之臣不懈于内\n忠志之士忘身于外',
                    'font': 'Microsoft YaHei',
                    'fontSize': 44,
                    'color': '222222',
                }
            ],
        }
        cache = self.root / 'cache'
        clean_path = self.root / 'clean.png'
        Image.new('RGB', (1920, 1080), (248, 244, 234)).save(clean_path)
        self.assertEqual(apply_feathered_readability_veil(clean_path, page, cache), clean_path)

        intruded_path = self.root / 'intruded.png'
        im = Image.new('RGB', (1920, 1080), (248, 244, 234))
        draw = ImageDraw.Draw(im)
        # Dark ink block intruding directly under the text box, plus dark focal subject on the right.
        draw.rectangle((180, 240, 680, 480), fill=(22, 32, 30))
        draw.rectangle((1250, 200, 1720, 820), fill=(22, 32, 30))
        im.save(intruded_path)

        veiled_path = apply_feathered_readability_veil(intruded_path, page, cache)
        self.assertNotEqual(veiled_path, intruded_path)
        with Image.open(veiled_path) as veiled:
            center_lum = rel_luminance(veiled.getpixel((400, 360)))
            right_art_lum = rel_luminance(veiled.getpixel((1500, 500)))
            feather_edge_lum = rel_luminance(veiled.getpixel((175, 360)))
            # Intruding dark ink (~29 luminance) is softly lifted above 160 inside text box,
            # while artwork on the right stays untouched (~29), and edge is smoothly feathered.
            self.assertGreater(center_lum, 160.0)
            self.assertLess(right_art_lum, 35.0)
            self.assertGreater(feather_edge_lum, 170.0)

    def test_v2_enforces_composition_archetypes_geometry_and_scroll_stagger(self):
        missing_comp = self.v2_narrative_fixture()
        del missing_comp['pages'][0]['composition']
        with self.assertRaisesRegex(ValueError, 'composition archetype'):
            validate(missing_comp)

        wrong_side = self.v2_narrative_fixture()
        wrong_side['pages'][0]['composition'] = 'split-left-stage'
        with self.assertRaisesRegex(ValueError, 'split-left-stage'):
            validate(wrong_side)

        narrow_horizon = self.v2_narrative_fixture()
        narrow_horizon['pages'][1]['composition'] = 'horizon-bleed'
        with self.assertRaisesRegex(ValueError, 'horizon-bleed'):
            validate(narrow_horizon)

        scroll_page = {
            'id': 'P03',
            'background': 'F8F4EA',
            'composition': 'panoramic-scroll',
            'visualMetaphor': '风雪草庐经乱云江流至破晓雄关的连贯山水手卷',
            'focalZones': [
                {'id': 's1', 'box': [60, 520, 560, 500], 'subject': 'Snowy thatched cottage', 'anchorTextId': 't1'},
                {'id': 's2', 'box': [680, 160, 560, 380], 'subject': 'Turbulent river and battle banners', 'anchorTextId': 't2'},
                {'id': 's3', 'box': [1300, 480, 560, 540], 'subject': 'Dawn mountain pass and栈道', 'anchorTextId': 't3'},
            ],
            'backgroundImage': {
                'assetId': 'scroll-bg',
                'prompt': 'Continuous Song landscape handscroll across the 16:9 canvas',
            },
            'elements': [
                {'id': 'h', 'type': 'text', 'box': [80, 50, 760, 80], 'text': '廿一载行迹', 'font': 'Microsoft YaHei', 'fontSize': 48, 'bold': True},
                {'id': 't1', 'type': 'text', 'box': [80, 620, 500, 220], 'text': '一·三顾茅庐', 'font': 'Microsoft YaHei', 'fontSize': 30},
                {'id': 't2', 'type': 'text', 'box': [680, 620, 540, 220], 'text': '二·临危受命', 'font': 'Microsoft YaHei', 'fontSize': 30},
                {'id': 't3', 'type': 'text', 'box': [1300, 620, 520, 220], 'text': '三·北定中原', 'font': 'Microsoft YaHei', 'fontSize': 30},
            ],
        }
        # First fix non-overlapping flat text row to isolate the uniform-Y stagger check.
        flat_scroll = self.v2_narrative_fixture()
        flat_page = copy.deepcopy(scroll_page)
        flat_page['focalZones'] = [
            {'id': 's1', 'box': [60, 180, 560, 360], 'subject': 'Snowy thatched cottage', 'anchorTextId': 't1'},
            {'id': 's2', 'box': [680, 180, 560, 360], 'subject': 'Turbulent river and banners', 'anchorTextId': 't2'},
            {'id': 's3', 'box': [1300, 180, 560, 360], 'subject': 'Dawn mountain pass', 'anchorTextId': 't3'},
        ]
        flat_scroll['pages'].append(flat_page)
        with self.assertRaisesRegex(ValueError, 'stagger text Y positions'):
            validate(flat_scroll)

        # True S-curve staggered scroll inscriptions pass cleanly and render connecting flow band.
        staggered_scroll = self.v2_narrative_fixture()
        scroll_page['elements'][1]['box'] = [80, 200, 500, 220]
        scroll_page['elements'][2]['box'] = [680, 640, 540, 220]
        scroll_page['elements'][3]['box'] = [1300, 180, 520, 220]
        staggered_scroll['pages'].append(scroll_page)
        state = self.p.plan(staggered_scroll)
        guide_path = self.root / self.p.state['layouts']['P03']['path']
        with Image.open(guide_path) as guide:
            # Midpoint between s1 center (340, 770) and s2 center (960, 350) -> (650, 560) has flow bridge #F9ECCF = (249, 236, 207).
            self.assertEqual(guide.getpixel((650, 560)), (249, 236, 207))
        self.assertEqual(state['page_count'], 3)

    def test_v2_enforces_deck_rhythm_diversity_and_anti_sticker_grid(self):
        adj_dup = self.v2_narrative_fixture()
        adj_dup['pages'][1]['composition'] = 'split-right-stage'
        with self.assertRaisesRegex(ValueError, 'repeat composition'):
            validate(adj_dup)

        # Build a 6-page deck that alternates only 2 archetypes -> rejected for insufficient variety (< 4).
        two_comp_deck = {
            'format': 'ppt-design/v2',
            'style': 'Warm Xuan paper ink wash',
            'visualReference': {'assetId': 'bg1'},
            'pages': [],
        }
        for i in range(1, 7):
            left_stage = i % 2 == 0
            two_comp_deck['pages'].append(
                {
                    'id': f'P0{i}',
                    'background': 'F8F4EA',
                    'composition': 'split-left-stage' if left_stage else 'split-right-stage',
                    'visualMetaphor': f'独特历史器物与空间叙事意象第{i}页专属场景',
                    'focalZones': [
                        {
                            'id': 'hero',
                            'box': [60, 100, 760, 860] if left_stage else [1100, 100, 760, 860],
                            'subject': f'Distinct historical scene {i}',
                            'anchorTextId': 'title',
                        }
                    ],
                    'backgroundImage': {'assetId': f'bg{i}', 'prompt': f'Full bleed ink scene {i}'},
                    'elements': [
                        {
                            'id': 'title',
                            'type': 'text',
                            'box': [960, 240, 820, 200] if left_stage else [120, 240, 820, 200],
                            'text': f'第 {i} 页标题',
                            'font': 'Microsoft YaHei',
                            'fontSize': 56,
                        }
                    ],
                }
            )
        with self.assertRaisesRegex(ValueError, 'at least 4 distinct composition archetypes'):
            validate(two_comp_deck)

        # Upgrade pages 3, 4, 6 to horizon-bleed, dual-realm, and framed-inscription -> 5 distinct archetypes -> valid!
        diverse = copy.deepcopy(two_comp_deck)
        diverse['pages'][2]['composition'] = 'horizon-bleed'
        diverse['pages'][2]['focalZones'] = [{'id': 'band', 'box': [60, 560, 1800, 460], 'subject': 'Wide mountain convoy'}]
        diverse['pages'][2]['elements'][0]['box'] = [120, 140, 900, 200]

        diverse['pages'][3]['composition'] = 'dual-realm'
        diverse['pages'][3]['focalZones'] = [
            {'id': 'r1', 'box': [980, 120, 820, 380], 'subject': 'Bright court hall'},
            {'id': 'r2', 'box': [980, 560, 820, 380], 'subject': 'Shadowed ruined screen'},
        ]
        diverse['pages'][3]['elements'][0]['box'] = [120, 240, 760, 240]

        diverse['pages'][5]['composition'] = 'framed-inscription'
        diverse['pages'][5]['focalZones'] = [
            {'id': 'corner1', 'box': [40, 40, 520, 420], 'subject': 'Overhanging pine branch'},
            {'id': 'corner2', 'box': [1160, 520, 700, 500], 'subject': 'Candlelit desk corner'},
        ]
        diverse['pages'][5]['elements'][0]['box'] = [620, 260, 620, 220]
        self.assertEqual(len(validate(diverse)), 6)

        # Consecutive multi-vignette sticker grids are rejected in ppt-design/v2.
        sticker_abuse = self.v2_narrative_fixture()
        for idx, comp in ((2, 'horizon-bleed'), (3, 'dual-realm')):
            sticker_abuse['pages'].append(
                {
                    'id': f'P0{idx + 1}',
                    'background': 'F8F4EA',
                    'composition': comp,
                    'visualMetaphor': f'多小图贴纸滥用测试场景第{idx + 1}页不同意象',
                    'backgroundImage': {'assetId': 'paper-base', 'decorativeOnly': True, 'prompt': 'Plain Xuan paper'},
                    'elements': [
                        {'id': 'i1', 'type': 'image', 'assetId': f'a{idx}', 'box': [140, 140, 680, 320], 'prompt': 'Icon A', 'blend': 'paper-ink'},
                        {'id': 'i2', 'type': 'image', 'assetId': f'b{idx}', 'box': [1080, 140, 680, 320], 'prompt': 'Icon B', 'blend': 'paper-ink'},
                        {'id': 'txt', 'type': 'text', 'box': [140, 580, 1200, 240], 'text': '下方配字', 'font': 'Microsoft YaHei', 'fontSize': 40},
                    ],
                }
            )
        with self.assertRaisesRegex(ValueError, 'multi-image foreground'):
            validate(sticker_abuse)

    def test_editorial_typography_spacing_and_opacity_rendered_to_native_pptx(self):
        spec = self.v2_narrative_fixture()
        spec['pages'][0]['elements'].extend(
            [
                {
                    'id': 'numeral',
                    'type': 'text',
                    'box': [120, 120, 120, 90],
                    'text': '壹',
                    'font': 'Microsoft YaHei',
                    'fontSize': 56,
                    'bold': True,
                    'italic': True,
                    'letterSpacing': 8,
                    'lineSpacing': 1.4,
                    'color': 'B07A3C',
                    'opacity': 0.35,
                },
                {
                    'id': 'hairline',
                    'type': 'rect',
                    'box': [120, 405, 240, 3],
                    'fill': 'B07A3C',
                    'opacity': 0.4,
                },
            ]
        )
        state = self.p.plan(spec)
        self.p.approve(state['fingerprint'])
        self.register('cover')
        self.register('bg2')
        result = self.p.build(self.renderer)

        deck = Presentation(self.root / result['pptx'])
        numeral = next(s for s in deck.slides[0].shapes if s.name == 'numeral')
        para = numeral.text_frame.paragraphs[0]
        self.assertEqual(para.line_spacing, 1.4)
        self.assertTrue(para.font.italic)
        self.assertEqual(para.font._element.get('spc'), '400')
        ns = {'a': 'http://schemas.openxmlformats.org/drawingml/2006/main'}
        text_alpha = para.font._element.find('.//a:alpha', ns)
        self.assertIsNotNone(text_alpha)
        self.assertEqual(text_alpha.get('val'), '35000')

        hairline = next(s for s in deck.slides[0].shapes if s.name == 'hairline')
        rect_alpha = hairline._element.spPr.find('.//a:alpha', ns)
        self.assertIsNotNone(rect_alpha)
        self.assertEqual(rect_alpha.get('val'), '40000')

    def test_wordmark_calligraphic_hero_title_prompt_isolation_and_transparent_layer(self):
        too_long = self.v2_narrative_fixture()
        too_long['pages'][0]['elements'][0] = {
            'id': 'title',
            'type': 'wordmark',
            'assetId': 'wm-long',
            'box': [120, 220, 820, 160],
            'text': '三条劝谏治国之法亦为臣心',
            'stylePrompt': 'Song calligraphy',
        }
        with self.assertRaisesRegex(ValueError, '1 to 8 non-whitespace characters'):
            validate(too_long)

        multiline = self.v2_narrative_fixture()
        multiline['pages'][0]['elements'][0] = {
            'id': 'title',
            'type': 'wordmark',
            'assetId': 'wm-nl',
            'box': [120, 220, 820, 160],
            'text': '出师\n表',
            'stylePrompt': 'Song calligraphy',
        }
        with self.assertRaisesRegex(ValueError, 'single-line'):
            validate(multiline)

        two_on_page = self.v2_narrative_fixture()
        two_on_page['pages'][0]['elements'] = [
            {'id': 'title', 'type': 'wordmark', 'assetId': 'wm1', 'box': [120, 180, 620, 160], 'text': '出师表', 'stylePrompt': 'Ink brush'},
            {'id': 'subwm', 'type': 'wordmark', 'assetId': 'wm2', 'box': [120, 420, 620, 140], 'text': '诸葛亮', 'stylePrompt': 'Ink brush'},
        ]
        with self.assertRaisesRegex(ValueError, 'At most one wordmark'):
            validate(two_on_page)

        bad_ref = self.v2_narrative_fixture()
        bad_ref['pages'][0]['elements'][0] = {
            'id': 'title',
            'type': 'wordmark',
            'assetId': 'hero-wm',
            'box': [120, 220, 620, 170],
            'text': '出师表',
            'stylePrompt': 'Ink brush',
        }
        bad_ref['visualReference'] = {'assetId': 'hero-wm'}
        with self.assertRaisesRegex(ValueError, 'visualReference cannot point to a wordmark'):
            validate(bad_ref)

        spec = self.v2_narrative_fixture()
        spec['pages'][0]['elements'][0] = {
            'id': 'title',
            'type': 'wordmark',
            'assetId': 'hero-wm',
            'box': [120, 220, 620, 170],
            'text': '出师表',
            'color': '183D37',
            'stylePrompt': '苍劲汉隶融合宋代行书水墨书法题字，尾缀朱砂小印',
        }
        state = self.p.plan(spec)
        wm_pending = next(t for t in state['pending_assets'] if t['id'] == 'hero-wm')
        cover_pending = next(t for t in state['pending_assets'] if t['id'] == 'cover')

        # Wordmark is unblocked and carries zero style/layout references so scenery never leaks into calligraphy.
        self.assertEqual(wm_pending['state'], 'ready')
        self.assertEqual(wm_pending['references'], [])
        self.assertEqual(wm_pending['blockedBy'], [])
        self.assertIn('Render ONLY the exact characters "出师表" (3 character(s) total)', wm_pending['prompt'])
        self.assertIn('solid #F8F4EA light background', wm_pending['prompt'])
        # Background image still strictly forbids text and marks wordmark box as cool blue quiet region.
        self.assertIn('No text', cover_pending['prompt'])
        self.assertNotIn('出师表', cover_pending['prompt'])
        with Image.open(self.root / self.p.state['layouts']['P01']['path']) as p1_guide:
            self.assertEqual(p1_guide.getpixel((430, 305)), (207, 233, 250))

        self.p.approve(state['fingerprint'])
        (self.root / 'inbox').mkdir(exist_ok=True)
        wm_claim = self.p.claim('hero-wm')
        self.assertTrue(wm_claim['generate'])
        wm_im = Image.new('RGB', (310, 90), (248, 244, 234))
        wm_draw = ImageDraw.Draw(wm_im)
        # Ink brushstroke block + small cinnabar seal on uniform warm paper.
        wm_draw.rectangle((45, 22, 235, 68), fill=(24, 61, 55))
        wm_draw.rectangle((248, 42, 272, 66), fill=(182, 46, 36))
        wm_im.save(self.root / 'inbox/hero-wm.png')
        self.p.assets([{'id': 'hero-wm', 'token': wm_claim['token'], 'path': 'inbox/hero-wm.png'}])

        self.register('cover')
        self.register('bg2')
        result = self.p.build(self.renderer)
        deck = Presentation(self.root / result['pptx'])
        wm_shape = next(s for s in deck.slides[0].shapes if s.name == 'title')
        self.assertEqual(wm_shape._element.nvPicPr.cNvPr.get('descr'), '出师表')
        with Image.open(io.BytesIO(wm_shape.image.blob)) as extracted:
            self.assertEqual(extracted.mode, 'RGBA')
            self.assertEqual(extracted.getpixel((2, 2))[3], 0)
            self.assertGreater(extracted.getpixel((140, 45))[3], 220)
            self.assertGreater(extracted.getpixel((260, 54))[3], 220)

    def test_domain_neutral_topology_archetypes_dark_mode_matte_and_vector_lines(self):
        spec = {
            'format': 'ppt-design/v2',
            'style': 'High-contrast dark minimal 3D studio lighting, deep slate surface, cyan and amber highlights',
            'visualReference': {'assetId': 'p1-bg'},
            'pages': [
                {
                    'id': 'P01',
                    'background': '0C1726',
                    'composition': 'focal-callout',
                    'visualMetaphor': '居中悬浮的半透明精密核心构件及其三层内部嵌套结构',
                    'focalZones': [
                        {
                            'id': 'core',
                            'box': [580, 220, 760, 660],
                            'subject': 'Central high-clarity core assembly with three visible internal layers',
                            'anchorTextId': 'c1',
                        }
                    ],
                    'backgroundImage': {
                        'assetId': 'p1-bg',
                        'prompt': 'Dark slate studio backdrop with central core assembly and clean empty margins',
                    },
                    'elements': [
                        {
                            'id': 'title',
                            'type': 'wordmark',
                            'assetId': 'dark-wm',
                            'box': [100, 60, 520, 120],
                            'text': '系统解构',
                            'color': '38BDF8',
                            'stylePrompt': 'Clean geometric 3D luminous cyan lettering',
                        },
                        {
                            'id': 'c1',
                            'type': 'text',
                            'box': [90, 320, 430, 180],
                            'text': '01 · 外层防护壳体\n隔绝外部干扰并维持内部稳态。',
                            'font': 'Microsoft YaHei',
                            'fontSize': 28,
                            'color': 'E2E8F0',
                        },
                        {
                            'id': 'ptr1',
                            'type': 'line',
                            'from': [525, 385],
                            'to': [640, 440],
                            'color': '38BDF8',
                            'width': 3,
                            'opacity': 0.65,
                        },
                        {
                            'id': 'c2',
                            'type': 'text',
                            'box': [1400, 440, 430, 180],
                            'text': '02 · 核心转换模块\n执行高通量状态转换与输出。',
                            'font': 'Microsoft YaHei',
                            'fontSize': 28,
                            'color': 'E2E8F0',
                        },
                        {
                            'id': 'ptr2',
                            'type': 'line',
                            'from': [1390, 500],
                            'to': [1260, 540],
                            'color': '38BDF8',
                            'width': 3,
                            'opacity': 0.65,
                        },
                    ],
                },
                {
                    'id': 'P02',
                    'background': '0C1726',
                    'composition': 'parallel-grid',
                    'visualMetaphor': '三种独立单元形态的横向并列对比展示',
                    'backgroundImage': {
                        'assetId': 'dark-surface',
                        'decorativeOnly': True,
                        'prompt': 'Uniform deep slate #0C1726 low-detail surface',
                    },
                    'elements': [
                        {'id': 'm1', 'type': 'image', 'assetId': 'item1', 'box': [140, 200, 500, 340], 'blend': 'auto-matte', 'prompt': 'Unit A on #0C1726'},
                        {'id': 'm2', 'type': 'image', 'assetId': 'item2', 'box': [710, 200, 500, 340], 'blend': 'auto-matte', 'prompt': 'Unit B on #0C1726'},
                        {'id': 'm3', 'type': 'image', 'assetId': 'item3', 'box': [1280, 200, 500, 340], 'blend': 'auto-matte', 'prompt': 'Unit C on #0C1726'},
                        {'id': 't1', 'type': 'text', 'box': [140, 580, 500, 220], 'text': '形态 A', 'font': 'Microsoft YaHei', 'fontSize': 34, 'color': 'E2E8F0'},
                        {'id': 't2', 'type': 'text', 'box': [710, 580, 500, 220], 'text': '形态 B', 'font': 'Microsoft YaHei', 'fontSize': 34, 'color': 'E2E8F0'},
                        {'id': 't3', 'type': 'text', 'box': [1280, 580, 500, 220], 'text': '形态 C', 'font': 'Microsoft YaHei', 'fontSize': 34, 'color': 'E2E8F0'},
                    ],
                },
                {
                    'id': 'P03',
                    'background': '0C1726',
                    'composition': 'continuous-flow',
                    'visualMetaphor': '输入、处理与输出三阶段在同一空间管道内的连续演进',
                    'focalZones': [
                        {'id': 'f1', 'box': [60, 500, 560, 480], 'subject': 'Stage 1 intake', 'anchorTextId': 's1'},
                        {'id': 'f2', 'box': [680, 170, 560, 400], 'subject': 'Stage 2 transform', 'anchorTextId': 's2'},
                        {'id': 'f3', 'box': [1300, 480, 560, 500], 'subject': 'Stage 3 output', 'anchorTextId': 's3'},
                    ],
                    'backgroundImage': {
                        'assetId': 'p3-flow',
                        'prompt': 'Continuous spatial pipeline across three stages on dark slate backdrop',
                    },
                    'elements': [
                        {'id': 's1', 'type': 'text', 'box': [80, 200, 500, 220], 'text': '阶段 01', 'font': 'Microsoft YaHei', 'fontSize': 32, 'color': 'E2E8F0'},
                        {'id': 's2', 'type': 'text', 'box': [680, 640, 540, 220], 'text': '阶段 02', 'font': 'Microsoft YaHei', 'fontSize': 32, 'color': 'E2E8F0'},
                        {'id': 's3', 'type': 'text', 'box': [1300, 170, 520, 220], 'text': '阶段 03', 'font': 'Microsoft YaHei', 'fontSize': 32, 'color': 'E2E8F0'},
                    ],
                },
            ],
        }

        # Canonical equivalence catches alias repetition (continuous-flow followed by panoramic-scroll).
        alias_dup = copy.deepcopy(spec)
        dup_page = copy.deepcopy(spec['pages'][2])
        dup_page['id'] = 'P04'
        dup_page['composition'] = 'panoramic-scroll'
        dup_page['visualMetaphor'] = '另一组完全不同的四阶段连续流空间表达'
        dup_page['backgroundImage']['assetId'] = 'p4-flow'
        alias_dup['pages'].append(dup_page)
        with self.assertRaisesRegex(ValueError, 'repeat composition'):
            validate(alias_dup)

        state = self.p.plan(spec)
        wm_task = next(t for t in state['pending_assets'] if t['id'] == 'dark-wm')
        p1_task = next(t for t in state['pending_assets'] if t['id'] == 'p1-bg')
        # Zero humanities/paper/calligraphy bias in generated prompts.
        self.assertIn('solid #0C1726 dark background', wm_task['prompt'])
        for biased_term in ('handscroll', 'album-leaf', 'watercolor', 'Calligraphic', 'light paper', '长卷', '册页'):
            self.assertNotIn(biased_term, wm_task['prompt'])
            self.assertNotIn(biased_term, p1_task['prompt'])

        self.p.approve(state['fingerprint'])
        (self.root / 'inbox').mkdir(exist_ok=True)
        for aid in ('dark-wm', 'p1-bg', 'dark-surface', 'item1', 'item2', 'item3', 'p3-flow'):
            claimed = self.p.claim(aid)
            self.assertTrue(claimed['generate'])
            im = Image.new('RGB', (320, 160), (12, 23, 38))
            if aid in ('dark-wm', 'item1', 'item2', 'item3'):
                draw = ImageDraw.Draw(im)
                # Bright glowing cyan subject on dark #0C1726 background + 2 outlier edge pixels to test interquartile robustness.
                draw.rectangle((70, 35, 250, 125), fill=(56, 189, 248))
                im.putpixel((0, 0), (56, 189, 248))
                im.putpixel((319, 159), (56, 189, 248))
            im.save(self.root / f'inbox/{aid}.png')
            self.p.assets([{'id': aid, 'token': claimed['token'], 'path': f'inbox/{aid}.png'}])

        result = self.p.build(self.renderer)
        deck = Presentation(self.root / result['pptx'])

        # Dark-mode matte extraction strips #0C1726 dark background to transparent while preserving glowing cyan subject.
        wm_shape = next(s for s in deck.slides[0].shapes if s.name == 'title')
        with Image.open(io.BytesIO(wm_shape.image.blob)) as dark_extracted:
            self.assertEqual(dark_extracted.mode, 'RGBA')
            self.assertEqual(dark_extracted.getpixel((10, 2))[3], 0)
            self.assertGreater(dark_extracted.getpixel((160, 80))[3], 220)

        # Native vector connector line is rendered cleanly with srgbClr and alpha.
        ptr_shape = next(s for s in deck.slides[0].shapes if s.name == 'ptr1')
        ns = {'a': 'http://schemas.openxmlformats.org/drawingml/2006/main'}
        prst = ptr_shape._element.spPr.find('.//a:prstGeom', ns)
        self.assertIsNotNone(prst)
        self.assertEqual(prst.get('prst'), 'line')
        line_alpha = ptr_shape._element.spPr.find('.//a:ln//a:alpha', ns)
        self.assertIsNotNone(line_alpha)
        self.assertEqual(line_alpha.get('val'), '65000')

if __name__=='__main__':unittest.main()
