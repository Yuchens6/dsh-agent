"""Content mode for the existing PPT template planner."""

from collections import Counter, defaultdict
from hashlib import sha256
import json
from math import ceil
from pathlib import Path
import re

from content_fit import (DATA_VISUALS, DIAGRAMS, VISUAL_SIGNALS, area, capacity, chars, glyphs,
                         group_hint, height, image_fit, overlap, place_text, position_constraints,
                         split, step_hint, text_chunks, visual_fits, width)
from library import index_signals, structure_similarity
from plan import add_table, layout_page, slots_for, workspace_path


REVISION = "ppt-content-layout/v1"
ALGORITHM_FILES = ("content_plan.py", "content_fit.py", "library.py", "plan.py")
PREFERRED = {
    "cover": ("封面页",), "agenda": ("目录页", "多栏内容页"),
    "section_intro": ("章节页", "核心观点页"), "comparison": ("对比分析页", "多栏内容页"),
    "data_trend": ("数据图表页",), "data_breakdown": ("数据图表页", "对比分析页"),
    "data_table": ("数据图表页", "多栏内容页"), "process": ("流程图页", "逻辑关系页"),
    "timeline": ("时间轴页", "流程图页"), "summary": ("总结页", "多栏内容页", "核心观点页"),
    "source_note": ("纯文字页", "多栏内容页"), "case_study": ("案例展示页", "图文页", "多栏内容页"),
    "narrative": ("纯文字页", "核心观点页", "图文页"), "mixed_content": ("图文页", "多栏内容页"),
}
RELATION_TYPES = {
    "parallel": ("多栏内容页",), "comparison": ("对比分析页", "多栏内容页"),
    "claim_evidence": ("核心观点页", "图文页", "多栏内容页"), "definition": ("核心观点页", "纯文字页"),
    "part_to_whole": ("逻辑关系页", "多栏内容页"), "composition": ("逻辑关系页", "多栏内容页"),
    "hierarchy": ("逻辑关系页", "多栏内容页"), "cause_effect": ("逻辑关系页", "流程图页", "多栏内容页"),
    "problem_solution": ("对比分析页", "多栏内容页"), "progression": ("流程图页", "多栏内容页"),
    "process": ("流程图页", "逻辑关系页"), "trend": ("数据图表页", "时间轴页"),
    "chronology": ("时间轴页", "流程图页"),
}
VISUAL_TYPES = {"timeline": ("时间轴页",), "flowchart": ("流程图页",), "relationship_diagram": ("逻辑关系页",)}
TYPE_LABELS = dict(zip(
    ("table", "line_chart", "bar_chart", "pie_chart", "scatter_chart", "area_chart", "timeline",
     "flowchart", "relationship_diagram", "metric", "decoration"),
    ("表格", "折线图", "条形／柱状图", "构成图", "散点图", "面积图", "时间轴", "流程图", "关系图", "关键指标", "装饰")))
RELATION_LABELS = dict(zip(
    ("parallel", "comparison", "claim_evidence", "definition", "part_to_whole", "composition", "hierarchy",
     "cause_effect", "problem_solution", "progression", "process", "trend", "chronology"),
    ("并列", "对比", "主张与证据", "定义", "整体与组成", "构成", "层级", "因果", "问题与方案", "递进", "流程", "趋势", "时序")))
FIRST_PASS, EXPANDED_PASS = 5, 15


def digest(path):
    return sha256(Path(path).read_bytes()).hexdigest()


def fingerprint(value):
    return sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False).encode("utf-8")).hexdigest()


def engine_version():
    directory = Path(__file__).parent
    return fingerprint({name: digest(directory / name) for name in ALGORITHM_FILES})


def inventory(project, dataset, usage, index):
    if (usage["content_fingerprint"] != dataset["fingerprint"] or usage["content_version"] != dataset["version"]
            or usage["asset_index_sha256"] != dataset["input_artifact_sha256"]["assets"]):
        raise ValueError("素材使用计划与当前逐页内容或素材索引版本不一致")
    assets = {item["asset_id"]: item for item in index["assets"]}
    seen, per_page = set(), defaultdict(list)
    for row in usage["assets"]:
        key = row["asset_id"]
        if key in seen:
            raise ValueError(f"素材使用计划包含重复编号 {key}")
        seen.add(key)
        placements = row["placements"]
        if not placements and not row["required"]:
            continue
        asset = assets.get(key)
        if (not asset or not placements or not row["available"] or row["category"] != "content"
                or asset["category"] != "content"):
            raise ValueError(f"素材用途不符合当前内容计划 {key}")
        resolved = project.output(asset["path"])
        if not resolved.is_file() or digest(resolved) != asset["sha256"]:
            raise ValueError(f"素材原件缺失或哈希不一致 {key}")
        for use in placements:
            if (use["asset_id"] != key or use["usage_mode"] != row["usage_mode"]
                    or any(use[a] != asset[a] for a in ("sha256", "width", "height"))):
                raise ValueError(f"素材使用计划与素材原件登记不一致 {key}")
            per_page[use["page_id"]].append(use)
    page_ids = {page["page_id"] for page in dataset["pages"]}
    if per_page.keys() - page_ids:
        raise ValueError("素材使用计划含不存在的页面")
    for page in dataset["pages"]:
        key = page["page_id"]
        expected = page["assets"]
        if len({use["asset_id"] for use in expected}) != len(expected) or {
            use["asset_id"]: use for use in per_page[key]
        } != {use["asset_id"]: use for use in expected}:
            raise ValueError(f"{key} 的逐页内容与素材使用计划不一致")
    return assets


def notes_list(value):
    return [value] if isinstance(value, str) else list(value or [])


def requirements_for(manifest):
    inputs = manifest["requirements"]
    return {key: inputs[key] for key in ("production_requirements", "special_content_requirements", "visual_style")
            if inputs.get(key)}


