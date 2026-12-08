import json
import math
from collections import Counter
from pathlib import Path
import re


REQUIRED_SPEC = {'composition', 'grid', 'alignment', 'visual_focus', 'whitespace',
                 'regions', 'reading_order', 'use_cases', 'constraints', 'strengths',
                 'text_capacity', 'image_count', 'review', 'source'}
REVIEWERS = {'codex_visual_review', 'manual_visual_review'}
LAYOUT_SIGNALS = (
    r'跨框|跨带|压角|叠压|共享横框', r'满高|通高|通边|出血', r'设备|屏幕',
    r'斜裁|阶梯|错位', r'矩阵|棋盘|多格|四格|二乘二|拼块', r'列表|三条|四项|五项|五列',
    r'中轴|居中', r'宽幅|横幅|通栏', r'双图|三图|四图|双样本',
    r'左侧.*(?:图|照片)|^左(?:图|单图|双图|满高|竖|设备)',
    r'右侧.*(?:图|照片)|^右(?:图|满高|通高|宽图)',
)


def read_json(path):
    with path.open(encoding='utf-8-sig') as handle:
        return json.load(handle)


def distance(left, right):
    return max(abs(a - b) for a, b in zip(left, right))


def role_kind(role, as_chart=False):
    if re.search(r'图表|柱图|柱状|饼图|折线图|表格|指标.*图', role) or (as_chart and '图' in role and '主图' not in role):
        return 'chart'
    if re.search(r'图标|徽记|徽章|图章|圆章|图例', role):
        return 'graphic'
    if re.search(r'步骤.*条|流程|节点|连接|分支|关系|时间轴', role):
        return 'diagram'
    if re.search(r'标题|页眉|主副题|题与|题名|题组|目录题签|目录标签|结束语|章节号', role):
        return 'title'
    if re.search(r'配图|照片|图片|[主竖方横幅满右左宽]图|通高.*图|样本|双图|三图|四图|设备|图景|画面', role):
        return 'image'
    if re.search(r'箭头|节点|连接|分支|关系|流程|时间轴', role):
        return 'diagram'
    if re.search(r'网格|四格|拼块|交替|双表区', role):
        return 'mixed'
    return 'text'


def topology(spec):
    return sorted((role_kind(region['role'], spec['primary_type'] == '数据图表页'), tuple(region['bbox']))
                  for region in spec['regions'])


def structure_similarity(left, right):
    a, b = topology(left), topology(right)
    if [kind for kind, _ in a] != [kind for kind, _ in b] or left['image_count'] != right['image_count']:
        return 0.0
    offsets = []
    for kind, box in a:
        pairs = [(distance(box, other), i) for i, (role, other) in enumerate(b) if role == kind]
        offset, i = min(pairs)
        offsets.append(offset)
        b.pop(i)
    return max(0.0, 1 - 2 * max(offsets) - sum(offsets) / len(offsets))


def index_signals(entry):
    label = ' '.join([entry['name'], *entry.get('tags', [])])
    return {i for i, pattern in enumerate(LAYOUT_SIGNALS) if re.search(pattern, label)}


def fits_type(page_type, entry):
    pictures = entry.get('image_count')
    if type(pictures) is not int:
        return True  # Older indexes defer this check to the candidate's detailed specification.
    return not (page_type == '多图展示页' and pictures < 2 or page_type == '纯文字页' and pictures != 0)


def specialty_penalty(entry, preferences):
    label = ' '.join([entry['name'], *entry.get('tags', [])])
    return .22 if re.search(r'设备|屏幕', label) and not any(
        wording in label for wording in preferences.get('prefer_tags', [])) else 0.0


