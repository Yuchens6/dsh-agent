"""Validate evidence and publish presentation-ready content for an approved outline."""

from collections import defaultdict
import json
import re
from unicodedata import normalize

import content_assets
from content_inputs import save_changed
from content_outline import fields, line, lines, markdown_text, references, source_catalog
from inputs import object_hash


FORMAT = "ppt-slide-content/v1"
CONTENT_FILES = {"json": "slide_content.json", "markdown": "slide_content.md", "assets": "asset_usage.json",
                 "validation": "content_validation.json"}
RELATIONS = {"parallel", "comparison", "progression", "cause_effect", "chronology", "process", "hierarchy",
             "part_to_whole", "trend", "composition", "problem_solution", "claim_evidence", "definition"}
PAGE_TYPES = {"cover", "narrative", "comparison", "data_trend", "data_breakdown", "data_table", "analysis",
              "case_study", "process", "timeline", "summary", "source_note", "section_intro", "agenda", "mixed_content"}
DATA_VISUALS = {"table", "line_chart", "bar_chart", "pie_chart", "scatter_chart", "area_chart"}
OTHER_VISUALS = {"flowchart", "timeline", "relationship_diagram", "ai_image", "decoration"}
NUMBER = re.compile(r"(?<![0-9])[-+]?\d+(?:,\d{3})*(?:\.\d+)?%?(?![0-9])")


def numbers_in(text):
    return {value.replace(",", "") for value in NUMBER.findall(normalize("NFKC", text))}


def text_size(text):
    return {"characters": len(re.sub(r"\s", "", text)),
            "words": len(re.findall(r"[\u3400-\u9fff]|[^\W_\u3400-\u9fff]+(?:[.,][0-9]+)*", text))}


def optional_text(value, label):
    return None if value is None else line(value, label)


def key_text(value, label):
    if not isinstance(value, dict):
        raise ValueError(f"{label}需要编号到文字的映射")
    return {key: line(text, label) for key, text in value.items()}


def indexed(values, size, label):
    if (not isinstance(values, list) or not values or any(type(i) is not int or not 0 <= i < size for i in values)
            or len(set(values)) != len(values)):
        raise ValueError(f"{label}必须为非空、无重复且有效的零基编号")
    return values


def cell_rows(block):
    if "rows" in block:
        return block["rows"]
    if "cell_rows" in block:
        return [[cell.get("cached_value") if cell.get("formula") else cell.get("value") for cell in row]
                for row in block["cell_rows"]]
    return []


