import argparse
from collections import Counter
from contextlib import contextmanager
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import sys
from tempfile import NamedTemporaryFile

import content_prompts as content
from checks import repeated_content, structure_text, style_disagreement, style_issues, text_signature
from examples import THEME, build_examples, check_examples
from sources import (DEFAULT_INDEX, WORK, Library, describe_image, file_digest, local_name, path_of, read_json, read_overrides,
                     sha_object, source_path, style_context)


DEFAULT_PLAN = WORK / 'PPT模板规划' / '验收' / 'template_plan.json'
FORMAT = 'ppt-prompt-index/v1'
CONTRACT_REVISION = '1.0'
PAGE_TYPES = {
    '封面页': ('cover', '整套模板的封面'), '目录页': ('toc', '快速定位各章节'),
    '章节页': ('section', '区分章节并建立阅读停顿'), '纯文字页': ('text', '以文字解释要点和结论'),
    '图文页': ('image_text', '用内容图辅助理解文字'), '多图展示页': ('gallery', '用组图展示样本和细节'),
    '多栏内容页': ('columns', '支持平行条目的快速扫读'), '对比分析页': ('comparison', '沿共同维度并排比较'),
    '数据图表页': ('chart', '可视化有单位的示例数值并呈现解读'), '流程图页': ('process', '用有向关系显示动作先后'),
    '总结页': ('summary', '归纳要点并给出下一步'), '结束页': ('closing', '结束并延续整套模板的视觉语言'),
}
EXTRA_TYPES = {'时间轴页': 'timeline', '案例展示页': 'case', '逻辑关系页': 'relationships', '问答页': 'qa'}
BASE_NEGATIVE = ('多页拼贴，把整页套进设备样机或实拍场景，投影或透视模拟，页外边框，水印与商标，乱码与重影，'
                 '图文越界，错误连线或伪造数据，未指定的额外文案，参考版式原有的配色、字形和插画内容。')


def sha_text(value):
    return sha256(value.encode('utf-8')).hexdigest()


def atomic_write(path, value):
    temp = None
    try:
        with NamedTemporaryFile(mode='w', encoding='utf-8', newline='\n', dir=path.parent,
                                prefix='.prompt-', suffix='.tmp', delete=False) as handle:
            temp = Path(handle.name)
            handle.write(value)
        temp.replace(path)
    finally:
        if temp:
            temp.unlink(missing_ok=True)


def issue_rows(items):
    return [{'severity': severity, 'code': code, 'detail': message} for severity, code, message in items]


def safe_namespace(pages, *, content_mode=False):
    if not isinstance(pages, list) or not pages:
        raise ValueError('规划文件没有页面。')
    if any(not isinstance(row, dict) or not isinstance(row.get('page_type'), str) or not row['page_type'].strip()
           or not isinstance(row.get('page_id'), str)
           or not re.fullmatch(r'P\d{2,}' if content_mode else r'PAGE-\d{3,}', row['page_id'])
           for row in pages):
        raise ValueError('规划页面需有合法编号和页型。')
    ids = [row['page_id'] for row in pages]
    if len(set(ids)) != len(ids):
        raise ValueError('规划文件页面编号重复。')
    counts = Counter(row['page_type'] for row in pages)
    distinct = Counter()
    namespace = []
    for i, row in enumerate(pages, 1):
        kind = row['page_type']
        slug = PAGE_TYPES.get(kind, (EXTRA_TYPES.get(kind, 'page'), None))[0]
        variant = distinct[kind]
        distinct[kind] += 1
        suffix = f'_{variant+1:02d}' if counts[kind] > 1 else ''
        namespace.append((row, i, variant, f'{i:03d}_{slug}{suffix}.md'))
    return namespace


def checked_slots(page, spec):
    slots = page.get('replaceable_elements')
    if not isinstance(slots, list) or not slots:
        raise ValueError('规划缺少标注可替换的版式区域。')
    used = set()
    result = []
    for slot in slots:
        sid, role, box = slot['slot_id'], slot['role'], slot['bbox_ltrb']
        if (not isinstance(sid, str) or not sid or sid in used or not isinstance(role, str) or not role.strip() or
                not isinstance(box, list) or len(box) != 4 or not all(type(n) in (float, int) and 0 <= n <= 1 for n in box)
                or not (box[0] < box[2] and box[1] < box[3])):
            raise ValueError('规划的槽位编号或区域坐标无效。')
        used.add(sid)
        result.append({**slot, 'role': structure_text(role), 'position': structure_text(slot.get('position', ''))})
    if type(page.get('image_count')) is not int or page['image_count'] != spec['image_count']:
        raise ValueError('规划与详细规范的配图数不一致。')
    return result