def profile(page, assets, requirements):
    images, visuals, reconstruction = [], [], []
    global_notes = [note for field, values in requirements.items() if field != "visual_style"
                    for note in notes_list(values)]
    for use in page["assets"]:
        asset = assets[use["asset_id"]]
        if use["usage_mode"] == "data_reconstruction":
            reconstruction.append({**use, "original_path": asset["path"]})
            continue
        text = use["role"] + " " + asset["role"]
        importance = ("logo" if re.search(r"logo|标志|标识", text, re.I) else
                      "data_image" if re.search(r"趋势图|数据图|营收图|统计图|图表", text) else "content_image")
        noun = r"logo|标志|标识" if importance == "logo" else r"原图|配图|图片|图表|素材"
        relevant = [note for note in [*page.get("notes", []), *global_notes] if re.search(noun, note, re.I)]
        images.append({**use, "original_path": asset["path"], "importance": importance,
                       "ratio": use["width"] / use["height"] if use["width"] and use["height"] else None,
                       "positions": position_constraints([use["role"], *use["special_requirements"], *relevant])})
    for i, visual in enumerate(page["visuals"]):
        if visual["kind"] == "ai_image":
            images.extend({"visual_index": i, "sequence": n + 1, "importance": "content_image", "positions": [],
                           "usage_mode": "future_ai_image", "role": visual["purpose"]}
                          for n in range(visual["count"]))
        else:
            visuals.append({**visual, "index": i})
    if page["image_count"] != len(images):
        raise ValueError(f'{page["page_id"]} 的图片数与逐页素材、视觉需求不一致')
    if (not visuals and page["page_type"].startswith("data_") and len(page["numbers"]) == 1
            and not any(item["importance"] == "data_image" for item in images)):
        visuals.append({"kind": "metric", "index": None, "purpose": "突出已确认的单项指标",
                        "data": {"values": page["numbers"]}})
    strong = [item for item in visuals if item["kind"] != "decoration"]
    preferred = list(PREFERRED.get(page["page_type"], ()))
    for item in strong:
        preferred[:0] = VISUAL_TYPES.get(item["kind"], ("数据图表页",))
    if images:
        preferred[:0] = ["多图展示页" if len(images) > 1 else "图文页"] if not strong else []
    relations = page["relationships"]
    types = [*preferred, *RELATION_TYPES.get(relations["primary"], ()),
             *(kind for relation in relations["secondary"] for kind in RELATION_TYPES.get(relation, ()))]
    if page["page_type"] == "cover":
        types = ["封面页"]
    else:
        types.extend(("多栏内容页", "纯文字页", "核心观点页", "案例展示页"))
    return {"page": page, "images": images, "visuals": strong, "decorations": [
                {"visual_pointer": f'/visuals/{item["index"]}', "region": "随风格规范适配，避开内容槽"}
                for item in visuals if item["kind"] == "decoration"],
            "reconstructions": reconstruction, "types": list(dict.fromkeys(types)), "chunks": text_chunks(page)}


def candidate_pool(library, need, preferences):
    page, pictures, visuals = need["page"], need["images"], need["visuals"]
    group_count = len(page["groups"])
    total = page["display_text_quantity"]["characters"]
    group = {item["layout_id"]: item for kind in need["types"] for item in library.matching(kind)}
    options, reasons = [], Counter()
    for entry in group.values():
        label = " ".join((entry["name"], *entry.get("tags", []), entry.get("composition", "")))
        kind = entry["primary_type"]
        count = entry.get("image_count", 0)
        bridge = len(pictures) - count == 1 and len(pictures) == 1 and bool(visuals) and (
            pictures[0]["importance"] == "logo" or (pictures[0]["importance"] == "data_image"
            and re.search(VISUAL_SIGNALS["line_chart"], label)))
        signals = {name for name, pattern in VISUAL_SIGNALS.items() if re.search(pattern, label)}
        if entry.get("suggested_max_chars", total) < total:
            reasons["版式全页建议字量不足"] += 1
            continue
        if len(pictures) > count and not bridge:
            reasons["版式登记的图片槽不足"] += 1
            continue
        if not pictures and count and not visuals:
            reasons["结构依赖本页没有的配图"] += 1
            continue
        if not visuals and kind in ("数据图表页", "流程图页", "时间轴页") and not pictures:
            continue
        group_capacity = group_hint(entry["name"]) or group_hint(label)
        coverage = sum(item["kind"] in signals for item in visuals)
        preferred_type = next((i for i, name in enumerate(need["types"]) if name == kind), len(need["types"]))
        text_only = not visuals and not pictures
        score = (18 * coverage - 3.5 * preferred_type + (3 if count == len(pictures) else 0)
                 - 2 * abs(count - len(pictures)) + (3 if bridge else 0))
        if group_count and group_capacity:
            local_weight = 3.5 if text_only or not visuals else 1.6
            score += 5 if group_count == group_capacity else -local_weight * abs(group_count - group_capacity)
        if text_only and kind == "逻辑关系页" and page["relationships"]["primary"] == "cause_effect":
            score += 6 if re.search(r"汇聚|汇入|聚合", label) else 0
            score -= 8 if re.search(r"分岔|发散|分支", entry["name"]) else 0
            # A text-only factor analysis can state its shared outcome in the lead-in.
            score -= 9 if group_capacity != group_count else 0
        if text_only and kind == "多栏内容页" and page["relationships"]["primary"] == "cause_effect":
            score += 11 if group_capacity == group_count else 0
        if any(item["kind"] == "bar_chart" for item in visuals):
            score += 10 if re.search(r"横向条形图|分组柱状图", label) else 0
            score -= 22 if re.search(r"堆叠|百分比", entry["name"]) else 0
        if any(item["importance"] == "logo" for item in pictures) and "relationship_diagram" in signals:
            score += 10 if re.search(r"上部.*下方|上部.*下部|上层.*下层", entry["name"]) else 0
        for item in visuals:
            if item["kind"] == "flowchart":
                count = len(re.split(r"\s*(?:→|->|➝|⇒)\s*", item["subject"]))
                steps = step_hint(entry["name"])
                if count > 1:
                    score -= 5 * abs(count - steps) if steps else 0
                    score -= 25 if re.search(r"分支|分岔|汇聚|发散", entry["name"]) else 0
        if text_only and kind == "对比分析页" and re.search(VISUAL_SIGNALS["bar_chart"], label):
            score -= 20
        if pictures and not visuals:
            if any(item.get("ratio", 0) >= 1.7 for item in pictures if item.get("ratio")):
                score += 12 if re.search(r"底图|横幅|横图|横向|上图|图在上|宽图|通栏图", label) else 0
            if re.search(r"设备屏幕|圆形主图|斜裁|设备主图", label):
                score -= 8
        density = {"low": "低", "medium": "中", "high": "高"}[page["density"]]
        score += 1.5 if density == entry.get("density") else 0
        score += 1.3 * sum(word in label for word in preferences.get("prefer_tags", []))
        score -= 2.5 * sum(word in label for word in preferences.get("avoid_tags", []))
        options.append((score, entry))
    return sorted(options, key=lambda item: (-item[0], item[1]["layout_id"])), reasons


