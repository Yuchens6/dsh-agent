from collections import Counter, defaultdict
from hashlib import sha256
from math import hypot
import re

from layout_io import json_text


TEXT = {'text', 'table'}
MEDIA = {'image', 'chart', 'table', 'diagram', 'igx_graphic', 'media', 'embedded_ole_object'}
RULES = (
    ('目录页', r'^(目录|目\s*录|议程|table of contents|contents|agenda)(?:\s|$|[:：])'),
    ('章节页', r'^(chapter\s*\d+|part\s*\d+|第\s*[\d一二三四五六七八九十]+\s*[章节部分])'),
    ('结束页', r'^(谢谢|感谢观看|问答|thank you|q\s*&\s*a)(?:\s|$|[!！])'),
    ('总结页', r'^(总结|小结|结语|复盘|summary|conclusion)(?:\s|$|[:：])'),
    ('案例展示页', r'^(案例|case study)'),
    ('时间轴页', r'(时间[轴线]|timeline|发展历程)'),
    ('流程图页', r'(流程图|操作流程|workflow|process flow)'),
    ('对比分析页', r'(对比|比较|comparison|\bvs\.?\b)'),
)


def visual_hash(image):
    from PIL import Image, ImageStat

    with Image.open(image) as original:
        raster = original.convert('RGB')
        digest = sha256(f'{raster.width}x{raster.height}:'.encode() + raster.tobytes()).hexdigest()
        thumbnail = raster.resize((240, 135), Image.Resampling.BOX)
        variation = max(ImageStat.Stat(thumbnail).stddev)
        extrema = thumbnail.getextrema()
        blank = variation < 0.9 and max(high-low for low, high in extrema) < 14
        return digest, blank, [raster.width, raster.height]


def area(box):
    return max(0, box[2]-box[0]) * max(0, box[3]-box[1])


def content_regions(raw):
    regions = []
    for item in raw['elements']:
        if item['source'] not in {'slide', 'pdf'} or item['kind'] in {'group', 'unknown'}:
            continue
        box = [max(0.0, min(1.0, value)) for value in item['bbox']]
        coverage = area(box)
        kind = item['kind']
        text = item.get('text', '').strip()
        if kind == 'text':
            if not text or (box[1] > 0.92 and re.fullmatch(r'[\d./ –-]+', text)):
                continue
        elif coverage > 0.87 and kind not in MEDIA:
            continue  # Probably a background primitive.
        elif kind not in MEDIA:
            if kind == 'line':
                if hypot(box[2]-box[0], box[3]-box[1]) < 0.08:
                    continue
            elif coverage < 0.006:
                continue
            kind = 'shape'
        if coverage < 0.00015 and kind in MEDIA | TEXT:
            continue
        regions.append([item['id'], kind, box, text, item.get('placeholder'), item.get('median_font_pt')])
    return regions


def infer_type(regions, page, total):
    text = sorted((item for item in regions if item[3]), key=lambda row: (
        row[4] not in {'TITLE', 'CENTER_TITLE', 'VERTICAL_TITLE'}, row[2][1], row[2][0]))
    counts = Counter(item[1] for item in regions)
    lead = text[0][3].splitlines()[0].strip()[:110] if text else ''
    semantic = [(name, 'title_match') for name, pattern in RULES if re.search(pattern, lead, re.I)]
    if semantic:
        return (*semantic[0], lead)
    if counts['chart']:
        return '数据图表页', 'native_chart', lead
    if any(counts[kind] for kind in ('diagram', 'igx_graphic')):
        return '逻辑关系页', 'native_diagram', lead
    if page == 1 and len(text) <= 3 and lead:
        return '封面页', 'first_page', lead
    if page == total and counts['text'] == 1:
        return '其他类型', 'last_page', lead
    if counts['image'] >= 2 and counts['text'] <= 3:
        return '多图展示页', 'geometry', lead
    if counts['image'] and counts['text']:
        return '图文页', 'geometry', lead
    if counts['text'] >= 3 and any(abs(a[2][1]-b[2][1]) < 0.035 and a[2][2] < b[2][0]
                                    for a in text[:20] for b in text[:20]):
        return '多栏内容页', 'geometry', lead
    if counts['text'] and not (counts['shape'] or counts['line'] or counts['table']):
        return '纯文字页', 'geometry', lead
    return '其他类型', 'weak', lead


