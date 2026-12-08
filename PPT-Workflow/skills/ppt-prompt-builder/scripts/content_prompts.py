"""Assemble real copy, picture placements and chart data from a content checkpoint."""

from collections import Counter, defaultdict

from checks import structure_text, style_disagreement, style_issues
from sources import WORK, file_digest, local_name, read_json, sha_object, source_path, text_value


READY_STAGES = {"awaiting_prompt_building", "blocked_prompt_building", "awaiting_image_generation",
                "awaiting_pilot_approval", "awaiting_page_approval", "awaiting_r28_conversion",
                "awaiting_r28_pilot_approval", "done"}
CONFIG_DEFAULT = WORK / "skills/ppt-image-generator/references/generation_config.json"
CONTENT_REVISION = "1.1"


def verify(condition, message):
    if not condition:
        raise ValueError(message)


def recorded(project, entry, label):
    path = source_path(entry["path"], project)
    verify(path.is_relative_to(project) and file_digest(path) == entry["sha256"],
           f"{label}已变更或指向项目外，请复核当前 checkpoint")
    return path


def ordered_pages(document):
    return [(row["page_id"], row["order"]) for row in document["pages"]]


def configuration(project):
    paths = [CONFIG_DEFAULT, project / "generation_config.json"]
    defaults = read_json(paths[0])
    custom = read_json(paths[1]) if paths[1].is_file() else {}
    config = {**defaults, **custom}
    for key in ("output", "native", "api"):
        config[key] = {**defaults[key], **custom.get(key, {})}
    verify((project / config["prompt_index"]).resolve() == project / "prompts/prompt_index.json",
           "内容模式的生图配置需使用项目内已登记的提示词索引")
    output = config["output"]
    width, height = output["width"], output["height"]
    verify(all(type(output[k]) is int and 1 <= output[k] <= 16000 for k in
               ("width", "height", "min_width", "min_height"))
           and width * 9 == height * 16 and width * height <= 40_000_000
           and output["min_width"] <= width and output["min_height"] <= height, "生图配置需要有效的 16:9 输出尺寸")
    return output, {local_name(path): file_digest(path) if path.is_file() else None for path in paths}, sha_object(config)


def checkpoint_basis(cp):
    return {key: cp[key]["sha256"] for key in ("style", "style_layout")} | {
        "cover": cp["cover_record"]["sha256"], "cover_fingerprint": cp["cover_fingerprint"],
        "content": cp["content"]["files"]["json"]["sha256"], "layout": cp["layout"]["files"]["json"]["sha256"],
        "input": cp["input_fingerprint"]}