def anchors(spec):
    result = []
    for slot in slots_for(spec, spec["primary_type"]):
        role, desc = slot["role"], slot["position"]
        kind = slot["kind_hint"]
        raw = slot["bbox_ltrb"]
        item = {"id": slot["slot_id"], "box": [max(.045, raw[0]), raw[1], min(.955, raw[2]), min(.95, raw[3])],
                "role": role, "kind": kind, "label": role + " " + desc}
        item["signals"] = {key for key, pattern in VISUAL_SIGNALS.items() if re.search(pattern, role)}
        if kind == "diagram" or spec["primary_type"] in ("流程图页", "时间轴页", "逻辑关系页"):
            item["signals"] |= {key for key in DIAGRAMS if re.search(VISUAL_SIGNALS[key], desc)}
        if re.search(r"主张板|主张与导语", role):
            item["kind"] = "text"
        result.append(item)
    return result


def text_anchors(regions, covered):
    return [row for row in regions if not any(overlap(row["box"], item) for item in covered)
            and row["kind"] in ("text", "mixed", "title")
            and not (row["signals"] & (DATA_VISUALS | {"metric"}))
            and not re.search(r"底面|背景|^内容带$|编号轴|^眉标$|^图例|分隔线|定位圆|^节点内", row["role"])]


def fit_title(page, regions, *, cover=False):
    titles = [row for row in regions if row["kind"] == "title" and "标题" in row["role"]]
    available = titles if cover else [row for row in titles if row["box"][1] <= .34]
    box = list(available[0]["box"]) if available else [.07, .048, .93, .188]
    per_line, lines = capacity(box, title=True)
    required = ceil(glyphs(page["title"]) / max(1, per_line))
    adjustments = []
    if not available:
        if any(overlap(box, row["box"]) for row in regions):
            adjustments.append("在构图上方为标题预留独立区域，主体槽向下让位")
    elif required > min(lines, 2) or not cover and box[1] > .16:
        box = [min(box[0], .10), box[1] if cover else .052, max(.9, box[2]),
               max(.49, box[3]) if cover else .192]
        adjustments.append("加宽标题区域并为长标题预留换行")
    per_line, lines = capacity(box, title=True)
    required = ceil(glyphs(page["title"]) / max(1, per_line))
    if required > min(lines, 2):
        return None, adjustments
    return {"kind": "title", "role": "标题", "bbox_ltrb": box, "content_pointers": ["/title"],
            "source_layout_slots": [available[0]["id"]] if available else [],
            "required_lines": required, "available_lines": min(lines, 2)}, adjustments


def visual_anchors(visual, regions, page_type):
    kind = visual["kind"]
    exact = [row for row in regions if kind in row["signals"]]
    if exact:
        return exact
    if kind in DATA_VISUALS:
        return [row for row in regions if row["kind"] == "chart" and not row["signals"] & DATA_VISUALS
                and re.search(r"图表区|图表主体|绘图区", row["role"])]
    if kind in DIAGRAMS and page_type in ("逻辑关系页", "流程图页", "时间轴页"):
        return [row for row in regions if row["kind"] == "diagram" and not row["signals"] & (DIAGRAMS - {kind})]
    return []


def image_anchors(regions, count):
    rows = [row for row in regions if row["kind"] == "image" and not row["signals"] & DATA_VISUALS]
    rows = [row for row in rows if not re.fullmatch(r"(?:满幅|满版|全幅|整页)背景", row["role"])]
    if len(rows) == 1 and count > 1 and re.search(r"双图|三图|四图|多图|图组|照片组|配图", rows[0]["label"]):
        row = rows[0]
        horizontal = not re.search(r"竖排|上下|上、中、下", row["label"])
        rows = [{**row, "box": box} for box in split(row["box"], count, horizontal)]
    return rows


def allocate_images(items, rows, ratio):
    if not items:
        return []
    choices = []
    for item in items:
        local = [(area(fitted["visible_bbox_ltrb"]) / area(row["box"]), i, row, fitted)
                 for i, row in enumerate(rows) if (fitted := image_fit(item, row["box"], ratio))]
        if not local:
            return None
        choices.append(sorted(local, key=lambda entry: -entry[0]))

    def search(cursor, used, plan):
        if cursor == len(items):
            return list(plan)
        for _, index, row, fit in choices[cursor]:
            if index not in used:
                found = search(cursor + 1, used | {index}, [*plan, (items[cursor], row, fit)])
                if found is not None:
                    return found
        return None

    return search(0, set(), [])


def region(box, parent=None):
    return {"box": box, "id": parent["id"] if parent else None, "role": parent["role"] if parent else "",
            "label": parent["label"] if parent else ""}


