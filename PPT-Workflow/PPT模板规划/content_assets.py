"""Use registered photos and figures without changing the original files."""

from collections import defaultdict
from math import gcd
import json

from content_outline import line, references
from inputs import file_hash


MODES = {"preserve_original", "style_reference", "allow_recreation", "data_reconstruction", "unused"}


def inventory(project, documents):
    assets = json.loads(documents["assets"])["assets"]
    sources = {source["source_id"]: [origin["name"] for origin in source["origins"]]
               for source in json.loads(documents["sources"])["sources"]}
    result = {}
    for item in assets:
        width, height = item.get("width"), item.get("height")
        divisor = gcd(width, height) if width and height else None
        registered = item["status"] in {"registered", "extracted"}
        path = project.output(item["path"])
        present = path.is_file()
        valid = registered and present and file_hash(path) == item["sha256"]
        result[item["asset_id"]] = {**item, "available": valid,
            "issue": None if valid else ("文件缺失" if not present else "文件哈希或图像登记状态异常"),
            "aspect_ratio": f"{width // divisor}:{height // divisor}" if divisor else None,
            "source": {"source_id": item.get("source_id"), "location": item.get("location"),
                       "filenames": sources.get(item.get("source_id"), [origin["name"] for origin in item.get("origins", [])])}}
    return result


def policy(value, asset, pages):
    if value is None:
        return None
    if asset is None or asset["category"] != "content":
        raise ValueError("仅能为已登记的内容素材设定用途")
    defaults = {"page_ids": [], "required": False, "allow_crop": False,
                "usage_mode": "preserve_original", "role": None, "special_requirements": []}
    if not isinstance(value, dict) or set(value) - defaults.keys():
        raise ValueError("素材要求支持 page_ids、required、allow_crop、usage_mode、role、special_requirements")
    result = {**defaults, **value}
    result["page_ids"] = references(result["page_ids"], pages, "指定素材页号")
    if result["role"] is not None:
        result["role"] = line(result["role"], "用户指定素材用途")
    notes = result["special_requirements"]
    if not isinstance(notes, list) or any(not isinstance(note, str) or not note.strip() for note in notes):
        raise ValueError("特殊要求需要非空文字数组")
    if any(type(result[key]) is not bool for key in ("required", "allow_crop")):
        raise ValueError("required 和 allow_crop 需要布尔值")
    mode = result["usage_mode"]
    if not isinstance(mode, str) or mode not in MODES - {"style_reference"}:
        raise ValueError("无效的内容素材使用方式")
    if mode == "unused" and (result["required"] or result["page_ids"] or result["allow_crop"]):
        raise ValueError("停用素材不能同时指定页面、必用或裁切")
    return result


def mentioned_assets(page, drafted, assets, policies):
    """A user pin overrides both the outlined placement and a model suggestion."""
    proposed = drafted.get("assets", {})
    omit = drafted.get("omit_assets", {})
    result = {key: "沿用已确认大纲的素材用途" for key in page["asset_ids"] if key not in omit and key not in proposed}
    result.update(proposed)
    page_id = page["page_id"]
    for key in list(result):
        rule = policies.get(key, {})
        if rule.get("usage_mode") == "unused" or (rule.get("page_ids") and page_id not in rule["page_ids"]):
            result.pop(key)
    for key, rule in policies.items():
        if page_id in rule["page_ids"]:
            result.setdefault(key, assets.get(key, {}).get("role", "用户指定素材"))
    return result


def reference(asset, page_id, role, rule):
    mode = rule.get("usage_mode", "preserve_original")
    keep = mode == "preserve_original"
    return {"asset_id": asset["asset_id"], "page_id": page_id, "role": rule.get("role") or role, "usage_mode": mode,
            "required": bool(rule.get("required") or page_id in rule.get("page_ids", [])),
            "aspect_ratio": asset["aspect_ratio"], "width": asset.get("width"), "height": asset.get("height"),
            "sha256": asset["sha256"], "allow_crop": rule.get("allow_crop", False),
            "allow_recreation": mode == "allow_recreation", "must_preserve_original": keep,
            "independent_image_slot": keep, "user_specified": bool(rule),
            "special_requirements": rule.get("special_requirements", []), "source": asset["source"]}


def summarize(pages, assets, policies, omissions):
    placements = defaultdict(list)
    for page in pages:
        for use in page["assets"]:
            placements[use["asset_id"]].append(use)
    summary, issues = [], []
    for key in dict.fromkeys([*assets, *policies]):
        asset, rule, uses = assets.get(key), policies.get(key, {}), placements.get(key, [])
        active = asset and asset["available"]
        style = asset and asset["category"] == "style_reference"
        required = bool(rule.get("required") or rule.get("page_ids"))
        mode = uses[0]["usage_mode"] if uses else ("style_reference" if style else "unused")
        reason = None
        if not active:
            reason = asset["issue"] if asset else "原素材已退出当前索引，请确认替代素材或取消旧要求"
            issues.append({"asset_id": key, "blocking": required or bool(uses), "message": reason})
        elif style:
            reason = "仅提供视觉风格依据"
        elif not uses:
            reason = ("用户指定停用" if rule.get("usage_mode") == "unused" else
                      " / ".join(dict.fromkeys(omissions.get(key, []))) or "未找到需要使用此图的页面")
        if required and (not uses or set(rule.get("page_ids", [])) - {use["page_id"] for use in uses}):
            issues.append({"asset_id": key, "blocking": True, "message": "必用素材尚未落实到当前指定页面"})
        summary.append({"asset_id": key, "category": asset["category"] if asset else "content", "usage_mode": mode,
                        "available": bool(active), "reason": reason, "aspect_ratio": asset["aspect_ratio"] if asset else None,
                        "source": asset["source"] if asset else None, "required": required, "placements": uses})
    return summary, issues
