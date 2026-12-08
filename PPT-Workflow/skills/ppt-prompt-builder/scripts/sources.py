from hashlib import sha256
import json
import math
from pathlib import Path


WORK = Path(__file__).resolve().parents[3]
DEFAULT_INDEX = WORK / 'PPT版式知识库' / 'layout_index.json'


def read_json(path):
    with path.open(encoding='utf-8-sig') as handle:
        return json.load(handle)


def sha_object(value):
    return sha256(json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'),
                             allow_nan=False).encode('utf-8')).hexdigest()


def file_digest(path):
    with path.open('rb') as handle:
        digest = sha256()
        for chunk in iter(lambda: handle.read(1024*1024), b''):
            digest.update(chunk)
        return digest.hexdigest()


def source_path(value, base=WORK):
    if not value:
        return None
    path = (base / value).resolve(strict=True)
    if not path.is_file():
        raise ValueError(f'输入不是文件 {path}')
    return path


def local_name(path):
    return path.relative_to(WORK).as_posix() if path.is_relative_to(WORK) else path.as_posix()


def path_of(asset):
    return asset.get('path') if isinstance(asset, dict) else asset


def describe_image(path):
    from PIL import Image, ImageOps

    with Image.open(path) as image:
        image.verify()
    with Image.open(path) as image:
        width, height = ImageOps.exif_transpose(image).size
    return {'path': local_name(path), 'width': width, 'height': height, 'sha256': file_digest(path)}


def text_value(value):
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, list) and all(isinstance(line, str) for line in value):
        return '\n'.join(line.strip() for line in value if line.strip())
    return ''


def style_context(args, plan):
    inputs = plan.get('inputs', {})
    cover_path = source_path(args.cover or path_of(inputs.get('cover')))
    style_path = source_path(args.style or path_of(inputs.get('style')))
    cover = describe_image(cover_path) if cover_path else None
    style, negative, version = '', '', ''
    preview_only = False
    if style_path and style_path.suffix.lower() == '.json':
        data = read_json(style_path)
        if not isinstance(data, dict):
            raise ValueError('JSON 风格规范需要对象。')
        style = text_value(data.get('style_prompt') or data.get('global_style_prompt') or data.get('visual_style'))
        negative = text_value(data.get('negative_prompt'))
        version = text_value(data.get('style_version'))
        preview_only = data.get('preview_only') is True
        if not style:
            structural_data = {key: val for key, val in data.items() if key not in (
                'negative_prompt', 'style_version', 'planning_preferences', 'metadata', 'format', 'preview_only')}
            if structural_data:
                style = json.dumps(structural_data, ensure_ascii=False, indent=2)
    elif style_path:
        style = style_path.read_text(encoding='utf-8-sig').strip()
    negative_path = source_path(args.negative)
    if negative_path:
        raw = (read_json(negative_path).get('negative_prompt') if negative_path.suffix.lower() == '.json'
               else negative_path.read_text(encoding='utf-8-sig'))
        negative = text_value(raw)
    issues = []
    if preview_only and not args.preview:
        issues.append(('error', 'preview_style', '此风格文件标为验收专用，请换成本次确认封面提取的全局风格。'))
    if cover and abs(cover['width']/cover['height']/(16/9) - 1) > .015:
        issues.append(('error', 'cover_aspect', '已确认封面不是 16:9，默认保留原图。请核对该模板的画幅后再提交生图。'))
    missing = [label for label, value in (('已确认的原创封面', cover), ('全局视觉风格', style), ('全局负面词', negative)) if not value]
    context = {'cover': cover, 'style': style, 'negative': negative, 'mode': 'preview' if args.preview else 'production',
               'style_input_path': local_name(style_path) if style_path else None,
               'negative_input_path': local_name(negative_path) if negative_path else (local_name(style_path) if style_path and negative else None),
               'missing_inputs': missing, 'issues': issues}
    style_hash = sha_object({'cover': cover, 'positive': style, 'negative': negative, 'version': version})
    context['style_version'] = f'{version or "sha256"}@{style_hash[:12]}' if style else None
    return context