def load_checkpoint(project):
    state = read_json(project / "workflow_state.json")
    cp = state["checkpoint"]
    verify(state.get("mode") == "content" and cp.get("stage") in READY_STAGES,
           f"内容项目当前为 {cp.get('stage')}，需要已确认封面、已登记风格和有效版式适配")
    hashes = {}

    def path(entry, label):
        result = recorded(project, entry, label)
        hashes[local_name(result)] = entry["sha256"]
        return result

    def load(entry, label):
        return read_json(path(entry, label))

    cover, approval = cp["cover_record"], cp["approval"]
    verify(state.get("approved_cover") == cover and cover["revision"] == state["cover_revision"]
           and cover["fingerprint"] == cp["cover_fingerprint"]
           and state["cover_decisions"] and approval == state["cover_decisions"][-1]
           and approval["decision"] == "approved"
           and all(approval[key] == cover[key] for key in ("revision", "fingerprint", "sha256"))
           and (approval.get("by") == "user" or (
               state.get("allow_test_cover_confirmation") and approval.get("by") == "test_fixture")),
           "当前封面缺少对应版本及哈希的确认记录")
    cover_path = path(cover, "确认封面")
    verify(cover_path == source_path(cp["cover"], project), "checkpoint 的封面路径与确认记录不同")

    style = cp["style"]
    style_path = path(style, "全局视觉风格")
    draft = read_json(style_path)
    verify(style == state.get("style") and style["cover_fingerprint"] == cover["fingerprint"]
           and style["cover_sha256"] == cover["sha256"] and draft["source_cover_sha256"] == cover["sha256"]
           and draft["source_cover_fingerprint"] == cover["fingerprint"]
           and draft["source_cover_revision"] == cover["revision"]
           and draft["source_design_image_sha256"] == (cover.get("design_base") or cover)["sha256"]
           and draft["style_version"] == style["style_version"] and not draft.get("preview_only")
           and all(text_value(draft.get(key)) for key in ("style_prompt", "negative_prompt")),
           "全局风格或负面词未绑定当前确认封面")

    layout, content = cp["layout"], cp["content"]
    plan_path = path(layout["files"]["json"], "第四阶段版式")
    base = read_json(plan_path)
    refs = base["inputs"]
    verify(base.get("format") == "ppt-template-plan/v1" and base.get("mode") == "content"
           and not (layout["gap_page_ids"] or base["library_gaps"])
           and all(base[key] == layout[key] for key in ("version", "fingerprint", "page_count"))
           and layout["content_version"] == refs["content_version"] == content["version"]
           and refs["content_fingerprint"] == content["fingerprint"] and refs["content_files"] == content["files"],
           "第四阶段版式未绑定当前已校验的逐页内容")
    manifest_path = path(refs["input_manifest"], "资料清单")
    manifest = read_json(manifest_path)
    verify(manifest_path == source_path(cp["input_manifest"], project) and manifest["mode"] == "content"
           and manifest["format"] == "ppt-content-input/v1" and manifest["input_status"] in {"ready", "with_limitations"}
           and manifest["outputs"]["assets"] == refs["asset_index"], "资料清单与版式的素材索引引用不一致")
    for key, entry in manifest["outputs"].items():
        path(entry, f"第一阶段产物 {key}")
    fingerprints = {"manifest": refs["input_manifest"]["sha256"],
                    **{key: item["sha256"] for key, item in manifest["outputs"].items()}}
    verify(sha_object(fingerprints) == cp["input_fingerprint"], "资料指纹与当前 checkpoint 不同")

    assets = load(refs["asset_index"], "素材索引")
    dataset = load(content["files"]["json"], "逐页正文")
    uses = load(content["files"]["assets"], "素材使用计划")
    validation = load(content["files"]["validation"], "逐页内容校验")
    outline = cp["outline"]
    approved_outline = load(outline["json"], "已确认大纲")
    verify(dataset["version"] == content["version"] == validation["version"] == uses["content_version"]
           and dataset["fingerprint"] == content["fingerprint"] == uses["content_fingerprint"]
           and dataset["input_fingerprint"] == cp["input_fingerprint"] == validation["input_fingerprint"]
           and outline["confirmation_status"] == "confirmed"
           and all(dataset["outline"][key] == outline[key] for key in ("version", "fingerprint", "approval"))
           and refs["outline"] == {key: outline[key] for key in ("version", "fingerprint", "json")}
           and validation["status"] == "passed" and validation["outline_version"] == outline["version"]
           and uses["asset_index_sha256"] == refs["asset_index"]["sha256"],
           "正文、素材使用计划、大纲确认或通过记录不属于同一有效版本")

    receipt = cp["style_layout"]
    adaptation = load(receipt, "版式风格适配")
    verify(receipt == state.get("style_layout") and not (receipt["blocked_page_ids"] or adaptation["blocked"])
           and adaptation["format"] == "ppt-content-style-layout/v1" and adaptation["fingerprint"] == receipt["fingerprint"]
           and adaptation["base_layout"] == {"version": layout["version"], "fingerprint": layout["fingerprint"],
                                             "json": layout["files"]["json"]}
           and adaptation["content_version"] == content["version"] and adaptation["style"] == style
           and adaptation["cover"] == cover["fingerprint"], "第五阶段版式适配已失效或存在阻塞页")
    sequence = ordered_pages(dataset)
    ids = {page_id for page_id, _ in sequence}
    verify(bool(ids) and len(ids) == dataset["page_count"] == len(sequence) == base["page_count"] == validation["page_count_checked"]
           and [order for _, order in sequence] == list(range(1, len(sequence) + 1))
           and all(ordered_pages(doc) == sequence for doc in (base, adaptation, approved_outline))
           and not (set(adaptation["replacements"]) - ids), "大纲、内容、版式与风格适配的页号或页序不同")

    effective = []
    for page, adjustment, slide in zip(base["pages"], adaptation["pages"], dataset["pages"], strict=True):
        page_id = slide["page_id"]
        row = adaptation["replacements"].get(page_id, page)
        verify(adjustment["source_layout_id"] == page["layout_id"] and adjustment["effective_layout_id"] == row["layout_id"]
               and (row["page_id"], row["order"]) == (page_id, slide["order"])
               and row["content_ref"] == {"path": content["files"]["json"]["path"], "page_id": page_id,
                                          "version": slide["content_version"], "fingerprint": slide["page_fingerprint"]}
               and adjustment["preserve_slots"] == [slot["asset_id"] for slot in row["image_slots"] if slot["must_preserve_original"]],
               f"{page_id} 的版式适配与正式文字或原图要求不一致")
        effective.append(row)
    cover_ids = [row["page_id"] for row in effective if row["page_type"] == "封面页"]
    verify(cover_ids == [cover["page_id"]] == [cp["cover_page_id"]]
           == [row["page_id"] for row in dataset["pages"] if row["page_type"] == "cover"], "封面页与确认记录不同")
    index = source_path(refs["index"])
    verify(index.is_relative_to(WORK) and file_digest(index) == refs["index_sha256"], "版式索引已变更，请复核版式计划")
    hashes[local_name(index)] = refs["index_sha256"]
    output, config_hashes, config_hash = configuration(project)
    return {"plan_path": plan_path, "plan": {**base, "pages": effective}, "layout_index": index, "content": dataset,
            "adaptation": adaptation, "cover_path": cover_path, "style_path": style_path, "cover_record": cover,
            "asset_index": assets["assets"], "uses": uses["assets"], "output": output, "config_hashes": config_hashes,
            "configuration_sha256": config_hash,
            "requirements": {key: manifest["requirements"].get(key) for key in
                             ("language", "production_requirements", "special_content_requirements")},
            "input_files": hashes, "test_fixture": bool(state.get("test_fixture") or dataset.get("test_fixture")),
            "basis": checkpoint_basis(cp)}


