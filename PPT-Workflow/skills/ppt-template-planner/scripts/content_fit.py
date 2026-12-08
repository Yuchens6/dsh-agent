"""Fit the published content references into measurable layout regions."""

from functools import lru_cache
from math import ceil
import re
from unicodedata import east_asian_width


VISUAL_SIGNALS = {
    "table": r"表格|明细表|双表|数据表|表区|对照表",
    "line_chart": r"折线|趋势图|曲线图",
    "bar_chart": r"条形图|柱状图|柱图|圆角柱|柱群|数据条",
    "pie_chart": r"饼图|环形图|圆环图|占比环",
    "scatter_chart": r"散点图",
    "area_chart": r"面积图",
    "timeline": r"时间轴|时序|沿时间|沿年份",
    "flowchart": r"流程|步骤|节点|箭带|箭条|箭头|阶段|折箭|路径",
    "relationship_diagram": r"关系|分支|聚合|汇聚|发散|核心|节点|四瓣|矩阵|总名",
    "metric": r"指标|数值|大数字|百分比",
}
DATA_VISUALS = frozenset(("table", "line_chart", "bar_chart", "pie_chart", "scatter_chart", "area_chart"))
DIAGRAMS = frozenset(("timeline", "flowchart", "relationship_diagram"))
GROUP_SIGNALS = dict(zip("双两三四五六七八九", (2, 2, 3, 4, 5, 6, 7, 8, 9)))
GROUP_PATTERN = r"([两双三四五六七八九\d]+)(?:等宽|等高|等|个|条|张|枚|项|行|层|段)?(?:分组|解读|说明|短注|要点|竖卡|横卡|卡|通栏|侧|栏|列|组|节点|阶段|步)"


def group_hint(label):
    match = re.search(GROUP_PATTERN, label)
    if not match:
        return None
    token = match[1]
    return int(token) if token.isdecimal() else GROUP_SIGNALS.get(token)


def step_hint(label):
    token = re.search(r"([两双三四五六七八九\d]+)(?:个)?(?:段|步|项|节点|阶段)", label)
    if token:
        return int(token[1]) if token[1].isdecimal() else GROUP_SIGNALS[token[1]]
    return None


def width(box):
    return box[2] - box[0]


def height(box):
    return box[3] - box[1]


def area(box):
    return width(box) * height(box)


def overlap(a, b):
    return min(a[2], b[2]) - max(a[0], b[0]) > .00001 and min(a[3], b[3]) - max(a[1], b[1]) > .00001


def box_union(boxes):
    return [min(box[0] for box in boxes), min(box[1] for box in boxes),
            max(box[2] for box in boxes), max(box[3] for box in boxes)]


def split(box, count, horizontal, gap=.025):
    axis = 0 if horizontal else 1
    size = (box[axis + 2] - box[axis] - gap * (count - 1)) / count
    if size <= 0:
        return []
    regions = []
    for index in range(count):
        a = list(box)
        a[axis] += index * (size + gap)
        a[axis + 2] = a[axis] + size
        regions.append(a)
    return regions


def chars(text):
    return len(re.sub(r"\s", "", text))


def glyphs(text):
    return sum(1 if east_asian_width(c) in "WF" else .57 for c in text)


def capacity(box, *, title=False):
    return (max(0, int((width(box) - .018) * (31 if title else 58))),
            max(0, int((height(box) - .010) / (.066 if title else .041))))


def text_chunks(page):
    result = []
    introduction = [(f"/body/{i}", value) for i, value in enumerate(page["body"])]
    if page["subtitle"]:
        if page["page_type"] == "cover":
            result.append(("副标题", [("/subtitle", page["subtitle"])]))
        else:
            introduction.insert(0, ("/subtitle", page["subtitle"]))
    if introduction:
        result.append(("引导与正文", introduction))
    for i, group in enumerate(page["groups"]):
        fields = ([(f"/groups/{i}/heading", group["heading"])] if group["heading"] else [])
        fields.extend((f"/groups/{i}/body/{j}", value) for j, value in enumerate(group["body"]))
        result.append((f"内容组 {i+1}", fields))
    if page["highlights"]:
        result.append(("重点", [(f"/highlights/{i}", v) for i, v in enumerate(page["highlights"])]))
    return result


def place_text(chunks, boxes):
    """Preserve all paragraphs and group boundaries when assigning reading regions."""
    @lru_cache(maxsize=None)
    def assign(position, box_index):
        if position == len(chunks):
            return 0, ()
        if box_index == len(boxes):
            return None
        per_line, max_lines = capacity(boxes[box_index])
        options = []
        if unused := assign(position, box_index + 1):
            options.append((unused[0] - .2, unused[1]))
        lines = 0
        for end in range(position, len(chunks)):
            if not per_line:
                break
            lines += sum(ceil(glyphs(text) / per_line) for _, text in chunks[end][1])
            if lines > max_lines:
                break
            remainder = assign(end + 1, box_index + 1)
            if remainder:
                separate_intro = end == position and chunks[end][0] == "引导与正文"
                options.append((remainder[0] + .7 + .5 * separate_intro,
                                ((box_index, position, end + 1, lines), *remainder[1])))
        return max(options, key=lambda item: item[0], default=None)

    assignment = assign(0, 0)
    if assignment is None:
        return None
    return [
        {"kind": "text", "role": "、".join(role for role, _ in chunks[start:end]),
         "bbox_ltrb": boxes[box_index], "source_layout_slots": [],
         "content_pointers": [path for _, fields in chunks[start:end] for path, _ in fields],
         "required_lines": lines, "available_lines": capacity(boxes[box_index])[1]}
        for box_index, start, end, lines in assignment[1]
    ]


