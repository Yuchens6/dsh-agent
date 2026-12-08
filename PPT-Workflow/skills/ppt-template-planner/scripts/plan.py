import argparse
from collections import Counter
from fractions import Fraction
import json
import re
import sys
from pathlib import Path
from tempfile import NamedTemporaryFile

from library import LayoutLibrary, auto_select, read_json, role_kind, structure_similarity


WORK = Path(__file__).resolve().parents[3]
DEFAULT_INDEX = WORK / 'PPT版式知识库' / 'layout_index.json'
DEFAULT_OUTPUT = WORK / 'PPT模板规划' / '当前方案'
DEFAULT_QUOTAS = {
    '封面页': 1, '目录页': 1, '章节页': 1, '纯文字页': 3, '图文页': 5, '多图展示页': 2,
    '多栏内容页': 2, '对比分析页': 1, '数据图表页': 1, '流程图页': 1, '总结页': 1, '结束页': 1,
}
SMALL_PLAN_ORDER = ('封面页', '图文页', '纯文字页', '目录页', '章节页', '结束页', '多栏内容页',
                    '多图展示页', '对比分析页', '数据图表页', '流程图页', '总结页')


def workspace_path(path):
    path = path.resolve()
    return path.relative_to(WORK).as_posix() if path.is_relative_to(WORK) else path.as_posix()


def quotas_for(target, custom):
    if target is not None and (type(target) is not int or target < 1):
        raise ValueError('版式总数需要是正整数。')
    if custom is not None:
        if not isinstance(custom, dict) or not custom or any(
            not isinstance(kind, str) or not kind.strip() or kind.strip() != kind
            or type(count) is not int or count < 0 for kind, count in custom.items()
        ):
            raise ValueError('page_types 需提供完整配额表，页型为文字，数量为非负整数。')
        if custom.get('封面页', 0) > 1:
            raise ValueError('封面页最多一页，用于复用已确认的原创封面。')
        total = sum(custom.values())
        if total < 1 or target is not None and total != target:
            raise ValueError(f'自定义配额合计为 {total}，需与指定总数一致且至少为 1。')
        ordered = [kind for kind in DEFAULT_QUOTAS if kind not in ('总结页', '结束页')]
        ordered.extend(kind for kind in custom if kind not in DEFAULT_QUOTAS)
        ordered.extend(('总结页', '结束页'))
        return {kind: custom[kind] for kind in ordered if custom.get(kind, 0)}
    if target is None or target == sum(DEFAULT_QUOTAS.values()):
        return DEFAULT_QUOTAS.copy()
    proposed = {kind: 1 for kind in SMALL_PLAN_ORDER[:target]}
    weights = {kind: count-1 for kind, count in DEFAULT_QUOTAS.items() if count > 1}
    for _ in range(target-len(proposed)):
        kind = min(weights, key=lambda k: Fraction(proposed[k], weights[k]))
        proposed[kind] += 1
    return {kind: proposed[kind] for kind in DEFAULT_QUOTAS if kind in proposed}


def verify_preferences(doc):
    if not isinstance(doc, dict):
        raise ValueError('planning_preferences 应为对象。')
    clean = {}
    for field in ('prefer_tags', 'avoid_tags'):
        values = doc.get(field, [])
        if not isinstance(values, list) or not all(isinstance(value, str) and value.strip() for value in values):
            raise ValueError(f'{field} 需要可用文字列表。')
        clean[field] = list(dict.fromkeys(value.strip() for value in values))
    return clean


