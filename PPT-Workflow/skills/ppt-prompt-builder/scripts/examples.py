import re


THEME = '一周学习计划'
CHAPTERS = ('明确目标', '拆分任务', '专注练习', '整理笔记', '回顾调整')
NOTES = (
    '把学习任务拆成今天能完成的小步骤', '先做最重要的一项再切换任务',
    '记录每次练习最容易出错的地方', '在完成后写下一句自己的理解',
    '合上笔记试着用自己的话复述', '在下一轮练习前回看上次的错题',
    '把同类问题归在一页方便查看', '给尚未弄懂的内容留下标记',
    '每次练习结束后记录一个进展', '只保留明天要继续做的一件事',
    '为新任务留出一段完整的时间', '遇到卡点先写下具体的问题',
    '用两道新题检验刚学到的方法', '对照目标检查一周的实际进度',
    '把最后几分钟留给整理和回顾', '用清单记下下一次练习的入口',
    '给反复卡住的内容增加一次练习', '将已经掌握的步骤讲给同伴听',
    '结束前划掉已完成的安排', '用短记录对比每次学习的投入',
    '调整下周任务的顺序和难度', '先读问题再回到笔记里找线索',
    '给每段学习安排一个明确截止点', '用例题验证当前的解题步骤',
    '筛掉已经掌握的内容再开始复习', '把回看和下一次练习排在一起',
    '保留可以继续尝试的操作记录', '先用简单例子理解再挑战新题',
    '缩短一次任务的范围以便完成', '在周末为重要问题做一次归纳',
)
TITLE_VARIANTS = {
    '目录页': ('学习路线',), '章节页': ('开始练习', '阶段回顾'), '纯文字页': ('明确任务', '检查进度', '复盘要点'),
    '图文页': ('专注练习', '规划时段', '拆小任务', '整理线索', '检验理解', '现场记录'),
    '多图展示页': ('练习现场', '资料与工具', '成果预览'), '多栏内容页': ('方法清单', '两种习惯', '练习提示'),
    '对比分析页': ('方法怎么选', '任务前后'), '数据图表页': ('时间分配', '练习进度'),
    '流程图页': ('完成一轮练习', '回顾流程'), '总结页': ('本周小结',), '结束页': ('感谢观看', '下次见'),
}
ART_SUBJECTS = (
    '摊开的笔记和整齐排列的任务卡', '书页边缘与正在标注的手', '窗边整洁的学习桌与计时器',
    '按用途分放的纸本和学习用具', '写完一半的练习记录和书签', '便于回顾的资料夹与无字便笺',
    '一份翻开的练习册与握笔的手', '靠在书桌一角的书本和索引签', '白板上的抽象步骤标记与学习用具',
)


def count_in(text, default):
    bag = '一二三四五六七八九十'
    pattern = re.search(r'([一二三四五六七八九十\d])(?:张|组|列|行|枚|项|步|段|节点|条|点|个)', text)
    if not pattern:
        return default
    number = pattern[1]
    return int(number) if number.isdigit() else bag.index(number) + 1


def char_count(text):
    return sum(ch.isalnum() for ch in text)


def chart_example(role):
    if re.search(r'百分比|堆叠', role):
        return {'type': '100% 堆叠柱图', 'categories': ['周一', '周二', '周三', '周四'],
                'series': [{'name': '预习', 'values': [40, 30, 25, 20]},
                           {'name': '练习', 'values': [35, 45, 50, 55]},
                           {'name': '复盘', 'values': [25, 25, 25, 25]}], 'unit': '%', 'source': '虚构示例数据'}
    return {'type': '依版式规范限定图表形态', 'categories': ['第一轮', '第二轮', '第三轮', '第四轮'],
            'series': [{'name': '练习', 'values': [20, 30, 45, 55]},
                       {'name': '回顾', 'values': [10, 12, 16, 18]}], 'unit': '分钟', 'source': '虚构示例数据'}


def picture_allocation(page, slots):
    counts = {}
    for group in page.get('image_ratios', []):
        names = [name for name in group.get('slot_ids', []) if name in {s['slot_id'] for s in slots}]
        if not names:
            names = [s['slot_id'] for s in slots if s['kind_hint'] in ('image', 'mixed')]
        if not names:
            continue
        each, extra = divmod(group['count'], len(names))
        for i, name in enumerate(names):
            counts[name] = counts.get(name, 0) + each + (i < extra)
    return counts


