"""Read the existing planner and prompt-builder contracts."""

from functools import lru_cache
from hashlib import sha256
import json
from pathlib import Path
import re
import sys

from PIL import Image, ImageOps


WORK = Path(__file__).resolve().parents[3]
PAGE_ID = re.compile(r"PAGE-\d{3,}\Z")
CONTENT_PAGE_ID = re.compile(r"P\d{2,}\Z")
CONTENT_IMAGE_STAGES = {"awaiting_image_generation", "awaiting_pilot_approval",
                        "awaiting_page_approval", "awaiting_r28_conversion", "awaiting_r28_pilot_approval", "done"}
IMAGE_NAME = re.compile(r"[0-9]{3,}_[a-z][a-z0-9_]*\Z")
BUILDER = WORK / "skills/ppt-prompt-builder/scripts"


def read_json(path):
    with Path(path).open(encoding="utf-8-sig") as stream:
        return json.load(stream)


def object_hash(value):
    return sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                             separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def file_hash(path):
    with Path(path).open("rb") as stream:
        digest = sha256()
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def path_at(value, base=WORK):
    if not value:
        raise ValueError("缺少文件路径")
    return (base / value).resolve(strict=True)


def label(path):
    return path.relative_to(WORK).as_posix() if path.is_relative_to(WORK) else path.as_posix()


@lru_cache(maxsize=32)
def input_digest(path, size, mtime_ns, ctime_ns):
    return file_hash(path)


def fingerprint(path):
    stat = path.stat()
    return input_digest(path, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)


def image_size(path):
    with Image.open(path) as image:
        if image.format not in {"PNG", "JPEG", "WEBP"} or getattr(image, "n_frames", 1) != 1:
            raise ValueError("需要单张 PNG、JPEG 或 WebP 图片")
        image.verify()
    with Image.open(path) as image:
        return list(ImageOps.exif_transpose(image).size)


def content_pages(project, index, plan):
    sys.path.insert(0, str(BUILDER))
    try:
        from content_prompts import verify_publication
    finally:
        sys.path.pop(0)
    state = read_json(project / "workflow_state.json")
    checkpoint = state["checkpoint"]
    receipt = checkpoint.get("prompt_build")
    if (state.get("mode") != "content" or checkpoint["stage"] not in CONTENT_IMAGE_STAGES
            or not receipt or receipt != state.get("prompt_build")
            or (project / receipt["path"]).resolve() != index):
        raise ValueError("内容模式需要第六阶段已登记的当前提示词索引")
    prompts = verify_publication(project, receipt)
    if path_at(prompts["project_path"]) != project:
        raise ValueError("内容提示词索引与当前项目不同")
    adaptation = read_json(project / checkpoint["style_layout"]["path"])
    replacements = adaptation["replacements"]
    pages = [replacements.get(row["page_id"], row) for row in plan["pages"]]
    if [(p["page_id"], p["order"]) for p in pages] != [(p["page_id"], p["order"]) for p in prompts["pages"]]:
        raise ValueError("有效版式顺序与内容提示词索引不同")
    return pages, prompts


def resolve_inputs(project, config):
    project = Path(project).resolve()
    state_path = project / "workflow_state.json"
    state = read_json(state_path) if state_path.is_file() else {}
    if state.get("mode") == "content":
        receipt = state.get("checkpoint", {}).get("prompt_build")
        if not receipt:
            raise ValueError("内容项目尚无第六阶段正式提示词交付记录")
        index = path_at(receipt["path"], project)
    else:
        index = path_at(config.get("prompt_index", "prompts/prompt_index.json"), project)
    prompts = read_json(index)
    if prompts.get("format") != "ppt-prompt-index/v1":
        raise ValueError(f"无法识别逐页提示词索引 {index}")
    declared = path_at(prompts.get("plan_path"))
    plan_path = path_at(config["plan"], project) if config.get("plan") else declared
    if plan_path != declared:
        raise ValueError("配置规划与提示词索引引用的规划不同")
    plan = read_json(plan_path)
    if plan.get("format") != "ppt-template-plan/v1" or plan.get("page_count") != len(plan["pages"]):
        raise ValueError(f"无法核实模板规划 {plan_path}")
    pages = plan["pages"]
    if plan.get("mode") == "content" or prompts.get("production_mode") == "content":
        if plan.get("mode") != "content" or prompts.get("production_mode") != "content":
            raise ValueError("内容索引与版式计划的生产模式不同")
        pages, prompts = content_pages(project, index, plan)
    rows = {row["page_id"]: row for row in prompts["pages"]}
    if len(rows) != len(prompts["pages"]) or len({p["page_id"] for p in pages}) != len(pages):
        raise ValueError("规划或提示词索引含有重复页号")
    if set(rows) - {p["page_id"] for p in pages}:
        raise ValueError("提示词索引含有规划外页号")
    paths = [row["prompt_path"] for row in rows.values() if row.get("prompt_path")]
    if len(set(paths)) != len(paths) or len({Path(path).stem.casefold() for path in paths}) != len(paths):
        raise ValueError("提示词索引有重复输出文件名")
    return pages, rows, prompts, label(index), label(plan_path)


