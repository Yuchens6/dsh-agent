"""Build numbered previews and hand off the exact set confirmed by the user."""

from io import BytesIO

from PIL import Image, ImageDraw, ImageFont, ImageOps

from content_preview import content_delivery
from inputs import fingerprint, image_size, object_hash, page_input, path_at, read_json, resolve_inputs, shared_inputs
from modes import settings
from state import FINISHED, now, restore_version, write_file, write_json

APPROVAL = "approved_images.json"
FORMAT = "ppt-approved-images/v1"
MANUAL = "manual_batch"


def migrate(project, index):
    """Archive old review state and cancel only tasks created by visual review."""
    changed = False
    for entry in index["pages"].values():
        old = {key: entry.pop(key) for key in
               ("review_retry", "review_paused", "review_lock", "review_status", "current_review_status")
               if key in entry}
        if not old:
            continue
        changed = True
        entry["legacy_visual_review"] = {"status": entry["status"], **old}
        active = project.task(entry)
        retry = old.get("review_retry") or {}
        cancelled = active and (active.get("review_retry") or active["token"] == retry.get("token"))
        if cancelled:
            project.retire(entry, "pending", "已停用旧视觉审核任务，保留原图与任务记录")
        if cancelled or (not active and (retry or entry["status"] in {"approved", "rejected"})):
            generated = any(version.get("input_hash") == entry.get("input_hash")
                            for version in entry.get("versions", []))
            entry.update(status="generated" if generated else "pending", failure_reason=None)

    path = project.output(APPROVAL)
    if path.is_file():
        old = read_json(path)
        if old.get("format") == FORMAT and not old.get("confirmation_mode"):
            archive = project.output(f"generation_logs/legacy-visual-approval-{object_hash(old)[:16]}.json")
            if not archive.is_file():
                write_json(archive, old)
            invalidate(project, "awaiting_confirmation", "整套图片待人工确认")
    if changed:
        project.save(index)
        project.log("manual_batch_migration")


def invalidate(project, status, reason):
    previous = approval(project)
    if previous.get("set_status") == "passed":
        saved = project.output(f"generation_logs/approval-{object_hash(previous)[:16]}.json")
        if not saved.is_file():
            write_json(saved, previous)
    write_json(project.output(APPROVAL), {"format": FORMAT, "confirmation_mode": MANUAL,
                                         "set_status": status, "reason": reason, "pages": []})


def approval(project):
    path = project.output(APPROVAL)
    data = read_json(path) if path.is_file() else {}
    return data if data.get("format") == FORMAT and data.get("confirmation_mode") == MANUAL else {}


def with_confirmation(page):
    status = "source_confirmed" if page["final_image_version"] == "source" else "human_confirmed"
    return {**page, "review_status": status}


def batch_pages(project, index):
    config = settings(project)
    plan, prompts, source, _, _ = resolve_inputs(project.root, config)
    if not plan:
        raise ValueError("模板规划没有页面")
    shared = shared_inputs(source)
    missing, selected = {}, []
    seen = set()
    for page in plan:
        page_id = page["page_id"]
        entry = index["pages"].get(page_id)
        if not entry or entry.get("upstream_blocked") or entry["status"] not in FINISHED or project.task(entry):
            missing[page_id] = ((entry or {}).get("failure_reason") or (entry or {}).get("status") or "尚未生成")
            continue
        try:
            manifest = page_input(page, prompts.get(page_id), shared)
            result = batch_page(project, page, entry, manifest, shared, config["output"])
            if shared.get("content_project") and (key := result.get("design_image_sha256", result["image_sha256"])) in seen:
                raise ValueError("与前页使用相同图片内容")
            seen.add(result.get("design_image_sha256", result["image_sha256"]))
            selected.append(result)
        except (OSError, ValueError, KeyError) as error:
            missing[page_id] = str(error)
    return selected, missing