def verify_publication_inputs(project, index):
    cp = read_json(project / "workflow_state.json")["checkpoint"]
    verify(cp["stage"] in READY_STAGES and checkpoint_basis(cp) == index["basis"],
           "当前 checkpoint 已更新，请重新组装提示词")
    verify(configuration(project)[2] == index["configuration_sha256"], "生图配置已更新，请重新组装提示词")
    for name, digest in index["input_files"].items():
        path = source_path(name)
        verify(file_digest(path) == digest, f"提示词依赖已变更，请复核 {name}")


def verify_publication(project, receipt):
    index = read_json(recorded(project, receipt, "提示词索引"))
    verify(index["production_mode"] == "content" and index["basis"] == receipt["basis"]
           and index["builder_revision"] == CONTENT_REVISION and not index["diagnostics"]["blockers"],
           "当前提示词索引含阻塞或版本已失效")
    verify_publication_inputs(project, index)
    for row in index["pages"]:
        recorded(project, {"path": source_path(row["prompt_path"]), "sha256": row["prompt_sha256"]}, "逐页提示词")
    return index


def unique_by(rows, key, label):
    result = {row[key]: row for row in rows}
    verify(len(result) == len(rows), f"{label}包含重复的 {key}")
    return result


def material_placements(data):
    inventory = unique_by(data["asset_index"], "asset_id", "素材索引")
    uses = unique_by(data["uses"], "asset_id", "素材计划")
    verify(inventory.keys() <= uses.keys(), "素材索引包含未登记用途的素材")
    per_page = defaultdict(dict)
    declared = {page["page_id"]: page["assets"] for page in data["content"]["pages"]}
    for key, use in uses.items():
        asset = inventory.get(key)
        if asset is None:
            verify(not (use["required"] or use["placements"] or use["available"]), f"素材已退出当前索引 {key}")
            continue
        verify(asset["category"] == use["category"]
               and not (use["usage_mode"] in {"style_reference", "unused"} and use["placements"])
               and not (use["required"] and not use["placements"]), f"素材用途或必用状态冲突 {key}")
        for placement in use["placements"]:
            page_id = placement["page_id"]
            verify(placement["asset_id"] == key and placement in declared.get(page_id, [])
                   and key not in per_page[page_id] and asset["category"] == "content",
                   f"{page_id} 的素材分配与正式内容不同 {key}")
            per_page[page_id][key] = (asset, use, placement)
    for page_id, placements in declared.items():
        verify(len(placements) == len(per_page[page_id]), f"{page_id} 的素材没有完整传入使用计划")
    return per_page