def input_assets(cover_arg, style_arg):
    cover = None
    style = None
    preferences = {}
    if cover_arg:
        source = cover_arg.resolve(strict=True)
        try:
            from PIL import Image, ImageOps
        except ImportError as error:
            raise ValueError('验证封面尺寸需要 Pillow。可继续执行不带封面的结构验收。') from error
        with Image.open(source) as image:
            image.verify()
        with Image.open(source) as image:
            width, height = ImageOps.exif_transpose(image).size
        cover = {'path': workspace_path(source), 'width_px': width, 'height_px': height,
                 'use': 'reuse_confirmed_original'}
    if style_arg:
        path = style_arg.resolve(strict=True)
        style_text = path.read_text(encoding='utf-8-sig').strip()
        if not style_text:
            raise ValueError('全局视觉风格规范为空。')
        if path.suffix.casefold() == '.json':
            style_data = json.loads(style_text)
            if not isinstance(style_data, dict) or not style_data:
                raise ValueError('JSON 视觉风格规范应为非空对象。')
            preferences = style_data.get('planning_preferences', {})
        style = {'path': workspace_path(path), 'role': 'confirmed_cover_style_spec'}
    return cover, style, verify_preferences(preferences)


def read_choices(path, cover, style):
    if path is None:
        return []
    doc = read_json(path)
    if not isinstance(doc, dict) or not isinstance(doc.get('choices'), list):
        raise ValueError('审核选项文件需要 choices 数组。')
    for row in doc['choices']:
        if not isinstance(row, dict) or not all(isinstance(row.get(key), str) and row[key].strip()
            for key in ('layout_id', 'page_type', 'selection_reason', 'structure_difference')):
            raise ValueError('审核选项需记录页型、版式编号、选型理由和结构差异。')
        if 'style_adaptation' in row and (not isinstance(row['style_adaptation'], str)
                                         or not row['style_adaptation'].strip() or not (cover and style)):
            raise ValueError('审核风格适配需提供有效建议，并同时提交已确认封面与全局风格规范。')
    return doc['choices']


def slots_for(spec, page_type):
    slots = []
    for region in spec['regions']:
        role = region['role']
        kind = role_kind(role, page_type == '数据图表页')
        if kind == 'text' and spec['image_count'] and re.fullmatch(r'(?:满幅|满版|全幅|整页)背景', role):
            kind = 'image'
        implementation = {
            'title': '可编辑文字框', 'text': '可编辑文字框与必要的独立容器',
            'image': '可替换裁切占位框', 'chart': '原生图表或表格，保留可编辑数据',
            'diagram': '可编辑形状、文字与连接线', 'graphic': '可替换图标与独立可编辑文字',
            'mixed': '按最终设计将文字、图框和容器拆成独立可替换元素',
        }[kind]
        parts = [name for name, signal in [('标题', '题名|标题|主副题'), ('导语', '导语|短摘要'),
                                          ('正文', '正文|说明|内容段'), ('配图', '图框|图槽|配图')]
                 if re.search(signal, role+' '+region['placement'])]
        slots.append({'slot_id': f'S{len(slots)+1:02d}', 'role': role, 'kind_hint': kind,
                      'bbox_ltrb': region['bbox'], 'position': region['placement'], 'editable': implementation,
                      'field_hints': parts})
    return slots


def example_for(kind, slots):
    examples = {'title': '页面主题', 'text': '示例内容，可替换为同长度的实际文字。',
                'image': '替换图片', 'chart': '类别 A／类别 B，数值 20／35',
                'diagram': '步骤与说明', 'graphic': '辅助标识', 'mixed': '示例标题、说明和独立图框'}
    if kind == '目录页':
        examples.update(title='内容目录', text='章节名称')
    elif kind == '章节页':
        examples.update(title='章节标题', text='本章内容简介')
    elif kind == '结束页':
        examples.update(title='感谢观看', text='结束页补充信息')
    examples_by_slot = {}
    for slot in slots:
        role = slot['role']
        text = examples[slot['kind_hint']]
        if kind == '目录页' and slot['kind_hint'] == 'text':
            count = next((number for token, number in zip('二三四五六', range(2, 7)) if token in role), 4)
            name = '' if re.search(r'序号|编号', role) else ' 章节名称'
            text = '／'.join(f'{index:02d}{name}' for index in range(1, count+1))
        if slot['kind_hint'] == 'chart' and re.search(r'百分比|堆叠', role):
            text = '类别 A 60%／40%，类别 B 45%／55%'
        examples_by_slot[slot['slot_id']] = text
    return examples_by_slot