def position_constraints(notes):
    """Recognize common page-relative placement requirements, retaining the original notes."""
    positions = set()
    for note in notes:
        for direction, name in (("左", "left"), ("右", "right"), ("上", "top"), ("下", "bottom"),
                                ("顶", "top"), ("底", "bottom"), ("居中", "center"), ("中间", "center")):
            if re.search(rf"(?:只放|放在|放置于|置于|排在|位于|靠|放|必须在|请在|指定在|移至|偏|在)"
                         rf"\s*(?:页面|画面|幻灯片)?(?:的)?\s*{direction}(?:侧|半|边|部|方|角|$)", note):
                positions.add(name)
            elif direction in ("居中", "中间") and re.search(rf"(?:图片|原图|素材|Logo|请|需|必须)\s*{direction}", note, re.I):
                positions.add(name)
            elif direction in ("左", "右", "上", "下") and re.search(rf"(?:^|[，、； ]){direction}(?:上|下)?(?:角|侧|部)\s*(?:放|摆|原图|图片|配图|Logo)", note, re.I):
                positions.add(name)
        if re.search(r"左(?:上|下)角|右(?:上|下)角", note):
            corner = re.search(r"(左|右)(上|下)角", note)
            positions.update(("left" if corner[1] == "左" else "right",
                              "top" if corner[2] == "上" else "bottom"))
    return sorted(positions)


def position_ok(required, box):
    x, y = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    actual = {"left": x <= .46, "right": x >= .54, "top": y <= .48, "bottom": y >= .52,
              "center": abs(x - .5) <= .12 and abs(y - .5) <= .16}
    return all(actual[edge] for edge in required)


def image_fit(item, box, canvas_ratio):
    """Return the rendered footprint, always preserving the original proportions."""
    natural = item.get("ratio")
    if not position_ok(item["positions"], box):
        return None
    frame_aspect = width(box) * canvas_ratio / height(box)
    result = list(box)
    if natural:
        if natural > frame_aspect:
            inset = (height(box) - width(box) * canvas_ratio / natural) / 2
            result[1] += inset
            result[3] -= inset
        else:
            inset = (width(box) - height(box) * natural / canvas_ratio) / 2
            result[0] += inset
            result[2] -= inset
    min_area, min_w, min_h = {
        "logo": (.012, .10, .09),
        "data_image": (.12, .49, .17),
        "content_image": (.067, .21, .16),
    }[item["importance"]]
    if area(result) < min_area or width(result) < min_w or height(result) < min_h:
        return None
    if natural and area(result) / area(box) < .68:
        # The content-aware frame is fitted to the source instead of leaving most of it blank.
        box = result
        frame_aspect = natural
    return {"bbox_ltrb": box, "visible_bbox_ltrb": result, "aspect_width_height": round(frame_aspect, 6),
            "source_aspect_width_height": round(natural, 6) if natural else None,
            "fit": "contain" if natural else "generate_to_slot", "shape": "rectangle", "stretch_allowed": False}


def visual_fits(visual, box):
    kind, data = visual["kind"], visual.get("data", {})
    if kind == "table":
        rows = data.get("rows") or [["指标", "数值", "单位"], *(
            [item["label"], item["value"], item["unit"] or ""] for item in data["values"])]
        row_count, col_count = len(rows), max(map(len, rows))
        if width(box) < max(.40, .082 * col_count) or height(box) < .052 + .038 * row_count:
            return False
        column_budget = (width(box) - .035) * 56
        return sum(max(3.7, max(glyphs(str(row[i])) for row in rows if i < len(row)) + 1.25)
                   for i in range(col_count)) <= column_budget
    if kind in DATA_VISUALS:
        rows = data.get("rows", [])
        values = data.get("values", [])
        categories = max(1, len(rows[0]) - 1) if rows else len(values)
        series = max(1, len(rows) - 1) if rows else 1
        labels = rows[0][1:] if rows else [item["label"] for item in values]
        if kind == "bar_chart":
            return width(box) >= .36 and height(box) >= max(.29, .14 + categories * max(.039, series * .022))
        label_width = max(.056, (max((glyphs(str(v)) for v in labels), default=0) + 1) / 62)
        return width(box) >= max(.44, .11 + categories * label_width) and height(box) >= .30 + .023 * (series - 1)
    if kind == "metric":
        return width(box) >= .23 and height(box) >= .14
    if kind in DIAGRAMS:
        nodes = len(re.split(r"\s*(?:→|->|➝|⇒)\s*", visual.get("subject", "")))
        return width(box) >= (max(.46, .14 * nodes) if nodes > 1 else .38) and height(box) >= .21
    return True