def pointer(document, ref):
    for key in ref.split("/")[1:]:
        document = document[int(key)] if isinstance(document, list) else document[key]
    return document


def verify_regions(page, slots):
    regions = [*page["text_regions"], *page["image_slots"], *page["visual_regions"]]
    geometry = {row["slot_id"]: row["bbox_ltrb"] for row in regions}
    verify(geometry == {row["slot_id"]: row["bbox_ltrb"] for row in slots} and len(geometry) == len(regions)
           and Counter(page["structure"]["reading_order"]) == Counter(geometry.keys()), "有效槽位、区域坐标或阅读顺序不同")
    for row in page["image_slots"]:
        l, t, r, b = row["bbox_ltrb"]
        x1, y1, x2, y2 = row["visible_bbox_ltrb"]
        verify(l - 1e-8 <= x1 < x2 <= r + 1e-8 and t - 1e-8 <= y1 < y2 <= b + 1e-8
               and abs((r-l)*16 / ((b-t)*9) - row["aspect_width_height"]) < 1e-5,
               f"{row['slot_id']} 图片框的比例或可视区有误")
        if row["must_preserve_original"]:
            verify(abs((x2-x1)*16 / ((y2-y1)*9) - row["source_aspect_width_height"]) < 1e-5,
                   f"{row['slot_id']} 原图等比可视区比例有误")


def text_regions(page, slide):
    remaining = list(enumerate(slide["display_text"].splitlines(), 1))
    results = []
    for region in page["text_regions"]:
        lines = [pointer(slide, key) for key in region["content_pointers"]]
        indices = []
        for line in lines:
            match = next((i for i, (_, text) in enumerate(remaining) if text == line), None)
            verify(match is not None, "版式文字槽包含重复或未经确认的文字")
            indices.append(remaining.pop(match)[0])
        results.append({**region, "lines": lines, "display_line_numbers": indices})
    verify(not remaining, "版式文字槽遗漏正式文案")
    return results


def file_assets(project, placements):
    assets = {}
    for key, (asset, use, placement) in placements.items():
        verify(use["available"] and asset["status"] in {"registered", "extracted"}
               and all(asset[name] == placement[name] for name in ("sha256", "width", "height")),
               f"素材不可用或版本已变更 {key}")
        path = recorded(project, asset, f"原始素材 {key}")
        assets[key] = {**placement, "path": local_name(path), "project_path": asset["path"]}
    return assets