def batch_page(project, page, entry, manifest, shared, output):
    if any(entry.get(key) != value for key, value in manifest.items()):
        raise ValueError("成图输入已变化，请同步正式提示词及生图任务")
    extra = {}
    if manifest["cover_reuse"]:
        version = "source"
        path = path_at(shared["cover"])
        image_path = path.as_posix()
        digest = shared["cover_sha256"]
        size = shared["size"]
        if entry.get("current_image_sha256") != digest:
            raise ValueError("确认封面已变化，请重新同步封面")
        if manifest.get("content_project"):
            cover = read_json(project.output("workflow_state.json"))["approved_cover"]
            design = cover.get("design_base") or cover
            raw = project.output(cover["original_path"])
            if fingerprint(raw) != cover["source_sha256"] or fingerprint(project.output(design["path"])) != design["sha256"]:
                raise ValueError("已确认的封面原始图或设计底图已变化")
            extra = {"order": manifest["content_order"], "content_ref": manifest["content_ref"],
                     "raw_image_path": cover["original_path"], "raw_image_sha256": cover["source_sha256"],
                     "design_image_path": design["path"], "design_image_sha256": design["sha256"]}
            if placement := cover.get("asset_placement"):
                if fingerprint(project.output(placement["path"])) != placement["sha256"]:
                    raise ValueError("已确认的封面原件位置记录已变化")
                extra["cover_asset_placement"] = placement
    else:
        version = entry.get("latest_version")
        image = next((item for item in entry["versions"] if item["version"] == version), None)
        if not image or image["input_hash"] != entry["input_hash"]:
            raise ValueError("当前没有与本次生图输入匹配的版本")
        restore_version(project, image)
        image_path = image["image_path"]
        path = project.output(image_path)
        digest = fingerprint(path)
        size = image_size(path)
        if digest != image["image_sha256"] or size != image["final_size"]:
            raise ValueError("图片与生图归档的哈希或尺寸不符")
        if size[0] * 9 != size[1] * 16 or size[0] < output["width"] or size[1] < output["height"]:
            raise ValueError("图片画幅或尺寸不满足当前配置")
        if manifest.get("content_project"):
            extra = {"order": manifest["content_order"], **content_delivery(project, entry, image)}
            review = extra["content_review"]
            if review.get("preview_path"):
                image_path, digest = review["preview_path"], review["preview_sha256"]
    return {
        "page_id": page["page_id"], "page_type": page["page_type"], "layout_id": page.get("layout_id"),
        "final_image_path": image_path, "final_image_version": version, "image_sha256": digest, "size": size,
        "replaceable_elements": page.get("replaceable_elements", []),
        "editable_notes": page.get("editable_ppt_notes", []),
        "visual_spec": {key: manifest[key] for key in ("style_path", "style_version", "negative_path", "layout_spec")},
        "input_hash": entry["input_hash"], **extra,
    }


