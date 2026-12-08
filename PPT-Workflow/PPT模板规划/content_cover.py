"""Adapt the existing cover and style checkpoints to confirmed content projects."""

from io import BytesIO
from pathlib import Path

from PIL import Image, ImageOps

from inputs import file_hash, object_hash, read_json
from state import now, write_file, write_json
from content_prompts import checkpoint_basis, verify_publication


OPERATIONS = {"begin-cover", "record-cover", "retry-cover", "approve-cover", "reject-cover", "record-style"}
STYLE_FIELDS = ("art_direction", "palette", "typography", "background", "illustration", "graphics", "decoration",
                "lighting", "fixed_rules", "variable_rules", "forbidden_rules", "style_prompt", "negative_prompt")
REGION_FIELDS = {"whitespace", "image_text_balance", "decoration", "background", "spatial_relationship"}
EXTRACTION_GUIDE = Path(__file__).with_name("封面与风格适配.md")


def verified(project, item, label):
    path = project.output(item["path"])
    if not path.is_file() or file_hash(path) != item["sha256"]:
        raise ValueError(f"{label}已变更或缺失 {path}")
    return path


def load(project, item, label):
    return read_json(verified(project, item, label))


def cover_inputs(project, manifest, content, layout):
    plan = load(project, layout["files"]["json"], "第四阶段版式")
    dataset = load(project, content["files"]["json"], "已确认逐页内容")
    usage = load(project, content["files"]["assets"], "素材使用计划")
    index = load(project, manifest["outputs"]["assets"], "素材索引")
    verified(project, plan["inputs"]["input_manifest"], "内容输入清单")
    if (plan["version"] != layout["version"] or plan["fingerprint"] != layout["fingerprint"]
            or plan["inputs"]["content_fingerprint"] != dataset["fingerprint"]
            or plan["inputs"]["content_files"] != content["files"]
            or plan["inputs"]["asset_index"] != manifest["outputs"]["assets"]):
        raise ValueError("当前版式计划和内容版本不一致")
    pages = [page for page in dataset["pages"] if page["page_type"] == "cover"]
    if len(pages) != 1:
        raise ValueError("已确认的逐页内容需要一张明确的封面页")
    page = pages[0]
    page_id = page["page_id"]
    planned = next((row for row in plan["pages"] if row["page_id"] == page_id), None)
    if (not planned or planned["recommended_page_type"] != "cover" or planned["order"] != page["order"]
            or planned["content_ref"]["fingerprint"] != page["page_fingerprint"]):
        raise ValueError("第四阶段版式与当前封面页的内容引用不一致")
    assets = {item["asset_id"]: item for item in index["assets"]}
    uses = {item["asset_id"]: item for item in usage["assets"]}
    slots = {row["asset_id"]: row for row in planned["image_slots"] if row["asset_id"]}
    existing = []
    for use in page["assets"]:
        key = use["asset_id"]
        asset = assets[key]
        if (asset["category"] != "content" or use not in uses[key]["placements"]
                or asset["sha256"] != use["sha256"]):
            raise ValueError(f"封面素材与现行使用计划不一致 {key}")
        verified(project, asset, "封面素材原件")
        if use["usage_mode"] == "data_reconstruction":
            raise ValueError(f"封面含数据重建需求，请确认封面素材使用方式 {key}")
        slot = slots.get(key)
        if (not slot or slot["asset_sha256"] != asset["sha256"] or slot["original_path"] != asset["path"]
                or not slot["independent"] or slot["stretch_allowed"] or slot["crop_planned"]
                or (use["must_preserve_original"] and (
                    not slot["must_preserve_original"] or slot["ai_replacement_allowed"] or slot["fit"] != "contain"))):
            raise ValueError(f"封面素材缺少有效的独立等比槽位 {key}")
        existing.append({**slot, "original_path": asset["path"], "width": asset["width"], "height": asset["height"]})
    reference = None
    if key := manifest.get("reference_cover"):
        asset = assets[key]
        if asset["category"] != "style_reference" or asset["status"] != "registered":
            raise ValueError("封面参考图的用途或文件登记状态异常")
        verified(project, asset, "封面视觉参考图")
        reference = {name: asset[name] for name in ("asset_id", "path", "sha256")}
    requirements = manifest["requirements"]
    visual = [value.strip() for value in notes(requirements.get("visual_style")) if value.strip()]
    direction = {"kind": "reference" if reference else "text" if visual else "context",
                 "reference": reference, "visual_style": requirements.get("visual_style") if visual else None}
    brief = {name: requirements.get(name) for name in ("topic", "purpose", "audience", "language",
                                                       "production_requirements", "special_content_requirements")}
    return {"format": "ppt-content-cover-task/v1", "page_id": page_id, "direction": direction,
            "brief": brief, "display_text": page["display_text"], "title": page["title"],
            "content_ref": planned["content_ref"], "layout_id": planned["layout_id"],
            "canvas_ratio": plan["inputs"]["canvas_ratio"], "text_regions": planned["text_regions"], "assets": existing}