def adapt_single(visual_row, image_row, visual, image, header_bottom):
    """Build alternative proportions around the structure's most important anchor."""
    main = visual_row or image_row
    if not main:
        return
    base = main["box"]
    top = max(.217, header_bottom + .02)
    if visual and image and image["importance"] == "logo":
        for left in (True, False):
            logo, desc = ([.07, top, .27, top + .19], [.31, top, .93, .49]) if left else (
                          [.73, top, .93, top + .19], [.07, top, .69, .49])
            yield ([region([.09, .51, .91, .91], main)], [region(logo, image_row)], [desc],
                   "保留上部解读、下部关系图，在解读侧边增加独立标识槽")
        return
    if visual and image and image["importance"] == "data_image" and visual["kind"] == "table":
        yield ([region([.07, .665, .93, .93], visual_row)],
               [region([.351, top, .94, .642], image_row)], [[.07, top + .025, .326, .622]],
               "保留上方左解读右趋势、下方通栏明细，将趋势区改为独立原图槽并加宽")
        yield ([region([.07, .69, .93, .94], visual_row)],
               [region([.08, .30, .92, .665], image_row)], [[.07, top, .93, .276]],
               "保留上趋势下明细的结构，原图与表格通栏分带")
        return
    if visual and not image:
        kind = visual["kind"]
        side = (base[0] + base[2]) >= 1
        side_by_side, stacked = [], []
        for boundary in (.40, .45, .35):
            plot, desc = ([boundary + .018, top + .035, .94, .92], [.07, top + .035, boundary, .89])
            if not side:
                plot, desc = ([.06, top + .035, 1 - boundary - .018, .92],
                              [1 - boundary, top + .035, .93, .89])
            side_by_side.append(([region(plot, main)], [], [desc], f"沿横向重新分配{TYPE_LABELS[kind]}与解读宽度"))
        for boundary in (.38, .43, .49, .55, .61):
            stacked.append(([region([.07, boundary + .018, .93, .93], main)], [], [[.07, top, .93, boundary]],
                            f"沿主内容区重新分配高度，解读居上，{TYPE_LABELS[kind]}占下方通栏"))
        yield from (side_by_side + stacked if kind == "bar_chart" else stacked + side_by_side)
    if image and not visual:
        side = (base[0] + base[2]) >= 1
        bottom = (base[1] + base[3]) >= 1.14
        if bottom and image.get("ratio", 0) >= 1.6:
            pic, upper, aside = ([.47, .58, .94, .92], [.07, top, .93, .555], [.07, .58, .44, .91])
            if not side:
                pic, aside = ([.06, .58, .53, .92], [.56, .58, .93, .91])
            yield ([], [region(pic, main)], [upper, aside], "保留底部横幅图，展开上方说明和相邻要点区域")
        for boundary in (.40, .47, .54):
            pic, desc = ([boundary + .025, top + .03, .94, .92], [.07, top + .03, boundary, .91])
            if not side:
                pic, desc = ([.06, top + .03, 1 - boundary - .025, .92],
                             [1 - boundary, top + .03, .93, .91])
            yield ([], [region(pic, main)], [desc], "保留图文左右关系，调整图文分界以容纳原比例图与完整正文")


def draft_regions(spec, need, ratio):
    page, images, visuals = need["page"], need["images"], need["visuals"]
    slots = anchors(spec)
    title, edits = fit_title(page, slots, cover=page["page_type"] == "cover")
    if title is None:
        return None, "标题在两行内无法容纳"
    header = title["bbox_ltrb"]
    vrows = []
    for visual in visuals:
        if (visual["kind"] == "flowchart" and re.search(r"→|->|➝|⇒", visual["subject"])
                and re.search(r"分支|分岔|汇聚|发散", spec["name"])):
            return None, "串行流程与来源版式的分支方向冲突"
        possible = [row for row in visual_anchors(visual, slots, spec["primary_type"])
                    if row not in vrows and not any(overlap(row["box"], used["box"]) for used in vrows)]
        if not possible:
            return None, f'缺少{TYPE_LABELS[visual["kind"]]}的独立结构'
        vrows.append(max(possible, key=lambda item: area(item["box"])))
    irows = image_anchors(slots, len(images))
    if (len(images) == len(visuals) == 1 and not irows and images[0]["importance"] == "data_image"
            and visuals[0]["kind"] == "table"):
        irows = [row for row in slots if "line_chart" in row["signals"] and row not in vrows]
        if not irows:
            return None, "缺少可承接原始趋势图的区域"
    if len(irows) < len(images) and not (len(images) == len(visuals) == 1 and images[0]["importance"] == "logo"):
        return None, "没有足够的独立图片区域"
    blocked = [header, *(row["box"] for row in vrows), *(row["box"] for row in irows)]
    trows = text_anchors(slots, blocked)
    tboxes = [row["box"] for row in trows]
    native = (vrows, irows, tboxes, None)
    alternatives = []
    if len(visuals) <= 1 and len(images) <= 1 and (visuals or images):
        alternatives = adapt_single(vrows[0] if vrows else None, irows[0] if irows else None,
                                    visuals[0] if visuals else None, images[0] if images else None, header[3])
    if page["page_type"] == "cover" and not visuals and not images:
        top = header[3] + .025
        alternatives = [([], [], [[.15, top, .85, top + .078], [.13, top + .095, .87, .92]],
                         "保持中轴题组，扩大副题下方的说明区以保留全文")]
    if not images and not visuals and page["page_type"] != "cover" and tboxes:
        # Keep the library's horizontal or vertical group direction when reserving introduction space.
        start = max(.22, header[3] + .035)
        if len(page["groups"]) >= 2:
            vertical = len(tboxes) >= 2 and abs(tboxes[0][0] - tboxes[1][0]) < .1
            has_intro = bool(page["body"] or page["subtitle"])
            grouped = split([.08, start + (.125 if has_intro else 0), .92, .925], len(page["groups"]), not vertical)
            alternatives = [([], [], [[.08, start, .92, start + .105], *grouped],
                             "在同向分组上方增加导读，按实际分组数重排版式的并列区域")]
            if has_intro and (len(tboxes) <= len(page["groups"]) or
                              page["relationships"]["primary"] == "cause_effect"):
                # Prefer a separate lead-in when the source region count only covers the groups.
                alternatives.append(native)
                native = alternatives.pop(0)
        else:
            alternatives = [([], [], [[.09, start, .91, .9]], "沿用原文字区并扩大其阅读面积")]
    issue = "正文或分组在正常行高下超出文字槽"
    for chart_slots, picture_slots, text_boxes, adaptation in (native, *alternatives):
        chart_boxes = [row["box"] for row in chart_slots]
        if not all(visual_fits(item, box) for item, box in zip(visuals, chart_boxes)):
            issue = "图表、表格或关系结构所需面积不足"
            continue
        pictures = allocate_images(images, picture_slots, ratio)
        if pictures is None:
            issue = "原图比例、最小可视面积或指定位置无法满足"
            continue
        occupied = [header, *chart_boxes, *(fit["bbox_ltrb"] for _, _, fit in pictures)]
        if any(overlap(a, b) for i, a in enumerate(occupied) for b in occupied[i + 1:]):
            issue = "标题、图片或数据区域重叠"
            continue
        usable = [box for box in text_boxes if not any(overlap(box, other) for other in occupied)]
        usable.sort(key=lambda box: (round(box[1] / .085), box[0]))
        if not all(not overlap(a, b) for i, a in enumerate(usable) for b in usable[i+1:]):
            usable = [max(usable, key=area)]
        text = place_text(need["chunks"], usable)
        if text is None:
            issue = "正文或分组在正常行高下超出文字槽"
            continue
        for row in text:
            row["source_layout_slots"] = [anchor["id"] for anchor in trows if row["bbox_ltrb"] == anchor["box"]]
        changes = list(edits)
        if adaptation:
            changes.append(adaptation)
        for item, row in zip(visuals, chart_slots):
            if item["kind"] == "flowchart":
                steps = len(re.split(r"\s*(?:→|->|➝|⇒)\s*", item.get("subject", "")))
                original_steps = step_hint(spec["name"]) or step_hint(row["label"])
                if steps > 1 and original_steps and steps != original_steps:
                    changes.append(f"保留线性阅读方向，流程节点由来源结构的 {original_steps} 个改为正文给定的 {steps} 个")
        for item, row, fit in pictures:
            if fit["bbox_ltrb"] != row["box"] or re.search(r"圆裁|斜裁|裁切", row["label"]):
                changes.append(f'{item["role"]}使用等比矩形原图槽，按可视区调整原槽比例')
            if item.get("must_preserve_original") and row["id"] and re.search(
                    r"叠注|叠压|压角|覆盖", spec["name"] + row["label"]):
                changes.append("沿用图文位置，叠注移出原图可视区")
        return {"text": [title, *text], "pictures": pictures, "visuals": list(zip(visuals, chart_slots)),
                "adjustments": list(dict.fromkeys(changes)), "reflow": bool(adaptation)}, None
    return None, issue