def image_ratios(slots, number, canvas_ratio, has_cover):
    if not number:
        return []
    pictures, groups = [], []
    grouped = r'双图|三图|四图|两图|图组|双样本|两个|叠组|[二三四五六两\d]+[张图个幅]'
    for slot in slots:
        role, position = slot['role'], slot['position']
        if slot['kind_hint'] == 'image' and not re.search(grouped+'|与', role) and not re.search(grouped, position):
            pictures.append(slot)
        elif slot['kind_hint'] in ('image', 'mixed') or '配图' in slot['field_hints']:
            groups.append(slot)
    if len(pictures) > number or (len(pictures) == number and groups):
        groups = pictures + groups
        pictures = []
    resolved = [{'count': 1, 'slot_ids': [slot['slot_id']], 'aspect_width_height': round(
            (box[2]-box[0])*canvas_ratio/(box[3]-box[1]), 2),
            'basis': '由版式区域按目标画幅估算，成图时复核裁切' if has_cover else
                     '由版式区域按暂定 16:9 画幅估算'}
                for slot in pictures for box in [slot['bbox_ltrb']]]
    remaining = number-len(pictures)
    if remaining:
        resolved.append({'count': remaining, 'slot_ids': [slot['slot_id'] for slot in groups],
                         'aspect_width_height': None, 'recommended_ratios': ['4:3', '1:1'],
                         'basis': ('成组或混合区域需按各图框复核，所列比例为初始素材建议' if groups else
                                   '现有规范未标明配图槽位，需在设计图中核定，所列比例为初始素材建议')})
    return resolved


def structural_difference(spec, all_specs):
    peers = [other for other in all_specs if other['layout_id'] != spec['layout_id']]
    if not peers:
        return f'当前选型的区域安排为 {spec["composition"]}'
    other = max(peers, key=lambda item: structure_similarity(spec, item))
    return (f'本页采用 {spec["composition"]} 对照「{other["name"]}」的区域安排，'
            f'{other["composition"]}')