class Context:
    def __init__(self, project, manifest, documents, outline, policies):
        self.outline = outline
        self.pages = {page["page_id"]: page for page in outline["pages"]}
        self.assets = content_assets.inventory(project, documents)
        self.policies = policies
        self.sources = source_catalog(documents)
        self.blocks = {block["block_id"]: block for source in json.loads(documents["sources"])["sources"]
                       for block in source["blocks"] if block["block_id"] in self.sources}
        source_text = documents["content"].decode("utf-8").split("\n")
        self.text = {key: "\n".join(source_text[slice(block["content_lines"][0] - 1, block["content_lines"][1])])
                     if block.get("content_lines") else "" for key, block in self.blocks.items()}
        self.requirements = {key: value for key, value in manifest["requirements"].items()
                             if key not in {"visual_style", "page_count", "page_range"}}

    def evidence(self, value):
        keys = references(value, self.sources, "原文来源")
        if not keys:
            raise ValueError("事实或数据至少需要一处原文来源")
        return keys

    def evidence_text(self, keys):
        return "\n".join(self.text[key] for key in keys)

    def dependency(self, page_id, draft):
        page = self.pages[page_id]
        source_ids = {ref["block_id"] for ref in page["sources"]} | set(draft.get("source_block_ids", []))
        assets = content_assets.mentioned_assets(page, draft, self.assets, self.policies)
        candidate_ids = set(assets) | set(page["asset_ids"]) | set(draft.get("assets", {})) | set(draft.get("omit_assets", {}))
        return object_hash({"schema": "ppt-content-page-dependency/v1",
            "outline": {key: value for key, value in page.items() if key != "order"},
            "global": {key: self.outline["analysis"][key] for key in ("audience", "language", "thesis")},
            "requirements": self.requirements,
            "sources": {key: [self.blocks.get(key), self.text.get(key)] for key in sorted(source_ids)},
            "assets": {key: [self.assets.get(key), self.policies.get(key)] for key in sorted(candidate_ids)}})

    def visual(self, value, numerical):
        if not isinstance(value, dict):
            raise ValueError("视觉需求需要对象")
        kind = value.get("kind")
        base = ("kind", "purpose")
        if kind in OTHER_VISUALS:
            fields(value, (*base, "subject", "count") if kind == "ai_image" else (*base, "subject"), "视觉需求")
            result = {"kind": kind, "purpose": line(value["purpose"], "用途"), "subject": line(value["subject"], "题材或信息")}
            if kind == "ai_image":
                if type(value["count"]) is not int or value["count"] < 1:
                    raise ValueError("需求图片数必须为正整数")
                result["count"] = value["count"]
            return result
        if kind not in DATA_VISUALS:
            raise ValueError(f"未知图表或视觉需求 {kind}")
        if "number_indices" in value:
            fields(value, (*base, "number_indices"), "图表数值引用")
            selected = indexed(value["number_indices"], len(numerical), "图表数值编号")
            data = {"values": [numerical[index] for index in selected]}
            if kind != "table" and len({entry["unit"] for entry in data["values"]}) != 1:
                raise ValueError("同一图表中的数值需要使用共同单位")
        else:
            fields(value, (*base, "source_block_id", "rows", "columns", "unit", "unit_source_ids"), "原始表格需求")
            key = line(value["source_block_id"], "表格资料块")
            table = cell_rows(self.blocks.get(key, {}))
            selection = indexed(value["rows"], len(table), "表格行")
            chosen = [table[index] for index in selection]
            columns = indexed(value["columns"], min(map(len, chosen)), "表格列")
            units = references(value["unit_source_ids"], self.sources, "单位资料块")
            unit = optional_text(value["unit"], "单位")
            if unit and normalize("NFKC", unit) not in normalize("NFKC", self.evidence_text([key, *units])):
                raise ValueError(f"原始资料无法核对表格单位 {unit}")
            raw = [[row[index] for index in columns] for row in chosen]
            if len(raw) < 2 or len(columns) < 2 or (kind != "table" and any(
                    not NUMBER.fullmatch(normalize("NFKC", str(cell)).strip()) for row in raw[1:] for cell in row[1:])):
                raise ValueError("图表需要表头、有效的数据行和完整的数值")
            data = {"source_block_ids": [key, *units], "unit": unit, "rows": raw,
                    "row_indices": selection, "column_indices": columns}
        return {"kind": kind, "purpose": line(value["purpose"], "图表用途"), "data": data}

    def record(self, page, draft):
        base = {"title", "subtitle", "body", "groups", "highlights", "facts", "numbers", "relationships",
                "page_type", "density", "source_block_ids", "must_keep", "gaps", "notes", "assets", "omit_assets", "visuals"}
        if not isinstance(draft, dict) or set(draft) != base:
            raise ValueError(f"页面字段不全或包含未知字段 {sorted(base.symmetric_difference(draft)) if isinstance(draft, dict) else ''}")
        page_id = page["page_id"]
        body = lines(draft["body"], "正文")
        groups = []
        if not isinstance(draft["groups"], list):
            raise ValueError("内容分组需要数组")
        for group in draft["groups"]:
            fields(group, ("heading", "body"), "内容分组")
            heading, text = optional_text(group["heading"], "分组标题"), lines(group["body"], "分组正文")
            if not text:
                raise ValueError("每组需要正文")
            groups.append({"heading": heading, "body": text})
        if not body and not groups and not draft["visuals"]:
            raise ValueError("页面缺少正式展示内容")
        highlights = lines(draft["highlights"], "重点信息")
        title = line(draft["title"], "标题")
        subtitle = optional_text(draft["subtitle"], "副标题")
        body_text = "\n".join([*body, *(text for group in groups for text in group["body"])])
        display_text = "\n".join(text for text in [title, subtitle, *body, *(
            text for group in groups for text in [group["heading"], *group["body"]]), *highlights] if text)
        cited = references(draft["source_block_ids"], self.sources, "页面原始资料")
        facts, numerical = [], []
        for key, target, schema in (("facts", facts, ("text", "source_block_ids")),
                                    ("numbers", numerical, ("label", "value", "unit", "source_block_ids"))):
            if not isinstance(draft[key], list):
                raise ValueError(f"{key}需要列表")
            for item in draft[key]:
                fields(item, schema, key)
                evidence = self.evidence(item["source_block_ids"])
                if not set(evidence) <= set(cited):
                    raise ValueError("事实或数字引用未列在页面来源中")
                if key == "facts":
                    text = line(item["text"], "关键事实")
                    if numbers_in(text) - numbers_in(self.evidence_text(evidence)):
                        raise ValueError(f"关键事实中的数字缺少原文依据 {text}")
                    target.append({"text": text, "source_block_ids": evidence})
                else:
                    value = line(item["value"], "原始数值")
                    unit = optional_text(item["unit"], "数值单位")
                    raw = normalize("NFKC", self.evidence_text(evidence))
                    if not NUMBER.fullmatch(normalize("NFKC", value)) or numbers_in(value) - numbers_in(raw):
                        raise ValueError(f"数值未见于引用资料 {value}")
                    if unit and normalize("NFKC", unit) not in raw:
                        raise ValueError(f"单位未见于引用资料 {unit}")
                    target.append({"label": line(item["label"], "指标"), "value": value, "unit": unit,
                                   "source_block_ids": evidence})
        relationships = draft["relationships"]
        fields(relationships, ("primary", "secondary"), "主要及辅助信息关系")
        if relationships["primary"] not in RELATIONS:
            raise ValueError("未知主要信息关系")
        references(relationships["secondary"], RELATIONS - {relationships["primary"]}, "辅助信息关系")
        if draft["page_type"] not in PAGE_TYPES or draft["density"] not in ("low", "medium", "high"):
            raise ValueError("页面类型或信息密度无效")
        if not isinstance(draft["visuals"], list):
            raise ValueError("视觉需求需要数组")
        visuals = [self.visual(value, numerical) for value in draft["visuals"]]
        for visual in visuals:
            data = visual.get("data", {})
            if not set(data.get("source_block_ids", [])) <= set(cited):
                raise ValueError("图表引用需要列在页面来源中")
        draft_assets = key_text(draft["assets"], "素材用途")
        omissions = key_text(draft["omit_assets"], "素材省略原因")
        if set(draft_assets) & set(omissions) or (set(draft_assets) | set(omissions)) - self.assets.keys():
            raise ValueError("存在无效素材编号或同时使用并省略同一图片")
        for key in draft_assets:
            if self.assets[key]["category"] != "content":
                raise ValueError(f"风格图片不能进入内容页 {key}")
        assets = []
        for key, role in content_assets.mentioned_assets(page, draft, self.assets, self.policies).items():
            asset = self.assets.get(key)
            if not asset or not asset["available"] or asset["category"] != "content":
                raise ValueError(f"引用素材不可用 {key}，请补回原件或明确处理")
            use = content_assets.reference(asset, page_id, role, self.policies.get(key, {}))
            if use["usage_mode"] == "data_reconstruction" and not any(visual["kind"] in DATA_VISUALS for visual in visuals):
                raise ValueError(f"重建图表需要已验证的图表数据 {key}")
            assets.append(use)
        data_texts = [str(cell) for visual in visuals for row in visual.get("data", {}).get("rows", []) for cell in row]
        data_texts.extend(str(number["value"]) for visual in visuals for number in visual.get("data", {}).get("values", []))
        # Data copied from checked tables counts toward retaining outlined numeric facts.
        outlined_numbers = {value for fact in page["facts"] for value in numbers_in(
            re.sub(r"(?:表|图|figure|table)\s*\d+\b", "", fact["text"], flags=re.IGNORECASE))}
        displayed_numbers = numbers_in("\n".join([display_text, *data_texts]))
        if outlined_numbers - displayed_numbers:
            missing = "、".join(sorted(outlined_numbers - displayed_numbers))
            raise ValueError(f"展示文案与图表中缺少大纲要求的数字 {missing}")
        unknown = numbers_in(display_text) - numbers_in(self.evidence_text(cited)) - numbers_in(page["title"])
        if unknown:
            raise ValueError(f"展示文字中的数字缺少页面来源 {'、'.join(sorted(unknown))}")
        keep = lines(draft["must_keep"], "须保留内容")
        for item in keep:
            if item not in display_text and item not in data_texts:
                raise ValueError(f"须保留的信息尚未出现在展示内容中 {item}")
        return {"page_id": page_id, "order": page["order"], "section": page["section"], "title": title,
                "subtitle": subtitle, "purpose": page["purpose"], "core_claim": page["core_claim"],
                "display_text": display_text, "body": body, "groups": groups, "highlights": highlights,
                "facts": facts, "numbers": numerical, "relationships": relationships, "page_type": draft["page_type"],
                "density": draft["density"], "group_count": len(groups), "body_text_quantity": text_size(body_text),
                "display_text_quantity": text_size(display_text), "assets": assets, "visuals": visuals,
                "image_count": sum(use["usage_mode"] != "data_reconstruction" for use in assets) + sum(
                    visual.get("count", 0) for visual in visuals if visual["kind"] == "ai_image"),
                "needs_chart": any(visual["kind"] in DATA_VISUALS - {"table"} for visual in visuals),
                "needs_table": any(visual["kind"] == "table" for visual in visuals),
                "needs_flowchart": any(visual["kind"] == "flowchart" for visual in visuals),
                "sources": [self.sources[key] for key in cited], "must_keep": keep,
                "gaps": lines(draft["gaps"], "内容缺口"), "notes": lines(draft["notes"], "注意事项")}