def select(library, need, preferences, context, prior, previous):
    ranked, reasons = candidate_pool(library, need, preferences)
    old_id = (prior or {}).get("layout_id")
    if old_id:
        ranked.sort(key=lambda pair: pair[1]["layout_id"] != old_id)
    inspected = []
    accepted = []
    for index, (score, entry) in enumerate(ranked[:EXPANDED_PASS]):
        if index >= FIRST_PASS and accepted and (any(not choice[2]["reflow"] for choice in accepted) or index >= 8):
            break
        key = entry["layout_id"]
        inspected.append(key)
        spec = library.load(key)
        if spec is None:
            reasons["版式规范或参考路径未通过校验"] += 1
            continue
        draft, issue = draft_regions(spec, need, context["canvas_ratio"])
        if draft is None:
            reasons[issue] += 1
            continue
        if key == old_id:
            return spec, draft, inspected, reasons
        visual_reflow_penalty = 2 if need["visuals"] else 4
        alteration = int(draft["reflow"]) * visual_reflow_penalty + len(draft["adjustments"]) * .5
        # Penalize repetition only for otherwise viable candidates serving a different relationship.
        repetition = 0
        if previous and previous.get("section") == need["page"]["section"]:
            previous_spec = library.load(previous["layout_id"]) if previous.get("layout_id") else None
            if previous_spec and previous.get("relationships", {}).get("primary") != need["page"]["relationships"]["primary"]:
                repetition = 2 if structure_similarity(spec, previous_spec) >= .90 else 0
                if index_signals(entry) & index_signals(library.entries[previous["layout_id"]]):
                    repetition += .5
        accepted.append((score - alteration - repetition, spec, draft))
    if not accepted:
        return None, None, inspected, reasons
    _, spec, draft = max(accepted, key=lambda item: item[0])
    return spec, draft, inspected, reasons



def page_metadata(need, content_path):
    page = need["page"]
    return {"page_id": page["page_id"], "order": page["order"], "title": page["title"], "section": page["section"],
            "recommended_page_type": page["page_type"], "purpose": page["purpose"], "relationships": page["relationships"],
            "content_density": page["density"], "content_ref": {"path": content_path, "page_id": page["page_id"],
                "version": page["content_version"], "fingerprint": page["page_fingerprint"]},
            "content_groups": [{"pointer": f"/groups/{i}", "body_paragraphs": len(group["body"]),
                                "has_heading": bool(group["heading"]),
                                "characters": sum(chars(value) for value in [group["heading"] or "", *group["body"]])}
                               for i, group in enumerate(page["groups"])],
            "group_count": page["group_count"], "must_keep_ref": "/must_keep", "key_numbers_ref": "/numbers",
            "must_keep_count": len(page["must_keep"]), "number_count": len(page["numbers"]),
            "content_notes": page["notes"], "content_gaps_ref": "/gaps", "decorations": need["decorations"],
            "original_asset_ids": [item["asset_id"] for item in page["assets"]]}


def visual_plan(item, row, slot_id):
    data = item.get("data")
    result = {"kind": item["kind"], "label": TYPE_LABELS[item["kind"]], "purpose": item["purpose"],
              "slot_id": slot_id, "bbox_ltrb": row["box"], "source_layout_slots": [row["id"]],
              "content_pointer": f'/visuals/{item["index"]}' if item["index"] is not None else "/numbers"}
    if data:
        values, rows = data.get("values", []), data.get("rows", [])
        result.update(data_pointer=result["content_pointer"] + ("/data" if item["index"] is not None else ""),
                      units=list(dict.fromkeys(value["unit"] for value in values)) if values else [data.get("unit")],
                      source_block_ids=list(dict.fromkeys([*data.get("source_block_ids", []), *(
                          source for value in values for source in value["source_block_ids"])])),
                      data_shape=({"rows": len(rows), "columns": max(map(len, rows))} if rows else
                                  {"value_count": len(values)}),
                      fidelity="使用引用中的原值、单位、顺序、标签和关系")
        if item["kind"] == "bar_chart":
            result["display_variant"] = "horizontal_bars" if "条形" in row["label"] else "grouped_columns"
    else:
        result["fidelity"] = "遵循已确认的节点、方向及信息关系"
    return result


