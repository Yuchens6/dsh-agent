"""Register content-mode inputs and publish source material for the next stage."""

from hashlib import sha256
from importlib.util import find_spec
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

from content_parsers import DEPENDENCIES, PARSER_VERSIONS, TEXT_KINDS, extract, image_metadata
from inputs import file_hash, read_json
from state import write_file, write_json


MANIFEST = "inputs/input_manifest.json"
OUTPUTS = {"content": "inputs/source_content.md", "sources": "inputs/source_index.json",
           "assets": "inputs/asset_index.json"}
FORMAT = "ppt-content-input/v1"
REQUIREMENTS = {"topic", "purpose", "audience", "production_requirements", "language",
                "special_content_requirements", "visual_style"}
SOURCE_KINDS = {".txt": "txt", ".md": "markdown", ".markdown": "markdown", ".docx": "docx",
                ".pdf": "pdf", ".pptx": "pptx", ".xlsx": "xlsx"}
ROLES = {"product_image", "logo", "screenshot", "illustration", "content_image", "style_reference"}
STYLE_ROLES = {"style_reference", "reference_cover"}


def add_arguments(commands):
    for command in ("start-content", "import-content"):
        action = commands.add_parser(command, help="登记内容制作请求、资料与素材")
        action.add_argument("--topic", help="PPT 主题，也可在需求 JSON 中指定")
        action.add_argument("--requirements", type=Path, help="内容制作需求 JSON")
        action.add_argument("--text", action="append", default=[], help="直接输入文字，可重复使用")
        action.add_argument("--source", type=Path, action="append", default=[], help="原始资料文件，可重复使用")
        action.add_argument("--asset", action="append", default=[], metavar="ROLE=PATH",
                            help="图片素材及用途，可重复使用。用途为 " + "、".join(sorted(ROLES)))
        action.add_argument("--reference", type=Path, help="可选风格参考封面")
        count = action.add_mutually_exclusive_group()
        count.add_argument("--count", type=int, help="成品页数要求")
        count.add_argument("--page-range", type=int, nargs=2, metavar=("MIN", "MAX"), help="成品页数范围")


def user_requirements(args):
    result = read_json(args.requirements) if args.requirements else {}
    if not isinstance(result, dict) or set(result) - REQUIREMENTS - {"page_count", "page_range"}:
        raise ValueError("内容制作需求需要 JSON 对象，并使用内容模式约定的字段")
    for key in REQUIREMENTS & result.keys():
        value = result[key]
        list_field = key in {"production_requirements", "special_content_requirements", "visual_style"}
        if value is not None and not isinstance(value, str) and not (
                list_field and isinstance(value, list) and all(isinstance(item, str) for item in value)):
            raise ValueError(f"需求字段 {key} 必须是文字" + ("或文字数组" if list_field else ""))
    if args.topic is not None:
        result["topic"] = args.topic
    if args.count is not None:
        result.update(page_count=args.count, page_range=None)
    if args.page_range is not None:
        result.update(page_range=args.page_range, page_count=None)
    count, bounds = result.get("page_count"), result.get("page_range")
    if count is not None and (type(count) is not int or count < 1):
        raise ValueError("内容制作需求中的 page_count 必须是正整数")
    if bounds is not None and (not isinstance(bounds, list) or len(bounds) != 2
            or any(type(n) is not int or n < 1 for n in bounds) or bounds[0] > bounds[1]):
        raise ValueError("内容制作需求中的 page_range 必须是从小到大的两个正整数")
    if count is not None and bounds is not None:
        raise ValueError("指定页数和页数范围只能选一种")
    return result


def resolve_file(path):
    path = path.resolve(strict=True)
    if not path.is_file():
        raise ValueError(f"请选择资料文件 {path}")
    return path


def request(args):
    requirements = user_requirements(args)
    documents = [resolve_file(path) for path in args.source]
    assets = []
    for item in args.asset:
        role, separator, path = item.partition("=")
        if role not in ROLES or not separator or not path.strip():
            raise ValueError(f"素材参数需要 ROLE=PATH，支持用途为 {'、'.join(sorted(ROLES))}")
        assets.append((role, resolve_file(Path(path))))
    cover = resolve_file(args.reference) if args.reference else None
    text = [value for value in args.text if value.strip()]
    if not (any(value for value in requirements.values()) or documents or assets or cover or text):
        raise ValueError("请提供主题、制作需求、直接输入的文字、原始资料或图片素材")
    if cover:
        assets.append(("reference_cover", cover))
    return requirements, documents, text, assets


def safe_suffix(suffix):
    return suffix if re.fullmatch(r"\.[a-z0-9]{1,12}", suffix) else ".bin"


def archive(project, data, suffix):
    digest = sha256(data).hexdigest()
    relative = f"inputs/originals/{digest}{safe_suffix(suffix)}"
    path = project.output(relative)
    if path.is_file():
        if file_hash(path) != digest:
            raise ValueError(f"既有原件副本发生变化，已保留 {path}")
    else:
        write_file(path, data)
    return relative, digest