def layout_page(library, page_type, spec, annotation, context, peers, *, examples=True):
    entry = library.entries[spec['layout_id']]
    slots = slots_for(spec, page_type)
    title_width = next((slot['bbox_ltrb'][2]-slot['bbox_ltrb'][0] for slot in slots
                        if slot['kind_hint'] == 'title' or '标题' in slot['field_hints']), .5)
    max_chars = spec['text_capacity']['suggested_max_chars']
    title = min(max_chars, max(6, min(22, round(title_width*30))))
    style = context['style']
    style_input = bool(style and context['cover'])
    guidance = annotation.get('style_adaptation')
    if style_input and not guidance:
        guidance = ('将全局规范的标题、正文、强调和图片区规则映射到本页各槽位。图文裁切遵循封面的画面语言，'
                    '保持原结构的比例、留白和阅读顺序。风格适配待结合封面逐页复核。')
    if not style_input:
        guidance = '待封面与全局风格规范齐备后，依据本页文字、图片与辅助图形槽位逐项适配。'
    numbers = image_ratios(slots, spec['image_count'], context['canvas_ratio'], bool(context['cover']))
    reason = annotation.get('selection_reason') or (f'已复核为{page_type}可用结构，'
              f'适用于{spec["use_cases"][0].rstrip("。.")}。{spec["strengths"][0]} 保留独立内容槽位。')
    return {
        'page_type': page_type, 'status': 'selected', 'layout_id': spec['layout_id'], 'layout_name': spec['name'],
        'selection_reason': reason, 'spec_path': workspace_path(library.path(entry['spec'])),
        'reference_image_path': workspace_path(library.path(
            spec['source'].get('canonical_reference_image') or entry['reference_image'])),
        'layout_review': {'reviewer': spec['review']['reviewer'], 'evidence_count': len(spec['review']['evidence'])},
        'structure_difference': annotation.get('structure_difference') or structural_difference(spec, peers),
        'structure': {field: spec[field] for field in ('composition', 'grid', 'alignment', 'visual_focus', 'whitespace', 'reading_order')},
        'density': spec.get('density', entry.get('density')),
        'style_adaptation': {'status': 'reviewer_annotated' if annotation.get('style_adaptation') else
                             'pending_style_review' if style_input else 'awaiting_style_inputs',
                             'style_source': style['path'] if style else None, 'guidance': guidance},
        'example_content': example_for(page_type, slots) if examples else {}, 'replaceable_elements': slots,
        'text_capacity': {'title_suggested_max_chars': title, 'body_suggested_max_chars': max_chars-title,
                          'page_suggested_max_chars': max_chars, 'basis': '标题估算，正文含标签且共享全页字数预算',
                          'guidance': spec['text_capacity']['guidance']},
        'image_count': spec['image_count'], 'image_ratios': numbers,
        'image_generation_requirements': [
            '应用已确认封面与全局视觉规范中的色彩、字体气质、材质和插画语言。',
            '保持本页槽位比例、网格和阅读路径，使用可替换的通用短文字及独立图框。',
            '将背景、内容图片和信息区域按可独立还原的边界构图。',
            *spec['constraints'],
        ],
        'editable_ppt_notes': [
            '按区域边界重建文字与形状，背景装饰可作为独立素材，逐区复核换行、裁切与前后遮挡。',
            *dict.fromkeys(slot['editable'] for slot in slots),
        ],
    }


def cover_page(cover):
    asset = ({'slot_id': 'S01', 'role': '已确认封面图', 'kind_hint': 'image', 'bbox_ltrb': [0, 0, 1, 1],
              'position': '整页原尺寸复用。', 'editable': '原图占位，按实际封面拆出可编辑内容。',
              'field_hints': []} if cover else None)
    return {
        'page_type': '封面页', 'status': 'reuse_confirmed_cover' if cover else 'awaiting_confirmed_cover',
        'layout_id': None, 'layout_name': '已确认的原创封面' if cover else '原创封面待补',
        'selection_reason': '封面使用确认素材，直接作为整套模板的视觉依据。',
        'spec_path': None, 'reference_image_path': cover['path'] if cover else None,
        'structure_difference': '封面区域以已确认原创画面为依据。',
        'style_adaptation': {'status': 'style_source' if cover else 'awaiting_style_inputs', 'guidance': '沿用原始封面。'},
        'example_content': {asset['slot_id']: cover['path']} if asset else {},
        'replaceable_elements': [asset] if asset else [], 'text_capacity': None,
        'image_count': 1 if asset else None,
        'image_ratios': [{'count': 1, 'slot_ids': [asset['slot_id']],
                          'aspect_width_height': round(cover['width_px']/cover['height_px'], 3),
                          'basis': '已确认封面原图尺寸'}] if asset else [],
        'image_generation_requirements': ['直接沿用已确认封面图。'],
        'editable_ppt_notes': ['在后续还原时按封面可见元素分别重建文字、图片及可编辑图形。'],
    }


def gap_page(kind, requested, selected, matches):
    message = (f'当前索引没有登记为{kind}的主或辅助版式。' if matches == 0 else
               f'目标 {requested} 种，审核后只选出 {selected} 种可用且结构不同的版式。')
    return {'page_type': kind, 'status': 'library_gap', 'layout_id': None,
            'layout_name': None, 'selection_reason': message, 'spec_path': None, 'reference_image_path': None,
            'structure_difference': None, 'style_adaptation': {'status': 'awaiting_layout'}, 'example_content': {},
            'replaceable_elements': [], 'text_capacity': None, 'image_count': None, 'image_ratios': [],
            'image_generation_requirements': [], 'editable_ppt_notes': []}