def image_plan(item, row, fit, slot_id):
    return {**fit, "slot_id": slot_id, "role": item["role"], "independent": True,
            "source_layout_slots": [row["id"]] if row["id"] else [],
            "position": "左至右、上至下的页面相对边界", "required_position": item["positions"],
            "importance": item["importance"], "usage_mode": item["usage_mode"], "asset_id": item.get("asset_id"),
            "original_path": item.get("original_path"), "asset_sha256": item.get("sha256"),
            "source_aspect_ratio": item.get("aspect_ratio"), "required": item.get("required", True),
            "must_preserve_original": item.get("must_preserve_original", False),
            "allow_crop": item.get("allow_crop", False), "crop_planned": False,
            "allow_recreation": item.get("allow_recreation", False),
            "ai_replacement_allowed": item.get("allow_recreation", False),
            "special_requirements": item.get("special_requirements", []),
            "visual_pointer": f'/visuals/{item["visual_index"]}' if "visual_index" in item else None,
            "sequence": item.get("sequence")}


def build_page(library, spec, draft, need, context, content_path):
    page = need["page"]
    original = layout_page(library, spec["primary_type"], spec, {}, context, [spec], examples=False)
    title = draft["text"][0]["bbox_ltrb"]
    text = page["display_text_quantity"]["characters"]
    visual_rows = [visual_plan(item, row, f"V{i:02d}") for i, (item, row) in enumerate(draft["visuals"], 1)]
    image_rows = [image_plan(item, row, fit, f"I{i:02d}")
                  for i, (item, row, fit) in enumerate(draft["pictures"], 1)]
    text_rows = [{**row, "slot_id": f"T{i:02d}"} for i, row in enumerate(draft["text"], 1)]
    preserved = sum(item["must_preserve_original"] for item in image_rows)
    basis = spec["text_capacity"]["suggested_max_chars"]
    logical = RELATION_LABELS.get(page["relationships"]["primary"], page["relationships"]["primary"])
    reasons = [original["layout_name"], f"以{logical}为主要关系", f"容纳 {text} 字和 {len(page['groups'])} 个正式内容组"]
    if visual_rows:
        reasons.append("为" + "、".join(dict.fromkeys(row["label"] for row in visual_rows)) + "预留独立区域")
    if image_rows:
        reasons.append(f"配置 {len(image_rows)} 个可替换图片槽，其中 {preserved} 个保留原图")
    source_slots = original["replaceable_elements"]
    changes = list(draft["adjustments"])
    used_ids = {source_id for item in [*text_rows, *visual_rows, *image_rows]
                for source_id in item["source_layout_slots"]}
    inactive = [slot["role"] for slot in source_slots if slot["slot_id"] not in used_ids
                and (slot["kind_hint"] == "chart" or slot["kind_hint"] == "image")]
    if inactive:
        changes.append("无对应展示需求的来源槽位取消分配，涉及" + "、".join(inactive))
    if changes:
        reasons.append(changes[-2] if inactive and len(changes) > 1 else changes[-1])
    effective_slots = [
        {"slot_id": item["slot_id"], "role": role, "kind_hint": kind, "bbox_ltrb": item["bbox_ltrb"],
         "position": "见归一化区域", "editable": editable, "field_hints": hints}
        for item, role, kind, editable, hints in (
            *((item, item["role"], item["kind"], "可编辑文字框", item["content_pointers"]) for item in text_rows),
            *((item, item["role"], "image", "等比独立图片框", []) for item in image_rows),
            *((item, item["label"], "chart" if item["kind"] in DATA_VISUALS else "diagram",
               "保留独立可编辑区域与真实引用", [item["content_pointer"]]) for item in visual_rows))
    ]
    original.update(page_metadata(need, content_path))
    source_structure = original["structure"]
    original.update(selection_reason="。".join(reasons) + "。", status="adapted" if changes else "selected",
                    source_structure=source_structure,
                    structure={"composition": "标题、正文、素材及图表按实际槽位布局",
                               "reading_order": [row["slot_id"] for row in effective_slots]},
                    source_layout_slots=source_slots, replaceable_elements=effective_slots,
                    source_spec_sha256=digest(library.path(library.entries[spec["layout_id"]]["spec"])),
                    text_regions=text_rows, visual_regions=visual_rows, image_slots=image_rows,
                    data_reconstruction=[{"asset_id": item["asset_id"], "original_path": item["original_path"],
                                          "sha256": item["sha256"], "visual_slots": [
                                              row["slot_id"] for row in visual_rows if row["kind"] in DATA_VISUALS]}
                                         for item in need["reconstructions"]],
                    image_count=len(image_rows), image_ratios=[
                        {"count": 1, "slot_ids": [item["slot_id"]],
                         "aspect_width_height": item["aspect_width_height"], "basis": "本页实际规划图片框"}
                        for item in image_rows],
                    text_capacity={**original["text_capacity"],
                                   "title_suggested_max_chars": capacity(title, title=True)[0] * text_rows[0]["available_lines"],
                                   "body_suggested_max_chars": basis - chars(page["title"]),
                                   "actual_title_chars": chars(page["title"]),
                                   "actual_body_chars": page["body_text_quantity"]["characters"],
                                   "actual_display_chars": text, "status": "fits",
                                   "line_basis": "正文与标题采用固定估算行高，逐框核对换行与分组完整性"},
                    layout_adjustments=changes, issues=[],
                    image_generation_requirements=[], editable_ppt_notes=[],
                    original_layout_type=spec["primary_type"])
    if page["page_type"] == "cover":
        original["style_adaptation"]["cover_role"] = "cover_design_input"
    return original


def gap_page(need, content_path, reasons):
    page = need["page"]
    issues = [{"message": label, "candidates": count} for label, count in reasons.most_common()]
    if not issues:
        issues = [{"message": "索引没有具备当前页面功能和素材结构的候选"}]
    return {**page_metadata(need, content_path), "page_type": need["types"][0],
            "layout_id": None, "layout_name": None, "spec_path": None, "reference_image_path": None,
            "status": "library_gap", "selection_reason": issues[0]["message"], "issues": issues,
            "replaceable_elements": [], "image_slots": [], "visual_regions": [], "text_regions": [],
            "image_count": 0, "expected_image_count": len(need["images"]), "image_ratios": [],
            "style_adaptation": {"status": "awaiting_layout"}, "layout_adjustments": [],
            "text_capacity": {"status": "unresolved", "actual_title_chars": chars(page["title"]),
                              "actual_body_chars": page["body_text_quantity"]["characters"],
                              "actual_display_chars": page["display_text_quantity"]["characters"]}}