def path_origin(path):
    return {"name": path.name, "submitted_path": str(path)}


def register_source(project, sources, data, suffix, kind, origin):
    relative, digest = archive(project, data, suffix)
    identifier = f"source-{kind}-{digest}"
    match = next((item for item in sources if item["source_id"] == identifier), None)
    if match is not None and origin in match["origins"]:
        return
    for item in sources[:]:
        if "submitted_path" in origin and item is not match and origin in item["origins"]:
            item["origins"].remove(origin)
            if not item["origins"]:
                sources.remove(item)
    if match is None:
        match = {"source_id": identifier, "kind": kind, "original": relative, "sha256": digest,
                 "origins": []}
        sources.append(match)
    match["origins"].append(origin)


def register_asset(project, assets, role, path):
    data = path.read_bytes()
    suffix = path.suffix.lower()
    relative, digest = archive(project, data, suffix)
    origin = path_origin(path)
    match = next((item for item in assets if item["role"] == role and item["sha256"] == digest), None)
    if role == "reference_cover":
        assets[:] = [item for item in assets if item["role"] != role or item is match]
    else:
        for item in assets[:]:
            if item is not match and item["role"] == role and origin in item["origins"]:
                item["origins"].remove(origin)
                if not item["origins"]:
                    assets.remove(item)
    if match is not None:
        if origin not in match["origins"]:
            match["origins"].append(origin)
        return
    metadata = image_metadata(data, suffix)
    inspection = ({"status": "registered", **metadata} if metadata is not None else
                  {"status": "invalid_image", "warning": "图片无法验证，已保存原件"})
    assets.append({"asset_id": f"asset-{role}-{digest}", "role": role, "path": relative, "sha256": digest,
                   "origins": [origin], **inspection})


def read_manifest(project):
    target = project.output(MANIFEST)
    if not target.is_file():
        return None
    manifest = read_json(target)
    if not isinstance(manifest, dict) or manifest.get("format") != FORMAT or manifest.get("mode") != "content":
        raise ValueError("内容输入清单格式未知，已保留现有文件")
    return manifest


def register(project, inputs):
    requirements, documents, text, assets = inputs
    previous = read_manifest(project)
    manifest = previous or {"format": FORMAT, "mode": "content", "requirements": {},
                            "sources": [], "submitted_assets": []}
    snapshot = json.dumps(manifest, ensure_ascii=False, sort_keys=True)
    if requirements.get("page_count") is not None:
        manifest["requirements"].pop("page_range", None)
    if requirements.get("page_range") is not None:
        manifest["requirements"].pop("page_count", None)
    manifest["requirements"].update(requirements)
    for value in text:
        register_source(project, manifest["sources"], value.encode("utf-8"), ".txt", "text",
                        {"name": "直接输入的文字"})
    for path in documents:
        kind = SOURCE_KINDS.get(path.suffix.lower(), "unsupported")
        register_source(project, manifest["sources"], path.read_bytes(), path.suffix.lower(),
                        kind, path_origin(path))
    for role, path in assets:
        register_asset(project, manifest["submitted_assets"], role, path)
    if previous is None or json.dumps(manifest, ensure_ascii=False, sort_keys=True) != snapshot:
        manifest["input_status"] = "pending"
        manifest.pop("outputs", None)
        write_json(project.output(MANIFEST), manifest)


def bundled_python():
    configured = os.environ.get("CODEX_PRIMARY_RUNTIME_PYTHON")
    if configured and Path(configured).is_file():
        return Path(configured)
    poppler = shutil.which("pdfinfo")
    if poppler:
        for directory in Path(poppler).parents:
            if directory.name.casefold() == "dependencies":
                for relative in ("python/python.exe", "python/bin/python3"):
                    candidate = directory / relative
                    if candidate.is_file():
                        return candidate
    return None


def run_parser(kind, source_path, directory):
    if kind in TEXT_KINDS:
        return extract(kind, source_path, directory)
    if all(find_spec(module) is not None for module in DEPENDENCIES[kind]):
        result = extract(kind, source_path, directory)
        if result["status"] != "parser_unavailable":
            return result
    python = bundled_python()
    if python and python.resolve() != Path(sys.executable).resolve():
        try:
            result = subprocess.run([str(python), "-B", str(Path(__file__).with_name("content_parsers.py")),
                                     kind, str(source_path), str(directory)],
                                    capture_output=True, encoding="utf-8", timeout=180)
            if result.returncode == 0:
                return json.loads(result.stdout)
        except (OSError, subprocess.TimeoutExpired, UnicodeDecodeError, json.JSONDecodeError) as error:
            return unavailable("parser_unavailable", f"解析进程未完成：{type(error).__name__}，可用 advance 重试")
        return unavailable("parser_unavailable", "解析进程退出，未取得可验证的资料，可用 advance 重试")
    return unavailable("parser_unavailable", f"当前 Python 缺少 {', '.join(DEPENDENCIES[kind])} 解析依赖")