def structural_lines(page, spec):
    labels = {'composition': '构图', 'grid': '比例与网格', 'alignment': '对齐',
              'visual_focus': '视觉重心', 'whitespace': '留白'}
    requested = page.get('structure', {})
    source = [str(requested.get(key) or spec[key]) for key in labels]
    source += spec.get('constraints', [])
    translated = [structure_text(value) for value in source]
    changes = sum(a != b for a, b in zip(source, translated))
    return [f'- {label}。{sentence}' for label, sentence in zip(labels.values(), translated)], translated[len(labels):], changes


def review_adaptation(page, context):
    adaptation = page.get('style_adaptation', {})
    if adaptation.get('status') != 'reviewer_annotated' or not adaptation.get('guidance'):
        return None, []
    if not context['style_input_path'] or adaptation.get('style_source') != context['style_input_path']:
        return None, [('warning', 'unmatched_style_adaptation', '规划中的逐页风格说明对应另一份风格来源，已跳过。')]
    guidance = adaptation['guidance']
    outside = style_disagreement(context['style'], guidance)
    if outside:
        return None, [('warning', 'local_style_drift', f'逐页说明引入全局规范未支持的风格 {"、".join(outside)}，已跳过。')]
    conflict = style_issues(context['style']+'\n'+guidance, context['negative'], True)
    if any(item[0] == 'error' for item in conflict):
        return None, [('warning', 'local_style_conflict', '逐页风格说明与固定要求冲突，已使用全局规范。')]
    return guidance, conflict


def chart_text(chart):
    labels = '／'.join(chart['categories'])
    series = '；'.join(row['name']+' '+ '／'.join(f'{n:g}' for n in row['values']) for row in chart['series'])
    return f'{chart["type"]}，类别 {labels}，单位 {chart["unit"]}。系列 {series}。按给定数字绘制。'


def format_prompt(page, slots, spec, context, references, examples, structure, constraints, adaptation):
    name = page['page_type']
    reading = page.get('structure', {}).get('reading_order') or spec['reading_order']
    lines = [f'# {name} · {structure_text(spec["name"])}', '',
             '绘制一张完整的 PPT 模板设计稿，示例主题为「'+THEME+'」。所有正文均按下列示例和槽位排入。',
             '', '## 全局视觉风格', '', context['style'], '', '## 参考图与优先级', '']
    if context['cover']:
        lines.append('- 第一张图片为已确认的原创封面。用它确定色彩、字体气质、材质和图形语言。按本页功能重新组织版面。')
    else:
        lines.append('- 以本提示词中的全局视觉风格为画面依据。页面构图使用下方的具体版式。')
    if any(image['use'] for image in references if image['role'] == 'layout_structure'):
        lines.append('- 版式附件只用于识别空间比例、对齐和层级。使用全局风格重新设计图形和内容。')
    lines.append('- 保持本页的信息组织和槽位比例，装饰细节服从全局风格，可适当微调留白与裁切。')
    lines.extend(['', '## 页面功能与版式', '', PAGE_TYPES.get(name, ('', f'完成{name}的信息组织'))[1]+'。',
                  '', *structure, '- 阅读顺序。'+' → '.join(structure_text(part) for part in reading)+'。', ''])
    lines.extend(['## 区域和示例内容', '', '坐标均为相对画布的左／上／右／下百分比。区域名称及槽位编号仅供定位。', ''])
    for slot in slots:
        box = ' / '.join(f'{v:.0%}' for v in slot['bbox_ltrb'])
        example = examples[slot['slot_id']]
        items = [f'- **{slot["role"]}**（{box}）。{slot["position"]}']
        if example['lines']:
            if re.search(r'要点', slot['role']) and len(example['lines']) == 6:
                parts = [f'「{label}」配「{body}」' for label, body in zip(example['lines'][::2], example['lines'][1::2])]
                items.append('  - 三组画面文字。'+'；'.join(parts)+'。')
            else:
                items.append('  - 画面文字。'+'、'.join(f'「{word}」' for word in example['lines'])+'。')
        if example['images']:
            items.append('  - 内容配图。'+'；'.join(example['images'])+'。依全局规范处理画面，清晰保留主体。')
        if example.get('chart'):
            items.append('  - 示例图表。'+chart_text(example['chart']))
        lines.extend(items)
    capacity = page.get('text_capacity') or {}
    sizes = []
    for group in page.get('image_ratios', []):
        ratio = group.get('aspect_width_height')
        if ratio:
            sizes.append(f'{group["count"]} 张约 {ratio:g}:1')
        elif group.get('recommended_ratios'):
            sizes.append(f'{group["count"]} 张可从 {"、".join(group["recommended_ratios"])} 裁切')
    lines.extend(['', f'全页配图 {page["image_count"]} 张。'+('建议裁切宽高比。'+'；'.join(sizes)+'。' if sizes else '')])
    if capacity.get('guidance'):
        lines.append(f'文字容量。{structure_text(capacity["guidance"])}')
    lines.extend(['', '## 插画、图形和制作要求', '',
                  '- 背景、文字、内容图、图表与装饰保持清晰边界。主视觉、次要装饰和空白区保留不同视觉权重。',
                  '- 图标、图形容器和线条服从全局规范，信息图严格按上述关系与示例值。',
                  *([f'- {adaptation}'] if adaptation else []), *[f'- {note}' for note in constraints if note],
                  '', '## 全局负面提示词', '', context['negative'], '', '同时排除 '+BASE_NEGATIVE,
                  '', '## 交付画面', '',
                  '输出 1 张正视的 16:9 横版高清单页图，目标像素 1920 × 1080 或更高的等比尺寸。'
                  '画布四边完整，中文清晰，文字与配图按槽位输出。'])
    return '\n'.join(lines) + '\n'


