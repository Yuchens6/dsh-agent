"""Validate and publish an agent-authored outline from the phase-one artifacts."""

from hashlib import sha256
from html import escape
import json
from pathlib import Path
import re

from inputs import file_hash, object_hash, read_json
import content_inputs


SKILL = Path(__file__).resolve().parent.parent / "skills" / "ppt-outline-generator" / "SKILL.md"
OUTLINE_FILES = {"json": "outline/outline.json", "markdown": "outline/outline.md"}
INPUT_CHECKPOINT_KEYS = ("input_status", "input_manifest", "outputs", "source_count", "source_status",
                         "parser_cache_hits", "asset_count", "asset_issues", "reference_cover")


def load_inputs(project):
    raw_manifest = project.output(content_inputs.MANIFEST).read_bytes()
    manifest = json.loads(raw_manifest)
    if (manifest.get("format") != content_inputs.FORMAT or manifest.get("mode") != "content"
            or manifest.get("input_status") not in {"ready", "with_limitations"}):
        raise ValueError("第一阶段资料尚未就绪，请先运行 advance")
    hashes = {"manifest": sha256(raw_manifest).hexdigest()}
    documents = {}
    for key, path in content_inputs.OUTPUTS.items():
        entry = manifest["outputs"].get(key, {})
        data = project.output(path).read_bytes()
        digest = sha256(data).hexdigest()
        if entry.get("path") != path or entry.get("sha256") != digest:
            raise ValueError(f"第一阶段产物校验失败：{path}。请使用 import-content 重新登记")
        hashes[key] = digest
        documents[key] = data
    return manifest, documents, object_hash(hashes)


def input_fingerprint(project):
    return load_inputs(project)[2]


def publication_valid(project, record):
    for key, path in OUTLINE_FILES.items():
        file = project.output(path)
        value = record.get(key, {})
        if value.get("path") != path or not file.is_file() or file_hash(file) != value.get("sha256"):
            return False
    return True


def fields(value, expected, label):
    if not isinstance(value, dict) or set(value) != set(expected):
        raise ValueError(f"{label}字段必须为 {', '.join(expected)}")


def line(value, label):
    if not isinstance(value, str) or not value.strip() or len(value.splitlines()) != 1:
        raise ValueError(f"{label}需要一行非空文字")
    return value.strip()


def lines(value, label):
    if not isinstance(value, list):
        raise ValueError(f"{label}需要列表")
    return [line(item, label) for item in value]


def references(value, allowed, label):
    ids = lines(value, label)
    if len(set(ids)) != len(ids) or set(ids).difference(allowed):
        raise ValueError(f"{label}包含重复或无效编号 {ids}")
    return ids


def source_catalog(documents):
    index = json.loads(documents["sources"])
    content = documents["content"].decode("utf-8").split("\n")
    catalog = {}
    for source in index["sources"]:
        filenames = list(dict.fromkeys(origin["name"] for origin in source["origins"]))
        for block in source["blocks"]:
            position = block.get("content_lines")
            if position:
                first, last = position
                if not (1 <= first <= last <= len(content) and any(text.strip() for text in content[first - 1:last])):
                    continue
            catalog[block["block_id"]] = {"source_id": source["source_id"], "block_id": block["block_id"],
                                          "filenames": filenames, "kind": block["kind"],
                                          "location": block["location"], "content_lines": position}
    return catalog


PAGE_FIELDS = ("section", "title", "purpose", "core_claim", "points", "logic", "density", "facts",
               "source_block_ids", "asset_ids")