def unavailable(status, message):
    return {"status": status, "blocks": [], "images": [], "warnings": [{"message": message, "location": {}}]}


def parse_source(project, source):
    kind = source["kind"]
    original = project.output(source["original"])
    if not original.is_file() or file_hash(original) != source["sha256"]:
        return unavailable("unreadable", "项目中的原件副本缺失或校验失败"), None, False
    if kind == "unsupported":
        suffix = Path(source["origins"][0]["name"]).suffix or "无扩展名"
        return unavailable("unsupported", f"暂不支持解析 {suffix}，已保存原件"), None, False
    key = sha256(source["source_id"].encode()).hexdigest()[:32]
    base = f"inputs/parsed/v{PARSER_VERSIONS.get(kind, 1)}/{key}"
    cache = project.output(f"{base}/result.json")
    if cache.is_file():
        try:
            data = read_json(cache)
            if data.get("source_id") == source["source_id"] and all(
                   (path := project.output(f'{base}/{item["file"]}')).is_file()
                   and file_hash(path) == item["sha256"] for item in data["images"]):
                return data, base, True
        except (OSError, ValueError, KeyError, TypeError):
            pass
    cache.parent.mkdir(parents=True, exist_ok=True)
    data = run_parser(kind, original, cache.parent)
    if data["status"] in {"parsed", "partial", "unreadable"}:
        write_json(cache, {"source_id": source["source_id"], **data})
    return data, base, False


def derived_contents(project, manifest):
    source_entries, asset_entries = [], []
    body = ["# 原始资料", ""]
    cached_count = 0
    for source in manifest["sources"]:
        parsed, base, cached = parse_source(project, source)
        cached_count += cached
        identifier = source["source_id"]
        body.extend([f"<!-- {identifier} -->", ""])
        blocks = []
        for number, block in enumerate(parsed["blocks"], 1):
            fields = {key: value for key, value in block.items() if key != "text"}
            fields["block_id"] = f"{identifier}#{number}"
            if (text := block.get("text")) is not None:
                lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
                start = len(body) + 1
                body.extend(lines)
                fields["content_lines"] = [start, len(body)]
                body.append("")
            blocks.append(fields)
        source_entries.append({**source, "status": parsed["status"], "blocks": blocks, "warnings": parsed["warnings"]})
        for number, item in enumerate(parsed["images"], 1):
            asset_entries.append({key: value for key, value in item.items() if key != "file"} | {
                "asset_id": f"{identifier}#image-{number}", "role": "document_image",
                "source_id": identifier, "path": f'{base}/{item["file"]}', "status": "extracted",
            })
    return "\n".join(body) + "\n", source_entries, asset_entries, cached_count


def save_changed(path, content):
    if not path.is_file() or path.read_bytes() != content:
        write_file(path, content)
    return sha256(content).hexdigest()


def process(project):
    manifest = read_manifest(project)
    if manifest is None:
        return None
    body, sources, extracted_assets, hits = derived_contents(project, manifest)
    assets = []
    for item in [*manifest["submitted_assets"], *extracted_assets]:
        category = "style_reference" if item["role"] in STYLE_ROLES else "content"
        record = {**item, "category": category}
        path = project.output(item["path"])
        if not path.is_file() or file_hash(path) != item["sha256"]:
            record.update(status="missing_or_changed", warning="素材副本缺失或校验失败")
        assets.append(record)
    counts = {state: sum(source["status"] == state for source in sources)
              for state in ("parsed", "partial", "unsupported", "unreadable", "parser_unavailable")}
    invalid_assets = sum(item["status"] not in {"registered", "extracted"} for item in assets)
    status = "with_limitations" if any(counts[key] for key in counts if key != "parsed") or invalid_assets else "ready"
    output_docs = {"content": body, "sources": {"format": "ppt-source-index/v1", "sources": sources},
                   "assets": {"format": "ppt-content-asset-index/v1", "assets": assets}}
    manifest["outputs"] = {}
    for key, path in OUTPUTS.items():
        value = output_docs[key]
        content = (value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, indent=2,
                                                                    allow_nan=False) + "\n").encode("utf-8")
        manifest["outputs"][key] = {"path": path, "sha256": save_changed(project.output(path), content)}
    manifest["input_status"] = status
    manifest["reference_cover"] = next((item["asset_id"] for item in assets
                                        if item["role"] == "reference_cover"), None)
    save_changed(project.output(MANIFEST), (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
    return {"input_status": status, "input_manifest": str(project.output(MANIFEST)),
            "outputs": {key: str(project.output(path)) for key, path in OUTPUTS.items()},
            "source_count": len(sources), "source_status": counts, "parser_cache_hits": hits,
            "asset_count": len(assets), "asset_issues": invalid_assets, "reference_cover": manifest["reference_cover"]}
