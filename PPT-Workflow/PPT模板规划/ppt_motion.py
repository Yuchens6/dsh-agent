"""Plan and apply PPT Master motion to an already-merged R28 presentation."""

from dataclasses import dataclass
import re
from pathlib import Path
from shutil import copyfileobj
from tempfile import NamedTemporaryFile, TemporaryDirectory
from zipfile import ZipFile

from lxml import etree

from merge_r28 import P, package, q, slides, verify_graph, xml
from vendor.ppt_master.animate_pptx import apply_deck, carriers, inspect_shapes

MODES = ("none", "transition_only", "simple", "standard")
DEFAULT = "simple"
DEFAULT_TRANSITION = "mixed"
TRANSITION_MODES = ("none", "fade", "push", "wipe", "split", "mixed")
MIXED_TRANSITIONS = {
    "流程图页": "wipe",
    "时间轴页": "wipe",
    "对比页": "split",
    "多栏内容页": "split",
    "逻辑关系页": "push",
    "图文页": "push",
}
VERSION = "ppt-motion/v5"
ENGINE = "ppt-master@63a0367"
TRANSITION_DURATION = 0.45
CHROME = re.compile(
    r"(?:^|[^a-z])(?:logo|bg|background|header|footer|page[ _-]?(?:no|num|number)|"
    r"watermark|decoration|decorative|border|divider)(?:$|[^a-z])"
    r"|页码|页脚|页眉|装饰|水印|边框|背景|徽标",
    re.I,
)
LINE_NAME = re.compile(r"Text_(\d+)_(\d+)$")


@dataclass(frozen=True)
class Shape:
    id: str
    name: str
    kind: str
    text: str


def shapes(root, dimensions, chrome_slots):
    kinds = {"text": "sp", "shape": "sp", "picture": "pic",
             "graphic": "graphicFrame", "group": "grpSp"}
    items = inspect_shapes(root, dimensions)
    static_ids = {item.shape_id for item in items.values()
                  if item.excluded or CHROME.search(item.name) or item.name in chrome_slots}
    # Moving a group would also move any static artwork inside it.
    for shape_id in tuple(static_ids):
        parent = items[shape_id].parent
        while parent is not None and parent not in static_ids:
            static_ids.add(parent)
            parent = items[parent].parent
    return [
        Shape(str(item.shape_id), item.name, kinds[item.kind], item.text)
        for item in items.values()
        if item.parent is None and item.shape_id not in static_ids and item.kind in kinds
    ]


def group_text(items, content):
    """Resolve the confirmed text groups back to the actual R28 text fragments."""
    lines = content.get("display_text", "").splitlines()
    by_line = {}
    for item in items:
        match = LINE_NAME.fullmatch(item.name)
        if match:
            by_line.setdefault(int(match[1]), []).append((int(match[2]), item))
    claimed = set()
    groups = []
    for group in content.get("groups", []):
        block = [value for value in (group.get("heading"), *group.get("body", [])) if value]
        matches = [start for start in range(len(lines) - len(block) + 1)
                   if block and lines[start:start + len(block)] == block]
        if len(matches) != 1:
            continue
        start = matches[0]
        matches = [sorted(by_line.get(line, []), key=lambda value: value[0])
                   for line in range(start + 1, start + len(block) + 1)]
        if any("".join(item.text for _, item in found) != expected for found, expected in zip(matches, block)):
            continue
        group = [item for found in matches for _, item in found]
        if not claimed.intersection(item.id for item in group):
            groups.append(group)
            claimed.update(item.id for item in group)
    return groups, claimed


def plan_groups(root, dimensions, page, receipt, content, static_assets, mode, number):
    kind = page.get("page_type", "")
    is_cover = "封面" in kind or kind == "cover" or (number == 1 and not kind)
    chapter = "章节" in kind or kind in {"section", "section_divider"}
    title_text = content.get("title")
    chrome_slots = {f"Original_{slot['slot_id']}" for slot in page.get("replaceable_elements", [])
                   if CHROME.search(slot.get("role", ""))}
    chrome_assets = {asset.get("asset_id") for asset in content.get("assets", [])
                     if CHROME.search(asset.get("role", ""))}
    chrome_slots.update(f"Original_{asset['slot_id']}" for asset in receipt.get("originals", [])
                        if asset.get("asset_id") in chrome_assets | static_assets)
    candidates = shapes(root, dimensions, chrome_slots)
    titles = [item for item in candidates if item.name.startswith("Text_01_")
              or (title_text and item.text == title_text) or re.match(r"^(?:editable-)?title(?:$|[-_])", item.name, re.I)]
    title_ids = {item.id for item in titles}
    media = [item for item in candidates if item.id not in title_ids and (
        item.kind in {"pic", "grpSp"}
        or (item.kind == "graphicFrame" and item.name.startswith(("Data_", "Companion_")))
        or (item.kind == "sp" and item.name.startswith("Unit_")))]
    media_ids = {item.id for item in media}
    body = [item for item in candidates if item.kind == "sp" and item.text.strip()
            and item.id not in title_ids | media_ids
            and not re.fullmatch(r"(?:第\s*)?\d+\s*(?:页|/\s*\d+)", item.text)]
    captions = [item for item in body if re.match(r"^[图表]\s*\d", item.text)]
    if media and captions:
        media.extend(captions)
        body = [item for item in body if item not in captions]
    if is_cover:
        return [(role, group) for role, group in (
            ("cover-title", titles), ("cover-visual", media), ("body", body)
        ) if group]
    if chapter:
        return [(role, group) for role, group in (("title", titles), ("media", media), ("body", body)) if group]
    if mode == "standard":
        groups, grouped = group_text(body, content)
        if groups:
            lead = [item for item in body if item.id not in grouped]
            # Use at most four clicks, keeping remaining related blocks together.
            planned = [(role, items) for role, items in (
                ("title", titles), ("media", media), ("body", lead), *(("body", group) for group in groups)
            ) if items]
            if len(planned) > 4:
                return planned[:3] + [("body", [item for _, group in planned[3:] for item in group])]
            return planned
    return [(role, group) for role, group in (("title", titles), ("media", media), ("body", body)) if group]