def spec_current(library, page):
    key = page.get("layout_id")
    if not key:
        return page.get("status") == "library_gap"
    try:
        entry = library.entries[key]
        path = library.path(entry["spec"])
        library.path(str(Path(page["reference_image_path"]).relative_to(workspace_path(library.root))))
        return workspace_path(path) == page["spec_path"] and digest(path) == page.get("source_spec_sha256")
    except (KeyError, OSError, ValueError):
        return False


def effective_structure(page):
    return {"primary_type": page["page_type"], "image_count": page["image_count"],
            "regions": [{"role": {
                "title": "标题", "image": "图片", "chart": "图表", "diagram": "关系", "text": "正文"
            }[item["kind_hint"]], "bbox": item["bbox_ltrb"]} for item in page["replaceable_elements"]]}


def validate_plan(plan, needs, library):
    expected_order = [(item["page"]["page_id"], item["page"]["order"]) for item in needs]
    produced_order = [(item["page_id"], item["order"]) for item in plan["pages"]]
    if expected_order != produced_order:
        raise ValueError("版式计划页数或页序与当前内容不一致")
    for planned, need in zip(plan["pages"], needs):
        if planned["status"] == "library_gap":
            if planned["layout_id"] is not None:
                raise ValueError("版式缺口不可登记虚拟版式编号")
            continue
        if not spec_current(library, planned):
            raise ValueError(f'{planned["page_id"]} 的版式来源无法核验')
        pointers = ["/title", *(path for _, fields in need["chunks"] for path, _ in fields)]
        assigned = [path for row in planned["text_regions"] for path in row["content_pointers"]]
        if pointers != assigned or any(item["required_lines"] > item["available_lines"] for item in planned["text_regions"]):
            raise ValueError(f'{planned["page_id"]} 的正文分组或文字容量校验失败')
        slots = planned["image_slots"]
        if len(slots) != len(need["images"]) or len(planned["visual_regions"]) != len(need["visuals"]):
            raise ValueError(f'{planned["page_id"]} 的图片或图表槽位未分配齐全')
        for row, expected in zip(slots, need["images"]):
            if row["asset_id"] != expected.get("asset_id") or row["asset_sha256"] != expected.get("sha256"):
                raise ValueError("原始图片编号或哈希绑定失效")
            if not row["independent"] or row["stretch_allowed"] or row["crop_planned"]:
                raise ValueError("图片槽位的独立或保真设置异常")
            if expected.get("must_preserve_original") and (
                    row["fit"] != "contain" or row["ai_replacement_allowed"] or not row["must_preserve_original"]):
                raise ValueError("必须保留原图的素材未满足保真要求")
            if expected.get("ratio"):
                box = row["visible_bbox_ltrb"]
                rendered_ratio = width(box) * plan["inputs"]["canvas_ratio"] / height(box)
                if abs(rendered_ratio - expected["ratio"]) > .00001:
                    raise ValueError("图片槽位未保留原图比例")
        for row, expected in zip(planned["visual_regions"], need["visuals"]):
            if (row["kind"] != expected["kind"] or not visual_fits(expected, row["bbox_ltrb"])
                    or row["content_pointer"] != (f'/visuals/{expected["index"]}' if expected["index"] is not None
                                                   else "/numbers")):
                raise ValueError("图表或图示类型、容量、原始引用与已确认需求不一致")
        boxes = [row["bbox_ltrb"] for row in planned["replaceable_elements"]]
        if any(not (0 <= a < c <= 1 and 0 <= b < d <= 1) for a,b,c,d in boxes) or any(
                overlap(a, b) for i, a in enumerate(boxes) for b in boxes[i + 1:]):
            raise ValueError(f'{planned["page_id"]} 的实际内容区域重叠或超出画布')