def signature(task):
    # Stable across unrelated page edits, while binding the actual cover copy and original assets.
    fields = ("page_id", "brief", "direction", "display_text", "layout_id", "canvas_ratio",
              "text_regions", "assets", "design_feedback")
    return object_hash({key: task[key] for key in fields})


def design_signature(task):
    return object_hash({"direction": task["direction"], "brief": task["brief"],
                        "design_feedback": task.get("style_feedback", task["design_feedback"])})


def absolute_reference(project, task):
    item = task["direction"]["reference"]
    return verified(project, item, "封面视觉参考图") if item else None


def prompt(task, feedback):
    mode = task["direction"]["kind"]
    design = {
        "reference": "附件仅供视觉参考。承接它的相对配色、字体气质、质感和光影，以当前内容重新设计主题、构图和画面主体。",
        "text": "把下列文字风格意图转化为配色、字体气质、图形、背景材质与光影。",
        "context": "依据主题、用途、受众和内容性质确定一套合适的视觉方向，并形成可跨页延续的图形与排版语言。",
    }[mode]
    brief = "\n".join(f"{label}。" + "；".join(notes(task["brief"][key])) for key, label in
                      (("topic", "主题"), ("purpose", "用途"), ("audience", "受众"), ("language", "语言"),
                       ("production_requirements", "制作要求"), ("special_content_requirements", "特殊要求"))
                      if task["brief"].get(key))
    text = [
        "设计一张原创 PPT 封面，输出单张 16:9 横版完整幻灯片。建立清晰的标题、副标题和补充文字层级，"
        "保留可延续到目录、章节和内容页的视觉语言。重要文字和主体放在中央安全区，垂直方向各留至少 12% 裁切余量。",
        design, brief,
        "封面上严格使用以下真实文字，按信息层级原样呈现。所有中文、数字和标点须正确。"
        "其余用留白及原创图形表达。参考图的原有标题、产品构图、品牌标识、署名和水印一律排除。",
        task["display_text"],
    ]
    if task["direction"]["visual_style"]:
        text.insert(3, "视觉意图。" + "。".join(notes(task["direction"]["visual_style"])))
    if task["assets"]:
        text.append("以下区域只放均匀、低干扰背景，保持独立，避免文字及装饰占用。用户原图将在回图后合成。")
        for row in task["assets"]:
            bounds = " / ".join(f"{value:.1%}" for value in row["bbox_ltrb"])
            text.append(f'{row["slot_id"]}，页面左／上／右／下边界 {bounds}。')
    if feedback:
        text.append("本版最新设计要求。" + feedback + "。正式封面文字和原件用途以上游确认内容为准。")
    return "\n\n".join(text)


def notes(value):
    return [value] if isinstance(value, str) else list(value or [])