def file_signature(path):
    stat = path.stat()
    return {'path': local_name(path), 'size': stat.st_size, 'mtime_ns': stat.st_mtime_ns}


def note_text(page, message):
    return f'# {page["page_id"]} · {page["page_type"]}\n\n{message}\n'


def attachment_list(context, raw_image=None, chosen=None):
    references = []
    if context['cover']:
        references.append({'role': 'cover_style', 'path': context['cover']['path'],
                           'purpose': '已确认封面。用于色彩、字形、材质和图形语言。', 'use': True})
    if raw_image:
        references.append({'role': 'layout_provenance', 'path': local_name(raw_image),
                           'purpose': '版式结构原始来源，默认由文字规范传达。', 'use': False})
    if chosen:
        references.append({'role': 'layout_structure', 'path': local_name(chosen),
                           'purpose': '仅作构图、空间比例和阅读层级参考。', 'use': True})
    return references


def build_page(page, row, context, library, ordinal, variation, override, layout_attachment):
    status = page['status']
    message = ''
    initial_issues = list(context['issues'])
    row['references'] = attachment_list(context)
    if page['page_type'] == '封面页':
        row['status'] = 'reuse_cover' if context['cover'] else 'awaiting_cover'
        row['generation_status'] = 'not_applicable'
        cover = context['cover']
        if cover:
            message = f'直接复用已确认封面 `{cover["path"]}`（{cover["width"]} × {cover["height"]}）。本页不提交生图。'
        else:
            message = '等待本次已确认的原创封面。确认后直接复用原图。'
        row['issues'] = issue_rows(initial_issues)
        return note_text(page, message)
    if status != 'selected':
        row['status'] = 'layout_gap' if status == 'library_gap' else 'pending_plan'
        row['issues'] = []
        return note_text(page, f'没有可用的规划版式。{page.get("selection_reason", "")}'.strip())

    spec_path, spec, raw = library.lookup(page)
    row['spec'] = file_signature(spec_path)
    row['spec_content_hash'] = sha_object(spec)
    chosen = raw if layout_attachment is True else layout_attachment
    if chosen:
        row['layout_attachment'] = describe_image(chosen)
        row['layout_attachment_stat'] = file_signature(chosen)
    row['references'] = attachment_list(context, raw, chosen)
    slots = checked_slots(page, spec)
    examples = build_examples(page, slots, ordinal, variation, override)
    row['examples'] = examples
    row['replaceable_elements'] = slots
    row['text_signature'] = text_signature(examples)
    needed = ['全局视觉风格', '全局负面词'] if context['mode'] == 'preview' else context['missing_inputs']
    missing = [label for label in needed if label in context['missing_inputs']]
    structure, constraints, changes = structural_lines(page, spec)
    adaptation, adaptation_warnings = review_adaptation(page, context)
    if changes:
        initial_issues.append(('info', 'layout_style_removed', f'已将 {changes} 条版式规范中的具体风格改为全局规范。'))
    initial_issues.extend(adaptation_warnings)
    initial_issues.extend(style_issues(context['style'], context['negative'], any(v['lines'] for v in examples.values()),
                                       page['image_count'], any(v.get('chart') for v in examples.values())))
    initial_issues.extend(check_examples(examples, page['image_count'], (page.get('text_capacity') or {}).get('page_suggested_max_chars')))
    row['issues'] = issue_rows(dict.fromkeys(initial_issues))
    if missing:
        row['status'] = 'awaiting_inputs'
        return note_text(page, '等待输入。'+'、'.join(missing)+'。')
    if any(item[0] == 'error' for item in initial_issues):
        row['status'] = 'blocked_conflict'
        return note_text(page, '暂缓提交生图。请先处理以下冲突。\n\n' + '\n'.join(f'- {item[2]}' for item in initial_issues if item[0] == 'error'))
    row['status'] = 'preview' if context['mode'] == 'preview' else 'ready'
    row['generation_status'] = 'not_generated'
    row['sendable'] = row['status'] == 'ready'
    return format_prompt(page, slots, spec, context, row['references'], examples, structure, constraints, adaptation)


