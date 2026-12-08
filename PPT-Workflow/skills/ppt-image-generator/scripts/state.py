"""Persist task progress and immutable image versions."""

from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import shutil
from tempfile import NamedTemporaryFile
from uuid import uuid4

from PIL import Image, ImageOps

from inputs import WORK, file_hash, image_size, path_at, read_json, verify_manifest


FORMAT = "ppt-generation-index/v1"
DIRS = ("generated_images", "candidate_images", "manual_import", "generation_tasks",
        "rejected_images", "generation_logs")
FINISHED = {"generated", "approved", "reused"}


def now():
    return datetime.now(timezone.utc)


def write_file(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=path.parent, prefix=".ppt-", suffix=".tmp", delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
            stream.close()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def write_json(path, value):
    write_file(path, (json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode())


class Project:
    def __init__(self, directory):
        self.root = directory.resolve(strict=True)
        if (not self.root.is_dir() or self.root == WORK or not self.root.is_relative_to(WORK)
                or self.root.is_relative_to(WORK / "skills")
                or self.root.is_relative_to(WORK / "PPT版式知识库")):
            raise ValueError("请选择 Work 内独立的模板项目目录")
        self.index_path = self.output("generation_index.json")

    def output(self, name):
        path = self.root / name
        for component in (path, *path.parents):
            if component == self.root:
                break
            if component.is_symlink() or getattr(component, "is_junction", lambda: False)():
                raise ValueError(f"输出不能经过链接 {component}")
        if not path.resolve().is_relative_to(self.root):
            raise ValueError("输出路径超出了模板项目")
        return path

    @contextmanager
    def lock(self, filename=".generation.lock"):
        with self.output(filename).open("a+b") as handle:
            if handle.seek(0, os.SEEK_END) == 0:
                handle.write(b"\0")
                handle.flush()
            handle.seek(0)
            if os.name == "nt":
                import msvcrt

                msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
            else:
                import fcntl

                fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
            yield

    def read(self):
        if not self.index_path.exists():
            return {"format": FORMAT, "pages": {}, "unmatched_imports": {}, "api_runs": []}
        index = read_json(self.index_path)
        if index.get("format") != FORMAT or not isinstance(index.get("pages"), dict):
            raise ValueError("已有生成索引格式未知，已保留原文件")
        return index

    def save(self, index):
        index["updated_at"] = now().isoformat()
        write_json(self.index_path, index)

    def log(self, event, **fields):
        log = self.output("generation_logs/events.jsonl")
        log.parent.mkdir(exist_ok=True)
        with log.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps({"at": now().isoformat(), "event": event, **fields},
                                    ensure_ascii=False, allow_nan=False) + "\n")

    def task_file(self, entry):
        return self.output(f"generation_tasks/{entry['page_id']}/task.json")

    def task(self, entry, token=None):
        attempt = entry.get("active_attempt")
        if token and (not attempt or attempt["token"] != token):
            raise ValueError(f"{entry['page_id']} 的任务凭据已过期，保留原图等待确认")
        return attempt

    def new_attempt(self, entry, mode, tool, manifest, lease_seconds, effective_references,
                    reference_transport=None):
        token = uuid4().hex
        attempt = {"token": token, "mode": mode, "tool": tool, "started_at": now().isoformat(),
                   "lease_until": (now() + timedelta(seconds=lease_seconds)).isoformat() if lease_seconds else None,
                   "input_hash": entry["input_hash"], "manifest": manifest,
                   "effective_references": effective_references, "reference_transport": reference_transport,
                   "output_name": f"{entry['stem']}__{token[:12]}.png",
                   "raw_path": f"generation_tasks/{entry['page_id']}/{token}/received"}
        entry.update(active_attempt=attempt, status="awaiting_import" if mode == "manual" else "generating",
                     mode=mode, tool=tool, failure_reason=None)
        return attempt

    def retire(self, entry, status, reason):
        attempt = entry.get("active_attempt")
        if attempt:
            entry.setdefault("attempt_history", []).append({
                **attempt, "finished_at": now().isoformat(), "status": status, "failure_reason": reason})
        entry.update(active_attempt=None, status=status, failure_reason=reason)

    def current_present(self, entry):
        output = entry.get("current_image_path")
        if not output or not (self.root / output).is_file():
            return False
        return file_hash(path_at(output, self.root)) == entry.get("current_image_sha256")

    def report(self, index, selected=None, skipped=(), preview=None):
        lines = ["# PPT 页面生图报告", "", f"更新时间 {now().isoformat()}", ""]
        if index.get("mode_selection"):
            selection = index["mode_selection"]
            lines.extend([f"执行模式 {selection.get('effective')}", "", *[
                f"- {reason}" for reason in selection.get("reasons", [])], ""])
        if index.get("input_errors"):
            lines.extend(["## 输入检查", "", *[f"- {reason}" for reason in index["input_errors"]], ""])
        from confirmation import refresh

        try:
            preview = preview if preview is not None else refresh(self, index)
        except (ValueError, OSError, KeyError) as error:
            preview = {"status": "blocked", "reason": str(error)}
        lines.extend(["## 整套图片确认", ""])
        if preview["status"] == "ready":
            lines.extend(["[已人工确认，查看交付清单](approved_images.json)" if preview["confirmed"]
                          else "等待用户确认本组缩略图。", ""])
            lines.extend(f"- [缩略图总览 {n}]({path})" for n, path in enumerate(preview["previews"], 1))
            lines.extend(["", f"本组图片指纹 `{preview['fingerprint']}`", ""])
        elif preview.get("missing"):
            lines.extend([f"已就绪 {preview['ready_count']}/{preview['page_count']} 页。",
                          "", *[f"- {page} — {reason}" for page, reason in preview["missing"].items()], ""])
            lines.extend(f"- [进度总览 {n}]({path})" for n, path in enumerate(preview["previews"], 1))
        else:
            lines.extend([preview.get("reason", "尚未完成整套成图。"), ""])
        if skipped:
            lines.extend(["复用或跳过 " + "、".join(skipped), ""])
        lines.extend(["| 页号 | 页型 | 状态 | 当前图片 | 最近候选 | 失败或暂停原因 |",
                      "| --- | --- | --- | --- | --- | --- |"])

        def cell(value):
            return str(value or "—").replace("|", "\\|").replace("\n", " ")

        for page_id, row in index["pages"].items():
            if selected is not None and page_id not in selected:
                continue
            lines.append("| " + " | ".join(map(cell, [
                page_id, row.get("page_type"), row["status"], row.get("current_image_path"),
                row.get("latest_candidate_path"), row.get("failure_reason")])) + " |")
        if index.get("unmatched_imports"):
            lines.extend(["", "## 待确认导入", ""])
            lines.extend(f"- {name} — {reason}" for name, reason in index["unmatched_imports"].items())
        for run in index.get("api_runs", [])[-1:]:
            lines.extend(["", f"最近一次 API 请求 {len(run['requests'])} 次。预算单位 {run['currency']}。",
                          f"已报告成本 {run.get('reported_total', '0')}，"
                          f"费用未知的请求 {run.get('unknown_count', 0)} 次。"])
        write_file(self.output("generation_report.md"), ("\n".join(lines) + "\n").encode())


def render_png(source, width, height, min_width, min_height, crop=False):
    original = image_size(source)
    with Image.open(source) as opened:
        image = ImageOps.exif_transpose(opened)
        image.load()
    w, h = image.size
    if w * 9 != h * 16:
        if not crop:
            raise ValueError(f"原图 {w}×{h}，需要检查裁切安全后重新提交，或重新生成")
        units = min(w // 16, h // 9)
        area = (units * 16, units * 9)
        left, top = (w - area[0]) // 2, (h - area[1]) // 2
        image = image.crop((left, top, left + area[0], top + area[1]))
    if image.width < min_width or image.height < min_height:
        raise ValueError(f"有效画面 {image.width}×{image.height} 低于配置的原图最低尺寸")
    if image.width < width:
        image = image.resize((width, height), Image.Resampling.LANCZOS)
    if "A" in image.getbands() or "transparency" in image.info:
        rgba = image.convert("RGBA")
        if rgba.getchannel("A").getextrema()[0] != 255:
            raise ValueError("生成图含透明像素，PPT 单页画布需要完整铺满")
    buffer = BytesIO()
    image.convert("RGB").save(buffer, format="PNG")
    return buffer.getvalue(), original, list(image.size)


def restore_version(project, version, source=None):
    target = project.output(version["image_path"])
    expected = version["image_sha256"]
    raw = project.output(version["raw_path"])
    raw_digest = version.get("raw_sha256")
    if source and raw_digest and file_hash(source) != raw_digest:
        raise ValueError("提交文件与已登记的原始回图不同")
    if target.is_file() and file_hash(target) == expected:
        if source and raw_digest and not raw.is_file():
            write_file(raw, source.read_bytes())
        return
    data, _, size = render_png(source or raw, *version["final_size"], 1, 1,
                               crop=version.get("center_cropped", False))
    if size != version["final_size"] or sha256(data).hexdigest() != expected:
        raise ValueError("原图无法重建登记版本，请找回原回图")
    if source and source.resolve() != raw.resolve():
        write_file(raw, source.read_bytes())
    write_file(target, data)


def archive(project, entry, attempt, source, output, *, crop=False, cost=None, model=None):
    # Save the raw response before shape validation so it can be recovered
    # without another provider call.
    raw = project.output(attempt["raw_path"])
    if source.resolve() != raw.resolve():
        if raw.is_file() and file_hash(raw) != file_hash(source):
            raise ValueError("该任务已保存另一次回图，请恢复同一原件")
        if not raw.is_file():
            write_file(raw, source.read_bytes())
    original = image_size(raw)
    try:
        rendered, _, final = render_png(raw, output["width"], output["height"],
                                         output["min_width"], output["min_height"], crop)
    except ValueError as error:
        entry.update(original_size=original, status="retry_pending", failure_reason=str(error))
        attempt.update(received_needs_adjustment=True, cost=cost, model=model)
        raise
    verify_manifest(attempt["manifest"])
    if crop and not attempt.get("crop_confirmed"):
        attempt["crop_confirmed"] = True
    first = not entry.get("current_image_path")
    folder = "generated_images" if first else "candidate_images"
    receipt_path = raw.with_name("archive_receipt.json")
    expected_sha = sha256(rendered).hexdigest()
    receipt = read_json(receipt_path) if receipt_path.is_file() else {}
    version = receipt.get("version")
    destination = f"{folder}/{entry['stem']}_v{version:03}.png" if version else None
    if not (version and receipt.get("sha256") == expected_sha and receipt.get("path") == destination
            and (not project.output(destination).exists() or file_hash(project.output(destination)) == expected_sha)):
        version = max((item["version"] for item in entry.get("versions", [])), default=0) + 1
        while any(project.output(f"{name}/{entry['stem']}_v{version:03}.png").exists()
                  for name in ("generated_images", "candidate_images", "rejected_images")):
            version += 1
        destination = f"{folder}/{entry['stem']}_v{version:03}.png"
        write_json(receipt_path, {"version": version, "path": destination, "sha256": expected_sha})
    target = project.output(destination)
    if not target.exists():
        write_file(target, rendered)
    if image_size(target) != final or file_hash(target) != expected_sha:
        raise ValueError("归档后的文件尺寸或内容校验失败")
    snapshot = project.output(f"generation_tasks/{entry['page_id']}/{attempt['token']}/prompt.md")
    details = {"version": version, "image_path": destination, "image_sha256": expected_sha,
               "raw_path": attempt["raw_path"], "raw_sha256": file_hash(raw),
               "original_size": original, "final_size": final,
               "input_hash": attempt["input_hash"], "prompt_snapshot": snapshot.relative_to(project.root).as_posix(),
               "references": attempt["effective_references"], "mode": attempt["mode"],
               "tool": attempt["tool"], "model": model or attempt.get("model"),
               "reference_transport": attempt.get("reference_transport"),
               "reference_receipt": attempt.get("reference_receipt"),
               "generated_at": now().isoformat(), "attempt_token": attempt["token"],
               "resized": original != final, "center_cropped": original[0] * 9 != original[1] * 16,
               "cost": cost if cost is not None else attempt.get("cost")}
    entry.setdefault("versions", []).append(details)
    if first:
        entry.update(current_image_path=destination, current_image_sha256=details["image_sha256"],
                     current_version=version,
                     current_original_size=original, current_final_size=final)
    else:
        entry["latest_candidate_path"] = destination
    project.retire(entry, "generated", None)
    entry.update({key: details[key] for key in ("original_size", "final_size", "generated_at", "cost", "model")})
    entry.update(latest_version=version, result_input_hash=attempt["input_hash"])
    return details


def snapshot_attempt(project, entry, attempt):
    root = project.output(f"generation_tasks/{entry['page_id']}/{attempt['token']}")
    prompt = path_at(attempt["manifest"]["prompt_path"]).read_text(encoding="utf-8-sig").rstrip()
    refs = attempt["effective_references"]
    prompt += "\n\n## 实际提交附件（按顺序）\n"
    for number, ref in enumerate(refs, 1):
        prompt += f"\n{number}. {ref['purpose']}"
    if len(refs) != sum(bool(item.get("use")) for item in attempt["manifest"]["references"]):
        prompt += "\n\n以此处实际附件清单为准，未附的版式结构图由提示词中的文字版式规范传达。"
    width, height = attempt["manifest"]["output_size"]
    prompt += f"\n\n输出一张完整 16:9 横屏 PPT 单页设计图，优先 {width} × {height} 或更高，铺满画布，保留边缘安全区，不使用样机、拼图、水印或设备边框。\n"
    if entry.get("content_project"):
        prompt += "\n确认封面仅用于视觉风格。保持标题、文字、插画和数据在中央 16:9 安全区，四边留出可裁的背景。\n"
        if any(slot["usage_mode"] == "preserve_original" for slot in entry["image_slots"]):
            prompt += ("\n原图槽务必留足矩形净空，槽内使用均匀浅色，不放任何字、框线、图形或阴影。"
                       "净空应与正文及装饰分开，便于后续精确叠入独立原图。\n")
        if feedback := attempt["manifest"].get("design_feedback"):
            prompt += f"\n本页设计调整（保持确认的正式文案、数据和保真材料要求）\n{feedback}\n"
    write_file(root / "prompt.md", prompt.encode())
    if attempt["mode"] == "manual":
        for i, ref in enumerate(refs, 1):
            source = path_at(ref["path"])
            shutil.copyfile(source, root / f"reference-{i:02}-{ref['role']}{source.suffix.lower()}")
    write_json(root / "attempt.json", attempt)
    write_json(project.task_file(entry), {"page_id": entry["page_id"], "page_type": entry["page_type"],
               "target_size": attempt["manifest"]["output_size"], "suggested_image_name": attempt["output_name"],
               "mode": attempt["mode"], "prompt_snapshot": (root / "prompt.md").relative_to(project.root).as_posix(),
               "manual_import": "manual_import", "attempt": attempt})