def shared_inputs(prompts):
    if prompts.get("mode") != "production":
        raise ValueError("提示词索引是预览版，正式任务需要 production / ready")
    if prompts.get("missing_inputs"):
        raise ValueError("提示词索引缺少 " + "、".join(prompts["missing_inputs"]))
    cover = prompts.get("cover") or {}
    cover_path = path_at(cover.get("path"))
    if fingerprint(cover_path) != cover.get("sha256"):
        raise ValueError("确认封面已变化，请重新执行提示词组装")
    size = image_size(cover_path)
    style_path = path_at(prompts.get("style_input_path"))
    negative_path = path_at(prompts.get("negative_input_path"))
    if style_path.suffix.lower() == ".json" and read_json(style_path).get("preview_only"):
        raise ValueError("风格规范标为仅用于预览")
    # Verify the upstream version against the current style and negative text,
    # using its own canonical parsing rather than deriving a new visual style.
    from types import SimpleNamespace

    sys.path.insert(0, str(BUILDER))
    try:
        from build import CONTRACT_REVISION
        from sources import style_context

        context = style_context(SimpleNamespace(cover=cover_path, style=style_path,
                                negative=negative_path if negative_path != style_path else None,
                                preview=False), {})
    finally:
        sys.path.pop(0)
    if (context["style_version"] != prompts.get("style_version") or context["missing_inputs"]
            or context["issues"]):
        raise ValueError("封面、全局风格或负面词与提示词索引不一致，请重新组装")
    examples = path_at(prompts["examples_input_path"]) if prompts.get("examples_input_path") else None
    return {"cover": label(cover_path), "size": size, "cover_sha256": cover["sha256"],
            "style_version": prompts["style_version"], "style_path": label(style_path),
            "negative_path": label(negative_path), "style_sha256": fingerprint(style_path),
            "negative_sha256": fingerprint(negative_path),
            "global_revision": object_hash({"builder": CONTRACT_REVISION, "context": context}),
            "content_project": prompts.get("project_path") if prompts.get("production_mode") == "content" else None,
            "test_fixture": prompts.get("test_fixture", False),
            "overrides": read_json(examples)["pages"] if examples else {}}


