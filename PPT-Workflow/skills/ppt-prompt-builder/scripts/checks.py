import re
from collections import defaultdict


SUBSTITUTE = [
    (re.compile(r'#[0-9a-fA-F]{3,8}\b|(?:青|深|浅|亮|暗|暖|冷|淡|米|灰)?[红蓝绿褐黄粉紫黑白橙]色|'
                r'蓝金配色|黑金配色|墨绿配色'), '全局规范对应色'),
    (re.compile(r'思源(?:黑体|宋体)|微软雅黑|苹方|宋体|黑体|Arial|Helvetica|衬线体', re.I), '全局规范字体'),
    (re.compile(r'水彩(?:风|插画)|赛璐璐|蒸汽波|像素风|赛博朋克|工笔画'), '全局规范图形风格'),
    (re.compile(r'纸张纹理|羊皮纸'), '全局规范材质'),
]
ART_TERMS = {
    '红色': r'红色|鲜红|朱红', '蓝色': r'蓝色|钴蓝|群青|靛蓝', '绿色': r'绿色|松绿|墨绿',
    '黄色': r'黄色|柠檬黄|金黄', '渐变': r'渐变|gradient', '水彩': r'水彩|watercolor',
    '像素风': r'像素风|pixel art', '三维': r'3D|三维|立体渲染',
    '衬线字体': r'(?<!无)衬线(?!的轮廓)|\bserif\b',
    '噪点': r'噪点|noise', '手写字体': r'手写(?:字|字体)|handwritten',
}
NEGATED = re.compile(r'不(?:用|采用|使用|出现|要|得|加|允许|带|超过|宜)|避免|禁止|拒绝|排除|无(?=[\u4e00-\u9fa5])|'
                     r'\b(?:no|avoid|without|exclude)\b', re.I)
OMIT_TEXT = re.compile(r'(?:无文字|不(?:要|使用|得出现|允许|输出)(?:任何)?(?:标题|正文|文字)|禁止(?:任何)?(?:文字|文字排版)|'
                       r'\b(?:no|without)\s+(?:any\s+)?(?:text|typography|letters)\b)(?!错|重影|溢出|水印)', re.I)
PAGE_CANVAS = re.compile(r'(?:整页|页面|PPT|输出|画幅|画布|尺寸|比例)(?:[^，。；\n]{0,8})(?:4\s*[:：]\s*3|9\s*[:：]\s*16)|'
                         r'(?:4\s*[:：]\s*3|9\s*[:：]\s*16)\s*(?:画幅|画布|整页|页面)|竖版(?:输出|画幅|画布)', re.I)


def structure_text(value):
    for pattern, replacement in SUBSTITUTE:
        value = pattern.sub(replacement, value)
    return value.strip()


def positive_text(value):
    return '。'.join(clause for clause in re.split(r'[，,；;。\n]', value) if not NEGATED.search(clause))


def style_disagreement(global_style, local):
    global_style, local = positive_text(global_style), positive_text(local)
    unmatched = {label for label, pattern in ART_TERMS.items() if re.search(pattern, local, re.I)
                 and not re.search(pattern, global_style, re.I)}
    hex_colors = lambda content: set(re.findall(r'#[0-9a-f]{6}\b', content.casefold()))
    return sorted(unmatched | (hex_colors(local) - hex_colors(global_style)))


def style_issues(style, negative, has_text, image_count=0, has_chart=False):
    issues = []
    text_scope = [clause for clause in re.split(r'[，,。；;\n]', style+'\n'+negative) if not re.search(
        r'无文字(?:背景|纹理|配图|插画|摄影)|(?:背景|配图|插画|照片|素材)(?:中|内)?(?:不|无)|background without text|text-free photo',
        clause, re.I)]
    if has_text and any(OMIT_TEXT.search(clause) for clause in text_scope):
        issues.append(('error', 'required_text_conflict', '风格或负面词要求去掉文字，与本页必须排入的示例标题或正文冲突。'))
    ban_images = re.compile(r'^(?:(?:全页|整页|页面|输出)?(?:无|不(?:要|使用|允许|出现)|禁止|禁用)\s*(?:任何)?\s*'
                            r'(?:配图|图片)|no images|without images)$', re.I)
    if image_count and any(ban_images.fullmatch(clause.strip()) for clause in re.split(r'[，,；;。\n]', style+'\n'+negative)):
        issues.append(('error', 'required_images_conflict', '风格或负面词禁止配图，与已选版式的配图槽位冲突。'))
    if has_chart and re.search(r'无图表|(?:不(?:要|使用|允许)|禁止|禁用)(?:任何)?图表|\bno charts\b', style+'\n'+negative, re.I):
        issues.append(('error', 'required_chart_conflict', '风格或负面词排除图表，与本页图表槽位冲突。'))
    canvas_clauses = [clause for clause in re.split(r'[，。；\n,;]', positive_text(style)) if not re.search(
        r'^(?:配图|图片|插画|照片)|裁切比例', clause.strip())]
    if PAGE_CANVAS.search('。'.join(canvas_clauses)):
        issues.append(('error', 'canvas_conflict', '风格文本指定了与本次 16:9 横版输出不同的画幅。'))
    for label, pattern in ART_TERMS.items():
        affirmative = re.search(pattern, positive_text(style), re.I)
        if affirmative and re.search(pattern, negative, re.I):
            banned = any(re.fullmatch(r'(?:不(?:使用|要|出现|采用)|禁止|禁用|no\s+|without\s+)?\s*(?:'+pattern+r')',
                                      clause.strip(), re.I) for clause in re.split(r'[，,。；;\n、]', negative))
            level, code = ('error', 'banned_style_term') if banned else ('warning', 'style_negative_overlap')
            issues.append((level, code, f'全局风格与负面词同时涉及「{label}」，请核对适用范围。'))
    return issues


def repeated_content(entries):
    groups = defaultdict(list)
    for entry in entries:
        if entry['status'] not in ('ready', 'preview') or not entry.get('text_signature'):
            continue
        for code, value in entry['text_signature'].items():
            for item in dict.fromkeys(value if isinstance(value, list) else [value]):
                groups[(code, item)].append(entry['page_id'])
    return [{'kind': code, 'text': value, 'page_ids': pages}
            for (code, value), pages in groups.items() if len(pages) > 1]


def text_signature(examples):
    lines = [re.sub(r'[^\w\u4e00-\u9fff]', '', line).casefold()
             for item in examples.values() for line in item['lines'] if line.strip()]
    batch = '|'.join(lines)
    signature = {}
    if len(batch) >= 16:
        signature['page_text'] = batch
    long_lines = [line for line in lines if len(line) >= 16]
    if long_lines:
        signature['long_line'] = long_lines
    return signature