def words_for(page_type, slot, ordinal, variation, pos, headline):
    role, kind = slot['role'], slot['kind_hint']
    hints = set(slot.get('field_hints', []))
    note = NOTES[(ordinal*3 + pos*4) % len(NOTES)]
    n = count_in(role, 3)
    labels = [f'{i+1:02d} {word}' for i, word in enumerate(CHAPTERS)]
    if kind == 'chart':
        return []
    if page_type == '目录页' and kind != 'title':
        n = count_in(role, 5)
        if re.search(r'序号|编号', role):
            return [f'{i+1:02d}' for i in range(n)]
        return [labels[i] if '卡' in role else labels[i][3:] for i in range(min(n, len(labels)))]
    if page_type == '章节页':
        if '章' in role and (kind == 'graphic' or '编号' in role):
            return [f'{variation+1:02d}']
        return [headline, '把学习任务变成可执行的步骤'] if kind == 'title' else ['先定一个小目标，再完成对应练习']
    if page_type == '数据图表页' and '三' in role:
        return ['预习从40%降至20%', '练习从35%升至55%', '复盘维持25%']
    if page_type == '数据图表页' and kind == 'title':
        return [headline, '练习所占时间逐日增加']
    if page_type == '结束页':
        return [headline] if kind == 'title' else ['把计划用在下一次练习' if pos == 1 else '下次学习，继续记录和回顾']
    if page_type == '对比分析页':
        return (['临时安排', '随手选任务', '完成后少有记录', '下次重新找资料'] if pos == 0 else
                ['提前规划', '先列本次目标', '完成后记下进展', '按清单准备下次'])
    if page_type == '流程图页' and kind in ('diagram', 'title', 'text'):
        return ['01 定好目标', '02 完成练习', '03 记录结果', '04 调整计划'][:n]
    if re.search(r'编号轴|双编号', role):
        return ['01', '02', '03', '04']
    if kind == 'title':
        return [headline, note] if '导语' in hints or '导语' in role else [headline]
    if re.search(r'结论', role):
        return ['每次只推进一个明确目标']
    if kind == 'image':
        return []
    if '三要点' in role:
        if variation % 2 == 0:
            return ['先看目标', '写下这一轮想解决的问题', '精简范围', '每轮只练一个动作', '留存进展', '记录最值得改的一步']
        return ['确认材料', '只留下这次会用到的资料', '划分难点', '分别记录已会和待解的题目', '逐步推进', '从最容易检验的任务开始']
    if re.search(r'要点|图标条目|正文列表|短注|正文列', role):
        return [NOTES[(ordinal*3 + pos*4 + i) % len(NOTES)] for i in range(n)]
    if kind == 'mixed':
        return [headline, note]
    if '标签' in role:
        return ['目标卡', '练习页', '复盘表'][:n]
    if '标题' in hints or '导语' in hints or re.search(r'说明|横卡|主张', role):
        return [(headline if pos == 0 else CHAPTERS[(ordinal+pos) % len(CHAPTERS)]), note]
    return [note]


def build_examples(page, slots, ordinal, variation, overrides):
    page_type = page['page_type']
    names = TITLE_VARIANTS.get(page_type, ('学习提示', '本周进展'))
    headline = names[variation % len(names)]
    pictures = picture_allocation(page, slots)
    examples = {}
    for pos, slot in enumerate(slots):
        sid = slot['slot_id']
        example = {'lines': words_for(page_type, slot, ordinal, variation, pos, headline),
                   'images': [ART_SUBJECTS[(ordinal*2+pos+i) % len(ART_SUBJECTS)] for i in range(pictures.get(sid, 0))]}
        if slot['kind_hint'] == 'chart':
            example['chart'] = chart_example(slot['role'] + ' ' + slot.get('position', ''))
        if sid in overrides:
            example.update(overrides[sid])
        examples[sid] = example
    return examples


def check_examples(examples, expected_images, capacity):
    issues = []
    picture_count = sum(len(item['images']) for item in examples.values())
    if picture_count != expected_images:
        issues.append(('error', 'image_count', f'样例图像为 {picture_count} 张，规划需要 {expected_images} 张。'))
    text_count = sum(char_count(line) for item in examples.values() for line in item['lines'])
    if type(capacity) is int and text_count > capacity:
        issues.append(('warning', 'text_capacity', f'样例文案约 {text_count} 个字母、数字和汉字，超出建议容量 {capacity}。'))
    for sid, item in examples.items():
        chart = item.get('chart')
        if not chart:
            continue
        columns = len(chart['categories'])
        series = [s['values'] for s in chart['series']]
        if not columns or not series or any(len(values) != columns for values in series):
            issues.append(('error', 'chart_shape', f'{sid} 的类别数与系列数据不一致。'))
        elif '100%' in chart['type'] and any(abs(sum(group)-100) > .01 or any(n < 0 or n > 100 for n in group)
                                            for group in zip(*series)):
            issues.append(('error', 'chart_percent', f'{sid} 的百分比堆叠数值未逐列合计 100%。'))
    return issues