def page_record(page, number, sources, assets, page_id):
    label = f"第 {number} 页"
    fields(page, PAGE_FIELDS, label)
    result = {key: line(page[key], f"{label} {key}") for key in PAGE_FIELDS[:4]}
    points = lines(page["points"], f"{label}内容要点")
    logic = line(page["logic"], f"{label}逻辑关系")
    if not points or len(set(points)) != len(points) or page["density"] not in ("low", "medium", "high"):
        raise ValueError(f"{label}需要独立内容要点，以及 low、medium 或 high 密度")
    cited = references(page["source_block_ids"], sources, f"{label}资料来源")
    asset_ids = references(page["asset_ids"], assets, f"{label}内容素材")
    if not isinstance(page["facts"], list):
        raise ValueError(f"{label}关键事实及数据需要列表")
    facts = []
    for fact in page["facts"]:
        fields(fact, ("text", "source_block_ids"), f"{label}事实或数据")
        fact_sources = references(fact["source_block_ids"], cited, f"{label}事实来源")
        if not fact_sources:
            raise ValueError(f"{label}的事实或数据需要关联资料块")
        facts.append({"text": line(fact["text"], f"{label}事实"), "source_block_ids": fact_sources})
    return {"page_id": page_id, "order": number, **result, "points": points, "logic": logic,
            "density": page["density"], "facts": facts, "sources": [sources[key] for key in cited],
            "asset_ids": asset_ids}


def make_outline(draft, manifest, documents, fingerprint, previous=None, next_id=1):
    fields(draft, ("analysis", "pages"), "大纲草稿")
    analysis = draft["analysis"]
    fields(analysis, ("audience", "language", "thesis", "narrative", "content_selection", "evidence_gaps"), "全局分析")
    result = {key: line(analysis[key], key) for key in ("audience", "language", "thesis", "narrative", "content_selection")}
    result["evidence_gaps"] = lines(analysis["evidence_gaps"], "资料缺口")
    requirements = manifest["requirements"]
    for key in ("audience", "language"):
        requested = (requirements.get(key) or "").strip()
        if requested and result[key] != requested:
            raise ValueError(f"{key} 需要与第一阶段要求一致")
    if not isinstance(draft["pages"], list) or not draft["pages"]:
        raise ValueError("大纲需要至少一页")
    count = len(draft["pages"])
    if requirements.get("page_count") is not None and count != requirements["page_count"]:
        raise ValueError(f"页数需要等于 {requirements['page_count']}，当前为 {count}")
    if requirements.get("page_range") is not None:
        minimum, maximum = requirements["page_range"]
        if not minimum <= count <= maximum:
            raise ValueError(f"页数需在 {minimum} 到 {maximum} 之间，当前为 {count}")
    sources = source_catalog(documents)
    assets = {asset["asset_id"] for asset in json.loads(documents["assets"])["assets"]
              if asset["category"] == "content" and asset["status"] in {"registered", "extracted"}}
    prior = {page["page_id"]: page for page in (previous or {}).get("pages", [])}
    pages, seen = [], set()
    for number, page in enumerate(draft["pages"], 1):
        if not isinstance(page, dict):
            raise ValueError(f"第 {number} 页需要 JSON 对象")
        page = dict(page)
        page_id = page.pop("page_id", None)
        if page_id is None:
            page_id = f"P{next_id:02d}"
            next_id += 1
        elif not isinstance(page_id, str) or page_id not in prior or page_id in seen:
            raise ValueError(f"无法复用大纲页号 {page_id}")
        seen.add(page_id)
        pages.append(page_record(page, number, sources, assets, page_id))
    for key in ("title", "core_claim"):
        if len({re.sub(r"\W", "", page[key]).casefold() for page in pages}) != count:
            raise ValueError(f"大纲包含重复页面 {key}")
    content_requirements = {key: requirements[key] for key in ("topic", "purpose", "page_count", "page_range")
                            if requirements.get(key) is not None}
    return {"format": "ppt-content-outline/v1", "input_fingerprint": fingerprint, "page_count": count,
            "requirements": content_requirements, "analysis": result, "pages": pages}


def markdown_text(value):
    return re.sub(r"([\\`*_[\]~])", r"\\\1", escape(value, quote=False))