class Library:
    def __init__(self, index):
        self.index = index
        self._entries = None

    def entry(self, identifier):
        if self._entries is None:
            data = read_json(self.index)
            if data.get('format') != 'ppt-layout-analyzer/v1':
                raise ValueError('无法识别版式索引格式。')
            self._entries = {row['layout_id']: row for row in data['layouts']}
            if len(self._entries) != len(data['layouts']):
                raise ValueError('版式索引存在重复编号。')
        if identifier not in self._entries:
            raise ValueError(f'版式索引没有编号 {identifier}')
        return self._entries[identifier]

    def lookup(self, page, *, require_reference=True):
        identifier = page['layout_id']
        row = self.entry(identifier)
        indexed = source_path(row['spec'], self.index.parent)
        planned = source_path(page['spec_path']) if page.get('spec_path') else indexed
        if indexed != planned or not planned.is_relative_to(self.index.parent):
            raise ValueError(f'规划与索引对 {identifier} 的规范路径不一致。')
        spec = read_json(planned)
        if spec.get('format') != 'ppt-layout-spec/v1' or spec.get('layout_id') != identifier:
            raise ValueError(f'无法核实详细版式 {identifier}')
        if page['page_type'] not in (spec['primary_type'], *spec.get('secondary_types', [])):
            raise ValueError(f'规范 {identifier} 与计划页型不一致。')
        review = spec.get('review', {})
        if review.get('reviewer') not in ('codex_visual_review', 'manual_visual_review') or len(review.get('evidence', [])) < 2:
            raise ValueError(f'{identifier} 缺少视觉复核记录。')
        original = (page.get('reference_image_path') or spec.get('source', {}).get('canonical_reference_image'))
        raw_image = (WORK / page['reference_image_path']).resolve() if page.get('reference_image_path') else (
            self.index.parent / (original or row['reference_image'])).resolve()
        if not raw_image.is_relative_to(self.index.parent):
            raise ValueError(f'{identifier} 的原版式参考图不在知识库路径下。')
        if require_reference:
            source_path(raw_image)
        return planned, spec, raw_image


def validate_chart(chart):
    if not isinstance(chart, dict):
        raise ValueError('chart 需要对象。')
    if not all(isinstance(chart.get(key), str) and chart[key].strip() for key in ('type', 'unit')):
        raise ValueError('chart 需要 type 和 unit。')
    if not isinstance(chart.get('categories'), list) or not all(isinstance(label, str) and label.strip() for label in chart['categories']):
        raise ValueError('图表分类需要文字列表。')
    if not isinstance(chart.get('series'), list) or not all(isinstance(row, dict) and isinstance(row.get('name'), str)
        and row['name'].strip() and isinstance(row.get('values'), list)
        and all(type(n) in (int, float) and math.isfinite(n) for n in row['values']) for row in chart['series']):
        raise ValueError('图表系列需要非空名称和有限的数值列表。')


def read_overrides(path, pages):
    if not path:
        return {}
    data = read_json(source_path(path))
    if not isinstance(data, dict) or not isinstance(data.get('pages'), dict):
        raise ValueError('样例文件需要 pages 对象。')
    ids = {page['page_id']: page for page in pages}
    for page_id, values in data['pages'].items():
        if page_id not in ids or not isinstance(values, dict):
            raise ValueError(f'样例覆盖包含未知页面 {page_id}')
        slots = {slot['slot_id']: slot for slot in ids[page_id].get('replaceable_elements', [])}
        for slot_id, example in values.items():
            if slot_id not in slots or not isinstance(example, dict) or set(example) - {'lines', 'images', 'chart'}:
                raise ValueError(f'样例覆盖包含无效槽位或字段 {page_id} {slot_id}')
            for key in ('lines', 'images'):
                if key in example and (not isinstance(example[key], list) or
                                       not all(isinstance(line, str) and line.strip() for line in example[key])):
                    raise ValueError(f'{page_id} {slot_id} 的 {key} 需要文字列表。')
            if 'chart' in example:
                if slots[slot_id]['kind_hint'] != 'chart':
                    raise ValueError(f'{page_id} {slot_id} 不是图表槽。')
                validate_chart(example['chart'])
    return data['pages']