def parse_arguments():
    parser = argparse.ArgumentParser(description='从已选 PPT 版式和确认风格组装独立的逐页提示词。')
    parser.add_argument('--plan', type=Path)
    parser.add_argument('--content', action='store_true', help='从 --project 的已确认内容 checkpoint 组装')
    parser.add_argument('--project', type=Path, help='当前模板项目，默认为规划文件所在目录')
    parser.add_argument('--index', type=Path, help='布局索引，默认读取规划文件的索引路径')
    parser.add_argument('--cover', type=Path, help='已确认原创封面，默认读取规划的封面路径')
    parser.add_argument('--style', type=Path, help='全局风格的 Markdown 或 JSON，默认读取规划路径')
    parser.add_argument('--negative', type=Path, help='负面词文本，或带 negative_prompt 的 JSON')
    parser.add_argument('--examples', type=Path, help='按页面和槽位覆盖默认样例的 JSON')
    parser.add_argument('--page', action='append', default=[], help='只重新组装指定页号，可重复')
    parser.add_argument('--use-layout-image', action='append', default=[], help='将某页的原版式图片用作结构附件')
    parser.add_argument('--layout-reference', action='append', default=[], help='PAGE-编号=结构示意图路径，可重复')
    parser.add_argument('--no-layout-image', action='append', default=[], help='清除指定页的结构附件')
    parser.add_argument('--preview', action='store_true', help='结构验收，可缺少封面。产物标记为测试样例')
    return parser.parse_args()


def attachments_from_args(args, ids):
    attachments = {identifier: True for identifier in args.use_layout_image}
    for argument in args.layout_reference:
        identifier, separator, value = argument.partition('=')
        if not separator or not value.strip() or identifier in attachments:
            raise ValueError('每页最多指定一种版式结构附件，格式 PAGE-编号=图片路径。')
        attachments[identifier] = source_path(value)
    for identifier in args.no_layout_image:
        if identifier in attachments:
            raise ValueError(f'{identifier} 的附件添加和清除要求冲突。')
        attachments[identifier] = False
    unknown = set(attachments) - ids
    if unknown:
        raise ValueError(f'结构附件引用未知页面 {", ".join(sorted(unknown))}')
    return attachments


def previous_index(path):
    if not path.is_file():
        return {'pages': [], 'orphaned_prompt_files': []}
    data = read_json(path)
    if (not isinstance(data, dict) or data.get('format') != FORMAT or not isinstance(data.get('pages'), list)):
        raise ValueError(f'已有文件不是本组装器的索引，已保留 {path}')
    return data


def changed_signature(previous):
    try:
        return bool(previous) and file_signature(source_path(previous['path'])) != previous
    except (OSError, ValueError):
        return True


def refresh_generation(row, prior):
    if row['status'] == 'ready' and prior.get('status') == 'ready' and prior.get('build_hash') == row['build_hash']:
        row['generation_status'] = prior.get('generation_status', 'not_generated')


def same_file_text(path, text):
    return path.is_file() and path.read_bytes() == text.encode('utf-8')


@contextmanager
def lock_prompts(prompts):
    lock_path = prompts / '.prompt-build.lock'
    if lock_path.is_symlink():
        raise ValueError('提示词组装锁需要本项目内的文件。')
    with lock_path.open('a+b') as handle:
        if handle.seek(0, os.SEEK_END) == 0:
            handle.write(b'\0')
            handle.flush()
        handle.seek(0)
        try:
            if os.name == 'nt':
                import msvcrt

                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            raise ValueError('该模板项目正在组装提示词，请在当前运行结束后重试。') from error
        yield