def build_plan(library, quotas, context, manual, preferences):
    selected, match_counts, rejected = auto_select(library, quotas, preferences, manual)
    pages = []
    coverage = []
    specs = [spec for items in selected.values() for spec, _ in items]
    for kind, requested in quotas.items():
        if kind == '封面页':
            group = [cover_page(context['cover'])]
        else:
            choices = selected[kind]
            peers = [spec for spec, _ in choices] if len(choices) > 1 else specs
            group = [layout_page(library, kind, spec, annotation, context, peers) for spec, annotation in choices]
            group.extend(gap_page(kind, requested, len(choices), match_counts[kind])
                         for _ in range(requested-len(group)))
        results = Counter(page['status'] for page in group)
        coverage.append({'page_type': kind, 'target': requested, 'library_selected': results['selected'],
                         'cover_reused': results['reuse_confirmed_cover'], 'awaiting_cover': results['awaiting_confirmed_cover'],
                         'library_gap': results['library_gap'], 'index_matches': match_counts.get(kind)})
        pages.extend(group)
    for number, page in enumerate(pages, 1):
        page['page_id'] = f'PAGE-{number:03}'
    limits = []
    if not context['cover']:
        cover_status = '封面槽位待补，' if '封面页' in quotas else ''
        limits.append(f'缺少本次已确认的原创封面，{cover_status}图片比例暂按 16:9 估算。')
    if not context['style']:
        limits.append('缺少本次全局视觉风格规范，当前方案仅完成结构规划。')
    if any(page['style_adaptation']['status'] == 'pending_style_review' for page in pages):
        limits.append('已关联风格输入，部分页面的逐页视觉适配仍待审核。')
    return {'format': 'ppt-template-plan/v1', 'inputs': {**context, 'index': workspace_path(library.index)},
            'page_count': len(pages), 'coverage': coverage,
            'library_gaps': [{'page_type': row['page_type'], 'missing': row['library_gap'],
                              'index_matches': row['index_matches']} for row in coverage if row['library_gap']],
            'duplicates': {'repeated_selected_ids': len(specs)-len({spec['layout_id'] for spec in specs}),
                           'high_similarity_selected_pairs': sum(structure_similarity(a, b) >= .90
                             for i, a in enumerate(specs) for b in specs[i+1:]),
                           'rejected_candidate_pairs': [{'candidate': a, 'matched': b} for a, b in rejected],
                           'threshold': .90, 'method': '版式编号、槽位类型及相对位置比较。'},
            'selection_checks': {'index_entries': len(library.entries),
                                 'spec_files_inspected': len(library.cache)+len(library.invalid),
                                 'source_images_opened_by_script': 0, 'ineligible_specs': library.invalid},
            'limitations': limits, 'pages': pages}


STATUS_LABELS = {'selected': '已选结构', 'reuse_confirmed_cover': '复用已确认封面',
                 'awaiting_confirmed_cover': '待确认封面', 'library_gap': '版式库缺口'}


def table_cell(value):
    return str(value).replace('|', r'\|').replace('\r', '').replace('\n', ' ')


def add_table(lines, columns, rows):
    lines.extend(['', '| ' + ' | '.join(columns) + ' |', '| ' + ' | '.join(['---']*len(columns)) + ' |'])
    lines.extend('| ' + ' | '.join(table_cell(cell) for cell in row) + ' |' for row in rows)
    lines.append('')