def composite(project, directory, data, task):
    if not task["assets"]:
        return data, []
    with Image.open(BytesIO(data)) as opened:
        image = opened.convert("RGBA")
    write_file(directory / "design-base.png", data)
    width, height = image.size
    placements = []
    for slot in task["assets"]:
        source = verified(project, {"path": slot["original_path"], "sha256": slot["asset_sha256"]}, "封面原图")
        x1, y1, x2, y2 = [round(n * scale) for n, scale in zip(slot["bbox_ltrb"], (width, height, width, height))]
        with Image.open(source) as opened:
            original = ImageOps.exif_transpose(opened).convert("RGBA")
        if original.size != (slot["width"], slot["height"]) or not (0 <= x1 < x2 <= width and 0 <= y1 < y2 <= height):
            raise ValueError("封面原图像素或独立槽位与登记不一致")
        prepared = ImageOps.contain(original, (x2 - x1, y2 - y1), Image.Resampling.LANCZOS)
        x, y = x1 + (x2 - x1 - prepared.width) // 2, y1 + (y2 - y1 - prepared.height) // 2
        image.alpha_composite(prepared, (x, y))
        placements.append({**slot, "actual_bbox_px": [x, y, x + prepared.width, y + prepared.height],
                           "fit": "contain", "original_retained": True, "independent_replacement": True})
    buffer = BytesIO()
    image.convert("RGB").save(buffer, format="PNG")
    write_json(directory / "asset-placement.json", {"page_id": task["page_id"], "canvas_px": [width, height],
                                                    "placements": placements})
    return buffer.getvalue(), placements


def invalidate(state, reason, *, advance_revision):
    approval = state.pop("approved_cover", None)
    style = state.pop("style", None)
    state.pop("style_layout", None)
    state.pop("style_adaptation_request", None)
    state.pop("prompt_build", None)
    state.setdefault("cover_invalidations", []).append(
        {"revision": state["cover_revision"], "reason": reason, "at": now().isoformat(),
         "cover_fingerprint": approval["fingerprint"] if approval else None,
         "style_sha256": style["sha256"] if style else None})
    if advance_revision:
        state["cover_revision"] += 1


def acceptance(state, args):
    if args.test_confirmation and not state.get("allow_test_cover_confirmation"):
        raise ValueError("模拟确认仅可用于独立封面测试项目")
    if not (args.user_confirmed or args.test_confirmation):
        raise ValueError("请等待用户实际确认当前封面，再使用 --user-confirmed")


def style_draft(project, state, cover, args):
    if args.reuse_style:
        row = next((item for item in state.get("style_history", []) if item["sha256"] == args.reuse_style), None)
        if not row or row["design_fingerprint"] != cover["design_fingerprint"]:
            raise ValueError("旧风格与当前封面的设计要求不同，请提取当前确认封面的风格")
        source = load(project, row, "历史风格")
        result = {name: source[name] for name in STYLE_FIELDS}
        result.update(reused_from=row["sha256"], visual_fingerprint=source["visual_fingerprint"])
        return result
    draft = read_json(args.style)
    if not isinstance(draft, dict) or draft.get("preview_only"):
        raise ValueError("需要正式风格 JSON")
    result = {}
    for key in STYLE_FIELDS:
        value = draft.get(key)
        parts = [value] if isinstance(value, str) else value
        if not isinstance(parts, list) or not parts or any(not isinstance(item, str) or not item.strip() for item in parts):
            raise ValueError(f"全局视觉风格缺少有效字段 {key}")
        result[key] = parts
    result["visual_fingerprint"] = object_hash(result)
    return result


def bind_style(cover, style):
    return {**style, "style_version": f'cover-v{cover["revision"]:03}-{style["visual_fingerprint"][:12]}',
            "source_cover_fingerprint": cover["fingerprint"], "source_cover_revision": cover["revision"],
            "source_design_image_sha256": (cover.get("design_base") or cover)["sha256"]}