def resume_inputs(args, plan, previous):
    old_style = previous.get('style_input_path')
    old_negative = previous.get('negative_input_path')
    inputs = plan.get('inputs', {})
    if not args.style and not args.cover and previous.get('mode') == 'preview':
        args.preview = True
    if not args.negative and not args.style and old_negative and old_negative != old_style:
        args.negative = Path(old_negative)
    args.cover = args.cover or path_of(inputs.get('cover')) or path_of(previous.get('cover'))
    args.style = args.style or path_of(inputs.get('style')) or old_style
    args.examples = args.examples or previous.get('examples_input_path')


def build_index(args):
    if getattr(args, 'content', False):
        return build_content_index(args)
    plan_path = source_path(args.plan or DEFAULT_PLAN)
    plan = read_json(plan_path)
    if plan.get('mode') == 'content':
        raise ValueError('内容生产必须使用 --content --project，从当前 checkpoint 读取')
    if plan.get('format') != 'ppt-template-plan/v1':
        raise ValueError('规划文件需要 ppt-template-plan/v1 格式。')
    namespace = safe_namespace(plan.get('pages'))
    ids = {item[0]['page_id'] for item in namespace}
    if plan.get('page_count') != len(namespace):
        raise ValueError('计划的 page_count 与页面数不一致。')
    requested = set(args.page)
    if requested - ids:
        raise ValueError(f'未知页面 {", ".join(sorted(requested-ids))}')
    target_ids = requested or ids
    attachments = attachments_from_args(args, ids)
    if set(attachments) - target_ids:
        raise ValueError('结构附件只能指定给本次组装的页面。')
    if any(row['page_id'] in attachments and (row['status'] != 'selected' or row['page_type'] == '封面页')
           for row, _, _, _ in namespace):
        raise ValueError('版式结构附件仅适用于已选版式的非封面页。')
    library = Library(source_path(args.index or plan.get('inputs', {}).get('index') or DEFAULT_INDEX))
    project = (args.project or plan_path.parent).resolve()
    prompts = prompt_directory(project, library)
    with lock_prompts(prompts):
        return assemble(args, plan_path, plan, library, prompts, namespace, target_ids, attachments)


def prompt_directory(project, library):
    prompts = (project / 'prompts').resolve()
    if (not project.is_relative_to(WORK) or not prompts.is_relative_to(project) or
            prompts.is_relative_to(library.index.parent) or prompts.is_relative_to(WORK / 'skills')):
        raise ValueError('提示词输出必须位于 Work 模板项目内的独立 prompts 目录。')
    prompts.mkdir(parents=True, exist_ok=True)
    return prompts


def publish_index(index_path, result, pending):
    encoded = json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False) + '\n'
    if index_path.is_symlink():
        raise ValueError(f'不覆盖指向其他文件的索引路径 {index_path}')
    for target, text in pending:
        atomic_write(target, text)
    if not same_file_text(index_path, encoded):
        atomic_write(index_path, encoded)