def render_markdown(outline):
    language = outline["analysis"]["language"]
    zh = language.lower().startswith("zh") or "中文" in language or "汉语" in language or "漢語" in language
    labels = dict(zip(
        ("outline", "count", "requirements", "analysis", "section", "purpose", "core_claim", "logic", "density",
         "points", "facts", "sources", "assets", "none", "position", "source_lines"),
        ("逐页内容大纲", "页数", "制作要求", "内容分析", "所属章节", "表达目的", "核心观点", "逻辑关系", "信息密度",
         "主要内容", "关键事实与数据", "原始资料来源", "内容素材编号", "无", "原文位置", "解析稿行号") if zh else
        ("Slide outline", "Page count", "Requirements", "Analysis", "Section", "Purpose", "Core claim", "Logic",
         "Density", "Key points", "Key facts and data", "Sources", "Content asset IDs", "None", "Location", "Source lines")))
    meta = dict(zip(
        ("topic", "purpose", "page_count", "page_range", "audience", "language", "thesis", "narrative",
         "content_selection", "evidence_gaps"),
        ("主题", "用途", "指定页数", "指定页数范围", "受众", "语言", "主线观点", "叙事顺序", "内容取舍", "资料缺口") if zh else
        ("Topic", "Purpose", "Requested count", "Requested range", "Audience", "Language", "Thesis", "Narrative",
         "Content selection", "Evidence gaps")))
    out = [f"# {labels['outline']}", "", f"{labels['count']} · {outline['page_count']}", ""]
    for group in ("requirements", "analysis"):
        out.extend((f"## {labels[group]}", ""))
        for key, value in outline[group].items():
            items = value if isinstance(value, list) else [value]
            out.append(f"- **{meta[key]}** · " + (" / ".join(markdown_text(str(item)) for item in items) or labels["none"]))
        out.append("")
    for page in outline["pages"]:
        out.extend((f"## {page['order']:02d} · {markdown_text(page['title'])} · {page['page_id']}", ""))
        for key in ("section", "purpose", "core_claim", "logic", "density"):
            value = page[key]
            if key == "density" and zh:
                value = {"low": "低", "medium": "中", "high": "高"}[value]
            out.append(f"- **{labels[key]}** · {markdown_text(value)}")
        refs = {source["block_id"]: number for number, source in enumerate(page["sources"], 1)}
        fact_items = [markdown_text(fact["text"]) + " (" + ", ".join(f"[{refs[key]}]" for key in fact["source_block_ids"]) + ")"
                      for fact in page["facts"]]
        source_items = []
        for number, source in enumerate(page["sources"], 1):
            filenames = " / ".join(markdown_text(name) for name in source["filenames"])
            location = source["location"]
            section = " / ".join(markdown_text(item["title"]) for item in location.get("section", []))
            position = ", ".join(f"{key}={markdown_text(str(value))}" for key, value in location.items() if key != "section")
            content = "–".join(map(str, source["content_lines"] or [])) or labels["none"]
            source_items.append(f"[{number}] {filenames} · {section + ' · ' if section else ''}"
                                f"{labels['position']} {position or labels['none']} · {labels['source_lines']} {content} "
                                f"· `{source['block_id']}`")
        groups = {"points": list(map(markdown_text, page["points"])), "facts": fact_items,
                  "sources": source_items, "assets": [f"`{key}`" for key in page["asset_ids"]]}
        for key, entries in groups.items():
            out.extend(("", f"**{labels[key]}**", ""))
            out.extend(f"- {item}" for item in (entries or [labels["none"]]))
        out.append("")
    return "\n".join(out)


def draft_from_outline(outline):
    return {"analysis": outline["analysis"], "pages": [
        {**{key: page[key] for key in PAGE_FIELDS if key != "source_block_ids"}, "page_id": page["page_id"],
         "source_block_ids": [source["block_id"] for source in page["sources"]]} for page in outline["pages"]]}


def write_outline(project, outline, directory="outline"):
    outputs = {"json": json.dumps(outline, ensure_ascii=False, indent=2, allow_nan=False) + "\n",
               "markdown": render_markdown(outline)}
    records = {}
    for key, value in outputs.items():
        path = f"{directory}/outline.{ 'json' if key == 'json' else 'md'}"
        records[key] = {"path": path, "sha256": content_inputs.save_changed(project.output(path), value.encode("utf-8"))}
    return {"page_count": outline["page_count"], **records}


def publish(project, draft_path, expected_fingerprint):
    manifest, documents, fingerprint = load_inputs(project)
    if fingerprint != expected_fingerprint:
        raise ValueError("第一阶段资料已经变更，请运行 advance 取得新指纹后重写大纲")
    outline = make_outline(read_json(draft_path), manifest, documents, fingerprint)
    return write_outline(project, outline)