def image_regions(page, slide, assets):
    rows = page["image_slots"]
    expected = {key for key, item in assets.items() if item["usage_mode"] != "data_reconstruction"}
    used = [row["asset_id"] for row in rows if row["asset_id"]]
    verify(set(used) == expected and len(used) == len(expected) and page["image_count"] == len(rows) == slide["image_count"],
           "实际图片槽位与原图和插画数量要求不同")
    seen_ai = Counter()
    result = []
    for row in rows:
        verify(row["independent"] and not row["stretch_allowed"], f"{row['slot_id']} 缺少独立、禁止拉伸的图片槽")
        mode = row["usage_mode"]
        if mode == "future_ai_image":
            ref = row["visual_pointer"]
            visual = pointer(slide, ref)
            seen_ai[ref] += 1
            verify(visual["kind"] == "ai_image" and row["sequence"] == seen_ai[ref], "插画槽位无法关联正式插画计划")
            result.append({**row, "subject": visual["subject"], "purpose": visual["purpose"], "replacement": None})
            continue
        asset = assets[row["asset_id"]]
        verify(mode in {"preserve_original", "allow_recreation"} and mode == asset["usage_mode"]
               and row["original_path"] == asset["project_path"] and row["asset_sha256"] == asset["sha256"]
               and row["source_aspect_ratio"] == asset["aspect_ratio"]
               and all(row[k] == asset[k] for k in ("role", "allow_crop", "allow_recreation", "required", "must_preserve_original",
                                                   "special_requirements"))
               and (not row["crop_planned"] or row["allow_crop"]), f"{row['slot_id']} 的图片比例、版本或裁切许可冲突")
        preserve = mode == "preserve_original"
        verify(not preserve or (row["fit"] == "contain" and not row["crop_planned"] and not row["ai_replacement_allowed"]),
               f"{row['slot_id']} 无法安全保留原图")
        result.append({**row, "original_path": asset["path"], "source_size": [asset["width"], asset["height"]],
                       "source": asset["source"], "replacement": "place_original" if preserve else None,
                       "render_policy": "clean_empty_slot" if preserve else "recreate_from_reference"})
    verify(seen_ai == Counter({f"/visuals/{i}": item["count"] for i, item in enumerate(slide["visuals"])
                               if item["kind"] == "ai_image"}), "插画计划存在缺失或重复的槽位")
    return result


def data_regions(page, slide, assets):
    results, other = [], []
    refs = [r["content_pointer"] for r in page["visual_regions"] if r["content_pointer"] != "/numbers"]
    expected = [f"/visuals/{i}" for i, v in enumerate(slide["visuals"]) if v["kind"] != "ai_image"]
    verify(Counter(refs) == Counter(expected), "图形、图表或表格未完整映射到有效版式")
    sources = {item["block_id"]: item for item in slide["sources"]}
    for region in page["visual_regions"]:
        ref = region["content_pointer"]
        visual = {"data": {"values": slide["numbers"]}, "kind": region["kind"]} if ref == "/numbers" else pointer(slide, ref)
        verify(region["kind"] == visual["kind"], f"{region['slot_id']} 的图形类型与正式内容不同")
        if not visual.get("data"):
            other.append({**region, "subject": visual["subject"]})
            continue
        raw = pointer(slide, region["data_pointer"])
        data = {"values": raw} if ref == "/numbers" else raw
        values = data.get("values", [])
        units = list(dict.fromkeys(v["unit"] for v in values)) if values else [data["unit"]]
        ids = list(dict.fromkeys([*data.get("source_block_ids", []), *(key for v in values for key in v["source_block_ids"])]))
        verify(data == visual["data"] and units == region["units"] and ids == region["source_block_ids"]
               and ids and not (set(ids) - set(sources)), f"{region['slot_id']} 的数据、单位或来源引用不同")
        results.append({**region, "data": data, "sources": [sources[key] for key in ids], "native_ppt_rebuild_required": True,
                        "image_data_verification_required": True, "reconstruction_assets": []})
    rebuilds = unique_by(page["data_reconstruction"], "asset_id", "数据重建槽")
    verify(set(rebuilds) == {k for k, a in assets.items() if a["usage_mode"] == "data_reconstruction"},
           "原始数据重建素材没有完整映射")
    for key, item in rebuilds.items():
        asset = assets[key]
        selected = [row for row in results if row["slot_id"] in item["visual_slots"]]
        verify(selected and len(selected) == len(item["visual_slots"]) and item["sha256"] == asset["sha256"]
               and item["original_path"] == asset["project_path"], f"找不到可重建的真实数据区域 {key}")
        for row in selected:
            row["reconstruction_assets"].append({k: asset[k] for k in ("asset_id", "path", "sha256", "source")})
    return results, other