def page_transition(mode, page, number, total, previous):
    if mode != "mixed":
        return mode
    if number == 1:
        return "fade"
    kind = page.get("page_type") or ""
    chosen = "fade" if ("目录" in kind or (number == total and total >= 4)) else MIXED_TRANSITIONS.get(kind)
    options = ("push", "split", "wipe", "fade")
    return next(effect for effect in (chosen, *options[(number - 2) % 4:], *options)
                if effect and effect != previous)


def entrance_rows(groups, mode):
    rows = []
    for role, group in groups:
        for index, item in enumerate(group):
            if role.startswith("cover-") and item.kind == "pic":
                effect, duration, options = "entrance_zoom", 0.43, {"direction": "in"}
            elif role == "media" and item.kind in {"graphicFrame", "sp"}:
                effect, duration, options = "entrance_wipe", 0.35, {"direction": "right"}
            else:
                effect, duration, options = "entrance_fade", 0.35, {}
            rows.append({
                "shape_id": int(item.id), "effect": effect, "duration": duration,
                "effect_options": options, "delay_ms": 0,
                "trigger": "with-previous" if index else ("on-click" if mode == "standard" else "after-previous"),
            })
    return rows


def without_motion(root):
    for name in ("transition", "timing"):
        for node in carriers(root, name):
            if node.tail:
                before = node.getprevious()
                if before is None:
                    root.text = (root.text or "") + node.tail
                else:
                    before.tail = (before.tail or "") + node.tail
            root.remove(node)
    return etree.tostring(root, method="c14n", with_comments=True)


def animate(source, destination, pages, receipts, content, static_assets, mode, transition_name):
    if (mode not in MODES or mode == "none" or transition_name not in TRANSITION_MODES
            or source.resolve() == destination.resolve()):
        raise ValueError("动画写入要求有效模式和独立输出文件")
    parts = package(source)
    presentation, _, _, paths = slides(parts)
    if len(paths) != len(pages) or len(set(paths)) != len(paths):
        raise ValueError("动画计划页数与已交付 PPTX 页序不符")
    verify_graph(parts, paths)
    size = presentation.find(q(P, "sldSz"))
    dimensions = tuple(int(size.get(axis)) for axis in ("cx", "cy"))
    plan = {"slides": {}}
    report = []
    previous_transition = None
    for number, (part, page) in enumerate(zip(paths, pages, strict=True), 1):
        root = xml(parts[part])
        page_id = page["page_id"]
        row = {"page_id": page_id, "part": part, "groups": []}
        report.append(row)
        if carriers(root, "timing") or carriers(root, "transition"):
            row["existing_motion_preserved"] = True
            continue
        groups = (plan_groups(root, dimensions, page, receipts[page_id], content.get(page_id, {}),
                              static_assets, mode, number)
                  if mode != "transition_only" else [])
        spec = {}
        effect = page_transition(transition_name, page, number, len(pages), previous_transition)
        previous_transition = effect
        if effect != "none":
            options = {"push": {"direction": "up"}, "wipe": {"direction": "right"},
                       "split": {"orientation": "vertical", "direction": "out"}}
            spec["transition"] = {
                "effect": effect, "duration": TRANSITION_DURATION,
                "effect_options": options.get(effect, {}), "advance": {"mode": "click"},
            }
            row["transition"] = effect
            row["transition_ms"] = round(1000 * TRANSITION_DURATION)
        if groups:
            spec["animations"] = entrance_rows(groups, mode)
            row["groups"] = [[{"id": item.id, "name": item.name, "type": item.kind} for item in group]
                             for _, group in groups]
        if spec:
            plan["slides"][str(number)] = spec
    destination.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=destination.parent, prefix=".stage9-") as folder:
        temporary = Path(folder) / destination.name
        audit = apply_deck(source, temporary, plan)
        with ZipFile(temporary) as result:
            for number, details in audit.items():
                row = report[number - 1]
                part = row["part"]
                if without_motion(xml(result.read(part))) != without_motion(xml(parts[part])):
                    raise ValueError(f"{row['page_id']} 动画处理改变了原始页面")
                if "rows" in details:
                    row["effects"] = details["rows"]
        # A Windows file moved out of a private directory can retain its restricted ACL.
        with NamedTemporaryFile(dir=destination.parent, prefix=".stage9-", suffix=".tmp", delete=False) as stream:
            staged = Path(stream.name)
            try:
                with temporary.open("rb") as candidate:
                    copyfileobj(candidate, stream)
                stream.close()
                staged.replace(destination)
            finally:
                staged.unlink(missing_ok=True)
    return report