def verified_cover(project, cover):
    image = verified(project, cover, "封面候选")
    original = verified(project, {"path": cover["original_path"], "sha256": cover["source_sha256"]}, "封面原图")
    for key in ("asset_placement", "design_base"):
        if cover.get(key):
            verified(project, cover[key], "封面原件位置或无素材图层")
    return image, original


def adaptation_basis(page):
    return object_hash([page["layout_id"], page["content_ref"]["fingerprint"], page["replaceable_elements"]])


def adaptation_request(path, plan, page_id):
    draft = read_json(path) if path else {}
    if not isinstance(draft, dict) or set(draft) - {"adjustments", "conflicts"}:
        raise ValueError("版式适配要求支持 adjustments 和 conflicts")
    allowed = {row["page_id"] for row in plan["pages"]} - {page_id}
    adjustments, conflicts = draft.get("adjustments", {}), draft.get("conflicts", {})
    if not isinstance(adjustments, dict) or not isinstance(conflicts, dict) or (adjustments.keys() | conflicts.keys()) - allowed:
        raise ValueError("版式适配只能引用当前计划的真实内页编号")
    for page, entry in adjustments.items():
        if (not isinstance(entry, dict) or not entry or set(entry) - REGION_FIELDS or
                any(not isinstance(text, str) or not text.strip() for text in entry.values())):
            raise ValueError(f"版式适配需要具体的视觉区域描述 {page}")
    if any(not isinstance(text, str) or not text.strip() for text in conflicts.values()):
        raise ValueError("版式冲突需要可读的具体原因")
    affected = adjustments.keys() | conflicts.keys()
    return {"adjustments": adjustments, "conflicts": conflicts,
            "page_bases": {row["page_id"]: adaptation_basis(row) for row in plan["pages"] if row["page_id"] in affected}}


def rematch(project, plan, conflicts):
    # Delegate only the pages whose current topology actually conflicts.
    from plan import LayoutLibrary, WORK, verify_preferences
    import content_plan

    refs = plan["inputs"]
    library = LayoutLibrary(WORK / refs["index"])
    dataset = load(project, refs["content_files"]["json"], "逐页内容")
    assets = load(project, refs["asset_index"], "素材索引")
    usage = load(project, refs["content_files"]["assets"], "素材使用计划")
    inventory = content_plan.inventory(project, dataset, usage, assets)
    needs = {row["page_id"]: content_plan.profile(row, inventory, refs["requirements"]) for row in dataset["pages"]}
    replacements, blocked = {}, {}
    context = {key: refs[key] for key in ("canvas_ratio", "project", "cover", "style")}
    for page in plan["pages"]:
        key = page["page_id"]
        if key not in conflicts:
            continue
        # The base plan stays immutable and available for comparison.
        prohibited = library.entries.pop(page["layout_id"])
        try:
            spec, draft, _, reasons = content_plan.select(library, needs[key], verify_preferences({}), context, None, None)
        finally:
            library.entries[page["layout_id"]] = prohibited
        if spec is None:
            blocked[key] = {"reason": conflicts[key], "candidate_issues": dict(reasons)}
            continue
        replacements[key] = content_plan.build_page(library, spec, draft, needs[key], context, refs["content_files"]["json"]["path"])
    effective = [replacements.get(row["page_id"], row) for row in plan["pages"]]
    content_plan.validate_plan({**plan, "pages": effective}, list(needs.values()), library)
    return replacements, blocked