def box_text(coords):
    return " / ".join(f"{n * 100:.2f}%" for n in coords)


def render_values(data):
    if "rows" in data:
        return "\n".join(" | ".join(map(str, row)) for row in data["rows"])
    return "\n".join(" | ".join([v["label"], str(v["value"]), v["unit"]]) for v in data["values"])


def format_prompt(page, slide, row, spec, adjustment, context, requirements, output):
    copy = slide["display_text"]
    data, images, visuals = (row[key] for key in ("data_regions", "image_slots", "other_visuals"))
    lines = [f"# {page['page_id']} · {page['page_type']}", "",
             "制作一张完整 PPT 单页。坐标、槽位号、文件名和设计说明仅供制作定位。画面文字取自正式文案、已确认数据和明确给定的流程节点。",
             "", "## 页面目的", "", slide["purpose"], "", "## 全局视觉风格", "", context["style"],
             "", "## 参考图片及用途", "",
             "- 第 1 张为当前确认封面，只用于配色、字形、材质和图形语言。当前页构图使用下方实际槽位。"]
    lines.extend(f"- 第 {i} 张。{ref['purpose']}" for i, ref in enumerate(
        (ref for ref in row["references"] if ref["use"] and ref["role"] != "cover_style"), 2))
    lines.extend(["- 结构示意或原图自带的文字、配色和装饰不得用于其他区域。",
                  "", "## 实际版式与文字区域", "",
                  "区域边界依次为画布的左／上／右／下。阅读次序为 " + " → ".join(page["structure"]["reading_order"]) + "。"])
    lines.extend(f"- {r['slot_id']} {r['role']}（{box_text(r['bbox_ltrb'])}）。排入正式文案第 "
                 f"{'、'.join(map(str, r['display_line_numbers']))} 行，保留组标题与相邻正文的层级。"
                 for r in row["text_regions"])
    lines.extend(f"- {structure_text(change)}" for change in page["layout_adjustments"])
    if spec.get("alignment"):
        lines.append("- 以实际区域的共同边缘对齐。版式规范的对齐参考在与当前槽位兼容时采用。"
                     + structure_text(spec["alignment"]))
    lines.extend(f"- 局部视觉要求。{value}" for value in adjustment.values())
    lines.extend(["", "## 正式展示文案（按原文排入指定区域）", "", "~~~text", copy, "~~~", "",
                  "## 事实与数字核对（制作校验，勿作为新增文案上屏）", ""])
    lines.extend(f"- {fact['text']}" for fact in slide["facts"])
    lines.extend(f"- {v['label']}：原值「{v['value']}」，单位「{v['unit']}」。" for v in slide["numbers"])
    lines.extend(f"- 必须保留「{item}」。" for item in slide["must_keep"])
    lines.extend(["", "## 原始素材、插画与辅助图形", ""])
    if not images and not visuals:
        lines.append("只使用文字和已指定的数据区域。保持其余区域留白，不添加插画或装饰性图片。")
    for image in images:
        lines.append(f"- {image['slot_id']}（{box_text(image['bbox_ltrb'])}，槽宽高比约 {image['aspect_width_height']:g}:1）。"
                     f"{image['role']}。")
        if image["usage_mode"] == "preserve_original":
            lines.append(f"  - 为原图保留纯净、无字、无纹理的矩形。原图比例 {image['source_aspect_ratio']}，"
                         f"等比可视区（{box_text(image['visible_bbox_ltrb'])}）。后续放置原件。"
                         "禁止重绘、拉伸、裁切、滤色、改动标识或截图内容。勿在区域内生成产品、边框标记或编号。")
        elif image["usage_mode"] == "allow_recreation":
            crop = "按许可裁切" if image["allow_crop"] else "保留完整内容范围"
            lines.append(f"  - 以对应内容附件为题材原型，按全局风格再创作，{crop}并保持自然比例。")
        else:
            lines.append(f"  - 按槽位生成一幅插画。题材为{image['subject']}。用途为{image['purpose']}。"
                         "插画内不加字、不新增标识。")
        lines.extend(f"  - {value}" for value in image["special_requirements"])
    for region in visuals:
        lines.append(f"- {region['slot_id']} {region['label']}（{box_text(region['bbox_ltrb'])}）。"
                     f"{region['purpose']}。结构依据「{region['subject']}」。")
        lines.append("  - 按给定节点原文和箭头方向排列，保持给定节点数。" if " → " in region["subject"]
                     else "  - 用简洁线条表达关系。需要文字时仅摘用正式文案中的词。")
    if data:
        lines.extend(["", "## 图表及表格（按真实数据预览，后续逐项校正并原生重建）", ""])
    for region in data:
        variant = {"horizontal_bars": "，采用横向条形", "grouped_columns": "，采用分组柱形"}.get(region.get("display_variant"), "")
        lines.extend([f"- {region['slot_id']} {region['label']}（{box_text(region['bbox_ltrb'])}）{variant}。"
                      f"{region['purpose']}。在此区域标明给定单位「{'、'.join(region['units'])}」。保留标签、原值、单位、期间及顺序，"
                      "为必要的坐标轴刻度或表头留空间。禁止虚构缺失项、重复百分号或换算口径。",
                      "", "~~~text", render_values(region["data"]), "~~~", ""])
    rules = [text_value(requirements.get(key)) for key in ("production_requirements", "special_content_requirements")]
    if any(rules):
        lines.extend(["", "## 制作要求（勿上屏）", "", *(rule for rule in rules if rule)])
    if requirements.get("language"):
        lines.append(f"输出语言为 {requirements['language']}。保留原文中英混排。")
    lines.extend(["", "## 全局负面提示词", "", context["negative"], "",
                  "额外排除拼贴、多页、样机边框、示例数据、内部字段或素材编号、未经确认的文字、原版式的样例图和装饰。",
                  "", "## 交付画面", "",
                  f"输出 1 张正视的 16:9 横版高清单页图，目标像素 {output['width']} × {output['height']}。"
                  "保持完整画布与清晰字形，在指定区域内排完全部正式文案。"])
    prompt = "\n".join(lines) + "\n"
    blocks = [block.split("\n~~~", 1)[0] for block in prompt.split("~~~text\n")[1:]]
    verify(blocks == [copy, *(render_values(item["data"]) for item in data)], "正式文案或数据输出与权威字段不一致")
    return prompt


def page_issues(page, slide, context, adjustment, data):
    issues = list(context["issues"])
    capacity = page["text_capacity"]
    if (capacity["status"] != "fits" or slide["display_text_quantity"]["characters"] > capacity["page_suggested_max_chars"]
            or any(row["required_lines"] > row["available_lines"] for row in page["text_regions"])):
        issues.append(("error", "content_capacity", "正式文案超过版式容量，请上游调整区域并保留全文。"))
    local = "\n".join(adjustment.values())
    if local and style_disagreement(context["style"], local):
        issues.append(("error", "local_style_conflict", "局部说明引入全局规范未支持的视觉风格，请复核第五阶段适配。"))
    issues.extend(style_issues(context["style"] + "\n" + local, context["negative"], True, page["image_count"], bool(data)))
    return list(dict.fromkeys(issues))
