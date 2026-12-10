"""Design-first production. Copy, narrative visual stages, and geometry exist before any image request.

No OCR, inpainting, generated code, or model-driven filesystem discovery.
Supports both legacy ppt-design/v1 and narrative-enforced ppt-design/v2 schemas.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sys
import uuid

VERSION_V1 = 'ppt-design/v1'
VERSION_V2 = 'ppt-design/v2'
SUPPORTED_VERSIONS = (VERSION_V1, VERSION_V2)
VERSION = VERSION_V1  # Preserved export alias for backwards compatibility
CANVAS_W = 1920
CANVAS_H = 1080
CANVAS_AREA = CANVAS_W * CANVAS_H
MIN_V2_STAGE_RATIO = 0.18

VALID_BLENDS = ('normal', 'paper-multiply', 'paper-ink', 'auto-matte')

_ARCHETYPE_PROMPTS = {
    'split-left-stage': (
        'Anchor one cohesive primary visual subject or scene in the LEFT amber stage (~38%–52% width), '
        'transitioning smoothly into clean, low-detail negative space on the RIGHT for structured typography.'
    ),
    'split-right-stage': (
        'Keep clean, low-detail negative space on the LEFT for primary typography, '
        'transitioning smoothly into one cohesive full-bleed primary visual scene anchored in the RIGHT amber stage (~38%–52% width).'
    ),
    'continuous-flow': (
        'Render ONE unbroken continuous spatial progression across the 16:9 canvas so all focal zones connect organically '
        'within a single unified visual world (NEVER disconnected floating icons or boxed panels), '
        'leaving clean low-detail pockets at blue boxes for staggered stage annotations.'
    ),
    'dual-contrast': (
        'Render ONE unified 16:9 composition transitioning organically via lighting, medium, depth, or diagonal flow '
        'between TWO contrasting or complementary visual states — NEVER split by a hard border or isolated clip-art stickers.'
    ),
    'horizon-bleed': (
        'Sweep ONE expansive horizontal visual band across the amber horizon stage (top or bottom of the 16:9 canvas), '
        'transitioning smoothly into a wide, calm low-detail negative space on the opposite half for typography.'
    ),
    'framed-focus': (
        'Frame two edges or opposing corners organically with cohesive visual motifs '
        'around a calm central or offset low-detail negative-space sanctuary reserved for focal typography.'
    ),
    'focal-callout': (
        'Place ONE high-clarity, text-free central or offset core subject inside the amber focal stage, '
        'surrounded by clean, unobstructed low-detail margin pockets at blue boxes so callout annotations and pointer lines read effortlessly.'
    ),
    'parallel-grid': (
        'Maintain a clean, uniform low-detail backdrop designed to present parallel distinct visual items '
        'side-by-side with clear spatial separation.'
    ),
}

CANONICAL_COMPOSITION = {
    'panoramic-scroll': 'continuous-flow',
    'framed-inscription': 'framed-focus',
    'dual-realm': 'dual-contrast',
    'anatomy-callout': 'focal-callout',
    'specimen-grid': 'parallel-grid',
}

COMPOSITION_ARCHETYPES = {
    **_ARCHETYPE_PROMPTS,
    **{alias: _ARCHETYPE_PROMPTS[target] for alias, target in CANONICAL_COMPOSITION.items()},
}


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def read(path):
    return json.loads(Path(path).read_text(encoding='utf-8'))


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + '.tmp')
    temp.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding='utf-8')
    os.replace(temp, path)


def confined(root, name):
    path = (root / name).resolve()
    if not path.is_relative_to(root.resolve()):
        raise ValueError('Project-relative path required')
    return path


def color(value):
    if not isinstance(value, str) or not re.fullmatch(r'[0-9a-fA-F]{6}', value):
        raise ValueError('Color must be six hexadecimal digits')
    return value


def hex_to_rgb(value):
    c = color(value)
    return (int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16))


def rel_luminance(rgb):
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]


def rect(value):
    if (
        not isinstance(value, list)
        or len(value) != 4
        or any(type(v) not in (int, float) or not math.isfinite(v) for v in value)
    ):
        raise ValueError('box must be [x,y,width,height] in the 1920x1080 canvas')
    x, y, w, h = value
    if x < 0 or y < 0 or w <= 0 or h <= 0 or x + w > CANVAS_W or y + h > CANVAS_H:
        raise ValueError('Object exceeds the 1920x1080 canvas')
    return value


def canvas_point(value):
    if (
        not isinstance(value, list)
        or len(value) != 2
        or any(type(v) not in (int, float) or not math.isfinite(v) for v in value)
    ):
        raise ValueError('Line endpoint must be [x,y] in the 1920x1080 canvas')
    x, y = value
    if x < 0 or y < 0 or x > CANVAS_W or y > CANVAS_H:
        raise ValueError('Line endpoint exceeds the 1920x1080 canvas')
    return value


def intersects(a, b):
    return a[0] < b[0] + b[2] and b[0] < a[0] + a[2] and a[1] < b[1] + b[3] and b[1] < a[1] + a[3]


def union_area(boxes):
    """Computes exact 2D union area of axis-aligned [x, y, w, h] rectangles."""
    if not boxes:
        return 0.0
    xs = sorted({b[0] for b in boxes} | {b[0] + b[2] for b in boxes})
    total = 0.0
    for i in range(len(xs) - 1):
        x0, x1 = xs[i], xs[i + 1]
        dx = x1 - x0
        if dx <= 0:
            continue
        intervals = sorted((b[1], b[1] + b[3]) for b in boxes if b[0] <= x0 and b[0] + b[2] >= x1)
        cur_y0, cur_y1 = None, None
        col_h = 0.0
        for y0, y1 in intervals:
            if cur_y0 is None:
                cur_y0, cur_y1 = y0, y1
            elif y0 <= cur_y1:
                cur_y1 = max(cur_y1, y1)
            else:
                col_h += cur_y1 - cur_y0
                cur_y0, cur_y1 = y0, y1
        if cur_y0 is not None:
            col_h += cur_y1 - cur_y0
        total += dx * col_h
    return total


def normalize_metaphor_key(text):
    cleaned = re.sub(r'[\s，。、；：！？,.;:!?\-—_()（）【】\[\]]+', '', text.lower())
    return cleaned


def weighted_center(boxes):
    total_w = sum(max(1.0, float(b[2]) * float(b[3])) for b in boxes)
    cx = sum((b[0] + b[2] / 2.0) * max(1.0, float(b[2]) * float(b[3])) for b in boxes) / total_w
    cy = sum((b[1] + b[3] / 2.0) * max(1.0, float(b[2]) * float(b[3])) for b in boxes) / total_w
    return cx, cy


def validate_focal_alignment(page_id, focal_zones, text_by_id):
    """Ensures anchored focal zones follow coherent spatial topology with their anchored text blocks.

    Uses canvas-normalized spans so pure vertical stacks enforce top-to-bottom progression,
    pure horizontal rows enforce left-to-right progression, and diagonal/S-curve scroll layouts
    verify monotonic alignment along at least one primary axis.
    """
    anchored = [
        (fz, text_by_id[fz['anchorTextId']])
        for fz in focal_zones
        if fz.get('anchorTextId') in text_by_id
    ]
    if len(anchored) < 2:
        return

    t_centers = [(t['box'][0] + t['box'][2] / 2.0, t['box'][1] + t['box'][3] / 2.0) for _, t in anchored]
    f_centers = [(f['box'][0] + f['box'][2] / 2.0, f['box'][1] + f['box'][3] / 2.0) for f, _ in anchored]

    norm_t_dx = (max(c[0] for c in t_centers) - min(c[0] for c in t_centers)) / CANVAS_W
    norm_t_dy = (max(c[1] for c in t_centers) - min(c[1] for c in t_centers)) / CANVAS_H
    norm_f_dx = (max(c[0] for c in f_centers) - min(c[0] for c in f_centers)) / CANVAS_W
    norm_f_dy = (max(c[1] for c in f_centers) - min(c[1] for c in f_centers)) / CANVAS_H

    order_by_text_y = sorted(range(len(anchored)), key=lambda idx: t_centers[idx][1])
    fy_seq = [f_centers[idx][1] for idx in order_by_text_y]
    y_monotonic = not any(fy_seq[i] + 40 < fy_seq[i - 1] for i in range(1, len(fy_seq)))

    order_by_text_x = sorted(range(len(anchored)), key=lambda idx: t_centers[idx][0])
    fx_seq = [f_centers[idx][0] for idx in order_by_text_x]
    x_monotonic = not any(fx_seq[i] + 40 < fx_seq[i - 1] for i in range(1, len(fx_seq)))

    # Pure vertical column of anchored text blocks -> focal zones must progress top-to-bottom.
    if norm_t_dy >= 0.12 and norm_t_dy >= norm_t_dx * 1.65:
        if norm_f_dx > max(0.08, norm_f_dy * 1.5) or not y_monotonic:
            raise ValueError(
                f"Focal zones anchored to vertically ordered text on {page_id} must follow top-to-bottom order"
            )
    # Pure horizontal row of anchored text blocks -> focal zones must progress left-to-right.
    elif norm_t_dx >= 0.12 and norm_t_dx >= norm_t_dy * 1.65:
        if norm_f_dy > max(0.08, norm_f_dx * 1.5) or not x_monotonic:
            raise ValueError(
                f"Focal zones anchored to horizontally ordered text on {page_id} must follow left-to-right order"
            )
    # Diagonal or S-curve staggered arrangement -> must preserve order on X or Y axis.
    elif (norm_t_dx >= 0.12 or norm_t_dy >= 0.12) and not (x_monotonic or y_monotonic):
        raise ValueError(
            f"Focal zones anchored to staggered text on {page_id} must align monotonically left-to-right or top-to-bottom"
        )


def validate_composition_geometry(page_id, composition, focal_zones, art_boxes, text_elements, text_by_id):
    """Verifies that a slide's actual element geometry matches its declared editorial composition archetype."""
    stage_boxes = [fz['box'] for fz in focal_zones] + art_boxes
    if not stage_boxes:
        return
    content_texts = [
        e['box']
        for e in text_elements
        if (e.get('type') == 'wordmark' or e.get('fontSize', 32) > 24) and e['box'][2] * e['box'][3] >= 30000
    ] or [e['box'] for e in text_elements]

    sx, sy = weighted_center(stage_boxes)
    tx, ty = weighted_center(content_texts)
    stage_span_w = max(b[0] + b[2] for b in stage_boxes) - min(b[0] for b in stage_boxes)
    canon = CANONICAL_COMPOSITION.get(composition, composition)

    if canon == 'split-left-stage':
        if sx + 80 >= tx:
            raise ValueError(
                f"split-left-stage on {page_id} requires primary visual stage on the left of main text "
                f"(got stage center x={round(sx)} vs text center x={round(tx)})"
            )
    elif canon == 'split-right-stage':
        if tx + 80 >= sx:
            raise ValueError(
                f"split-right-stage on {page_id} requires main text on the left of primary visual stage "
                f"(got text center x={round(tx)} vs stage center x={round(sx)})"
            )
    elif canon == 'horizon-bleed':
        if stage_span_w < 1100 or abs(sy - ty) < 140:
            raise ValueError(
                f"horizon-bleed on {page_id} requires a wide horizontal visual band (>=1100px width span) "
                f"vertically separated from main text"
            )
    elif canon == 'continuous-flow':
        if stage_span_w < 1050 and len(stage_boxes) < 2:
            raise ValueError(
                f"{composition} on {page_id} requires a wide continuous stage (>=1050px span) or 2+ connected stages"
            )
        anchored_texts = [
            text_by_id[fz['anchorTextId']]
            for fz in focal_zones
            if fz.get('anchorTextId') in text_by_id
        ]
        if len(anchored_texts) >= 3:
            ys = [t['box'][1] for t in anchored_texts]
            if max(ys) - min(ys) < 60:
                raise ValueError(
                    f"{composition} on {page_id} with 3+ anchored text blocks must stagger text Y positions "
                    f"(>=60px difference) as staggered annotation pockets rather than a flat uniform row"
                )
    elif canon == 'dual-contrast':
        if len(stage_boxes) < 2 and stage_span_w < 1000:
            raise ValueError(
                f"{composition} on {page_id} requires 2 contrasting/complementary stages or a wide (>=1000px) dual-state stage"
            )
    elif canon == 'framed-focus':
        if len(stage_boxes) < 2 and stage_span_w < 950:
            raise ValueError(
                f"{composition} on {page_id} requires 2+ framing stages (L-shape / opposing corners) or a wide framing stage"
            )
    elif canon == 'focal-callout':
        if len(text_elements) < 2:
            raise ValueError(
                f"{composition} on {page_id} requires at least 2 callout/title text elements around the core subject"
            )
        t_centers_x = [e['box'][0] + e['box'][2] / 2.0 for e in text_elements]
        t_centers_y = [e['box'][1] + e['box'][3] / 2.0 for e in text_elements]
        if (max(t_centers_x) - min(t_centers_x) < 280) and (max(t_centers_y) - min(t_centers_y) < 180):
            raise ValueError(
                f"{composition} on {page_id} requires callout text blocks distributed spatially around the focal subject"
            )
    elif canon == 'parallel-grid':
        if len(stage_boxes) < 2:
            raise ValueError(
                f"{composition} on {page_id} requires 2+ parallel visual item boxes or focal stages"
            )