def markdown(plan):
    checks = plan['selection_checks']
    totals = Counter(page['status'] for page in plan['pages'])
    inputs = plan['inputs']
    duplicate = plan['duplicates']
    lines = ['# PPT 模板版式规划', '',
             f'目标 {plan["page_count"]} 种。已选库内版式 {totals["selected"]} 种，'
             f'复用封面 {totals["reuse_confirmed_cover"]} 张，待补封面 {totals["awaiting_confirmed_cover"]} 张，'
             f'版式库缺口 {totals["library_gap"]} 种。', '',
             f'从 {checks["index_entries"]} 个索引条目中筛选，共打开 {checks["spec_files_inspected"]} 份候选规范。'
             f'选中版式中编号重复 {duplicate["repeated_selected_ids"]} 个，高相似组合 '
             f'{duplicate["high_similarity_selected_pairs"]} 对。', '', '## 输入与限制']
    add_table(lines, ['输入', '来源'], [
        ('版式索引', inputs['index']), ('已确认封面', (inputs['cover'] or {}).get('path', '待提供')),
        ('全局风格规范', (inputs['style'] or {}).get('path', '待提供')),
    ])
    lines.extend('- ' + issue for issue in plan['limitations'])
    lines.extend(['', '## 页型覆盖'])
    add_table(lines, ['页型', '目标', '已选', '复用封面', '待补封面', '库缺口'],
              [(row['page_type'], row['target'], row['library_selected'], row['cover_reused'],
                row['awaiting_cover'], row['library_gap']) for row in plan['coverage']])
    lines.extend(['## 知识库缺口', ''])
    for row in plan['library_gaps']:
        lines.append(f'- {row["page_type"]}缺 {row["missing"]} 种，索引中有 {row["index_matches"]} 条主或辅助匹配。')
    if not plan['library_gaps']:
        lines.append('本次配额已覆盖。')
    lines.extend(['', '## 页面清单'])
    add_table(lines, ['计划编号', '页型', '状态', '版式'],
              [(page['page_id'], page['page_type'], STATUS_LABELS[page['status']], page['layout_name'] or '待补')
               for page in plan['pages']])
    lines.extend(['## 逐页规格', ''])
    for page in plan['pages']:
        lines.extend([f'### {page["page_id"]} · {page["page_type"]} · {page["layout_name"] or "待补"}', '',
                      page['selection_reason'], ''])
        if page['layout_id']:
            lines.extend([f'- 版式编号 `{page["layout_id"]}`', f'- 版式规范 `{page["spec_path"]}`',
                          f'- 原始参考图 `{page["reference_image_path"]}`',
                          f'- 结构差异。{page["structure_difference"]}',
                          f'- 风格适配。{page["style_adaptation"]["guidance"]}'])
            structure = page['structure']
            lines.append(f'- 对齐与留白。{structure["alignment"]}{structure["whitespace"]}')
            lines.append(f'- 阅读顺序。{" → ".join(structure["reading_order"])}。')
            text = page['text_capacity']
            lines.append(f'- 建议容量。标题约 {text["title_suggested_max_chars"]} 字，正文及标签合计约 '
                         f'{text["body_suggested_max_chars"]} 字。{text["guidance"]}')
            lines.append(f'- 内容配图 {page["image_count"]} 张，信息密度为{page["density"]}。')
            for group in page['image_ratios']:
                ratio = group['aspect_width_height']
                label = f'{ratio:g}:1' if ratio else ' 或 '.join(group['recommended_ratios'])
                lines.append(f'  - {group["count"]} 张，宽高比 {label}。{group["basis"]}。')
            add_table(lines, ['可替换区域', '左／上／右／下', '示例内容', '对应对象'],
                      [(slot['role'], '／'.join(f'{point:.0%}' for point in slot['bbox_ltrb']),
                        page['example_content'][slot['slot_id']], slot['editable'] +
                        (f'（{ "、".join(slot["field_hints"]) }）' if slot['field_hints'] else ''))
                       for slot in page['replaceable_elements']])
            lines.extend(['后续生图要求', '', *[f'- {item}' for item in page['image_generation_requirements']],
                          '', '可编辑 PPT 还原', '', *[f'- {item}' for item in page['editable_ppt_notes']], ''])
        elif page['reference_image_path']:
            lines.extend([f'复用文件 `{page["reference_image_path"]}`。',
                          '封面文字容量随已确认画面，在后续可编辑还原时按实际文字边界核定。', ''])
    return '\n'.join(lines).rstrip() + '\n'