def style_layout(project, state, plan, receipt, cover):
    style = state["style"]
    request = state["style_adaptation_request"]
    basis = object_hash([receipt["fingerprint"], style["sha256"], cover["fingerprint"], request])
    previous = state.get("style_layout")
    if previous and previous["fingerprint"] == basis:
        verified(project, previous, "版式风格适配记录")
        return previous
    prior_bases = request.get("page_bases", {})
    stale = {row["page_id"] for row in plan["pages"] if row["page_id"] in prior_bases
             and prior_bases[row["page_id"]] != adaptation_basis(row)}
    reviewable = {row["page_id"] for row in plan["pages"]} - stale
    adjustments = {key: row for key, row in request["adjustments"].items() if key in reviewable}
    conflicts = {key: row for key, row in request["conflicts"].items() if key in reviewable}
    replacements, blocked = rematch(project, plan, conflicts) if conflicts else ({}, {})
    blocked.update({key: {"reason": "该页内容或版式已更新，请复核先前的风格适配意见"} for key in sorted(stale)})
    pages = [{"page_id": row["page_id"], "order": row["order"], "source_layout_id": row["layout_id"],
              "effective_layout_id": replacements.get(row["page_id"], row)["layout_id"],
              "adjustments": adjustments.get(row["page_id"], {}),
              "preserve_slots": [slot["asset_id"] for slot in row["image_slots"] if slot["must_preserve_original"]]}
             for row in plan["pages"]]
    path = f"layout/style-adaptation-{basis[:16]}.json"
    target = project.output(path)
    write_json(target, {"format": "ppt-content-style-layout/v1", "fingerprint": basis,
                        "base_layout": {"version": receipt["version"], "fingerprint": receipt["fingerprint"],
                                        "json": receipt["files"]["json"]},
                        "content_version": receipt["content_version"], "cover": cover["fingerprint"], "style": style,
                        "pages": pages, "replacements": replacements, "blocked": blocked,
                        "adjustment_scopes": list(adjustments), "rematched_page_ids": list(replacements)})
    result = {"path": path, "sha256": file_hash(target), "fingerprint": basis,
              "reused_page_count": len(pages) - len(replacements) - len(blocked),
              "rematched_page_ids": list(replacements), "blocked_page_ids": list(blocked)}
    state["style_layout"] = result
    return result