def build_plan(library, project, dataset, usage, validation, index, manifest, inputs, context, preferences,
               previous, revision):
    pages = dataset["pages"]
    if (validation["status"] != "passed" or any(issue["blocking"] for issue in validation["issues"])
            or validation["version"] != dataset["version"] or validation["input_fingerprint"] != dataset["input_fingerprint"]
            or validation["outline_version"] != dataset["outline"]["version"]
            or not pages or dataset["page_count"] != len(pages)
            or validation["page_count_checked"] != len(pages) or validation["page_count_expected"] != len(pages)
            or [page["order"] for page in pages] != list(range(1, len(pages) + 1))
            or len({page["page_id"] for page in pages}) != len(pages)):
        raise ValueError("逐页内容没有通过当前版本的校验，或页数、顺序、编号异常")
    asset_index = inventory(project, dataset, usage, index)
    requirements = requirements_for(manifest)
    needs = [profile(page, asset_index, requirements) for page in pages]
    old_pages = {page["page_id"]: page for page in (previous or {}).get("pages", [])}
    same_index = bool(previous and previous["inputs"]["index_sha256"] == inputs["index_sha256"])
    output, reused, rematched, retained, order_changed, examined = [], [], [], [], [], {}
    content_path = inputs["content_files"]["json"]["path"]
    for need in needs:
        page = need["page"]
        key = page["page_id"]
        basis = fingerprint([revision, {k: v for k, v in page.items() if k != "order"},
                             [asset_index[row["asset_id"]]["path"] for row in page["assets"]],
                             requirements, context, preferences])
        old = old_pages.get(key)
        if old and old["order"] != page["order"]:
            order_changed.append(key)
        if (old and old.get("dependency") == basis and spec_current(library, old)
                and (old["status"] != "library_gap" or same_index)):
            planned = {**old, "order": page["order"], "content_ref": page_metadata(need, content_path)["content_ref"]}
            reused.append(key)
        else:
            prior_selection = old if previous and previous.get("planner_sha256") == revision else None
            spec, draft, ids, reasons = select(library, need, preferences, context,
                                               prior_selection, output[-1] if output else None)
            examined[key] = ids
            planned = (build_page(library, spec, draft, need, context, content_path) if spec else
                       gap_page(need, content_path, reasons))
            rematched.append(key)
            if spec and old and old.get("layout_id") == spec["layout_id"]:
                retained.append(key)
        planned["dependency"] = basis
        output.append(planned)

    missing = [{"page_id": page["page_id"], "page_type": page["page_type"],
                "candidate_layout_ids": examined.get(page["page_id"], old_pages.get(page["page_id"], {}).get(
                    "candidate_layout_ids", [])), "issues": page["issues"]}
               for page in output if page["status"] == "library_gap"]
    for gap in missing:
        next(page for page in output if page["page_id"] == gap["page_id"])["candidate_layout_ids"] = gap["candidate_layout_ids"]
    consecutive = []
    for first, second in zip(output, output[1:]):
        if first["layout_id"] and second["layout_id"]:
            same = first["layout_id"] == second["layout_id"]
            similarity = structure_similarity(effective_structure(first), effective_structure(second))
            if similarity >= .9:
                coherent = (first["section"] == second["section"] and
                            first["relationships"]["primary"] == second["relationships"]["primary"])
                consecutive.append({"pages": [first["page_id"], second["page_id"]],
                                    "same_layout_id": same, "coherent_reuse": coherent,
                                    "reason": "同章节与表达关系可复用结构" if coherent else "有效结构相似，保留容量与素材适配"})
    counts = Counter(page["layout_id"] for page in output if page["layout_id"])
    result = {"format": "ppt-template-plan/v1", "mode": "content", "planner": REVISION,
              "planner_sha256": revision, "inputs": {**inputs, **context, "index": workspace_path(library.index),
                  "requirements": requirements, "test_fixture": dataset.get("test_fixture", False)},
              "page_count": len(output), "pages": output, "library_gaps": missing,
              "coverage": [{"page_type": key, "matched": count}
                           for key, count in Counter(page["page_type"] for page in output if page["layout_id"]).items()],
              "duplicates": {"repeated_selected_ids": sum(value - 1 for value in counts.values()),
                             "adjacent_similar_pairs": consecutive},
              "selection_checks": {"index_entries": len(library.entries),
                                   "spec_files_inspected": len(library.cache) + len(library.invalid),
                                   "source_images_opened_by_script": 0, "candidates_inspected_by_page": examined,
                                   "reused_page_ids": reused, "rematched_page_ids": rematched,
                                   "retained_after_check_page_ids": retained, "reordered_page_ids": order_changed,
                                   "ineligible_specs": library.invalid},
              "limitations": (["结构按暂定 16:9 画幅，后续风格适配应核对真实字体和可视区域。"]
                              if not context["cover"] else ["后续风格适配应核对真实字体和可视区域。"])}
    validate_plan(result, needs, library)
    return result


def markdown(plan):
    inputs, pages, checks = plan["inputs"], plan["pages"], plan["selection_checks"]
    lines = ["# 内容驱动的 PPT 版式规划", "",
             f'版式计划 v{plan["version"]} · 逐页内容 v{inputs["content_version"]} · 共 {len(pages)} 页', "",
             f'匹配 {len(pages) - len(plan["library_gaps"])} 页，待处理 {len(plan["library_gaps"])} 页。'
             f'索引 {checks["index_entries"]} 条，读取 {checks["spec_files_inspected"]} 份候选和复用规范，脚本打开参考图 0 张。']
    if inputs["test_fixture"]:
        lines.extend(["", "本计划使用第三阶段测试验收项目，含人工指定的测试素材。"])
    lines.extend(("", "## 逐页选择"))
    add_table(lines, ("页号与标题", "实际页型", "实际版式编号", "选择理由", "字量／预算", "分组／状态"), [
        (f'{p["page_id"]} {p["title"]}', p["page_type"], p["layout_id"] or "待处理", p["selection_reason"],
         f'{p["text_capacity"]["actual_display_chars"]} / {p["text_capacity"].get("page_suggested_max_chars", "待定")}',
         f'{p["group_count"]} / ' + {"selected": "匹配", "adapted": "已适配", "library_gap": "有缺口"}[p["status"]])
        for p in pages])
    lines.extend(["## 图片与独立槽位"])
    add_table(lines, ("页号", "槽位", "素材", "原图宽高比", "槽位宽高比", "位置（左／上／右／下）", "使用要求"), [
        (p["page_id"], row["slot_id"], row["asset_id"] or row["role"], row["source_aspect_ratio"] or "待生成",
         f'{row["aspect_width_height"]:.2f}:1', "／".join(f"{v:.0%}" for v in row["bbox_ltrb"]),
         "原图等比放入，保留全图" if row["must_preserve_original"] else
         ("按槽位规划素材需求" if row["usage_mode"] == "future_ai_image" else "优先保留原图并等比放入"))
        for p in pages for row in p["image_slots"]])
    lines.extend(["## 图表、表格与图示"])
    add_table(lines, ("页号", "槽位及类型", "数据或内容引用", "数据单位", "区域（左／上／右／下）", "用途"), [
        (p["page_id"], f'{row["slot_id"]} {row["label"]}', row.get("data_pointer", row["content_pointer"]),
         "、".join(unit or "原资料未指定" for unit in row.get("units", [])) or "—",
         "／".join(f"{v:.0%}" for v in row["bbox_ltrb"]), row["purpose"])
        for p in pages for row in p["visual_regions"]])
    lines.extend(["## 容量与版式缺口", "",
                  *[f'- {item["page_id"]}。' + "。".join(row["message"] for row in item["issues"])
                    for item in plan["library_gaps"]]])
    if not plan["library_gaps"]:
        lines.append("全部页通过标题、正文分组、区域与素材槽位校验。")
    lines.extend(["", "## 整套排版关系", ""])
    for pair in plan["duplicates"]["adjacent_similar_pairs"]:
        lines.append(f'- {"、".join(pair["pages"])}。{pair["reason"]}。')
    lines.extend(["", "## 内容与版本引用", "",
                  f'- 内容与原数据以 `{inputs["content_files"]["json"]["path"]}` 的稳定页号为入口。'
                  '关键信息与数字沿用 `/must_keep` 和 `/numbers`。',
                  f'- 计划指纹 `{plan["fingerprint"]}`。JSON 记录版式、素材和内容文件的 SHA-256。',
                  *[f"- {note}" for note in plan["limitations"]]])
    return "\n".join(lines).rstrip() + "\n"