class LayoutLibrary:
    def __init__(self, index):
        self.index = index.resolve(strict=True)
        self.root = self.index.parent
        data = read_json(self.index)
        if data.get('format') != 'ppt-layout-analyzer/v1' or not isinstance(data.get('layouts'), list):
            raise ValueError('版式索引需要使用 ppt-layout-analyzer/v1 格式。')
        self.entries = {}
        self.cache = {}
        self.invalid = {}
        for entry in data['layouts']:
            identifier = entry['layout_id']
            if identifier in self.entries:
                raise ValueError(f'版式索引含重复编号 {identifier}')
            self.entries[identifier] = entry
        if data.get('layout_count') != len(self.entries):
            raise ValueError('版式索引的 layout_count 与实际条目数不一致。')

    def path(self, relative):
        rel = Path(relative)
        if rel.is_absolute() or rel.drive or '..' in rel.parts:
            raise ValueError(f'版式库路径需要相对于索引目录 {relative}')
        resolved = (self.root / rel).resolve(strict=True)
        if not resolved.is_relative_to(self.root) or not resolved.is_file():
            raise ValueError(f'无法定位版式库文件 {relative}')
        return resolved

    def matching(self, page_type):
        return [entry for entry in self.entries.values() if entry['primary_type'] == page_type
                or page_type in entry.get('secondary_types', [])]

    def shortlist(self, page_type, limit, preferences):
        pool = [entry for entry in self.matching(page_type) if fits_type(page_type, entry)]
        chosen, seen_signals = [], set()
        while pool and len(chosen) < limit:
            def rank(entry):
                signals = index_signals(entry)
                tags = ' '.join([entry['name'], *entry.get('tags', [])])
                rating = sum(term in tags for term in preferences.get('prefer_tags', []))
                rating -= 2 * sum(term in tags for term in preferences.get('avoid_tags', []))
                capacity = entry.get('suggested_max_chars', 0)
                return (rating - specialty_penalty(entry, preferences), entry['primary_type'] == page_type,
                        len(signals - seen_signals),
                        min(capacity, 180), entry['layout_id'])
            best = max(pool, key=rank)
            chosen.append(best)
            seen_signals.update(index_signals(best))
            pool.remove(best)
        return chosen

    def load(self, identifier):
        if identifier in self.cache:
            return self.cache[identifier]
        if identifier in self.invalid:
            return None
        try:
            entry = self.entries[identifier]
            spec = read_json(self.path(entry['spec']))
            if (spec.get('format') != 'ppt-layout-spec/v1' or spec.get('layout_id') != identifier or
                    REQUIRED_SPEC - spec.keys() or spec.get('primary_type') != entry['primary_type'] or
                    set(spec.get('secondary_types', [])) != set(entry.get('secondary_types', []))):
                raise ValueError('版式规范格式、编号或页型与索引不一致。')
            review = spec['review']
            if review.get('reviewer') not in REVIEWERS or not review.get('reason') or len(review.get('evidence', [])) < 2:
                raise ValueError('视觉复核证据不足。')
            if not all(isinstance(item, str) and item.strip() for item in review['evidence']):
                raise ValueError('视觉复核证据需要可读的文字。')
            if not spec['regions'] or not all(spec[field] for field in REQUIRED_SPEC - {'image_count'}):
                raise ValueError('缺少可用的深度结构或容量资料。')
            for region in spec['regions']:
                coords = region['bbox']
                if (len(coords) != 4 or not all(math.isfinite(v) and 0 <= v <= 1 for v in coords)
                        or not (coords[0] < coords[2] and coords[1] < coords[3]) or not region['role'].strip()):
                    raise ValueError('版式区域坐标无效。')
            if (type(spec['image_count']) is not int or spec['image_count'] < 0 or
                    ('image_count' in entry and entry['image_count'] != spec['image_count']) or
                    type(spec['text_capacity'].get('suggested_max_chars')) is not int or
                    spec['text_capacity']['suggested_max_chars'] < 0):
                raise ValueError('配图数量或文字容量无效。')
            original = spec['source'].get('canonical_reference_image') or entry['reference_image']
            self.path(original)
        except (KeyError, TypeError, AttributeError, OSError, ValueError) as error:
            self.invalid[identifier] = str(error)
            return None
        self.cache[identifier] = spec
        return spec


def auto_select(library, quotas, preferences, manual):
    coverage = {}
    selected = {kind: [] for kind in quotas if kind != '封面页'}
    used = {}
    rejected_similar = set()
    for choice in manual:
        kind, identifier = choice['page_type'], choice['layout_id']
        if kind not in selected or len(selected[kind]) >= quotas[kind]:
            raise ValueError(f'审核选项超出页型配额 {kind}')
        if identifier in used:
            raise ValueError(f'同一版式不可占两个计划位 {identifier}')
        if identifier not in {entry['layout_id'] for entry in library.matching(kind)}:
            raise ValueError(f'{identifier} 未在索引中登记为 {kind} 的主或辅助页型。')
        spec = library.load(identifier)
        if spec is None:
            raise ValueError(f'{identifier} 无法用于规划：{library.invalid[identifier]}')
        if not fits_type(kind, spec):
            raise ValueError(f'{identifier} 的内容图片数不符合 {kind} 需要。')
        duplicate = next((other for other in used.values() if structure_similarity(spec, other) >= .90), None)
        if duplicate:
            raise ValueError(f'{identifier} 与 {duplicate["layout_id"]} 的槽位结构高度相似。请重新选择。')
        selected[kind].append((spec, choice))
        used[identifier] = spec

    for kind in sorted(selected, key=lambda label: len(library.matching(label))):
        requested = quotas[kind]
        matches = library.matching(kind)
        shortlist = library.shortlist(kind, min(len(matches), max(3, requested + 2)), preferences)
        coverage[kind] = len(matches)
        remaining = [entry for entry in shortlist if entry['layout_id'] not in used]
        while len(selected[kind]) < requested:
            options = []
            for index, entry in enumerate(remaining):
                identifier = entry['layout_id']
                if identifier in used:
                    continue
                spec = library.load(identifier)
                if spec is None or not fits_type(kind, spec):
                    continue
                near = [(structure_similarity(spec, chosen), other_id) for other_id, chosen in used.items()]
                closest = max(near, default=(0.0, ''))
                if closest[0] >= .90:
                    rejected_similar.add((identifier, closest[1]))
                    continue
                signals = index_signals(entry)
                previous = [index_signals(library.entries[item[0]['layout_id']]) for item in selected[kind]]
                overlap = max((len(signals & past) / len(signals | past or {0}) for past in previous), default=0.0)
                rating = sum(word in ' '.join(entry.get('tags', [])) for word in preferences.get('prefer_tags', []))
                rank = (round(1 - max(closest[0], overlap * .75) + rating * .08
                              - specialty_penalty(entry, preferences), 3), -index)
                options.append((rank, spec))
            if not options:
                expanded = [entry for entry in library.shortlist(kind, len(matches), preferences)
                            if entry not in shortlist and entry['layout_id'] not in used]
                if not expanded:
                    break
                shortlist.extend(expanded)
                remaining = expanded
                continue
            _, best = max(options, key=lambda pair: pair[0])
            selected[kind].append((best, {}))
            used[best['layout_id']] = best
    return selected, coverage, sorted(rejected_similar)