def grid_anchors(regions, axis):
    groups = []
    values = [(item[2][axis], item[0], 'start') for item in regions]
    values.extend((item[2][axis+2], item[0], 'end') for item in regions)
    for value, identifier, edge in sorted(values):
        if groups and abs(groups[-1][0][0]-value) < 0.02:
            groups[-1].append((value, identifier, edge))
        else:
            groups.append([(value, identifier, edge)])
    results = []
    for group in groups:
        members = list(dict.fromkeys(identifier for _, identifier, _ in group))
        if len(members) >= 2:
            results.append({'at': round(sum(row[0] for row in group)/len(group), 3), 'members': members[:12],
                            'edges': sorted(set(row[2] for row in group))})
    return results[:18]


def occupancy(boxes):
    width, height = 40, 24
    taken = {(x, y) for x in range(width) for y in range(height)
             if any(a <= (x+0.5)/width <= c and b <= (y+0.5)/height <= d for a, b, c, d in boxes)}

    def internal_bands(axis):
        occupied = {cell[axis] for cell in taken}
        if not occupied:
            return []
        size = (width, height)[axis]
        gaps = []
        left = min(occupied)
        for right in sorted(occupied):
            if right-left >= 2:
                gaps.append([round((left+1)/size, 3), round(right/size, 3)])
            left = right
        return gaps

    center = ([round(sum((cell[axis]+0.5)/dimension for cell in taken)/len(taken), 3)
               for axis, dimension in enumerate((width, height))] if taken else None)
    return {'free_ratio': round(1-len(taken)/(width*height), 3), 'occupied_center_xy': center,
            'empty_vertical_bands': internal_bands(0), 'empty_horizontal_bands': internal_bands(1)}


def describe(raw, page, total):
    regions = content_regions(raw)
    primary, confidence, lead = infer_type(regions, page, total)
    # Full-bleed visual layers are retained as regions but excluded from foreground whitespace estimates.
    foreground = [item for item in regions if not (item[1] == 'image' and area(item[2]) > 0.87)]
    boxes = [item[2] for item in foreground]
    spatial = occupancy(boxes)
    if boxes:
        spatial['outer_margins_ltrb'] = [round(value, 3) for value in (
            min(box[0] for box in boxes), min(box[1] for box in boxes),
            1-max(box[2] for box in boxes), 1-max(box[3] for box in boxes))]
    counts = Counter(item[1] for item in regions)
    characters = sum(len(re.sub(r'\s+', '', item[3])) for item in regions)
    lines = sum(len(item[3].splitlines()) for item in regions)
    metric = {'primary_hint': primary, 'hint_basis': confidence, 'lead_text': lead,
              'text_chars_observed': characters, 'text_lines_observed': lines, 'element_counts': dict(counts),
              'space': spatial, 'x_alignments': grid_anchors(foreground, 0), 'y_alignments': grid_anchors(foreground, 1),
              'regions': [{'id': item[0], 'kind': item[1], 'bbox': item[2], 'text_chars': len(item[3]),
                           'placeholder': item[4]} for item in regions],
              'density_hint': '高' if characters > 320 or len(regions) > 16 else
                              '低' if characters < 90 and len(regions) < 6 else '中'}
    width, height = raw['page_size']
    shapes = sorted((kind, tuple(round(n, 4) for n in box)) for _, kind, box, _, _, _ in regions)
    # At most 40 salient boxes are compared online. Vector-heavy PDFs stay reviewable but bypass this shortcut.
    robust = 2 <= len(shapes) <= 40 and bool(counts['text'] or counts['chart'] or counts['table'])
    metric['signature_eligible'] = robust
    structure = {'aspect': round(width/height, 3), 'type': primary, 'source': raw['geometry'], 'boxes': shapes}
    fingerprint = sha256(json_text(structure, compact=True).encode()).hexdigest() if robust else None
    bucket = '|'.join((raw['geometry'], primary, str(round(width/height, 1)),
                       ','.join(f'{kind}:{counts[kind]}' for kind in sorted(counts)))) if robust else None
    return metric, fingerprint, bucket, structure


def similarity(left, right):
    if abs(left['aspect']-right['aspect']) > 0.025 or left['source'] != right['source']:
        return 0.0
    by_type_left, by_type_right = defaultdict(list), defaultdict(list)
    for kind, box in left['boxes']:
        by_type_left[kind].append(box)
    for kind, box in right['boxes']:
        by_type_right[kind].append(box)
    if {kind: len(items) for kind, items in by_type_left.items()} != {
        kind: len(items) for kind, items in by_type_right.items()
    }:
        return 0.0
    distances = []
    for kind, boxes in by_type_left.items():
        other = by_type_right[kind][:]
        for box in boxes:
            def distance(candidate):
                return max(abs(a-b) for a, b in zip(box, candidate))
            match = min(other, key=distance)
            distances.append(distance(match))
            other.remove(match)
    if not distances:
        return 0.0
    return round(max(0.0, 1-max(distances)*1.7-(sum(distances)/len(distances))*1.5), 4)