def shown_number(number):
    unit = number["unit"] or ""
    amount = number["value"]
    return f"{number['label']} · {amount}" + (f" {unit}" if unit and not amount.endswith(unit) else "")


def render(content):
    text = ["# 逐页展示内容", "", f"内容版本 {content['version']} · 大纲版本 {content['outline']['version']} · {len(content['pages'])} 页", ""]
    for page in content["pages"]:
        text += [f"## {page['order']:02d} · {markdown_text(page['title'])} · {page['page_id']}", "",
                 f"- **章节与目标** · {markdown_text(page['section'])} / {markdown_text(page['purpose'])}",
                 f"- **核心观点** · {markdown_text(page['core_claim'])}",
                 f"- **内容结构** · {page['page_type']} / {page['relationships']['primary']}"
                 f" {' / '.join(page['relationships']['secondary'])} / {page['density']} / {page['group_count']} 组 / "
                 f"正文 {page['body_text_quantity']['characters']} 字符 / 展示文字 {page['display_text_quantity']['characters']} 字符 / {page['image_count']} 图", ""]
        if page["subtitle"]:
            text += [f"**{markdown_text(page['subtitle'])}**", ""]
        text += [f"- {markdown_text(item)}" for item in page["body"]]
        for group in page["groups"]:
            if group["heading"]:
                text += ["", f"**{markdown_text(group['heading'])}**", ""]
            text += [f"- {markdown_text(item)}" for item in group["body"]]
        details = {"重点信息": page["highlights"], "关键事实": [fact["text"] for fact in page["facts"]],
                   "关键数字": list(map(shown_number, page["numbers"])),
                   "须保留": page["must_keep"], "缺口": page["gaps"], "注意事项": page["notes"]}
        for label, items in details.items():
            if items:
                text += ["", f"**{label}**", "", *[f"- {markdown_text(item)}" for item in items]]
        for visual in page["visuals"]:
            text += ["", f"**{visual['kind']}** · {markdown_text(visual['purpose'])}"]
            data = visual.get("data", {})
            if "rows" in data:
                header, *rows = data["rows"]
                row_text = lambda row: "| " + " | ".join(markdown_text(str(cell) if cell is not None else "").replace("|", "\\|") for cell in row) + " |"
                text += ["", row_text(header), row_text(["---"] * len(header)), *map(row_text, rows)]
                if data["unit"]:
                    text += ["", f"单位 · {markdown_text(data['unit'])}"]
            elif "values" in data:
                text += ["", *[f"- {markdown_text(shown_number(n))}" for n in data["values"]]]
            else:
                text += ["", f"- {markdown_text(visual['subject'])}" + (f" · {visual['count']} 张" if 'count' in visual else "")]
        if page["assets"]:
            text += ["", "**素材**", "", *[
                f"- {markdown_text(use['role'])} · {use['usage_mode']} · {use['aspect_ratio']} · "
                f"{'必用' if use['required'] else '可选'} · {'可裁切' if use['allow_crop'] else '保留完整比例'} · `{use['asset_id']}`"
                + (f" · {markdown_text(' / '.join(use['special_requirements']))}" if use['special_requirements'] else "")
                for use in page["assets"]]]
        if page["sources"]:
            text += ["", "**来源**", "", *[
                f"- {markdown_text(' / '.join(ref['filenames']))} · {markdown_text(json.dumps(ref['location'], ensure_ascii=False))}"
                f" · 行 {ref['content_lines']} · `{ref['block_id']}`" for ref in page["sources"]]]
        text.append("")
    return "\n".join(text)


def json_bytes(data):
    return (json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode("utf-8")


def write_bundle(project, values, directory="content"):
    paths = {}
    for key, filename in CONTENT_FILES.items():
        relative = f"{directory}/{filename}"
        data = values[key].encode("utf-8") if key == "markdown" else json_bytes(values[key])
        paths[key] = {"path": relative, "sha256": save_changed(project.output(relative), data)}
    return paths