def advance(stage, layout, fields):
    flow, project, args = stage.workflow, stage.project, stage.args
    state = flow.state
    try:
        task = cover_inputs(project, stage.manifest, fields["content"], layout)
    except (ValueError, OSError, KeyError) as error:
        if args.action in OPERATIONS:
            raise
        return stage.result("blocked_cover_inputs", str(error), layout=layout, **fields)
    state.setdefault("cover_revision", 1)
    state.setdefault("covers", [])
    state.setdefault("cover_decisions", [])
    task["design_feedback"] = state.get("cover_feedback", "")
    task["style_feedback"] = state.get("cover_style_feedback", task["design_feedback"])
    basis = signature(task)
    current_revision = state["cover_revision"]
    if state.get("cover_input_fingerprint") not in (None, basis):
        started = state.get("cover_requested_revision") == current_revision or bool(flow.current_cover())
        invalidate(state, "封面文字、风格要求、素材或版式槽位已变更", advance_revision=started)
    state["cover_input_fingerprint"] = basis

    def report(status, **details):
        reason = ("提示词及素材任务已就绪，等待批量生图" if status == "awaiting_image_generation"
                  else "根据已确认内容生成或确认封面及风格")
        return stage.result(status, reason, layout=layout,
                            cover_page_id=task["page_id"], cover_title=task["title"], **fields, **details)

    action = args.action
    reference = absolute_reference(project, task)
    if action == "begin-cover":
        flow.check_cover_revision()
        if flow.current_cover():
            raise ValueError("当前封面候选已登记，请查看当前状态")
        return flow.cover_task(reference, begin=True, content=task, report=report)
    if action == "record-cover":
        flow.check_cover_revision()
        if state.get("cover_requested_revision") != state["cover_revision"]:
            raise ValueError("请先领取当前封面生图任务")
        snapshot = read_json(flow.cover_dir() / "task.json")
        if snapshot["revision"] != state["cover_revision"] or snapshot["cover_input_fingerprint"] != basis:
            raise ValueError("当前回图与封面任务输入已失效")
        flow.record_cover(task)
    if action == "retry-cover":
        if flow.cover_returns() and not (args.unusable_return and args.feedback.strip()):
            raise ValueError("本次原图已存在，请恢复登记。确实不可用时需说明原因")
        flow.retry_cover()
    if action in {"approve-cover", "reject-cover"}:
        if action == "approve-cover":
            acceptance(state, args)
            if flow.current_cover():
                verified_cover(project, flow.current_cover())
        flow.review_cover(content=True)
        if action == "reject-cover":
            state["cover_feedback"] = args.feedback or task["design_feedback"]
            state["cover_style_feedback"] = (task["style_feedback"] if args.keep_design or not args.feedback
                                            else args.feedback)
            task["design_feedback"] = state["cover_feedback"]
            task["style_feedback"] = state["cover_style_feedback"]
            state["cover_input_fingerprint"] = signature(task)
    cover = state.get("approved_cover")
    if not cover:
        if action == "record-style":
            raise ValueError("等待用户实际确认当前封面后再提取视觉风格")
        candidate = flow.current_cover()
        if candidate:
            image, original = verified_cover(project, candidate)
            return report("awaiting_cover_approval", image=str(image), original=str(original),
                          fingerprint=candidate["fingerprint"], revision=candidate["revision"], cover_record=candidate)
        return flow.cover_task(reference, content=task, report=report)
    cover_path, _ = verified_cover(project, cover)
    approval = next((row for row in reversed(state["cover_decisions"])
                     if row["decision"] == "approved" and row["fingerprint"] == cover["fingerprint"]), None)
    if (not approval or approval["sha256"] != cover["sha256"] or approval["revision"] != cover["revision"]
            or (approval.get("by") != "user" and not (
                approval.get("by") == "test_fixture" and state.get("allow_test_cover_confirmation")))):
        raise ValueError("确认记录与当前封面哈希不一致")
    if action == "record-style":
        plan = load(project, layout["files"]["json"], "基础版式计划")
        state["style_adaptation_request"] = adaptation_request(args.adaptation, plan, task["page_id"])
        flow.record_style(task)
    style = state.get("style")
    if not style:
        return report("extract_style", cover=str(cover_path), cover_fingerprint=cover["fingerprint"],
                      cover_sha256=cover["sha256"], approval=approval, style_guide=str(EXTRACTION_GUIDE),
                      design_image=str(project.output((cover.get("design_base") or cover)["path"])),
                      ignore_content_assets=cover["asset_placement"], reusable_style_candidates=[
                          {"sha256": row["sha256"], "path": row["path"]} for row in state.get("style_history", [])
                          if row["design_fingerprint"] == cover["design_fingerprint"]])
    if style["cover_sha256"] != cover["sha256"] or style["cover_fingerprint"] != cover["fingerprint"]:
        raise ValueError("风格记录与当前确认封面不一致")
    verified(project, style, "已确认封面的风格规范")
    plan = load(project, layout["files"]["json"], "基础版式计划")
    adaptation = style_layout(project, state, plan, layout, cover)
    status = "blocked_style_adaptation" if adaptation["blocked_page_ids"] else "awaiting_prompt_building"
    details = {}
    built = state.get("prompt_build")
    if status == "awaiting_prompt_building" and built:
        try:
            current_basis = checkpoint_basis({**fields, "layout": layout, "style": style, "style_layout": adaptation,
                                              "cover_record": cover, "cover_fingerprint": cover["fingerprint"],
                                              "input_fingerprint": stage.input_fingerprint})
            if built["basis"] != current_basis:
                raise ValueError("正式输入已变更，需要更新提示词")
            verify_publication(project.root, built)
        except (ValueError, OSError, KeyError) as error:
            details["prompt_build_issue"] = str(error)
        else:
            status = "awaiting_image_generation"
            details["prompt_build"] = built
    return report(status, cover=str(cover_path), cover_fingerprint=cover["fingerprint"], cover_record=cover, approval=approval,
                  style=style, style_layout=adaptation, **details)