def validate(spec):
    fmt = spec.get('format')
    if fmt not in SUPPORTED_VERSIONS or not isinstance(spec.get('pages'), list) or not spec['pages']:
        raise ValueError('Expected ppt-design/v1 or ppt-design/v2 with nonempty pages; see DESIGN.md')
    strict_v2 = fmt == VERSION_V2

    if not isinstance(spec.get('style'), str) or not spec['style'].strip():
        raise ValueError('Shared visual style required')

    reference = spec.get('visualReference')
    if reference is not None and (
        not isinstance(reference, dict)
        or len(reference) != 1
        or not set(reference) <= {'path', 'assetId'}
        or not isinstance(next(iter(reference.values())), str)
        or not next(iter(reference.values())).strip()
    ):
        raise ValueError('visualReference must contain exactly one path or assetId')

    ids = set()
    assets = {}
    decorative_bg_ids = set()
    seen_metaphors = {}
    page_compositions = []
    non_specimen_multi_fg_pages = []
    specimen_multi_fg_pages = []
    prev_had_multi_fg = False
    total_wordmarks = 0

    for page in spec['pages']:
        pid = page.get('id', '')
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', pid) or pid in ids:
            raise ValueError('Unique page id required')
        ids.add(pid)
        color(page.get('background', 'FFFFFF'))

        if 'readabilityVeil' in page and not isinstance(page['readabilityVeil'], bool):
            raise ValueError(f'readabilityVeil on {pid} must be boolean')

        composition = page.get('composition')
        if composition is not None:
            if composition not in COMPOSITION_ARCHETYPES:
                raise ValueError(
                    f"Invalid composition '{composition}' on {pid}; expected one of {', '.join(COMPOSITION_ARCHETYPES)}"
                )
        elif strict_v2:
            raise ValueError(
                f"ppt-design/v2 requires an explicit composition archetype on {pid} "
                f"({', '.join(COMPOSITION_ARCHETYPES)})"
            )

        metaphor = page.get('visualMetaphor')
        if metaphor is not None:
            if not isinstance(metaphor, str) or len(metaphor.strip()) < 6:
                raise ValueError(f'visualMetaphor on {pid} must be a concrete visual description (>= 6 chars)')
            metaphor = metaphor.strip()
            mkey = normalize_metaphor_key(metaphor)
            if strict_v2:
                if mkey in seen_metaphors:
                    raise ValueError(
                        f"Duplicate visualMetaphor between {seen_metaphors[mkey]} and {pid}; each page needs a distinct visual motif"
                    )
                seen_metaphors[mkey] = pid
        elif strict_v2:
            raise ValueError(f'ppt-design/v2 requires a unique concrete visualMetaphor on {pid}')

        if not isinstance(page.get('elements'), list) or not page['elements']:
            raise ValueError('Each page needs elements in back-to-front order')

        names = set()
        text_boxes = []
        wordmark_boxes = []
        text_elements = []
        text_by_id = {}
        art_boxes = []

        for e in page['elements']:
            if not isinstance(e.get('id'), str) or not e['id'] or e['id'] in names:
                raise ValueError('Unique element id required per page')
            names.add(e['id'])
            kind = e.get('type')
            if 'opacity' in e:
                op = e['opacity']
                if type(op) not in (int, float) or not math.isfinite(op) or not (0.0 < op <= 1.0):
                    raise ValueError(f"opacity on {pid}/{e['id']} must be a number in (0.0, 1.0]")
            if kind == 'line':
                p1 = canvas_point(e.get('from'))
                p2 = canvas_point(e.get('to'))
                if (p1[0] - p2[0]) ** 2 + (p1[1] - p2[1]) ** 2 < 16:
                    raise ValueError(f"line on {pid}/{e['id']} must have length >= 4 canvas pixels")
                color(e.get('color', '666666'))
                lw = e.get('width', 2)
                if type(lw) not in (int, float) or not math.isfinite(lw) or not (0.5 <= lw <= 16.0):
                    raise ValueError(f"line width on {pid}/{e['id']} must be between 0.5 and 16 canvas pixels")
                continue
            rect(e.get('box'))
            if kind == 'text':
                if not isinstance(e.get('text'), str) or not e['text'].strip():
                    raise ValueError('Exact text required')
                if not isinstance(e.get('font'), str) or not e['font'].strip():
                    raise ValueError('Explicit font required')
                if (
                    type(e.get('fontSize')) not in (int, float)
                    or not math.isfinite(e['fontSize'])
                    or e['fontSize'] <= 0
                ):
                    raise ValueError('Positive fontSize in canvas pixels required')
                if e.get('align', 'left') not in ('left', 'center', 'right'):
                    raise ValueError('Invalid text alignment')
                if 'italic' in e and not isinstance(e['italic'], bool):
                    raise ValueError(f"italic on {pid}/{e['id']} must be boolean")
                line_spacing = e.get('lineSpacing', 1.2)
                if type(line_spacing) not in (int, float) or not math.isfinite(line_spacing) or not (0.9 <= line_spacing <= 2.5):
                    raise ValueError(f"lineSpacing on {pid}/{e['id']} must be between 0.9 and 2.5")
                if 'letterSpacing' in e:
                    ls = e['letterSpacing']
                    if type(ls) not in (int, float) or not math.isfinite(ls) or not (-4.0 <= ls <= 60.0):
                        raise ValueError(f"letterSpacing on {pid}/{e['id']} must be between -4 and 60 canvas pixels")
                color(e.get('color', '222222'))
                text_boxes.append(e['box'])
                text_elements.append(e)
                text_by_id[e['id']] = e
                # Explicit line breaks are part of the design, never guessed from an image.
                if len(e['text'].splitlines()) * e['fontSize'] * line_spacing > e['box'][3]:
                    raise ValueError(f"Text height insufficient: {pid}/{e['id']}")
            elif kind == 'image':
                aid = e.get('assetId', '')
                if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', aid):
                    raise ValueError('Invalid assetId')
                if not isinstance(e.get('prompt'), str) or not e['prompt'].strip():
                    raise ValueError('Visual-only prompt required')
                if e.get('fit', 'contain') not in ('contain', 'cover'):
                    raise ValueError('Invalid image fit')
                blend_mode = e.get('blend', 'normal')
                if blend_mode not in VALID_BLENDS:
                    raise ValueError(f"Invalid image blend mode; expected one of {', '.join(VALID_BLENDS)}")
                task = {
                    'id': aid,
                    'prompt': e['prompt'],
                    'ratio': round(e['box'][2] / e['box'][3], 6),
                    **({'blend': blend_mode, 'pageBackground': page.get('background', 'FFFFFF').upper()} if blend_mode != 'normal' else {}),
                }
                if aid in assets and assets[aid] != task:
                    raise ValueError('Shared assets must have identical prompts, aspect ratios, and blend modes')
                assets[aid] = task
                art_boxes.append(e['box'])
            elif kind == 'wordmark':
                aid = e.get('assetId', '')
                if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', aid):
                    raise ValueError('Invalid wordmark assetId')
                wtext = e.get('text', '')
                if not isinstance(wtext, str) or '\n' in wtext or '\r' in wtext:
                    raise ValueError(f'wordmark on {pid} requires a single-line exact title text')
                clean_chars = re.sub(r'\s+', '', wtext)
                if not (1 <= len(clean_chars) <= 8):
                    raise ValueError(
                        f'wordmark text on {pid} must be 1 to 8 non-whitespace characters (got {len(clean_chars)}); '
                        f'use native text for longer headlines to guarantee glyph accuracy'
                    )
                style_prompt = e.get('stylePrompt') if e.get('stylePrompt') is not None else e.get('prompt')
                if not isinstance(style_prompt, str) or not style_prompt.strip():
                    raise ValueError(f'wordmark on {pid} requires stylePrompt (or prompt) describing calligraphy/artistic lettering')
                if e.get('fit', 'contain') not in ('contain', 'cover'):
                    raise ValueError('Invalid wordmark fit')
                blend_mode = e.get('blend', 'auto-matte')
                if blend_mode not in VALID_BLENDS:
                    raise ValueError(f"Invalid wordmark blend mode; expected one of {', '.join(VALID_BLENDS)}")
                page_bg_hex = page.get('background', 'FFFFFF').upper()
                default_ink = '222222' if rel_luminance(hex_to_rgb(page_bg_hex)) >= 128 else 'F2F2F2'
                ink_hex = color(e.get('color', default_ink)).upper()
                if wordmark_boxes:
                    raise ValueError(f'At most one wordmark display title is allowed per page ({pid})')
                task = {
                    'id': aid,
                    'purpose': 'wordmark',
                    'wordmarkText': wtext.strip(),
                    'prompt': style_prompt.strip(),
                    'ratio': round(e['box'][2] / e['box'][3], 6),
                    'pageBackground': page_bg_hex,
                    'inkColor': ink_hex,
                    'blend': blend_mode,
                }
                if aid in assets and assets[aid] != task:
                    raise ValueError('Shared wordmark assets must have identical text, prompt, aspect ratio, and blend')
                assets[aid] = task
                wordmark_boxes.append(e['box'])
                text_elements.append(e)
                text_by_id[e['id']] = e
                total_wordmarks += 1
            elif kind == 'rect':
                color(e.get('fill', 'FFFFFF'))
            else:
                raise ValueError('Supported objects: text, wordmark, image, rect, line')

        typography_boxes = text_boxes + wordmark_boxes
        if any(intersects(t, w) for t in text_boxes for w in wordmark_boxes):
            raise ValueError(f'Separate wordmark and editable text boxes on {pid}')
        if any(intersects(t, a) for t in typography_boxes for a in art_boxes):
            raise ValueError(f"Separate image and editable text regions on {pid}; use page.background for the base")

        # Validate optional/required focalZones (narrative visual stages for full-page backgrounds).
        raw_focal = page.get('focalZones')
        focal_zones = []
        if raw_focal is not None:
            if not isinstance(raw_focal, list) or not (1 <= len(raw_focal) <= 4):
                raise ValueError(f'focalZones on {pid} must be a list of 1 to 4 zones')
            fz_ids = set()
            for fz in raw_focal:
                if not isinstance(fz, dict):
                    raise ValueError(f'Invalid focalZone entry on {pid}')
                fid = fz.get('id', '')
                if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', fid) or fid in fz_ids:
                    raise ValueError(f'Unique focalZone id required on {pid}')
                fz_ids.add(fid)
                fbox = rect(fz.get('box'))
                subj = fz.get('subject', '')
                if not isinstance(subj, str) or len(subj.strip()) < 4:
                    raise ValueError(f'focalZone {pid}/{fid} requires a concrete visual subject')
                anchor_id = fz.get('anchorTextId')
                if anchor_id is not None and anchor_id not in text_by_id:
                    raise ValueError(f'focalZone {pid}/{fid} references unknown anchorTextId {anchor_id}')
                if any(intersects(fbox, tb) for tb in typography_boxes):
                    raise ValueError(
                        f'Focal zone {pid}/{fid} overlaps an editable text region or wordmark; keep visual stages separate from typography'
                    )
                if any(intersects(fbox, ab) for ab in art_boxes):
                    raise ValueError(
                        f'Focal zone {pid}/{fid} overlaps a foreground image box; keep background stages unobstructed'
                    )
                focal_zones.append(
                    {
                        'id': fid,
                        'box': fbox,
                        'subject': subj.strip(),
                        **({'anchorTextId': anchor_id} if anchor_id else {}),
                    }
                )
            validate_focal_alignment(pid, focal_zones, text_by_id)

        if page.get('backgroundImage'):
            bg = page['backgroundImage']
            aid = bg.get('assetId', '')
            decorative = bool(bg.get('decorativeOnly', False))
            if not reference:
                raise ValueError('Full-page backgrounds require a shared visualReference')
            if (
                not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', aid)
                or not isinstance(bg.get('prompt'), str)
                or not bg['prompt'].strip()
            ):
                raise ValueError('Background needs assetId and visual prompt')

            if decorative:
                # Shared plain paper/texture backdrops may be reused across multiple multi-point pages.
                task = {
                    'id': aid,
                    'prompt': bg['prompt'],
                    'ratio': round(CANVAS_W / CANVAS_H, 6),
                    'purpose': 'slide-background',
                    'decorativeOnly': True,
                }
                if aid in assets:
                    if aid not in decorative_bg_ids or assets[aid]['prompt'] != bg['prompt']:
                        raise ValueError('Shared decorative backgroundImage must use decorativeOnly=true and identical prompt')
                else:
                    assets[aid] = task
                    decorative_bg_ids.add(aid)
            else:
                if aid in assets:
                    raise ValueError('Each narrative background needs a unique assetId (or set decorativeOnly=true for shared texture)')
                if strict_v2 and not focal_zones and not art_boxes:
                    raise ValueError(
                        f'ppt-design/v2 requires focalZones (or foreground image elements) on {pid} so artwork is spatially anchored'
                    )
                assets[aid] = {
                    'id': aid,
                    'prompt': bg['prompt'],
                    'ratio': round(CANVAS_W / CANVAS_H, 6),
                    'purpose': 'slide-background',
                    'pageId': pid,
                    'textRegions': [
                        {
                            'box': e['box'],
                            'color': e.get(
                                'color',
                                '222222' if rel_luminance(hex_to_rgb(page.get('background', 'FFFFFF'))) >= 128 else 'F2F2F2',
                            ),
                        }
                        for e in page['elements']
                        if e.get('type') in ('text', 'wordmark')
                    ],
                    **({'visualMetaphor': metaphor} if metaphor else {}),
                    **({'composition': composition} if composition else {}),
                    **({'focalZones': focal_zones} if focal_zones else {}),
                }

        if composition:
            validate_composition_geometry(pid, composition, focal_zones, art_boxes, text_elements, text_by_id)

        if strict_v2:
            stage_boxes = [fz['box'] for fz in focal_zones] + art_boxes
            if not stage_boxes:
                raise ValueError(f'ppt-design/v2 page {pid} must include at least one focalZone or foreground image')
            if union_area(stage_boxes) < CANVAS_AREA * MIN_V2_STAGE_RATIO:
                raise ValueError(
                    f'Visual stage area on {pid} is below {int(MIN_V2_STAGE_RATIO * 100)}% of canvas; '
                    f'compact text boxes to reserve a meaningful narrative stage'
                )
            canon_comp = CANONICAL_COMPOSITION.get(composition, composition)
            if page_compositions and page_compositions[-1][1] == canon_comp:
                raise ValueError(
                    f"Consecutive pages {page_compositions[-1][0]} and {pid} repeat composition '{composition}'; "
                    f'alternate spatial archetypes across adjacent slides for editorial rhythm'
                )
            page_compositions.append((pid, canon_comp))

            has_multi_fg = len(art_boxes) >= 2
            if has_multi_fg:
                if prev_had_multi_fg:
                    raise ValueError(
                        f'Consecutive pages cannot repeat multi-image foreground grids ({pid}); '
                        f'vary visual rhythm with full-bleed backgroundImage compositions between comparative grids'
                    )
                if canon_comp == 'parallel-grid':
                    specimen_multi_fg_pages.append(pid)
                else:
                    non_specimen_multi_fg_pages.append(pid)
            prev_had_multi_fg = has_multi_fg

    if strict_v2:
        unique_comps = {c for _, c in page_compositions}
        if len(page_compositions) >= 6 and len(unique_comps) < 4:
            raise ValueError(
                'ppt-design/v2 decks with 6+ pages must use at least 4 distinct composition archetypes across the deck'
            )
        if 4 <= len(page_compositions) < 6 and len(unique_comps) < 3:
            raise ValueError(
                'ppt-design/v2 decks with 4-5 pages must use at least 3 distinct composition archetypes across the deck'
            )
        max_non_specimen_fg = max(1, len(spec['pages']) // 6)
        if len(non_specimen_multi_fg_pages) > max_non_specimen_fg:
            raise ValueError(
                f'Too many non-grid pages rely on multiple small foreground stickers ({non_specimen_multi_fg_pages}); '
                f'use cohesive full-bleed backgroundImage scenes (or declare composition="parallel-grid" when comparing distinct concrete visual items)'
            )
        max_specimen_fg = max(2, len(spec['pages']) // 3)
        if len(specimen_multi_fg_pages) > max_specimen_fg:
            raise ValueError(
                f'At most {max_specimen_fg} parallel-grid pages allowed across {len(spec["pages"])} pages'
            )
        max_wordmarks = max(2, len(spec['pages']) // 3)
        if total_wordmarks > max_wordmarks:
            raise ValueError(
                f'Use wordmark selectively for cover/section hero titles (at most {max_wordmarks} across {len(spec["pages"])} pages); '
                f'keep inner headings and body copy as native text'
            )

    if reference and 'assetId' in reference:
        if reference['assetId'] not in assets:
            raise ValueError('Unknown visualReference assetId')
        if assets[reference['assetId']].get('purpose') == 'wordmark':
            raise ValueError('visualReference cannot point to a wordmark asset; use the cover backgroundImage')
    return assets


def layout_guide(page, path):
    """Renders a semantic color-coded structural guide PNG (never includes actual text copy).

    Color semantics:
      - Warm amber (#FDE6B8 / #C97A2B): Primary narrative focal stages (where main subjects MUST be painted).
        Multi-zone pages place 1..4 small circular dots in the zone corner to distinguish Zone 1..4 without numerals.
      - Warm tan (#E5D8BF / #8C6D46): Foreground illustration reserve regions.
      - Cool blue (#CFE9FA / #608090): Quiet low-detail text regions (keep free of objects/silhouettes).
    """
    from PIL import Image, ImageDraw

    image = Image.new('RGB', (CANVAS_W, CANVAS_H), '#EAEAEA')
    draw = ImageDraw.Draw(image)

    focal_zones = page.get('focalZones') or []
    canon_page_comp = CANONICAL_COMPOSITION.get(page.get('composition'), page.get('composition'))
    if canon_page_comp in ('continuous-flow', 'dual-contrast') and len(focal_zones) >= 2:
        centers = [(fz['box'][0] + fz['box'][2] // 2, fz['box'][1] + fz['box'][3] // 2) for fz in focal_zones]
        for i in range(len(centers) - 1):
            draw.line([centers[i], centers[i + 1]], fill='#F9ECCF', width=96)

    for idx, fz in enumerate(focal_zones, 1):
        x, y, w, h = fz['box']
        draw.rectangle((x, y, x + w, y + h), fill='#FDE6B8', outline='#C97A2B', width=4)
        if len(focal_zones) > 1:
            for dot in range(idx):
                cx = x + 22 + dot * 20
                cy = y + 22
                if cx + 8 < x + w and cy + 8 < y + h:
                    draw.ellipse((cx - 6, cy - 6, cx + 6, cy + 6), fill='#C97A2B')

    for e in page['elements']:
        if e['type'] not in ('text', 'wordmark', 'image'):
            continue
        x, y, w, h = e['box']
        is_typo = e['type'] in ('text', 'wordmark')
        fill = '#CFE9FA' if is_typo else '#E5D8BF'
        outline = '#608090' if is_typo else '#8C6D46'
        draw.rectangle((x, y, x + w, y + h), fill=fill, outline=outline, width=3)

    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(path)


class Pipeline:
    def __init__(self, root):
        self.root = Path(root).resolve()
        self.file = self.root / 'design/state.json'
        self.state = read(self.file) if self.file.exists() else {}

    def persist(self):
        save(self.file, self.state)

    def status(self):
        s = self.state
        if not s:
            return {
                'stage': 'needs_design',
                'next': {'action': 'plan', 'spec': 'inbox/design.json'},
                'schema': 'PPT模板规划/DESIGN.md',
            }
        pending = []
        for aid, t in s['tasks'].items():
            if aid in s['assets']:
                continue
            refs = []
            waiting = []
            if t.get('purpose') == 'wordmark':
                char_count = len(re.sub(r'\s+', '', t['wordmarkText']))
                bg_tone = 'light' if rel_luminance(hex_to_rgb(t['pageBackground'])) >= 128 else 'dark'
                lines = [
                    f"Deck visual direction: {s['spec']['style']}",
                    f'Artistic display wordmark: Render ONLY the exact characters "{t["wordmarkText"]}" ({char_count} character(s) total).',
                    f"Typography & material styling: {t['prompt']} (primary lettering tone harmonized around #{t['inkColor']}).",
                    f"Background requirement: Center the lettering horizontally with generous clean margins on all four sides over a 100% flat, uniform, solid #{t['pageBackground']} {bg_tone} background.",
                    'Strict glyph accuracy & purity rules: Verify every stroke/letterform is complete, accurate, and legible. '
                    'Do NOT add any extra words, subtitles, annotations, watermarks, frames, borders, card boxes, or background scenery/objects.',
                ]
                pending.append(
                    {
                        **t,
                        'state': 'uncertain' if aid in s['claims'] else 'ready',
                        'token': s['claims'].get(aid),
                        'references': [],
                        'blockedBy': [],
                        'prompt': '\n'.join(lines),
                    }
                )
                continue

            reference = s['spec'].get('visualReference', {})
            if 'path' in reference:
                refs.append({'role': 'style', 'path': reference['path']})
            if reference.get('assetId') and reference['assetId'] != aid:
                anchor = reference['assetId']
                if anchor in s['assets']:
                    refs.append({'role': 'style', 'path': s['assets'][anchor]['path']})
                else:
                    waiting.append(anchor)

            lines = [f"Shared visual style: {s['spec']['style']}"]
            if t.get('visualMetaphor'):
                lines.append(f"Slide narrative metaphor (unique subject for this page): {t['visualMetaphor']}")
            if t.get('composition') in COMPOSITION_ARCHETYPES:
                lines.append(
                    f"Editorial composition archetype ({t['composition']}): {COMPOSITION_ARCHETYPES[t['composition']]}"
                )
            lines.append(f"Visual asset: {t['prompt']}")
            lines.append(
                'Generate artwork only. No text, letters, numerals, captions, labels, logos or watermarks. '
                'All typography is rendered separately by the presentation engine.'
            )

            if refs:
                lines.append(
                    'Image 1 is the fixed style reference for the entire deck. Match ONLY its rendering medium, surface texture, '
                    'line/lighting quality, color palette and atmosphere — DO NOT copy or repeat Image 1\'s specific '
                    'subjects, objects or scene layout unless explicitly requested for this slide.'
                )

            if t.get('blend') in ('paper-multiply', 'paper-ink', 'auto-matte'):
                bg_hex = t.get('pageBackground', 'FFFFFF')
                bg_tone = 'light' if rel_luminance(hex_to_rgb(bg_hex)) >= 128 else 'dark'
                lines.append(
                    f'Render an isolated spot subject centered on clean, uniform solid #{bg_hex} {bg_tone} margins '
                    'with soft natural edges and no rectangular frame or border, ready for seamless background blending.'
                )

            if t.get('purpose') == 'slide-background':
                if t.get('decorativeOnly'):
                    lines.append(
                        'Create a clean, seamless 16:9 background surface/atmosphere with uniform low detail across '
                        'the canvas so foreground elements and editable typography sit clearly on top.'
                    )
                else:
                    guide = s['layouts'][t['pageId']]
                    refs.append({'role': 'layout', 'path': guide['path']})
                    guide_line = (
                        f"Image {len(refs)} is a schematic layout guide, NOT an aesthetic reference. "
                        'Blue boxes are strict QUIET TEXT REGIONS (render only smooth, low-detail background surface/tone '
                        'with zero objects, foreground details or silhouettes inside blue boxes and sufficient contrast '
                        'for the future text colors). Tan boxes reserve optional foreground artwork. '
                    )
                    if t.get('focalZones'):
                        zones_desc = '; '.join(
                            f"Zone {idx} (amber box {fz['box']}{', ' + str(idx) + ' dot(s)' if len(t['focalZones']) > 1 else ''}): {fz['subject']}"
                            for idx, fz in enumerate(t['focalZones'], 1)
                        )
                        guide_line += (
                            'Warm amber boxes mark the PRIMARY NARRATIVE FOCAL STAGES where you MUST place the '
                            f'slide\'s concrete visual subjects so they align with the adjacent text: {zones_desc}. '
                        )
                    guide_line += (
                        'Do not reproduce guide boxes, dots, outlines or flat guide colors. Create one cohesive '
                        'edge-to-edge 16:9 scene with integrated artwork and texture. Do not add cards unless '
                        f"explicitly requested. Coordinates use a 1920x1080 canvas. Text regions: {json.dumps(t['textRegions'], ensure_ascii=False)}"
                    )
                    lines.append(guide_line)

            prompt = '\n'.join(lines)
            pending.append(
                {
                    **t,
                    'state': 'blocked' if waiting else 'uncertain' if aid in s['claims'] else 'ready',
                    'token': s['claims'].get(aid),
                    'references': refs,
                    'blockedBy': waiting,
                    'prompt': prompt,
                }
            )

        stage = (
            'awaiting_design_approval'
            if not s.get('approved')
            else 'awaiting_assets'
            if pending
            else 'awaiting_preview_approval'
            if s.get('preview') and not s.get('published')
            else 'done'
            if s.get('published')
            else 'ready_to_build'
        )
        result = {
            'stage': stage,
            'fingerprint': s['fingerprint'],
            'page_count': len(s['spec']['pages']),
            'pending_assets': pending,
            'next': {
                'action': {
                    'awaiting_design_approval': 'approve-design',
                    'awaiting_assets': 'claim',
                    'ready_to_build': 'build',
                    'awaiting_preview_approval': 'approve-preview',
                    'done': 'export',
                }[stage]
            },
            'design': 'design/plan.json',
        }
        if s.get('preview'):
            result.update(s['preview'])
        if s.get('published'):
            result['pptx'] = s['preview']['pptx']
        return result

    def plan(self, spec):
        tasks = validate(spec)
        references = {}
        if spec.get('visualReference', {}).get('path'):
            from PIL import Image

            name = spec['visualReference']['path']
            source = confined(self.root, name)
            with Image.open(source) as im:
                im.verify()
            references[name] = hashlib.sha256(source.read_bytes()).hexdigest()
        fp = digest([spec, references]) if references else digest(spec)
        if self.state.get('fingerprint') == fp:
            return self.status()
        layouts = {}
        for page in spec['pages']:
            bg = page.get('backgroundImage')
            if bg and not bg.get('decorativeOnly'):
                name = f"design/layouts/{fp}/{page['id']}.png"
                path = confined(self.root, name)
                layout_guide(page, path)
                layouts[page['id']] = {'path': name, 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()}
        self.state = {
            'fingerprint': fp,
            'spec': spec,
            'tasks': tasks,
            'assets': {},
            'claims': {},
            'references': references,
            'layouts': layouts,
        }
        save(self.root / 'design/plan.json', spec)
        self.persist()
        return self.status()

    def approve(self, fp, preview=False):
        expected = (
            self.state.get('preview', {}).get('preview_fingerprint') if preview else self.state.get('fingerprint')
        )
        if not expected or fp != expected:
            raise ValueError('Approval fingerprint is stale')
        if preview:
            self.check_assets()
            if (
                self.state['preview']['pptx_sha256']
                != hashlib.sha256(confined(self.root, self.state['preview']['pptx']).read_bytes()).hexdigest()
            ):
                raise ValueError('PPT changed after preview')
            for p, h in self.state['preview']['page_hashes'].items():
                if hashlib.sha256(confined(self.root, p).read_bytes()).hexdigest() != h:
                    raise ValueError('Preview changed')
        self.state['published' if preview else 'approved'] = True
        self.persist()
        return self.status()

    def claim(self, aid):
        if not self.state.get('approved'):
            raise ValueError('Approve the current design first')
        if aid not in self.state['tasks']:
            raise ValueError('Unknown asset')
        if aid in self.state['assets']:
            return {'action': 'reuse', 'asset': self.state['assets'][aid]}
        if aid in self.state['claims']:
            return {
                'action': 'recover_existing_response',
                'id': aid,
                'token': self.state['claims'][aid],
                'generate': False,
            }
        self.check_assets()
        task = next(t for t in self.status()['pending_assets'] if t['id'] == aid)
        if task['blockedBy']:
            return {'action': 'await_reference', 'generate': False, **task}
        token = uuid.uuid4().hex
        self.state['claims'][aid] = token
        self.persist()
        task = next(t for t in self.status()['pending_assets'] if t['id'] == aid)
        return {'action': 'generate_asset', 'generate': True, **task}

    def assets(self, rows):
        from PIL import Image

        accepted = {}
        if not self.state.get('approved'):
            raise ValueError('Approve the current design first')
        self.check_assets(check_registered=False)
        for row in rows:
            aid = row['id']
            if (
                aid not in self.state['tasks']
                or row.get('token') != self.state['claims'].get(aid)
                or not row.get('token')
            ):
                raise ValueError('Asset claim does not match')
            source = confined(self.root, row['path'])
            raw = source.read_bytes()
            with Image.open(source) as im:
                im.verify()
            accepted[aid] = {'path': source.relative_to(self.root).as_posix(), 'sha256': hashlib.sha256(raw).hexdigest()}
            if (
                aid == self.state['spec'].get('visualReference', {}).get('assetId')
                and aid in self.state['assets']
                and accepted[aid] != self.state['assets'][aid]
                and set(self.state['claims']) - {aid}
            ):
                raise ValueError('Style anchor already used; revise the design before replacing it')
        if any(self.state['assets'].get(k) != v for k, v in accepted.items()):
            self.state.pop('preview', None)
            self.state.pop('published', None)
        self.state['assets'].update(accepted)
        self.persist()
        return self.status()

    def check_assets(self, check_registered=True):
        for name, sha in self.state.get('references', {}).items():
            if hashlib.sha256(confined(self.root, name).read_bytes()).hexdigest() != sha:
                raise ValueError('Visual reference changed; plan and approve the updated design')
        for guide in self.state.get('layouts', {}).values():
            if hashlib.sha256(confined(self.root, guide['path']).read_bytes()).hexdigest() != guide['sha256']:
                raise ValueError('Layout guide changed')
        for a in self.state['assets'].values() if check_registered else []:
            if hashlib.sha256(confined(self.root, a['path']).read_bytes()).hexdigest() != a['sha256']:
                raise ValueError('Asset changed; register its current bytes again')

    def build(self, renderer=None):
        if not self.state.get('approved') or set(self.state['tasks']) != set(self.state['assets']):
            raise ValueError('Design approval and all assets required')
        self.check_assets()
        fmt = self.state['spec'].get('format', VERSION_V1)
        basis = digest(
            [fmt, self.state['fingerprint'], self.state['assets'], hashlib.sha256(Path(__file__).read_bytes()).hexdigest()]
        )
        folder = self.root / 'design/output' / basis
        deck = folder / 'content.pptx'
        folder.mkdir(parents=True, exist_ok=True)
        if not deck.exists():
            render_deck(self.state['spec'], self.state['assets'], self.root, deck)
        if self.state.get('preview', {}).get('basis') == basis:
            self.approve_check()
            return self.status()
        if renderer is None:
            renderer = office_preview
        pages = renderer(deck, folder / 'preview', len(self.state['spec']['pages']))
        if len(pages) != len(self.state['spec']['pages']):
            raise ValueError('Renderer returned incomplete preview; retry build, not image generation')
        page_hashes = {
            str(Path(p).relative_to(self.root)): hashlib.sha256(Path(p).read_bytes()).hexdigest() for p in pages
        }
        sha = hashlib.sha256(deck.read_bytes()).hexdigest()
        self.state['preview'] = {
            'basis': basis,
            'pptx': str(deck.relative_to(self.root)),
            'pptx_sha256': sha,
            'rendered_pages': list(page_hashes),
            'page_hashes': page_hashes,
            'preview_fingerprint': digest([basis, sha, page_hashes]),
        }
        self.state.pop('published', None)
        self.persist()
        return self.status()

    def approve_check(self):
        p = self.state['preview']
        for name, sha in {p['pptx']: p['pptx_sha256'], **p['page_hashes']}.items():
            if hashlib.sha256(confined(self.root, name).read_bytes()).hexdigest() != sha:
                raise ValueError('Cached output modified; do not approve stale preview')


def crop_cover_canvas(im, target_w=CANVAS_W, target_h=CANVAS_H):
    from PIL import Image

    rgb = im.convert('RGB')
    iw, ih = rgb.size
    target_ratio = target_w / target_h
    src_ratio = iw / ih
    if src_ratio > target_ratio:
        new_w = max(1, round(ih * target_ratio))
        left = (iw - new_w) // 2
        rgb = rgb.crop((left, 0, left + new_w, ih))
    elif src_ratio < target_ratio:
        new_h = max(1, round(iw / target_ratio))
        top = (ih - new_h) // 2
        rgb = rgb.crop((0, top, iw, top + new_h))
    if rgb.size != (target_w, target_h):
        rgb = rgb.resize((target_w, target_h), Image.Resampling.LANCZOS)
    return rgb


def apply_feathered_readability_veil(source_path, page, cache_dir):
    """Protects editable text regions when a generated background image accidentally paints
    high-contrast or low-contrast strokes inside a text box (e.g., branches/rooftops under text).

    Applies a large-radius Gaussian-feathered wash of page['background'] ONLY over text regions
    where pixel contrast or busy stroke variance violates legibility thresholds. Clean backgrounds
    are left untouched, and there are never hard rectangular card borders.
    """
    from PIL import Image, ImageDraw, ImageFilter, ImageStat

    if page.get('readabilityVeil') is False:
        return source_path
    text_elements = [e for e in page['elements'] if e.get('type') in ('text', 'wordmark')]
    if not text_elements:
        return source_path

    veil_rgb = hex_to_rgb(page.get('background', 'FFFFFF'))
    veil_lum = rel_luminance(veil_rgb)

    with Image.open(source_path) as raw:
        canvas = crop_cover_canvas(raw)

    gray = canvas.convert('L')
    mask = Image.new('L', (CANVAS_W, CANVAS_H), 0)
    mask_draw = ImageDraw.Draw(mask)
    needs_veil = False

    for e in text_elements:
        tx, ty, tw, th = [int(round(v)) for v in e['box']]
        region = gray.crop((tx, ty, min(CANVAS_W, tx + tw), min(CANVAS_H, ty + th)))
        hist = region.histogram()
        total_px = max(1, sum(hist))
        stat = ImageStat.Stat(region)
        std_lum = stat.stddev[0] if stat.stddev else 0.0

        text_lum = rel_luminance(hex_to_rgb(e.get('color', '222222')))
        dark_text = text_lum < 128

        if dark_text and veil_lum >= 140:
            # Count dark intruding pixels (luminance < 175) inside a light-paper text zone.
            intruding_ratio = sum(hist[:175]) / total_px
            severe_ratio = sum(hist[:135]) / total_px
        elif not dark_text and veil_lum < 115:
            # Light text on dark backdrop: count bright intruding pixels (luminance > 95).
            intruding_ratio = sum(hist[96:]) / total_px
            severe_ratio = sum(hist[140:]) / total_px
        else:
            intruding_ratio = 0.0
            severe_ratio = 0.0

        if intruding_ratio > 0.03 or severe_ratio > 0.008 or std_lum > 26.0:
            needs_veil = True
            strength = min(0.84, max(0.54, 0.48 + severe_ratio * 1.4 + intruding_ratio * 0.5 + max(0.0, std_lum - 24.0) / 140.0))
            alpha_val = int(round(255 * strength))
            pad = 26
            x0 = max(0, tx - pad)
            y0 = max(0, ty - pad)
            x1 = min(CANVAS_W, tx + tw + pad)
            y1 = min(CANVAS_H, ty + th + pad)
            mask_draw.rounded_rectangle((x0, y0, x1, y1), radius=32, fill=alpha_val)

    if not needs_veil:
        return source_path

    feathered = mask.filter(ImageFilter.GaussianBlur(radius=34))
    veil_layer = Image.new('RGB', (CANVAS_W, CANVAS_H), veil_rgb)
    protected = Image.composite(veil_layer, canvas, feathered)
    cache_dir.mkdir(parents=True, exist_ok=True)
    out_path = cache_dir / f"bg-veiled-{page['id']}.png"
    protected.save(out_path, format='PNG')
    return out_path


def prepare_paper_blended_foreground(source_path, element, cache_dir):
    """Converts a uniform-backdrop foreground illustration or wordmark (on EITHER light or dark
    solid backgrounds) into a soft-edged transparent RGBA PNG via interquartile perimeter matte
    estimation, so scientific specimens, glowing dark-mode structures, watercolor vignettes, and
    display wordmarks blend seamlessly without rectangular boxes.
    """
    from PIL import Image

    is_wordmark = element.get('type') == 'wordmark'
    mode = element.get('blend', 'auto-matte' if is_wordmark else 'normal')
    if mode == 'normal':
        return source_path

    with Image.open(source_path) as raw:
        rgba = raw.convert('RGBA')

    iw, ih = rgba.size
    pixels = rgba.load()

    # Sample 12 perimeter points across corners and borders, then take the interquartile
    # middle 6 by luminance so outlier strokes (dark on light OR bright glow on dark) never skew the matte reference.
    sample_coords = [
        (0, 0),
        (iw - 1, 0),
        (0, ih - 1),
        (iw - 1, ih - 1),
        (iw // 4, 0),
        (iw // 2, 0),
        ((iw * 3) // 4, 0),
        (iw // 4, ih - 1),
        (iw // 2, ih - 1),
        ((iw * 3) // 4, ih - 1),
        (0, ih // 2),
        (iw - 1, ih // 2),
    ]
    sorted_perimeter = sorted((pixels[cx, cy][:3] for cx, cy in sample_coords), key=rel_luminance)
    mid_samples = sorted_perimeter[3:9]
    sr = sum(c[0] for c in mid_samples) / len(mid_samples)
    sg = sum(c[1] for c in mid_samples) / len(mid_samples)
    sb = sum(c[2] for c in mid_samples) / len(mid_samples)

    feather_x = max(4.0, iw * 0.045)
    feather_y = max(4.0, ih * 0.045)

    low_thresh = 16.0 if is_wordmark else 10.0
    high_thresh = 76.0 if is_wordmark else 58.0
    ramp = high_thresh - low_thresh

    for y in range(ih):
        ey = min(1.0, y / feather_y, (ih - 1 - y) / feather_y)
        for x in range(iw):
            ex = min(1.0, x / feather_x, (iw - 1 - x) / feather_x)
            edge_fade = max(0.0, min(1.0, min(ex, ey)))
            r, g, b, a = pixels[x, y]
            # Color distance from paper background determines ink/pigment opacity.
            dist = max(abs(r - sr), abs(g - sg), abs(b - sb))
            if dist <= low_thresh:
                ink_alpha = 0.0
            elif dist >= high_thresh:
                ink_alpha = 1.0
            else:
                ink_alpha = (dist - low_thresh) / ramp
            new_a = int(round(a * ink_alpha * edge_fade))
            pixels[x, y] = (r, g, b, new_a)

    cache_dir.mkdir(parents=True, exist_ok=True)
    digest_tag = hashlib.sha256(f"{source_path}:{element['id']}:{mode}".encode()).hexdigest()[:12]
    out_path = cache_dir / f"fg-blend-{element['id']}-{digest_tag}.png"
    rgba.save(out_path, format='PNG')
    return out_path


def apply_srgb_opacity(xml_parent, opacity):
    from pptx.oxml.xmlchemy import OxmlElement

    if opacity >= 1.0:
        return
    srgb = xml_parent.find('.//{http://schemas.openxmlformats.org/drawingml/2006/main}srgbClr')
    if srgb is not None:
        alpha = OxmlElement('a:alpha')
        alpha.set('val', str(int(round(opacity * 100000))))
        srgb.append(alpha)


def render_deck(spec, assets, root, output):
    from pptx import Presentation
    from pptx.util import Inches, Pt
    from pptx.dml.color import RGBColor
    from pptx.enum.text import PP_ALIGN, MSO_AUTO_SIZE
    from pptx.enum.shapes import MSO_CONNECTOR, MSO_SHAPE
    from pptx.oxml.xmlchemy import OxmlElement
    from PIL import Image

    deck = Presentation()
    deck.slide_width = Inches(13.333333)
    deck.slide_height = Inches(7.5)
    unit = lambda v: round(v * int(deck.slide_width) / CANVAS_W)
    composite_cache = output.parent / '_composited'

    for page in spec['pages']:
        slide = deck.slides.add_slide(deck.slide_layouts[6])
        slide.background.fill.solid()
        slide.background.fill.fore_color.rgb = RGBColor.from_string(page.get('background', 'FFFFFF'))
        backdrop = (
            [
                {
                    'id': 'page-background',
                    'type': 'image',
                    'box': [0, 0, CANVAS_W, CANVAS_H],
                    'fit': 'cover',
                    'assetId': page['backgroundImage']['assetId'],
                    '_isBackdrop': True,
                }
            ]
            if page.get('backgroundImage')
            else []
        )
        for e in backdrop + page['elements']:
            if e['type'] == 'line':
                x1, y1 = e['from']
                x2, y2 = e['to']
                shape = slide.shapes.add_connector(
                    MSO_CONNECTOR.STRAIGHT, unit(x1), unit(y1), unit(x2), unit(y2)
                )
                shape.line.color.rgb = RGBColor.from_string(e.get('color', '666666'))
                shape.line.width = Pt(e.get('width', 2) / 2.0)
                apply_srgb_opacity(shape._element.spPr, e.get('opacity', 1.0))
                shape._element.spPr.append(OxmlElement('a:effectLst'))
                shape.name = e['id']
                continue
            x, y, w, h = e['box']
            coords = [unit(v) for v in (x, y, w, h)]
            if e['type'] == 'text':
                shape = slide.shapes.add_textbox(*coords)
                frame = shape.text_frame
                frame.clear()
                frame.word_wrap = True
                frame.auto_size = MSO_AUTO_SIZE.NONE
                frame.margin_left = frame.margin_right = frame.margin_top = frame.margin_bottom = 0
                for i, line in enumerate(e['text'].split('\n')):
                    para = frame.paragraphs[0] if i == 0 else frame.add_paragraph()
                    para.text = line
                    para.alignment = {'left': PP_ALIGN.LEFT, 'center': PP_ALIGN.CENTER, 'right': PP_ALIGN.RIGHT}[
                        e.get('align', 'left')
                    ]
                    para.space_before = para.space_after = Pt(0)
                    para.line_spacing = e.get('lineSpacing', 1.2)
                    para.font.name = e['font']
                    para.font.size = Pt(e['fontSize'] / 2)
                    para.font.bold = e.get('bold', False)
                    if 'italic' in e:
                        para.font.italic = e['italic']
                    para.font.color.rgb = RGBColor.from_string(e.get('color', '222222'))
                    apply_srgb_opacity(para.font._element, e.get('opacity', 1.0))
                    if 'letterSpacing' in e:
                        para.font._element.set('spc', str(int(round(e['letterSpacing'] * 50))))
                    # Set East Asian font explicitly; do not let Office choose a different CJK face.
                    ea = OxmlElement('a:ea')
                    ea.set('typeface', e['font'])
                    para.font._element.append(ea)
            elif e['type'] == 'rect':
                shape = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, *coords)
                shape.fill.solid()
                shape.fill.fore_color.rgb = RGBColor.from_string(e.get('fill', 'FFFFFF'))
                apply_srgb_opacity(shape._element.spPr, e.get('opacity', 1.0))
                shape.line.fill.background()
                shape._element.spPr.append(OxmlElement('a:effectLst'))
            else:
                raw_path = confined(root, assets[e['assetId']]['path'])
                if e.get('_isBackdrop'):
                    path = apply_feathered_readability_veil(raw_path, page, composite_cache)
                else:
                    path = prepare_paper_blended_foreground(raw_path, e, composite_cache)
                with Image.open(path) as im:
                    iw, ih = im.size
                if e.get('fit', 'contain') == 'contain':
                    scale = min(w / iw, h / ih)
                    aw, ah = iw * scale, ih * scale
                    shape = slide.shapes.add_picture(
                        str(path), unit(x + (w - aw) / 2), unit(y + (h - ah) / 2), unit(aw), unit(ah)
                    )
                else:
                    shape = slide.shapes.add_picture(str(path), *coords)
                    if abs((iw / ih) - (w / h)) > 1e-6:
                        if iw / ih > w / h:
                            crop = (1 - (w / h) / (iw / ih)) / 2
                            shape.crop_left = shape.crop_right = crop
                        else:
                            crop = (1 - (iw / ih) / (w / h)) / 2
                            shape.crop_top = shape.crop_bottom = crop
                if e['type'] == 'wordmark':
                    shape._element.nvPicPr.cNvPr.set('descr', e['text'].strip())
            shape.name = e['id']

    temp = output.with_suffix('.tmp.pptx')
    deck.save(temp)
    os.replace(temp, output)


def office_preview(deck, destination, count):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'skills/ppt-layout-analyzer/scripts'))
    from render import Renderers

    destination.mkdir(parents=True, exist_ok=True)
    renderer = Renderers(pixels=1920)
    if not renderer.probe_com():
        raise ValueError('PowerPoint renderer unavailable; PPT saved. Install renderer and retry build; do not regenerate assets')
    renderer.office('-Source', str(deck), '-Destination', str(destination), '-Pixels', '1920', timeout=300)
    report = read(destination / 'render.json')
    if report.get('errors') or report.get('count') != count:
        raise ValueError('PowerPoint rendering incomplete')
    return [destination / f'page-{i}.png' for i in range(1, count + 1)]


def arguments():
    parser = argparse.ArgumentParser(description='Design-first PPT; see DESIGN.md for the layout schema')
    parser.add_argument('--project', required=True)
    sub = parser.add_subparsers(dest='action', required=True)
    sub.add_parser('status')
    p = sub.add_parser('plan')
    p.add_argument('--spec', type=Path, required=True)
    for name in ('approve-design', 'approve-preview'):
        p = sub.add_parser(name)
        p.add_argument('--fingerprint', required=True)
        p.add_argument('--user-confirmed', action='store_true')
    p = sub.add_parser('claim')
    p.add_argument('--id', required=True)
    p = sub.add_parser('assets')
    p.add_argument('--manifest', type=Path, required=True)
    sub.add_parser('build')
    return parser.parse_args()


def main():
    args = arguments()
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', args.project):
        raise ValueError('Invalid project')
    root = Path(__file__).parent / 'runs' / args.project
    pipeline = Pipeline(root)
    if args.action == 'plan':
        result = pipeline.plan(read(args.spec))
    elif args.action == 'status':
        result = pipeline.status()
    elif args.action.startswith('approve-'):
        if not args.user_confirmed:
            raise ValueError('Explicit current fingerprint confirmation required')
        result = pipeline.approve(args.fingerprint, args.action == 'approve-preview')
    elif args.action == 'claim':
        result = pipeline.claim(args.id)
    elif args.action == 'assets':
        result = pipeline.assets(read(args.manifest))
    else:
        result = pipeline.build()
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    main()