def write_document(path, text):
    temporary = None
    try:
        with NamedTemporaryFile(mode='w', encoding='utf-8', newline='\n', prefix=f'.{path.stem}-',
                                suffix='.tmp', dir=path.parent, delete=False) as handle:
            temporary = Path(handle.name)
            handle.write(text)
        temporary.replace(path)
    finally:
        if temporary:
            temporary.unlink(missing_ok=True)


def write_plan(directory, library, plan):
    destination = directory.resolve()
    if not destination.is_relative_to(WORK) or destination.is_relative_to(library.root):
        raise ValueError('方案目录需位于 Work 工作目录内，并与版式知识库分开。')
    destination.mkdir(parents=True, exist_ok=True)
    structured = json.dumps(plan, ensure_ascii=False, indent=2, allow_nan=False) + '\n'
    if plan.get('mode') == 'content':
        from content_plan import markdown as content_markdown
        readable = content_markdown(plan)
    else:
        readable = markdown(plan)
    write_document(destination / 'template_plan.json', structured)
    write_document(destination / 'template_plan.md', readable)
    return destination


def arguments():
    parser = argparse.ArgumentParser(description='依据现有通用版式库规划可编辑 PPTX 模板的页面。')
    parser.add_argument('action', choices=('shortlist', 'plan'))
    parser.add_argument('--index', type=Path, default=DEFAULT_INDEX)
    parser.add_argument('--brief', type=Path, help='包含 target_count 或 page_types 的 JSON 需求文件')
    parser.add_argument('--count', type=int, help='总页型数量，默认 20')
    parser.add_argument('--cover', type=Path, help='本次已确认原创封面图')
    parser.add_argument('--style', type=Path, help='本次全局风格规范，JSON 或 UTF-8 文本')
    parser.add_argument('--selection', type=Path, help='可选的结构及风格审核记录 JSON')
    parser.add_argument('--output', type=Path, default=DEFAULT_OUTPUT, help='Work 内的输出目录')
    return parser.parse_args()


def main():
    args = arguments()
    brief = read_json(args.brief) if args.brief else {}
    if not isinstance(brief, dict):
        raise ValueError('模板需求文件需要 JSON 对象。')
    quotas = quotas_for(args.count if args.count is not None else brief.get('target_count'), brief.get('page_types'))
    cover, style, preferences = input_assets(args.cover, args.style)
    library = LayoutLibrary(args.index)
    if args.action == 'shortlist':
        return {'index_entries': len(library.entries), 'coverage': [
            {'page_type': kind, 'target': count, 'index_matches': len(library.matching(kind)),
             'candidates': library.shortlist(kind, count+2, preferences)}
            for kind, count in quotas.items() if kind != '封面页']}
    manual = read_choices(args.selection, cover, style)
    context = {'cover': cover, 'style': style, 'canvas_ratio': cover['width_px']/cover['height_px'] if cover else 16/9}
    plan = build_plan(library, quotas, context, manual, preferences)
    output = write_plan(args.output, library, plan)
    return {'output': str(output), 'target': plan['page_count'], 'coverage': plan['coverage'],
            'statuses': dict(Counter(page['status'] for page in plan['pages'])),
            'selection_checks': plan['selection_checks'], 'duplicates': plan['duplicates'],
            'limitations': plan['limitations']}


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
    try:
        print(json.dumps(main(), ensure_ascii=False, indent=2, allow_nan=False))
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
        print(f'版式规划失败。{exc}', file=sys.stderr)
        sys.exit(1)
