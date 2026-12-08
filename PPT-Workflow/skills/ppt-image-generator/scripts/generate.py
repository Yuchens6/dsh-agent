"""Prepare, resume and archive PPT image generation jobs."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import json
from pathlib import Path
import sys

from api import APIError, RunBudget, download_image, generate
from confirmation import confirm, handoff, migrate, refresh
from content_preview import compose, latest_image
from inputs import file_hash, image_size, object_hash, page_input, path_at, read_json, resolve_inputs, shared_inputs, verify_manifest
from modes import EXAMPLE, MODES, generation_parameters, select, settings
from state import DIRS, FINISHED, Project, archive, now, restore_version, snapshot_attempt, write_file, write_json


def emit(value):
    print(json.dumps(value, ensure_ascii=False, indent=2))


def initialize(project):
    for folder in DIRS:
        project.output(folder).mkdir(exist_ok=True)
    config = project.output("generation_config.json")
    if not config.exists():
        write_file(config, EXAMPLE.read_bytes())


def change_page(project, entry, manifest, selection, config, force):
    params = generation_parameters(config, selection)
    manifest["output_size"] = [config["output"]["width"], config["output"]["height"]]
    enabled = [ref for ref in manifest["references"] if ref.get("use")]
    effective = enabled[:selection.get("max_references", len(enabled))]
    if manifest.get("content_project") and len(effective) != len(enabled):
        raise ValueError("当前生图方式无法传完本页启用的附件，请调整附件能力或更新正式提示词索引")
    version_basis = {"inputs": manifest, "parameters": params,
                     "omitted_references": [item["sha256"] for item in enabled[len(effective):]]}
    if manifest["cover_reuse"]:
        version_basis = {"cover": manifest["cover_reference_path"], "sha256": enabled[0]["sha256"]}
    digest = object_hash(version_basis)
    previous = entry.get("input_hash")
    # A resume may omit capabilities or authorization and select a different
    # transport. Keep the original request while its content is still current.
    if (previous and not force and (project.task(entry) or entry.get("status") in FINISHED)
            and entry.get("generation_parameters", {}).get("output") == params["output"]
            and all(entry.get(key) == value for key, value in manifest.items()
                    if key in entry or key not in {"content_ref", "content_order", "model_basis"})):
        digest, params, effective = previous, entry["generation_parameters"], entry["effective_references"]
    entry.update({**manifest, "input_hash": digest, "effective_references": effective,
                  "generation_parameters": params, "upstream_blocked": False})
    entry.setdefault("status", "pending")
    entry.setdefault("retry_count", 0)
    for key in ("mode", "tool", "model", "current_image_path", "current_version", "latest_version",
                "original_size", "final_size", "generated_at", "failure_reason", "cost",
                "active_attempt"):
        entry.setdefault(key, None)
    entry.setdefault("versions", [])
    if manifest["cover_reuse"]:
        source = path_at(manifest["cover_reference_path"])
        size = image_size(source)
        entry.update(status="reused", current_image_path=source.as_posix(), mode="reuse", tool=None,
                     current_image_sha256=enabled[0]["sha256"], current_version=None,
                     original_size=size, final_size=size, failure_reason=None,
                     current_original_size=size, current_final_size=size)
        return "skip"
    current = next((item for item in entry["versions"] if item["version"] == entry["current_version"]), None)
    if current:
        entry.update(current_original_size=current["original_size"], current_final_size=current["final_size"])
    attempt = project.task(entry)
    if force or previous != digest:
        if attempt:
            project.retire(entry, "stale" if not force else "retry_pending", "输入变化或已指定重生")
        if force or previous:
            entry.update(status="retry_pending" if force else "stale", failure_reason=None)
        entry["retry_count"] = 0
        return "queue"
    if entry["status"] in FINISHED:
        last = entry["versions"][-1] if entry["versions"] else None
        if entry.get("result_input_hash") == digest and current and last:
            try:
                restore_version(project, current)
                if last != current:
                    restore_version(project, last)
            except (ValueError, OSError) as error:
                entry["failure_reason"] = f"请找回已登记版本的原图：{error}"
                return "waiting"
            entry["failure_reason"] = None
            return "skip"
        entry.update(status="retry_pending", failure_reason="当前图片或最新版本缺失")
    if attempt:
        raw = project.output(attempt["raw_path"])
        if raw.is_file():
            if attempt.get("received_needs_adjustment"):
                return "waiting"
            try:
                archive(project, entry, attempt, raw, manifest_output(entry),
                        crop=attempt.get("crop_confirmed", False))
            except (ValueError, OSError) as error:
                entry["failure_reason"] = f"保留本次回图，等待归档：{error}"
            else:
                return "skip"
        lease = attempt.get("lease_until")
        if not raw.is_file() and not entry["failure_reason"] and lease and datetime.fromisoformat(lease) <= now():
            entry["failure_reason"] = "等待回图已超时，请先找回原图或核实上次调用结果"
        return "waiting"
    return "queue"


def selected_ids(args, pages):
    explicit = set(args.page)
    available = {page["page_id"]: page["page_type"] for page in pages}
    unknown = explicit - available.keys()
    unknown_types = set(args.page_type) - set(available.values())
    if unknown or unknown_types:
        raise ValueError("未匹配页面或页型 " + "、".join(sorted(unknown | unknown_types)))
    if args.regenerate and not (explicit or args.page_type):
        raise ValueError("重生需要指定页面或页型")
    return explicit | {key for key, value in available.items() if value in args.page_type} if (
        explicit or args.page_type) else set(available)


def permitted_pages(project, ids, explicit):
    state_file = project.output("workflow_state.json")
    state = read_json(state_file) if state_file.is_file() else {}
    if state.get("mode") != "content":
        return
    pilot = state.get("page_pilot") or {}
    if pilot.get("approved") and pilot.get("cover_fingerprint") == state.get("approved_cover", {}).get("fingerprint"):
        return
    allowed = set(pilot.get("pages", [])) | {state["checkpoint"].get("cover_page_id")}
    if not explicit or not ids <= allowed:
        raise ValueError("先使用工作流登记三页试生成，首批确认前仅允许领取这些页及复用封面")


def prepare(project, config, args):
    selection = select(config, args.mode, args.capabilities, args.allow_paid_api)
    with project.lock():
        initialize(project)
        index = project.read()
        index["mode_selection"] = selection
        index["input_errors"] = []
        ids = None
        results = {key: [] for key in ("queued", "skipped", "waiting", "blocked")}
        recoveries = {}
        try:
            pages, rows, prompts, index_source, plan_source = resolve_inputs(project.root, config)
            ids = selected_ids(args, pages)
            permitted_pages(project, ids, args.page)
            index.update(prompt_index_path=index_source, plan_path=plan_source)
            try:
                shared = shared_inputs(prompts)
            except (OSError, ValueError, KeyError) as error:
                shared = None
                index["input_errors"].append(str(error))
                index["input_errors"].extend(f"缺少 {item}" for item in prompts.get("missing_inputs", []))
            current_ids = {page["page_id"] for page in pages}
            for page_id, orphan in index["pages"].items():
                if page_id not in current_ids:
                    project.retire(orphan, "stale", "该页已从规划移除，保留历史版本")
                    orphan["upstream_blocked"] = True
            for page in pages:
                page_id = page["page_id"]
                if page_id not in ids:
                    continue
                entry = index["pages"].setdefault(page_id, {"page_id": page_id, "page_type": page["page_type"],
                                                          "layout_id": page.get("layout_id")})
                try:
                    if shared is None:
                        raise ValueError(index["input_errors"][0])
                    manifest = page_input(page, rows.get(page_id), shared)
                    request = getattr(args, "regeneration_request", None)
                    force = args.regenerate and (entry.get("regeneration_request") != request if request
                                                 else not project.task(entry))
                    disposition = change_page(project, entry, manifest, selection, config, force)
                    if request:
                        entry["regeneration_request"] = request
                    if force:
                        entry["design_feedback"] = getattr(args, "feedback", "")
                except (OSError, ValueError, KeyError) as error:
                    entry["failure_reason"] = str(error)
                    entry["upstream_blocked"] = True
                    results["blocked"].append(page_id)
                    continue
                bucket = {"queue": "queued", "skip": "skipped", "waiting": "waiting"}[disposition]
                results[bucket].append(page_id)
                if disposition == "waiting":
                    pending = project.task(entry)
                    saved = pending or next((version for version in entry["versions"]
                                             if version["version"] == entry["current_version"]
                                             and not project.current_present(entry)), entry["versions"][-1])
                    raw = project.output(saved["raw_path"])
                    recoveries[page_id] = {"token": saved.get("token") or saved["attempt_token"],
                                           "raw_path": saved["raw_path"], "mode": saved["mode"],
                                           "raw_available": raw.is_file(), "reason": entry["failure_reason"],
                                           "api_download_pending": saved["mode"] == "api" and not raw.is_file()
                                           and pending is not None and api_return_path(project, saved).is_file()}
        except (OSError, ValueError, KeyError) as error:
            index["input_errors"].append(str(error))
        project.save(index)
        project.log("prepare", mode=selection["effective"], **results)
        project.report(index, ids, results["skipped"])
        results.update(mode=selection, errors=index["input_errors"], recoveries=recoveries)
    return results


def manifest_output(entry):
    return entry["generation_parameters"]["output"]


def page_entry(index, page_id):
    if page_id not in index["pages"]:
        raise ValueError(f"{page_id} 尚未准备，请先执行 prepare")
    return index["pages"][page_id]


def begin(project, page_id, config, expected_mode=None):
    with project.lock():
        permitted_pages(project, {page_id}, True)
        index = project.read()
        entry = page_entry(index, page_id)
        selection = index["mode_selection"]
        mode = selection["effective"]
        if not mode or (expected_mode and mode != expected_mode):
            raise ValueError("当前模式不可执行，请重新准备并检查能力或授权")
        if entry.get("upstream_blocked") or entry["status"] in FINISHED or project.task(entry):
            raise ValueError(f"{page_id} 当前不能领取，请查看生成索引")
        if generation_parameters(config, selection) != entry["generation_parameters"]:
            raise ValueError("生成配置已变化，请重新准备")
        if mode == "agent_native" and entry["retry_count"] > config["native"]["retries"]:
            raise ValueError("原生生图已达到重试上限，需显式重生")
        fields = ("style_path", "negative_path", "style_sha256", "negative_sha256",
                  "layout_spec", "layout_spec_sha256", "prompt_path", "prompt_sha256",
                  "references", "output_size")
        manifest = {key: entry[key] for key in fields}
        if entry.get("content_project"):
            manifest.update({key: entry[key] for key in ("content_project", "page_id", "content_input_files",
                                                         "upstream_build_hash")})
            manifest["design_feedback"] = entry.get("design_feedback", "")
        verify_manifest(manifest)
        lease = config["native"]["lease_seconds"]
        if mode == "api":
            api = config["api"]
            lease = 2 * (api["timeout_seconds"] + api["request_interval_seconds"] + 10) * (api["retries"] + 1)
        attempt = project.new_attempt(entry, mode, selection["tool"], manifest,
                                      0 if mode == "manual" else lease, entry["effective_references"],
                                      selection.get("reference_transport"))
        snapshot_attempt(project, entry, attempt)
        project.save(index)
        project.log("begin", page_id=page_id, mode=mode, token=attempt["token"])
        return {key: attempt[key] for key in ("token", "raw_path", "output_name", "effective_references")} | {
            "page_id": page_id, "action": "invoke_page_image", "task_file": project.task_file(entry).as_posix(),
            "prompt_snapshot": project.output(Path(attempt["raw_path"]).parent / "prompt.md").as_posix()}


def record(project, page_id, token, source=None, *, crop=False, cost=None, model=None, transport=None,
           reference_digests=None):
    with project.lock():
        index = project.read()
        entry = page_entry(index, page_id)
        for item in entry.get("versions", []):
            if item.get("attempt_token") == token:
                restore_version(project, item, source)
                if reference_digests is not None:
                    if reference_digests != [ref["sha256"] for ref in item["references"]]:
                        raise ValueError("实际发送的图片附件顺序或哈希与归档记录不符")
                    receipt = {"transport": transport or item.get("reference_transport"),
                               "sha256_in_order": reference_digests}
                    if item.get("reference_receipt") and item["reference_receipt"] != receipt:
                        raise ValueError("已有附件登记与本次提交不同")
                    if item.get("reference_receipt") != receipt:
                        item["reference_receipt"] = receipt
                        project.save(index)
                        project.log("reference_attested", page_id=page_id, token=token, **receipt)
                return item
        attempt = project.task(entry, token)
        if reference_digests is not None:
            if reference_digests != [ref["sha256"] for ref in attempt["effective_references"]]:
                raise ValueError("实际发送的图片附件顺序或哈希与任务不符")
            attempt["reference_receipt"] = {"transport": transport or attempt.get("reference_transport"),
                                            "sha256_in_order": reference_digests}
        source = source or project.output(attempt["raw_path"])
        crop = crop or attempt.get("crop_confirmed", False)
        attempt.update(cost=cost if cost is not None else attempt.get("cost"),
                       model=model or attempt.get("model"), crop_confirmed=crop,
                       reference_transport=transport or attempt.get("reference_transport"))
        project.save(index)
        try:
            result = archive(project, entry, attempt, source, manifest_output(entry), crop=crop,
                             cost=attempt["cost"], model=attempt["model"])
        except (ValueError, OSError) as error:
            entry.update(cost=attempt["cost"], model=attempt["model"], failure_reason=str(error))
            project.save(index)
            project.log("archive_error", page_id=page_id, token=token, reason=str(error))
            project.report(index)
            raise
        project.save(index)
        project.log("archive", page_id=page_id, token=token, path=result["image_path"])
        project.report(index)
        return result


def inspect_content(project, page_id, observation, reuse_base):
    with project.lock():
        index = project.read()
        entry = page_entry(index, page_id)
        config = settings(project)
        pages, rows, prompts, _, _ = resolve_inputs(project.root, config)
        page = next((item for item in pages if item["page_id"] == page_id), None)
        if not page or prompts.get("production_mode") != "content":
            raise ValueError("当前页面不属于正式内容项目")
        manifest = page_input(page, rows[page_id], shared_inputs(prompts))
        version = latest_image(entry)
        if not version or manifest["cover_reuse"] or project.task(entry):
            raise ValueError("等待本页当前内页任务完成归档")
        stale = any(entry.get(key) != value for key, value in manifest.items())
        if stale and not (reuse_base and entry.get("model_basis") == manifest["model_basis"]
                          and entry["status"] in FINISHED and version["input_hash"] == entry["input_hash"]
                          and version.get("content_review", {}).get("image_slots")):
            raise ValueError("本页输入变更。仅已核验的原件替换可复用同一底图")
        if not stale and (entry["status"] not in FINISHED or version["input_hash"] != entry["input_hash"]):
            raise ValueError("本页当前请求需要新的归档版本")
        raw_digest = file_hash(project.output(version["raw_path"]))
        if version.get("raw_sha256", raw_digest) != raw_digest:
            raise ValueError("原始回图已变化")
        try:
            review = compose(project, {**entry, **manifest}, version, observation)
        except (ValueError, OSError, KeyError) as error:
            if observation.get("image_sha256") == version["image_sha256"] and not stale:
                version["content_issue"] = str(error)
                project.save(index)
                project.log("content_inspection_error", page_id=page_id, reason=str(error))
                project.report(index)
            raise
        changed = version.get("content_review") != review or version.get("content_issue") or stale
        if stale:
            previous_input = version["input_hash"]
            change_page(project, entry, manifest, index["mode_selection"], config, False)
            version.setdefault("design_input_hash", previous_input)
            version.setdefault("recomposition_history", []).append({
                "input_hash": previous_input, "review": version["content_review"]})
            version["input_hash"] = entry["input_hash"]
            entry.update(status="generated", result_input_hash=entry["input_hash"])
        if changed and version.get("content_review") and not stale:
            version.setdefault("review_history", []).append(version["content_review"])
        version.update(content_review=review, raw_sha256=raw_digest)
        version.pop("content_issue", None)
        project.save(index)
        if changed:
            project.log("content_inspected", page_id=page_id, version=version["version"],
                        preview=review.get("preview_path"), recomposed_input=stale)
        project.report(index)
        return review


def fail(project, page_id, token, reason, temporary, cost=None, retry_count=None, *, discard_return=False):
    with project.lock():
        index = project.read()
        entry = page_entry(index, page_id)
        attempt = project.task(entry, token)
        if not discard_return and (project.output(attempt["raw_path"]).is_file()
                                   or api_return_path(project, attempt).is_file()):
            raise ValueError("已有回图或下载记录，请先恢复同一次结果")
        project.retire(entry, "retry_pending" if temporary else "failed", reason)
        if retry_count is None:
            entry["retry_count"] += int(temporary)
        else:
            entry["retry_count"] = retry_count
        entry["cost"] = cost
        project.save(index)
        project.log("failure", page_id=page_id, token=token, reason=reason, temporary=temporary)
        project.report(index)


def import_manual(project):
    with project.lock():
        index = project.read()
        matches = {}
        finished = {}
        for page_id, entry in index["pages"].items():
            attempt = project.task(entry)
            if attempt and attempt["mode"] == "manual":
                matches[Path(attempt["output_name"]).stem.casefold()] = (page_id, attempt["token"])
            for item in entry.get("versions", []):
                if item["mode"] == "manual":
                    name = f"{entry['stem']}__{item['attempt_token'][:12]}"
                    finished[name.casefold()] = item
    grouped = {}
    unmatched = {}
    for source in sorted(project.output("manual_import").iterdir()):
        if source.is_file() and not source.is_symlink() and source.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp"}:
            grouped.setdefault(source.stem.casefold(), []).append(source)
    imported = []
    for key, files in grouped.items():
        if len(files) != 1:
            unmatched.update({source.name: "同一任务有多个同名图片，请确认要采用的文件" for source in files})
            continue
        source = files[0]
        if key in finished:
            if file_hash(source) != file_hash(project.output(finished[key]["raw_path"])):
                unmatched[source.name] = "该任务已有导入版本，但当前文件内容不同"
            continue
        if key not in matches:
            unmatched[source.name] = "文件名无法精确匹配有效任务，请核对页号及建议文件名"
            continue
        page_id, token = matches[key]
        try:
            record(project, page_id, token, source)
        except (OSError, ValueError) as error:
            unmatched[source.name] = str(error)
        else:
            imported.append(page_id)
    with project.lock():
        index = project.read()
        index["unmatched_imports"] = unmatched
        project.save(index)
        project.log("manual_import", imported=imported, unmatched=unmatched)
        project.report(index)
    return {"imported": imported, "needs_confirmation": unmatched}


def api_return_path(project, attempt):
    return project.output(Path(attempt["raw_path"]).with_name("api-return.json"))


def retain_api_attempt(project, page_id, token, error, cost):
    with project.lock():
        index = project.read()
        entry = page_entry(index, page_id)
        attempt = project.task(entry)
        if attempt and attempt["token"] == token:
            entry["failure_reason"] = str(error)
            if cost is not None:
                entry["cost"] = attempt["cost"] = cost
            project.save(index)


def stage_api_image(project, page_id, token, data, cost, model):
    with project.lock():
        index = project.read()
        entry = page_entry(index, page_id)
        if any(version.get("attempt_token") == token for version in entry["versions"]):
            return
        attempt = project.task(entry, token)
        attempt.update(cost=cost, model=model)
        project.save(index)
        raw = project.output(attempt["raw_path"])
        if not raw.is_file():
            write_file(raw, data)


def resume_api_return(project, page_id, token, raw_path, config):
    cost = None
    try:
        saved = read_json(api_return_path(project, {"raw_path": raw_path}))
        cost, model = saved["cost"], saved["model"]
        if not project.output(raw_path).is_file():
            data = download_image(config["api"], saved["url"])
            stage_api_image(project, page_id, token, data, cost, model)
        item = record(project, page_id, token, model=model, cost=cost)
        return {"page_id": page_id, "image": item["image_path"]}
    except (APIError, OSError, ValueError, KeyError) as error:
        retain_api_attempt(project, page_id, token, "已有 API 回图记录，等待下载或登记", cost)
        return {"page_id": page_id, "error": "已有 API 回图记录，等待下载或登记",
                "reason": str(error) if isinstance(error, APIError) else None}


def api_page(project, page_id, config, budget):
    try:
        task = begin(project, page_id, config, "api")
    except (ValueError, OSError) as error:
        return {"page_id": page_id, "error": str(error)}
    token = task["token"]
    trial = 0
    while True:
        cost = None
        try:
            request_id = budget.reserve(page_id, token, trial)
            try:
                result = generate(config["api"], Path(task["prompt_snapshot"]).read_text(encoding="utf-8"),
                                  task["effective_references"])
            except APIError as error:
                budget.settle(request_id, error.cost, "uncertain" if error.uncertain else "failed")
                raise
            cost = result.cost
            if result.url:
                write_json(api_return_path(project, task), {"url": result.url, "cost": cost, "model": result.model})
                budget.settle(request_id, cost, "received")
                return resume_api_return(project, page_id, token, task["raw_path"], config)
            stage_api_image(project, page_id, token, result.data, cost, result.model)
            budget.settle(request_id, cost, "received")
            item = record(project, page_id, token, model=result.model, cost=cost,
                          transport=config["api"]["adapter"],
                          reference_digests=[ref["sha256"] for ref in task["effective_references"]])
            return {"page_id": page_id, "image": item["image_path"]}
        except APIError as error:
            if error.stop_run:
                budget.stopped.set()
            if error.uncertain:
                reason = f"上次生图结果待核实：{error}"
                retain_api_attempt(project, page_id, token, reason, error.cost)
                return {"page_id": page_id, "error": reason}
            if error.retryable and trial < config["api"]["retries"]:
                trial += 1
                continue
            fail(project, page_id, token, str(error), error.retryable, error.cost, retry_count=trial)
            # Actual call count and retry history are available in api_runs.
            return {"page_id": page_id, "error": str(error)}
        except (OSError, ValueError, KeyError) as error:
            retain_api_attempt(project, page_id, token, error, cost)
            return {"page_id": page_id, "error": str(error)}


def commands():
    parser = argparse.ArgumentParser(description="PPT 逐页生图任务执行与归档")
    parser.add_argument("--project", required=True, type=Path)
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("init")
    actions.add_parser("status")
    actions.add_parser("import")
    actions.add_parser("preview")
    actions.add_parser("handoff")
    action = actions.add_parser("confirm")
    action.add_argument("--fingerprint", required=True)
    action.add_argument("--user-confirmed", action="store_true")
    for name in ("prepare", "run"):
        action = actions.add_parser(name)
        action.add_argument("--page", action="append", default=[])
        action.add_argument("--page-type", action="append", default=[])
        action.add_argument("--mode", choices=MODES)
        action.add_argument("--capabilities", type=Path)
        action.add_argument("--regenerate", action="store_true")
        action.add_argument("--regeneration-request", help="同一次重生请求的恢复凭据")
        action.add_argument("--feedback", default="")
        action.add_argument("--allow-paid-api", action="store_true")
    action = actions.add_parser("begin")
    action.add_argument("page_id")
    action = actions.add_parser("record")
    action.add_argument("page_id")
    action.add_argument("token")
    action.add_argument("--image", type=Path)
    action.add_argument("--crop", action="store_true")
    action.add_argument("--model")
    action.add_argument("--transport")
    action.add_argument("--reference-sha", action="append")
    action = actions.add_parser("inspect-content")
    action.add_argument("page_id")
    action.add_argument("--observation", type=Path, required=True)
    action.add_argument("--reuse-base", action="store_true")
    action = actions.add_parser("fail")
    action.add_argument("page_id")
    action.add_argument("token")
    action.add_argument("--reason", required=True)
    action.add_argument("--temporary", action="store_true")
    action.add_argument("--discard-return", action="store_true", help="已核实本次回图或下载记录无法使用")
    args = parser.parse_args()
    if getattr(args, "regeneration_request", None) and not args.regenerate:
        parser.error("--regeneration-request 需要 --regenerate")
    return args


def main():
    args = commands()
    project = Project(args.project)
    if project.index_path.is_file() or project.output("approved_images.json").is_file():
        with project.lock():
            migrate(project, project.read())
    if args.action in {"preview", "confirm", "handoff"}:
        with project.lock():
            index = project.read()
            preview = refresh(project, index)
            if args.action == "confirm":
                state_path = project.output("workflow_state.json")
                state = read_json(state_path) if state_path.is_file() else {}
                if state.get("mode") == "content" and (not args.user_confirmed
                        or not (state.get("page_pilot") or {}).get("approved")):
                    raise ValueError("内容项目须先确认首批，以及实际确认当前整套预览")
                emit(confirm(project, index, preview, args.fingerprint))
                project.report(index, preview=preview)
            elif args.action == "handoff":
                emit(handoff(project, preview))
            else:
                if project.index_path.is_file():
                    project.report(index, preview=preview)
                emit(preview)
        return 0
    if args.action == "init":
        with project.lock():
            initialize(project)
            index = project.read()
            if not project.index_path.exists():
                project.save(index)
            project.report(index)
        emit({"project": project.root.as_posix()})
        return 0
    if args.action == "status":
        index = project.read()
        emit({key: {k: row.get(k) for k in ("page_type", "status", "current_image_path",
                                          "latest_candidate_path", "failure_reason")}
              for key, row in index["pages"].items()})
        return 0
    if args.action == "record":
        emit(record(project, args.page_id, args.token, args.image, crop=args.crop,
                    model=args.model, transport=args.transport, reference_digests=args.reference_sha))
        return 0
    if args.action == "inspect-content":
        emit(inspect_content(project, args.page_id, read_json(args.observation), args.reuse_base))
        return 0
    if args.action == "fail":
        fail(project, args.page_id, args.token, args.reason, args.temporary, discard_return=args.discard_return)
        return 0
    if args.action == "import":
        result = import_manual(project)
        emit(result)
        return 2 if result["needs_confirmation"] else 0
    config = settings(project)
    if args.action == "begin":
        emit(begin(project, args.page_id, config, "agent_native"))
        return 0
    result = prepare(project, config, args)
    mode = result["mode"]["effective"]
    downloads = {page: saved for page, saved in result["recoveries"].items() if saved["api_download_pending"]}
    if args.action == "run" and (result["queued"] or (mode == "api" and downloads)):
        if mode == "manual" and result["queued"]:
            result["manual_tasks"] = [begin(project, page_id, config, "manual") for page_id in result["queued"]]
        if mode == "api":
            budget = RunBudget(project, config["api"]) if result["queued"] else None
            with ThreadPoolExecutor(max_workers=config["api"]["workers"]) as executor:
                futures = [executor.submit(api_page, project, page_id, config, budget)
                           for page_id in result["queued"]]
                futures.extend(executor.submit(resume_api_return, project, page, saved["token"], saved["raw_path"], config)
                               for page, saved in downloads.items())
                try:
                    result["api_results"] = [future.result() for future in futures]
                except KeyboardInterrupt:
                    if budget:
                        budget.stopped.set()
                    for future in futures:
                        future.cancel()
                    raise
        if mode == "agent_native":
            result["next"] = "由 Agent 逐页领任务并调用实际的原生工具"
        with project.lock():
            index = project.read()
            project.report(index, set(result["queued"] + result["skipped"] + result["waiting"] + result["blocked"]),
                           result["skipped"])
    emit(result)
    return 2 if (not mode or result["errors"] or result["blocked"]
                 or any("error" in item for item in result.get("api_results", []))) else 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("已中断，已归档的页面可直接复用。", file=sys.stderr)
        sys.exit(130)
    except (ValueError, OSError, KeyError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(2)