def render_previews(project, pages, signature):
    paths = []
    tiles_per_sheet = 12
    for offset in range(0, len(pages), tiles_per_sheet):
        batch = pages[offset:offset + tiles_per_sheet]
        filename = f"page_previews/overview-{signature[:16]}-{offset // tiles_per_sheet + 1:02}.png"
        paths.append(filename)
        path = project.output(filename)
        if path.is_file():
            continue
        columns, width, height = 3, 416, 266
        sheet = Image.new("RGB", (columns * width, ((len(batch) + columns - 1) // columns) * height), "#edf1f5")
        painter = ImageDraw.Draw(sheet)
        try:
            font = ImageFont.load_default(size=18)
        except TypeError:
            font = ImageFont.load_default()
        for i, page in enumerate(batch):
            x, y = (i % columns) * width + 8, (i // columns) * height + 8
            version = page["final_image_version"]
            if version is None:
                painter.text((x, y), f"{page['page_id']}  /  ATTENTION", fill="#9e331b", font=font)
                continue
            caption = "source" if version == "source" else f"v{version:03}"
            if page.get("data_regions"):
                caption += "  /  DATA PENDING"
            elif page.get("text_issues"):
                caption += "  /  TEXT REVIEW"
            painter.text((x, y), f"{page['page_id']}  /  {caption}", fill="#142536", font=font)
            source = path_at(page["final_image_path"], project.root)
            with Image.open(source) as opened:
                image = ImageOps.exif_transpose(opened).convert("RGB")
                image.thumbnail((400, 225), Image.Resampling.LANCZOS)
            sheet.paste(image, (x, y + 26))
        data = BytesIO()
        sheet.save(data, format="PNG")
        write_file(path, data.getvalue())
    return paths


def refresh(project, index):
    previous = approval(project)
    try:
        pages, missing = batch_pages(project, index)
    except (ValueError, OSError, KeyError) as error:
        if previous.get("pages"):
            invalidate(project, "stale", "成图输入无法核验")
        return {"status": "blocked", "reason": str(error), "previews": []}
    if missing:
        if previous.get("pages"):
            invalidate(project, "stale", "成图状态有变化，请查看更新后的整套总览")
        paths = []
        state_path = project.output("workflow_state.json")
        state = read_json(state_path) if state_path.is_file() else {}
        if state.get("mode") == "content" and (state.get("page_pilot") or {}).get("approved"):
            plan, _, _, _, _ = resolve_inputs(project.root, settings(project))
            ready = {page["page_id"]: page for page in pages}
            tiles = [ready.get(key, {"page_id": key, "final_image_version": None, "reason": missing.get(key)})
                     for key in (row["page_id"] for row in plan)]
            paths = render_previews(project, tiles, object_hash(tiles))
        return {"status": "incomplete", "ready_count": len(pages),
                "page_count": len(pages) + len(missing), "missing": missing, "previews": paths, "pages": pages}
    signature = object_hash(pages)
    confirmed = (previous.get("set_status") == "passed" and previous.get("review_fingerprint") == signature
                 and previous.get("pages") == [with_confirmation(page) for page in pages])
    if previous.get("pages") and not confirmed:
        invalidate(project, "stale", "图片版本有变化，请重新确认整套总览")
    paths = render_previews(project, pages, signature)
    return {"status": "ready", "fingerprint": signature, "previews": paths, "pages": pages, "confirmed": confirmed}


def pilot_preview(project, page_ids):
    rows, missing = batch_pages(project, project.read())
    pages = [page for page in rows if page["page_id"] in page_ids]
    failures = {page_id: missing[page_id] for page_id in page_ids if page_id in missing}
    summary = sorted(pages + [{"page_id": page, "final_image_version": None, "reason": reason}
                               for page, reason in failures.items()], key=lambda row: page_ids.index(row["page_id"]))
    signature = object_hash({"scope": "pilot", "pages": summary})
    return {"status": "incomplete" if failures else "ready", "missing": failures, "pages": pages,
            "previews": render_previews(project, summary, signature), "fingerprint": signature}


def confirm(project, index, preview, signature):
    if preview.get("fingerprint") != signature or preview["status"] != "ready":
        raise ValueError("整套图片尚未就绪，或总览已变化，请查看当前总览")
    if preview["confirmed"]:
        return handoff(project, preview)
    confirmed_at = now().isoformat()
    for page in preview["pages"]:
        version = page["final_image_version"]
        if version != "source":
            entry = index["pages"][page["page_id"]]
            selected = next(item for item in entry["versions"] if item["version"] == version)
            entry.update(current_version=version, current_image_path=page["final_image_path"],
                         current_image_sha256=page["image_sha256"], current_final_size=page["size"],
                         current_original_size=selected["original_size"])
    document = {"format": FORMAT, "confirmation_mode": MANUAL, "set_status": "passed",
                "review_fingerprint": signature, "confirmed_at": confirmed_at,
                "pages": [with_confirmation(page) for page in preview["pages"]]}
    project.save(index)
    write_json(project.output(APPROVAL), document)
    project.log("manual_batch_confirmed", fingerprint=signature, page_count=len(document["pages"]))
    return {"manifest": project.output(APPROVAL).as_posix(), **document}


def handoff(project, preview):
    if preview["status"] != "ready" or not preview["confirmed"]:
        raise ValueError("整套图片尚未人工确认，无法交付给图片转可编辑 PPT")
    return {"manifest": project.output(APPROVAL).as_posix(), **approval(project)}