def assemble(args, plan_path, plan, library, prompts, namespace, target_ids, attachments):
    index_path = prompts / 'prompt_index.json'
    previous = previous_index(index_path)
    resuming = bool(args.page) and previous.get('plan_path') == local_name(plan_path)
    if resuming:
        resume_inputs(args, plan, previous)
    context = style_context(args, plan)
    overrides = read_overrides(args.examples, plan['pages'])
    known = {entry['page_id']: entry for entry in previous['pages']}
    owned = {entry.get('prompt_path') for entry in known.values()} | set(previous.get('orphaned_prompt_files', []))
    revision = sha_object({'builder': CONTRACT_REVISION, 'context': context})
    rows, pending, updated, unchanged = [], [], 0, 0
    for page, ordinal, variant, filename in namespace:
        page_id = page['page_id']
        target = prompts / filename
        prompt_path = local_name(target)
        override = overrides.get(page_id, {})
        input_hash = sha_object({'global': revision, 'page': page, 'override': override, 'path': prompt_path})
        prior = known.get(page_id, {})
        row = {'page_id': page_id, 'page_type': page['page_type'], 'layout_id': page.get('layout_id'),
               'prompt_path': prompt_path, 'style_version': context['style_version'], 'status': 'not_built',
               'generation_status': 'not_applicable', 'sendable': False, 'references': [], 'issues': [],
               'input_hash': input_hash}
        if page_id not in target_ids:
            if prior:
                row = prior.copy()
                if (prior.get('input_hash') != input_hash or changed_signature(prior.get('spec')) or
                        changed_signature(prior.get('layout_attachment_stat')) or
                        not target.is_file() or target.is_symlink() or
                        sha256(target.read_bytes()).hexdigest() != prior.get('prompt_sha256')):
                    row.update(status='stale', sendable=False)
            rows.append(row)
            continue
        try:
            attachment = attachments.get(page_id)
            if resuming and page_id not in attachments and prior.get('layout_attachment'):
                attachment = source_path(prior['layout_attachment']['path'])
            text = build_page(page, row, context, library, ordinal, variant, override, attachment)
        except (OSError, KeyError, TypeError, ValueError) as error:
            row.update(status='blocked_layout', sendable=False, issues=issue_rows([('error', 'layout_input', str(error))]))
            text = note_text(page, f'暂缓提交生图。{error}')
        row['prompt_sha256'] = sha_text(text)
        row['build_hash'] = sha_object([input_hash, row['prompt_sha256'], row.get('spec_content_hash'), row.get('layout_attachment')])
        refresh_generation(row, prior)
        rows.append(row)
        if target.is_symlink():
            raise ValueError(f'不覆盖指向其他文件的提示词路径 {target}')
        if same_file_text(target, text):
            unchanged += 1
        elif target.exists() and prompt_path not in owned:
            raise ValueError(f'不覆盖未登记的提示词文件 {target}')
        else:
            pending.append((target, text))
            updated += 1

    current = {row['prompt_path'] for row in rows}
    duplicate_layouts = Counter(row.get('layout_id') for row in rows if row.get('layout_id')
                                and row['status'] in ('ready', 'preview'))
    diagnostics = {'repeated_page_content': repeated_content(rows),
                   'reused_layout_ids': sorted(k for k, v in duplicate_layouts.items() if v > 1),
                   'textual_checks': '规则检查固定画幅、文字、风格禁用词、配图数、文字量、数据结构和重复文案。'}
    result = {'format': FORMAT, 'mode': context['mode'], 'plan_path': local_name(plan_path),
              'style_version': context['style_version'], 'style_input_path': context['style_input_path'],
              'negative_input_path': context['negative_input_path'], 'cover': context['cover'],
              'examples_input_path': local_name(source_path(args.examples)) if args.examples else None,
              'example_theme': THEME, 'missing_inputs': context['missing_inputs'],
              'orphaned_prompt_files': sorted(path for path in owned-current if path),
              'diagnostics': diagnostics, 'pages': rows}
    publish_index(index_path, result, pending)
    return {'prompt_index': local_name(index_path), 'counts': dict(Counter(row['status'] for row in rows)),
            'updated_files': updated, 'unchanged_files': unchanged, 'missing_inputs': context['missing_inputs'],
            'diagnostics': diagnostics}


def build_content_index(args):
    if not args.project or any([args.plan, args.index, args.cover, args.style, args.negative, args.examples, args.preview]):
        raise ValueError('内容模式仅使用 --content --project 和可选的页号及结构附件，输入版本由 checkpoint 决定。')
    project = (WORK / args.project).resolve()
    if not project.is_relative_to(WORK) or project.is_relative_to(WORK / 'skills'):
        raise ValueError('内容项目必须位于 Work 项目目录。')
    data = content.load_checkpoint(project)
    library = Library(data['layout_index'])
    namespace = safe_namespace(data['plan']['pages'], content_mode=True)
    ids = {page['page_id'] for page, _, _, _ in namespace}
    requested = set(args.page) or ids
    if requested - ids:
        raise ValueError(f'未知页面 {", ".join(sorted(requested - ids))}')
    attachments = attachments_from_args(args, ids)
    if set(attachments) - requested:
        raise ValueError('结构附件只能指定给本次组装的页面。')
    if any(page['page_type'] == '封面页' and page['page_id'] in attachments for page, _, _, _ in namespace):
        raise ValueError('已确认封面直接复用，无需指定结构附件。')
    prompts = prompt_directory(project, library)
    with lock_prompts(prompts):
        return assemble_content(project, data, library, namespace, requested, attachments, prompts)


