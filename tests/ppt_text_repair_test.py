"""Regression tests for destructive glyph-edge interpolation."""
import sys
import unittest
from unittest.mock import patch
from pathlib import Path
import numpy as np
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'PPT-Workflow/PPT模板规划'))
from text_repair import remove_lettering, align_text
from PIL import Image
import json
from hashlib import sha256
from tempfile import TemporaryDirectory
from types import SimpleNamespace
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'PPT-Workflow/skills/ppt-image-generator/scripts'))
from content_r28 import assert_content_binding

class TextRepairTests(unittest.TestCase):
    def test_stale_content_binding_is_rejected_before_geometry_work(self):
        with TemporaryDirectory() as directory:
            root=Path(directory);source=root/'content.json'
            dataset={'version':2,'pages':[{'page_id':'P01','content_version':2,'page_fingerprint':'current','order':1}]}
            source.write_text(json.dumps(dataset),encoding='utf-8')
            project=SimpleNamespace(output=lambda name:root/name)
            checkpoint={'content':{'version':2,'files':{'json':{'path':'content.json','sha256':sha256(source.read_bytes()).hexdigest()}}}}
            approved={'page_id':'P01','order':1,'content_ref':{'version':1,'fingerprint':'old'}}
            with self.assertRaisesRegex(ValueError,'CONTENT_BINDING_STALE.*current_version'):
                assert_content_binding(project,checkpoint,[approved])
            approved['content_ref']={'version':2,'fingerprint':'current'}
            self.assertEqual(assert_content_binding(project,checkpoint,[approved]),dataset)
            source.write_text(json.dumps({**dataset,'version':3}),encoding='utf-8')
            with self.assertRaisesRegex(ValueError,'CONTENT_BINDING_STALE'):
                assert_content_binding(project,checkpoint,[approved])

    def locate(self, lines, recognized, boxes=None, protected=()):
        font=Path('C:/Windows/Fonts/msyh.ttc')
        if not font.exists():self.skipTest('Fixture font unavailable')
        rows=[{'line':i+1,'boxes':[boxes[i] if boxes else [5,5,490,180]],'size':20} for i in range(len(lines))]
        with patch('text_repair.recognizer',return_value=lambda _:(recognized,[])):
            return align_text(Image.new('RGB',(600,240),'white'),lines,rows,protected,font)

    def test_one_official_row_matches_multiple_ocr_blocks(self):
        recognized=[([[10,30],[70,30],[70,60],[10,60]],'情感',.99),
                    ([[100,30],[250,30],[250,60],[100,60]],'忠诚责任感恩',.99),
                    ([[280,30],[370,30],[370,60],[280,60]],'关键词',.99)]
        result=self.locate(['情感 忠诚·责任·感恩 关键词'],recognized)[0]
        self.assertEqual(len(result['boxes']),3)
        self.assertEqual(len(result['break_after']),2)

    def test_obsolete_supplied_breaks_do_not_split_shared_ocr_ownership(self):
        font=Path('C:/Windows/Fonts/msyh.ttc')
        if not font.exists():self.skipTest('Fixture font unavailable')
        text='情感 忠诚责任感恩 关键词 北定中原兴复汉室'
        recognized=[([[10,30],[70,30],[70,60],[10,60]],'情感',.99),
                    ([[100,30],[250,30],[250,60],[100,60]],'忠诚责任感恩',.99),
                    ([[280,30],[370,30],[370,60],[280,60]],'关键词',.99),
                    ([[380,30],[590,30],[590,60],[380,60]],'北定中原兴复汉室',.99)]
        with patch('text_repair.recognizer',return_value=lambda _:(recognized,[])):
            rows=align_text(Image.new('RGB',(600,240),'white'),[text],
                            [{'line':1,'boxes':[[5,5,590,100],[5,100,590,200]],'break_after':[7],'size':20}],[],font)
        self.assertEqual(len(rows[0]['boxes']),4)
        cuts=rows[0]['break_after'];parts=[text[a:b] for a,b in zip([0,*cuts],[*cuts,len(text)])]
        self.assertEqual(''.join(parts),text)

    def test_multiple_official_rows_share_distinct_spans_in_one_ocr_block(self):
        recognized=[([[20,50],[300,50],[300,90],[20,90]],'学习目标积累文言词语',.99)]
        rows=self.locate(['学习目标','积累文言词语'],recognized)
        self.assertEqual(len(rows),2)
        self.assertLessEqual(rows[0]['boxes'][0][2],rows[1]['boxes'][0][0])

    def test_wrapped_line_uses_column_order_without_other_column(self):
        recognized=[([[20,30],[250,30],[250,60],[20,60]],'如今南方已平定',.99),
                    ([[350,30],[500,30],[500,60],[350,60]],'不相关说明',.99),
                    ([[20,85],[250,85],[250,115],[20,115]],'兵器已经充足',.99)]
        row=self.locate(['如今南方已平定，兵器已经充足。'],recognized)[0]
        self.assertEqual(len(row['boxes']),2)
        self.assertTrue(all(b[0]<300 for b in row['boxes']))

    def test_missing_copy_is_rejected_without_lowering_threshold(self):
        with self.assertRaisesRegex(ValueError,'TEXT_GEOMETRY_REQUIRED'):
            self.locate(['这段文字原图不存在'],[([[20,30],[200,30],[200,60],[20,60]],'另一段内容',.99)])

    def test_crop_recovers_real_label_missed_on_full_page_with_absolute_coordinates(self):
        font=Path('C:/Windows/Fonts/msyh.ttc')
        if not font.exists():self.skipTest('Fixture font unavailable')
        recognize=unittest.mock.Mock(side_effect=[(None,[]),
            ([([[16,16],[56,16],[56,46],[16,46]],'躬耕',.8)],[])])
        with patch('text_repair.recognizer',return_value=recognize):
            result=align_text(Image.new('RGB',(300,200),'white'),['躬耕'],
                [{'line':1,'boxes':[[100,80,160,120]],'size':20}],[],font)
        self.assertEqual(result[0]['boxes'],[[97,77,144,114]])
        self.assertEqual(recognize.call_count,2)

    def test_crop_cannot_reuse_already_claimed_letters(self):
        font=Path('C:/Windows/Fonts/msyh.ttc')
        if not font.exists():self.skipTest('Fixture font unavailable')
        recognize=unittest.mock.Mock(side_effect=[
            ([([[100,80],[140,80],[140,110],[100,110]],'躬耕',.9)],[]),
            ([([[16,16],[56,16],[56,46],[16,46]],'躬耕',.9)],[])])
        with patch('text_repair.recognizer',return_value=recognize):
            with self.assertRaisesRegex(ValueError,'TEXT_GEOMETRY_REQUIRED'):
                align_text(Image.new('RGB',(300,200),'white'),['躬耕','躬耕'],
                    [{'line':i,'boxes':[[100,80,160,120]],'size':20} for i in (1,2)],[],font)

    def test_crop_keeps_confidence_and_artwork_protection_guards(self):
        font=Path('C:/Windows/Fonts/msyh.ttc')
        if not font.exists():self.skipTest('Fixture font unavailable')
        for confidence,protected in ((.49,[]),(.9,[[95,75,150,120]])):
            with self.subTest(confidence=confidence,protected=protected):
                recognize=unittest.mock.Mock(side_effect=[(None,[]),
                    ([([[16,16],[56,16],[56,46],[16,46]],'躬耕',confidence)],[])])
                with patch('text_repair.recognizer',return_value=recognize):
                    with self.assertRaisesRegex(ValueError,'TEXT_GEOMETRY_REQUIRED'):
                        align_text(Image.new('RGB',(300,200),'white'),['躬耕'],
                            [{'line':1,'boxes':[[100,80,160,120]],'size':20}],protected,font)

    def test_duplicate_labels_use_geometry_and_distinct_characters(self):
        found=[([[20,30],[100,30],[100,60],[20,60]],'原文',.99),
               ([[350,30],[430,30],[430,60],[350,60]],'原文',.99)]
        rows=self.locate(['原文','原文'],found,[[350,30,430,60],[20,30,100,60]])
        self.assertGreater(rows[0]['boxes'][0][0],rows[1]['boxes'][0][0])

    def test_actual_geometry_overrides_wrong_model_coordinates(self):
        font=Path('C:/Windows/Fonts/msyh.ttc')
        if not font.exists():self.skipTest('Fixture font unavailable')
        source=Image.new('RGB',(300,150),'white')
        recognized=[([[30,60],[230,60],[230,90],[30,90]],'确认文案',.99)]
        with patch('text_repair.recognizer',return_value=lambda _:(recognized,[])):
            rows=align_text(source,['确认文案'],[{'line':1,'boxes':[[1,1,50,10]],'size':8}],[],font)
        self.assertEqual(rows[0]['boxes'],[[27,57,234,94]])
        self.assertGreater(rows[0]['size'],8)

    def test_strokes_removed_without_copying_edge_letters_or_touching_art(self):
        image=np.full((120,200,3),245,dtype=np.uint8)
        # Neighboring lettering in the sampling rows caused the old vertical smears.
        image[10:14,20:80]=30
        image[20:48,30:34]=20;image[20:24,30:65]=20
        image[50:85,140:180]=[40,80,50]
        fixed=remove_lettering(image,[[18,17,85,49]],[[140,50,180,85]])
        np.testing.assert_array_equal(fixed[:,100:],image[:,100:])
        np.testing.assert_array_equal(fixed[:17],image[:17])
        self.assertGreater(fixed[30,31].mean(),225)
        self.assertGreater(fixed[25:45,25:80].min(),220)

    def test_dark_background_requires_clean_source(self):
        with self.assertRaisesRegex(ValueError,'CLEAN_BACKGROUND_REQUIRED'):
            remove_lettering(np.zeros((50,80,3),dtype=np.uint8),[[5,5,40,40]])

    def test_protected_art_cannot_be_erased(self):
        image=np.full((50,80,3),245,dtype=np.uint8);image[20:30,20:30]=0
        with self.assertRaisesRegex(ValueError,'protected'):
            remove_lettering(image,[[15,15,40,40]],[[20,20,30,30]])

if __name__=='__main__':unittest.main()