def page_input(page, row, shared):
    page_id = page["page_id"]
    content_project = shared.get("content_project")
    if not (CONTENT_PAGE_ID if content_project else PAGE_ID).fullmatch(page_id):
        raise ValueError(f"无效的页面编号 {page_id}")
    if not row or any(row.get(key) != page.get(key) for key in ("page_type", "layout_id")):
        raise ValueError("提示词页型或版式与规划不一致，请重新组装该页")
    if row.get("style_version") != shared["style_version"]:
        raise ValueError("页面的风格版本过期，请重新组装该页")
    reused = page["page_type"] == "封面页"
    if reused and row.get("status") != "reuse_cover":
        raise ValueError("封面页没有复用指令")
    if not reused and (row.get("status") != "ready" or row.get("sendable") is not True):
        details = "、".join(str(item.get("detail") or item.get("message", "")) for item in row.get("issues", [])
                           if item.get("severity") == "error")
        raise ValueError(f"上游状态 {row.get('status')}，{details or '该页未达到正式提交条件'}")
    prompt_path = path_at(row["prompt_path"])
    if not IMAGE_NAME.fullmatch(prompt_path.stem):
        raise ValueError("提示词文件名不符合上游的安全命名格式")
    if not content_project and object_hash({"global": shared["global_revision"], "page": page,
                    "override": shared["overrides"].get(page_id, {}), "path": label(prompt_path)}) != row.get("input_hash"):
        raise ValueError("当前页面规划或示例文案已变化，请重新组装提示词")
    prompt_sha = fingerprint(prompt_path)
    if prompt_sha != row.get("prompt_sha256") or not prompt_path.read_text(encoding="utf-8-sig").strip():
        raise ValueError("提示词为空或内容与索引不一致，请重新组装")
    references = [dict(ref) for ref in row.get("references", [])]
    selected = [ref for ref in references if ref.get("use")]
    if (not selected or selected[0].get("role") != "cover_style"
            or path_at(selected[0].get("path")) != path_at(shared["cover"])
            or sum(ref.get("role") == "cover_style" for ref in selected) != 1):
        raise ValueError("首张实际参考图必须是已确认的原创封面")
    expected_roles = {"cover_style", "layout_structure", "approved_content"}
    for ref in selected:
        if ref.get("role") not in expected_roles or not ref.get("purpose"):
            raise ValueError("已启用参考图缺少明确的用途")
        if content_project and ref.get("usage_mode") == "preserve_original":
            raise ValueError("保真原件不能作为模型重绘参考")
        source = path_at(ref["path"])
        ref["path"] = label(source)
        if ref["role"] != "cover_style":
            image_size(source)
        digest = fingerprint(source)
        if content_project and ref.get("sha256") and ref["sha256"] != digest:
            raise ValueError("实际提交的参考图与当前内容索引的哈希不同")
        ref["sha256"] = digest
        if ref["role"] == "layout_structure" and ref["sha256"] != row.get("layout_attachment", {}).get("sha256"):
            raise ValueError("版式附件与组装索引的哈希不符")
    spec_path, layout_version, spec_sha = None, None, None
    if not reused:
        spec_path = path_at(page.get("spec_path") or (row.get("spec") or {}).get("path"))
        if spec_path != path_at((row.get("spec") or {}).get("path")):
            raise ValueError("规划与提示词引用的版式文件不同")
        spec = read_json(spec_path)
        if spec.get("layout_id") != page["layout_id"] or object_hash(spec) != row.get("spec_content_hash"):
            raise ValueError("版式规范已变化，请重新组装提示词")
        spec_sha = fingerprint(spec_path)
        layout_version = spec.get("version") or spec.get("revision") or row["spec_content_hash"]
    result = {"page_id": page_id, "page_type": page["page_type"], "layout_id": page.get("layout_id"),
            "prompt_path": label(prompt_path), "stem": prompt_path.stem,
            "prompt_sha256": prompt_sha, "references": references, "cover_reference_path": shared["cover"],
            "style_version": shared["style_version"], "layout_version": layout_version,
            "layout_spec": label(spec_path) if spec_path else None, "layout_spec_sha256": spec_sha,
            "style_path": shared["style_path"], "negative_path": shared["negative_path"],
            "style_sha256": shared["style_sha256"], "negative_sha256": shared["negative_sha256"],
            "upstream_build_hash": row.get("build_hash"), "cover_reuse": reused}
    if content_project:
        body = prompt_path.read_text(encoding="utf-8-sig")
        # Original-only changes can be recomposed against an already inspected base.
        before, marker, after = body.partition("## 原始素材、插画与辅助图形")
        tail = re.split(r"\n## ", after, maxsplit=1)
        model_basis = object_hash({
            "body": before + ("\n## " + tail[1] if marker and len(tail) == 2 else after),
            "layout": [page["layout_id"], spec_sha, row.get("text_regions")],
            "style": shared["style_version"], "references": selected, "data": row["data_regions"],
            "other_image_slots": [slot for slot in row["image_slots"] if slot["usage_mode"] != "preserve_original"],
            "original_slot_ids": [slot["slot_id"] for slot in row["image_slots"]
                                  if slot["usage_mode"] == "preserve_original"],
        })
        result.update(content_project=content_project, page_content_version=row["page_content_version"],
                      image_slots=row["image_slots"], data_regions=row["data_regions"], asset_ids=row["asset_ids"],
                      content_input_files=row["input_files"], test_fixture=bool(shared.get("test_fixture")),
                      content_ref=row["content_ref"], content_order=row["order"], model_basis=model_basis)
    return result


def verify_manifest(manifest):
    if project := manifest.get("content_project"):
        _, rows, _, _, _ = resolve_inputs(path_at(project), {})
        if rows.get(manifest["page_id"], {}).get("build_hash") != manifest["upstream_build_hash"]:
            raise ValueError("内容提示词任务版本已过期，请重新准备")
    for path, digest in [
        (manifest["prompt_path"], manifest["prompt_sha256"]),
        (manifest["style_path"], manifest["style_sha256"]),
        (manifest["negative_path"], manifest["negative_sha256"]),
        (manifest["layout_spec"], manifest["layout_spec_sha256"]),
        *manifest.get("content_input_files", {}).items(),
        *((ref["path"], ref["sha256"]) for ref in manifest["references"] if ref.get("use")),
    ]:
        if path and fingerprint(path_at(path)) != digest:
            raise ValueError(f"任务输入已变化，请重新准备 {path}")