def content_page_inputs(project, page, slide, placements, adjustment, context, library, attachment):
    if page['status'] not in {'selected', 'adapted'}:
        raise ValueError('没有可发布的有效版式。')
    spec_path, spec, raw = library.lookup(page, require_reference=False)
    spec_sha = file_digest(spec_path)
    if spec_sha != page['source_spec_sha256']:
        raise ValueError('详细版式规范的哈希与当前版式计划不同。')
    assets = content.file_assets(project, placements)
    images = content.image_regions(page, slide, assets)
    data, visuals = content.data_regions(page, slide, assets)
    slots = checked_slots(page, {'image_count': len(images)})
    content.verify_regions(page, slots)
    chosen = source_path(raw) if attachment is True else attachment
    cover = page['page_type'] == '封面页'
    references = attachment_list(context, None if cover else raw)
    for image in images:
        mode = image['usage_mode']
        if mode == 'future_ai_image':
            continue
        attached = mode == 'allow_recreation' and not cover
        purpose = (f"{image['slot_id']} 的内容题材参考。{image['role']}。按全局风格再创作。"
                   if attached else f"{image['slot_id']} 原图后续等比放置。{image['role']}。")
        references.append({'role': 'approved_content', 'path': image['original_path'],
                           'sha256': image['asset_sha256'], 'asset_id': image['asset_id'],
                           'slot_id': image['slot_id'], 'usage_mode': mode,
                           'purpose': purpose, 'use': attached, 'required': image['required']})
    if chosen:
        references.append(attachment_list({'cover': None}, chosen=chosen)[0])
    files = {local_name(spec_path): spec_sha, **{a['path']: a['sha256'] for a in assets.values()}}
    layout_attachment = describe_image(chosen) if chosen else None
    if layout_attachment:
        files[layout_attachment['path']] = layout_attachment['sha256']
    return spec, {
        'content_ref': page['content_ref'], 'display_text_sha256': sha_text(slide['display_text']),
        'facts': slide['facts'], 'numbers': slide['numbers'], 'must_keep': slide['must_keep'], 'sources': slide['sources'],
        'references': references, 'spec': {'path': local_name(spec_path), 'sha256': spec_sha},
        'spec_content_hash': sha_object(spec), 'layout_attachment': layout_attachment,
        'replaceable_elements': slots, 'text_regions': content.text_regions(page, slide),
        'image_slots': images, 'asset_ids': list(assets), 'data_regions': data, 'other_visuals': visuals,
        'style_adjustments': adjustment, 'input_files': files}


def assemble_content(project, data, library, namespace, requested, attachments, prompts):
    index_path = prompts / 'prompt_index.json'
    previous = previous_index(index_path)
    if previous['pages'] and previous.get('production_mode') != 'content':
        raise ValueError('当前项目 prompts 目录存在其他模式的索引。')
    prior_rows = {row['page_id']: row for row in previous['pages']}
    owned = {row['prompt_path'] for row in previous['pages']} | set(previous['orphaned_prompt_files'])
    options = argparse.Namespace(cover=data['cover_path'], style=data['style_path'], negative=None, preview=False)
    context = style_context(options, {})
    if context['missing_inputs'] or context['issues']:
        raise ValueError(f'确认封面与风格校验失败 {context["missing_inputs"] or context["issues"]}')
    global_hash = sha_object([content.CONTENT_REVISION, context, data['requirements'], data['configuration_sha256']])
    placements = content.material_placements(data)
    rows, pending, reused = [], [], []
    hashes = data['input_files'].copy()
    for (page, order, _, filename), slide, adaptation in zip(namespace, data['content']['pages'],
                                                             data['adaptation']['pages'], strict=True):
        page_id = page['page_id']
        target = prompts / filename
        prompt_path = local_name(target)
        prior = prior_rows.get(page_id, {})
        row = {'page_id': page_id, 'order': order, 'page_type': page['page_type'], 'title': slide['title'],
               'layout_id': page['layout_id'], 'base_layout_id': adaptation['source_layout_id'],
               'layout_plan_version': data['plan']['version'], 'content_version': data['content']['version'],
               'page_content_version': slide['content_version'], 'style_version': context['style_version'],
               'cover_reference_path': context['cover']['path'], 'prompt_path': prompt_path,
               'status': 'not_built', 'generation_status': 'not_applicable', 'sendable': False, 'issues': []}
        rows.append(row)
        if target.is_symlink() or (target.exists() and prompt_path not in owned):
            raise ValueError(f'不覆盖链接或未登记的提示词文件 {target}')
        try:
            attachment = attachments.get(page_id)
            if page_id not in attachments and prior.get('layout_attachment'):
                attachment = source_path(prior['layout_attachment']['path'])
            spec, details = content_page_inputs(project, page, slide, placements[page_id], adaptation['adjustments'],
                                                context, library, attachment)
            row.update(details)
            hashes.update(details['input_files'])
            layout_inputs = {key: page[key] for key in ('layout_id', 'page_type', 'structure', 'text_capacity',
                                                        'layout_adjustments', 'image_count')}
            row['input_hash'] = sha_object([global_hash, layout_inputs, slide, details, prompt_path])
            if (prior.get('status') in {'ready', 'reuse_cover'} and row['input_hash'] == prior.get('input_hash')
                    and target.is_file() and file_digest(target) == prior.get('prompt_sha256')):
                row.update({key: prior[key] for key in ('status', 'generation_status', 'sendable', 'issues', 'prompt_sha256',
                                                      'build_hash', 'validation')})
                reused.append(page_id)
                continue
            if page_id not in requested:
                row['status'] = 'stale' if prior else 'not_built'
                continue
            issues = content.page_issues(page, slide, context, adaptation['adjustments'], row['data_regions'])
            row['issues'] = issue_rows(issues)
            blocked = any(issue[0] == 'error' for issue in issues)
            if page['page_type'] == '封面页':
                image = context['cover']
                body = note_text(page, f'复用确认封面 v{data["cover_record"]["revision"]}，原图 SHA-256 `{image["sha256"]}`。'
                                       f'文件 `{image["path"]}`，尺寸 {image["width"]} × {image["height"]}。')
                row['status'] = 'blocked_conflict' if blocked else 'reuse_cover'
            else:
                body = content.format_prompt(page, slide, row, spec, adaptation['adjustments'], context,
                                             data['requirements'], data['output'])
                row.update(status='blocked_conflict' if blocked else 'ready', sendable=not blocked,
                           generation_status='not_generated')
            row['validation'] = {'display_lines': len(slide['display_text'].splitlines()), 'facts': len(slide['facts']),
                                 'numbers': len(slide['numbers']), 'data_regions': len(row['data_regions']),
                                 'asset_refs': len(row['asset_ids']), 'applicable_to': 'cover_record' if page['page_type'] == '封面页' else 'prompt',
                                 'status': 'blocked' if blocked else 'passed'}
        except (OSError, KeyError, IndexError, TypeError, ValueError) as error:
            row.update(status='blocked_conflict', sendable=False, issues=issue_rows([('error', 'content_input', str(error))]))
            if page_id not in requested:
                continue
            body = note_text(page, f'暂缓提交生图。{error}')
        row['prompt_sha256'] = sha_text(body)
        row['build_hash'] = sha_object([row.get('input_hash'), row['prompt_sha256'], row['status']])
        refresh_generation(row, prior)
        if not same_file_text(target, body):
            pending.append((target, body))

    counts = dict(Counter(row['status'] for row in rows))
    blockers = {row['page_id']: {'status': row['status'], 'issues': row['issues']}
                for row in rows if row['status'] not in {'ready', 'reuse_cover'}}
    diagnostics = {'blockers': blockers, 'page_count': len(rows),
                   'content_checks': {key: sum(row.get('validation', {}).get(key, 0) for row in rows)
                                      for key in ('display_lines', 'facts', 'numbers', 'data_regions', 'asset_refs')}}
    result = {'format': FORMAT, 'mode': 'production', 'production_mode': 'content', 'test_fixture': data['test_fixture'],
              'builder_revision': content.CONTENT_REVISION,
              'project_path': local_name(project),
              'plan_path': local_name(data['plan_path']), 'style_version': context['style_version'],
              'style_input_path': context['style_input_path'], 'negative_input_path': context['negative_input_path'],
              'cover': context['cover'], 'cover_revision': data['cover_record']['revision'],
              'basis': data['basis'], 'input_files': hashes, 'configuration_sha256': data['configuration_sha256'],
              'generation_config_files': data['config_hashes'], 'output': data['output'],
              'missing_inputs': [], 'orphaned_prompt_files': sorted(owned - {row['prompt_path'] for row in rows}),
              'diagnostics': diagnostics, 'pages': rows}
    content.verify_publication_inputs(project, result)
    publish_index(index_path, result, pending)
    return {'path': index_path.relative_to(project).as_posix(), 'sha256': file_digest(index_path),
            'basis': data['basis'], 'counts': counts, 'updated_files': len(pending), 'reused_page_ids': reused,
            'diagnostics': diagnostics}


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
    try:
        print(json.dumps(build_index(parse_arguments()), ensure_ascii=False, indent=2, allow_nan=False))
    except (OSError, ValueError, KeyError, TypeError, ImportError, AttributeError) as error:
        print(f'组装失败。{error}', file=sys.stderr)
        sys.exit(1)
