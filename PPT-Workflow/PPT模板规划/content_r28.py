"""Convert confirmed content pages through the existing R28 native renderer."""

from hashlib import sha256
from io import BytesIO
from pathlib import Path
import re
import sys
from zipfile import ZipFile

import numpy as np
from PIL import Image, ImageFilter, ImageFont

from inputs import file_hash, object_hash, path_at, read_json
from merge_r28 import P, R, package, q, relationships_path, resolve_target, single_slide, slides, xml
from state import write_file, write_json
from text_repair import VERSION as TEXT_REPAIR_VERSION, align_text, remove_lettering
REPAIR_CODE_HASH = sha256(Path(__file__).read_bytes() + Path(__file__).with_name("text_repair.py").read_bytes()).hexdigest()

FORMAT = "ppt-content-r28/v1"
FONT = "Microsoft YaHei"
A = "http://schemas.openxmlformats.org/drawingml/2006/main"
C = "http://schemas.openxmlformats.org/drawingml/2006/chart"
SIZE = (1920, 1080)


def require_hash(path, expected):
    if file_hash(path) != expected:
        raise ValueError(f"转换输入已变化 {path}")
    return path


def assert_content_binding(project, checkpoint, pages):
    """Check all frozen references before OCR or any partial conversion side effect."""
    record = checkpoint.get('content', {})
    file = record.get('files', {}).get('json', {})
    source = project.output(file.get('path', 'content/slide_content.json'))
    data = read_json(source)
    current = {row['page_id']: row for row in data.get('pages', [])}
    mismatches=[]
    for page in pages:
        ref=page.get('content_ref', {}); row=current.get(page['page_id'])
        if (not row or ref.get('version')!=row.get('content_version') or
                ref.get('fingerprint')!=row.get('page_fingerprint') or page.get('order')!=row.get('order')):
            mismatches.append({'page_id':page['page_id'],'confirmed':ref,
                               'current':{'version':row.get('content_version'),'fingerprint':row.get('page_fingerprint')} if row else None})
    if file.get('sha256')!=file_hash(source) or mismatches:
        import json
        raise ValueError('CONTENT_BINDING_STALE: '+json.dumps({'checkpoint_version':record.get('version'),
            'current_version':data.get('version'),'pages':mismatches,
            'recovery':['advance','plan-layout','build-prompts','register existing page images against current content','confirm current preview','r28-start']},ensure_ascii=False))
    return data


def load_page(project, checkpoint, page):
    assert_content_binding(project, checkpoint, [page])
    item = page["content_ref"]
    files = checkpoint["content"]["files"]
    source = require_hash(project.output(item["path"]), files["json"]["sha256"])
    data = read_json(source)
    content = next(row for row in data["pages"] if row["page_id"] == page["page_id"])
    if (content["content_version"] != item["version"] or content["page_fingerprint"] != item["fingerprint"]
            or content["order"] != page["order"]):
        raise ValueError("正式内容与已确认页面的版本或顺序不符")
    for path, digest in (("final_image_path", "image_sha256"), ("raw_image_path", "raw_image_sha256"),
                         ("design_image_path", "design_image_sha256")):
        require_hash(project.output(page[path]), page[digest])
    usage_file = files["assets"]
    usage = read_json(require_hash(project.output(usage_file["path"]), usage_file["sha256"]))
    asset_index = project.output("inputs/asset_index.json")
    originals = read_json(require_hash(asset_index, usage["asset_index_sha256"]))
    registered = {row["asset_id"]: row for row in originals["assets"]}
    placements = {item["asset_id"]: item for row in usage["assets"] for item in row["placements"]
                  if item["page_id"] == page["page_id"] and item["usage_mode"] == "preserve_original"}
    prompt_file = checkpoint["prompt_build"]
    prompts = read_json(require_hash(project.output(prompt_file["path"]), prompt_file["sha256"]))
    prompt = next(row for row in prompts["pages"] if row["page_id"] == page["page_id"])
    if prompt["content_ref"] != item or prompt["order"] != page["order"]:
        raise ValueError("逐页提示词与当前正式内容不符")
    design = project.output(page["design_image_path"])
    slots = page.get("image_slots", [])
    if page.get("cover_asset_placement"):
        ref = page["cover_asset_placement"]
        saved = read_json(require_hash(project.output(ref["path"]), ref["sha256"]))
        slots = []
        for row in saved["placements"]:
            slots.append({**row, "original_path": str(project.output(row["original_path"])),
                          "original_sha256": row["asset_sha256"], "placed_bbox_px": row["actual_bbox_px"],
                          "cropped": row.get("crop_planned", False)})
    planned = {row["slot_id"]: row for row in prompt["image_slots"] if row["usage_mode"] == "preserve_original"}
    if {slot["asset_id"] for slot in slots} != placements.keys() or {slot["slot_id"] for slot in slots} != planned.keys():
        raise ValueError("保真原件的素材计划、提示词和确认槽位不一致")
    for slot in slots:
        key = slot["asset_id"]
        original = registered[key]
        plan = planned[slot["slot_id"]]
        if (plan["asset_id"] != key or slot["original_sha256"] != original["sha256"]
                or original["sha256"] != placements[key]["sha256"] or slot.get("cropped")):
            raise ValueError(f"原件哈希、槽位或裁切登记异常 {key}")
        actual = require_hash(path_at(slot["original_path"]), original["sha256"])
        if actual != project.output(original["path"]).resolve():
            raise ValueError(f"实际保真素材路径与登记不符 {key}")
    regions = page.get("data_regions", [])
    if len(regions) != len(prompt["data_regions"]) or any(
            any(actual.get(key) != expected.get(key) for key in ("slot_id", "kind", "data", "units", "sources"))
            for actual, expected in zip(regions, prompt["data_regions"])):
        raise ValueError("实际数据区域与正式提示词不匹配")
    for region in regions:
        if region["data"] != content["visuals"][int(region["content_pointer"].split("/")[-1])]["data"]:
            raise ValueError("数据区域与正式结构化内容不符")
    return content, design, slots, regions


def bounds(box):
    if (not isinstance(box, list) or len(box) != 4 or any(type(value) is not int for value in box)
            or not (0 <= box[0] < box[2] <= SIZE[0] and 0 <= box[1] < box[3] <= SIZE[1])):
        raise ValueError(f"实际区域必须为 1920×1080 画布内的整数 LTRB 坐标 {box}")
    x, y, r, b = box
    return [x, y, r - x, b - y]


def overlap(a, b):
    return max(a[0], b[0]) < min(a[2], b[2]) and max(a[1], b[1]) < min(a[3], b[3])


def replace_patch(pixels, box, replacement, feather=0):
    x, y, r, b = box
    source = pixels[y:b, x:r]
    if feather:
        yd, xd = np.ogrid[:b-y, :r-x]
        edge = np.minimum(np.minimum(xd, r-x-1-xd), np.minimum(yd, b-y-1-yd))
        alpha = np.minimum(edge / feather, 1)[..., None]
        replacement = source * (1 - alpha) + replacement * alpha
    source[:] = np.rint(replacement).astype("uint8")


def patch_background(pixels, box, *, blur=0, feather=0):
    """Repair measured marks without propagating glyphs from the ROI edges."""
    bounds(box)
    pixels[:] = remove_lettering(pixels, [box])


def patch_light_text(pixels, box):
    """Retouch light lettering on dark blue while preserving its paper texture."""
    x, y, r, b = box
    bounds(box)
    section = pixels[y:b, x:r]
    red = section[..., 0].astype(float)
    blue = section[..., 2].astype(float)
    strength = np.clip((56 - (blue - red)) / 45, 0, 1) * np.clip((red - 38) / 44, 0, 1)
    mask = Image.fromarray(np.rint(strength * 255).astype("uint8"))
    strength = np.asarray(mask.filter(ImageFilter.MaxFilter(9)).filter(ImageFilter.GaussianBlur(1.2))) / 255
    # Prefer visible blue paper when estimating the color beneath each stroke.
    clean = (blue - red > 56) & (red < 100) & (strength < 0.12)
    blur = ImageFilter.GaussianBlur(24)
    support = np.asarray(Image.fromarray(clean.astype("uint8") * 255).filter(blur)).astype(float) / 255
    nearby = np.asarray(Image.fromarray(section * clean[..., None]).filter(blur)).astype(float)
    baseline = np.median(section[clean], axis=0) if clean.any() else section[0, 0]
    estimate = nearby / np.maximum(support[..., None], 0.03)
    color = np.where(support[..., None] > 0.03, estimate, baseline)
    # Saturated yellow rules and painted accents are separate from the lettering.
    strength *= np.clip((101 - (red - blue)) / 23, 0, 1)
    replace_patch(pixels, box, section * (1 - strength[..., None]) + color * strength[..., None])


def repair_table_background(pixels, box, samples, feather=0):
    """Replace the table using a full clean sample row for each edge."""
    x, y, r, b = box
    bounds(box)
    top, bottom = samples
    if not 0 <= top < y < b <= bottom < SIZE[1]:
        raise ValueError("表格背景采样须在表格区域之外")
    start = np.asarray(Image.fromarray(pixels[top:top + 1, x:r]).filter(ImageFilter.GaussianBlur(10)))[0].astype(float)
    end = np.asarray(Image.fromarray(pixels[bottom:bottom + 1, x:r]).filter(ImageFilter.GaussianBlur(10)))[0].astype(float)
    blending = (np.arange(y, b) - top)[:, None, None] / (bottom - top)
    replace_patch(pixels, box, start + (end - start) * blending, feather)


def artwork(image, box, path, feather, edge_fade):
    x, y, w, h = bounds(box)
    crop = image.crop((x, y, x + w, y + h)).convert("RGBA")
    if feather:
        yd, xd = np.ogrid[:h, :w]
        edge = np.minimum(np.minimum(xd, w - 1 - xd), np.minimum(yd, h - 1 - yd))
        alpha = np.minimum(edge / feather, 1)
        if edge_fade:
            alpha = np.minimum(alpha, np.minimum(xd, w - 1 - xd) / edge_fade)
        crop.putalpha(Image.fromarray((alpha * 255).astype("uint8")))
    png(path, crop)


def png(path, image):
    out = BytesIO()
    image.save(out, format="PNG")
    write_file(path, out.getvalue())


def observe_scene(content, design, slots, regions, spec, directory):
    from newpath.renderer import _find_font
    lines = content["display_text"].splitlines()
    if sorted(row["line"] for row in spec["text"]) != list(range(1, len(lines) + 1)):
        import json
        raise ValueError("TEXT_LINE_COVERAGE_REQUIRED: "+json.dumps({
            "expected_lines":[{"line":i+1,"text":text} for i,text in enumerate(lines)],
            "received_line_ids":[row["line"] for row in spec["text"]],
            "recovery":"Read the current approved content JSON; submit one row per exact official line, not Markdown headings"},ensure_ascii=False))
    with Image.open(design) as source:
        image = source.convert("RGB")
    if image.size != SIZE:
        raise ValueError("测量使用的实际设计图需为 1920×1080")
    pixels = np.array(image)
    items, assets, protected, erased = [], [], [], []
    protected_boxes = [slot["placed_bbox_px"] for slot in slots] + [art["box"] for art in spec.get("art", [])]
    font_path = _find_font(FONT, False)
    if not font_path:
        raise ValueError(f"找不到已选定的字体 {FONT}")
    measured_text = align_text(image, lines, spec["text"], protected_boxes, font_path)
    pixels = remove_lettering(pixels, [box for row in measured_text for box in row["erase"] + row.get("extra_erase", [])], protected_boxes)

    def add_art(ident, box, source, description):
        items.append({"id": ident, "kind": "art", "box": bounds(box), "description": description,
                      "embedded_image": True})
        assets.append({"id": ident, "path": str(source)})
        protected.append(box)

    for slot in slots:
        box = slot["placed_bbox_px"]
        source = path_at(slot["original_path"])
        with Image.open(source) as original:
            _, _, width, height = bounds(box)
            if abs(width - height * original.width / original.height) > 3:
                raise ValueError(f"原图放置比例不匹配 {slot['slot_id']}")
        add_art(f"Original_{slot['slot_id']}", box, source, "用户保真原件")
    for art in spec.get("art", []):
        box = art["box"]
        if any(overlap(box, prior) for prior in protected):
            raise ValueError("图片测量区域相互重叠")
        path = directory / f"component-{len(assets) + 1}.png"
        artwork(image, box, path, art.get("feather", 0), art.get("edge_fade", 0))
        # Keep original artwork pixels underneath the independently movable crop.
        # Interpolating a large art rectangle creates blurred seams at its edges.
        add_art(f"Artwork_{len(assets) + 1}", box, path, "确认图中的独立插画")

    for row in measured_text:
        style = {key: row[key] for key in ("size", "color", "bold", "align") if key in row}
        bold = style.get("bold", False)
        font_path = _find_font(FONT, bold)
        if not font_path:
            raise ValueError(f"找不到已选定的字体 {FONT}")
        font = ImageFont.truetype(str(font_path), row["size"])
        value = lines[row["line"] - 1]
        # Split the official string by observed line lengths, retaining every character.
        cuts = row.get("break_after", [])
        if cuts != sorted(set(cuts)) or any(not 0 < cut < len(value) for cut in cuts):
            raise ValueError("正式文案换行位置无效")
        fragments = [value[a:b] for a,b in zip([0, *cuts], [*cuts, len(value)], strict=True)]
        if len(fragments) != len(row["boxes"]):
            raise ValueError("实际文字框数量与换行数不符")
        for j, (fragment, box) in enumerate(zip(fragments, row["boxes"], strict=True), 1):
            observed = row.get("erase", row["boxes"])[j - 1]
            if any(overlap(observed, region) or overlap(box, region) for region in protected):
                raise ValueError(f"文字框与独立素材重叠，第 {row['line']} 行")
            x, y, w, h = bounds(box)
            if font.getlength(fragment) > w * 1.22 or row["size"] > h * 1.18:
                raise ValueError(f"文字容量不足，需要校准第 {row['line']} 行")
            erased.append(observed)
            items.append({"id": f"Text_{row['line']:02d}_{j:02d}", "kind": "text", "text": fragment,
                          "box": [x, y, w, h], **style})
    for box in spec.get("erase_only", []):
        if any(overlap(box, region) for region in protected):
            raise ValueError("清理区域与受保护素材重叠")
        patch_background(pixels, box, blur=5)
    measured = spec.get("data", {})
    if set(measured) != {region["slot_id"] for region in regions}:
        raise ValueError("必须覆盖全部正式数据区域")
    for region in regions:
        data = measured[region["slot_id"]]
        box = data["box"]
        boxes = [box]
        if data.get("companion_table"):
            boxes.append(data["companion_table"])
        if any(overlap(area, other) for area in boxes for other in protected + erased):
            raise ValueError("数据区域与文字或独立素材重叠")
        erase = data.get("erase", box)
        if "background_samples" in data:
            repair_table_background(pixels, erase, data["background_samples"], data.get("feather", 0))
        else:
            patch_background(pixels, erase, blur=5)
        if region["kind"] == "table" and region["data"].get("unit"):
            unit_box = data["unit_box"]
            if any(overlap(unit_box, other) for other in protected + erased + [box]):
                raise ValueError("单位标注与其他对象重叠")
            patch_background(pixels, unit_box, blur=4)
            items.append({"id": f"Unit_{region['slot_id']}", "kind": "text",
                          "text": f"单位：{region['data']['unit']}", "box": bounds(unit_box),
                          "size": 40, "color": "585D66", "align": "right"})
    background = directory / "background.png"
    png(background, Image.fromarray(pixels))
    return {"items": items}, background, assets


def native_data(source, target, regions, spec):
    if not regions:
        write_file(target, source.read_bytes())
        return

    from pptx import Presentation
    from pptx.chart.data import CategoryChartData
    from pptx.dml.color import RGBColor
    from pptx.enum.chart import XL_CHART_TYPE, XL_LABEL_POSITION, XL_TICK_LABEL_POSITION
    from pptx.enum.text import MSO_ANCHOR, PP_ALIGN
    from pptx.oxml.xmlchemy import OxmlElement
    from pptx.util import Emu, Pt

    deck = Presentation(source)
    slide = deck.slides[0]
    def as_emu(box):
        return [Emu(round(value * 6350)) for value in bounds(box)]

    def add_table(rows, box, measured):
        frame = slide.shapes.add_table(len(rows), len(rows[0]), *box)
        table = frame.table
        table.first_row = table.first_col = table.horz_banding = False
        width = box[2]
        shares = measured.get("columns", [1] * len(rows[0]))
        if len(shares) != len(rows[0]) or any(value <= 0 for value in shares):
            raise ValueError("表格列宽与正式数据列数不匹配")
        for column, share in zip(table.columns, shares, strict=True):
            column.width = Emu(round(width * share / sum(shares)))
        for i, values in enumerate(rows):
            for j, value in enumerate(values):
                cell = table.cell(i, j)
                cell.margin_left = cell.margin_right = cell.margin_top = cell.margin_bottom = Emu(0)
                cell.vertical_anchor = MSO_ANCHOR.MIDDLE
                cell.fill.solid()
                cell.fill.fore_color.rgb = RGBColor.from_string("D5D9E0" if i == 0 else "F6F7FA")
                props = cell._tc.get_or_add_tcPr()
                for index, edge in enumerate(("lnL", "lnR", "lnT", "lnB")):
                    line = OxmlElement(f"a:{edge}")
                    line.set("w", "6350")
                    solid = OxmlElement("a:solidFill")
                    color = OxmlElement("a:srgbClr")
                    color.set("val", "9DA4AD")
                    solid.append(color)
                    line.append(solid)
                    props.insert(index, line)
                cell.text = value
                para = cell.text_frame.paragraphs[0]
                para.alignment = PP_ALIGN.CENTER
                para.font.name = FONT
                para.font.size = Pt(measured.get("size", 40) / 2)
                para.font.bold = not i or not j
                para.font.color.rgb = RGBColor.from_string("171D25")
        return frame

    for region in regions:
        data = region["data"]
        measured = spec["data"][region["slot_id"]]
        box = as_emu(measured["box"])
        rows = data.get("rows")
        kind = region["kind"]
        if kind == "table":
            frame = add_table(rows, box, measured)
        else:
            types = {"line_chart": XL_CHART_TYPE.LINE_MARKERS, "bar_chart": XL_CHART_TYPE.BAR_CLUSTERED,
                     "area_chart": XL_CHART_TYPE.AREA, "pie_chart": XL_CHART_TYPE.PIE}
            if kind not in types:
                raise ValueError(f"当前原生图表适配尚未覆盖 {kind}")
            values = CategoryChartData()
            percentage = data.get("unit") == "%"
            fmt = "0.0%" if percentage else ("#,##0.00" if rows else "#,##0")
            def number(value):
                return float(value.replace(",", "").rstrip("%")) / (100 if value.endswith("%") else 1)
            if rows:
                values.categories = rows[0][1:]
                for label, *points in rows[1:]:
                    values.add_series(label, [number(point) for point in points], fmt)
            else:
                values.categories = [item["label"] for item in data["values"]]
                values.add_series(region["label"], [number(item["value"]) for item in data["values"]], fmt)
            frame = slide.shapes.add_chart(types[kind], *box, values)
            chart = frame.chart
            chart.has_legend = len(chart.series) > 1
            if title := measured.get("title"):
                chart.has_title = True
                title_para = chart.chart_title.text_frame.paragraphs[0]
                title_para.text = title
                title_para.font.name = FONT
                title_para.font.size = Pt(18)
                title_para.font.bold = True
            plot = chart.plots[0]
            plot.has_data_labels = True
            plot.data_labels.number_format = fmt
            plot.data_labels.font.name = FONT
            plot.data_labels.font.size = Pt(16)
            plot.data_labels.font.color.rgb = RGBColor.from_string("17212C")
            if kind == "bar_chart":
                plot.data_labels.position = XL_LABEL_POSITION.OUTSIDE_END
                chart.value_axis.minimum_scale = 0
                chart.value_axis.maximum_scale = max(max(series.values) for series in chart.series) * 1.25
                chart.category_axis.reverse_order = True
                chart.category_axis.tick_label_position = XL_TICK_LABEL_POSITION.LOW
                chart.value_axis.tick_label_position = XL_TICK_LABEL_POSITION.LOW
                for series in chart.series:
                    series.format.fill.solid()
                    series.format.fill.fore_color.rgb = RGBColor.from_string("7E8B9E")
            elif kind == "line_chart":
                plot.data_labels.position = XL_LABEL_POSITION.ABOVE
                for series in chart.series:
                    series.format.line.color.rgb = RGBColor.from_string("617E9F")
                    series.format.line.width = Pt(2.25)
                    series.marker.size = 7
                    series.marker.format.fill.solid()
                    series.marker.format.fill.fore_color.rgb = RGBColor.from_string("F4F6F9")
                    series.marker.format.line.color.rgb = RGBColor.from_string("617E9F")
            if kind != "pie_chart":
                chart.value_axis.tick_labels.number_format = "0.0%" if percentage else "#,##0"
                chart.value_axis.tick_labels.font.name = FONT
                chart.value_axis.tick_labels.font.size = Pt(13)
                chart.category_axis.tick_labels.font.name = FONT
                chart.category_axis.tick_labels.font.size = Pt(14)
                chart.value_axis.has_title = True
                unit = data.get("unit") or "／".join(region.get("units", []))
                chart.value_axis.axis_title.text_frame.text = unit
                chart.value_axis.axis_title.text_frame.paragraphs[0].font.name = FONT
                chart.value_axis.axis_title.text_frame.paragraphs[0].font.size = Pt(13)
                if "scale" in measured:
                    minimum, maximum, step = measured["scale"]
                    chart.value_axis.minimum_scale = minimum
                    chart.value_axis.maximum_scale = maximum
                    chart.value_axis.major_unit = step
            if companion := measured.get("companion_table"):
                table_frame = add_table(rows, as_emu(companion), measured)
                table_frame.name = f"Companion_{region['slot_id']}"
        frame.name = f"Data_{region['slot_id']}"
    out = BytesIO()
    deck.save(out)
    write_file(target, out.getvalue())


def verify_slide(path, content, slots, regions):
    parts, part, size, counts = single_slide(path)
    if int(size["cx"]) * 9 != int(size["cy"]) * 16:
        raise ValueError("PPTX 画布不是 16:9")
    with ZipFile(path) as archive:
        if archive.testzip() is not None:
            raise ValueError("PPTX 含损坏文件")
    root = xml(parts[part])
    rels = {el.get("Id"): resolve_target(part, el.get("Target"))
            for el in xml(parts[relationships_path(part)]) if el.get("TargetMode") != "External"}
    tree = root.find(f".//{q(P,'spTree')}")
    objects = {shape.find(f".//{q(P, 'cNvPr')}").get("name"): shape for shape in tree
               if shape.tag in {q(P, "sp"), q(P, "pic"), q(P, "graphicFrame")}}
    texts = {name: "".join(node.text or "" for node in shape.iter(q(A, "t")))
             for name, shape in objects.items() if name.startswith("Text_")}
    for i, line in enumerate(content["display_text"].splitlines(), 1):
        if "".join(text for key, text in sorted(texts.items()) if key.startswith(f"Text_{i:02d}_")) != line:
            raise ValueError(f"可编辑文本与正式文案不符，第 {i} 行")
    background = root.find(f".//{q(P,'bg')}//{q(A,'blip')}")
    background_bytes = parts[rels[background.get(q(R,"embed"))]]
    with Image.open(BytesIO(background_bytes)) as image:
        image.verify()
    image_occurrences = {}
    for picture in root.iter(q(P, "pic")):
        blip = picture.find(f".//{q(A, 'blip')}")
        picture_bytes = parts[rels[blip.get(q(R, "embed"))]]
        digest = sha256(picture_bytes).hexdigest()
        image_occurrences[digest] = image_occurrences.get(digest, 0) + 1
        with Image.open(BytesIO(picture_bytes)) as image:
            image.verify()
    for slot in slots:
        original = objects[f"Original_{slot['slot_id']}"]
        blip = original.find(f".//{q(A, 'blip')}")
        data = parts[rels[blip.get(q(R, "embed"))]]
        if (original.tag != q(P, "pic") or sha256(data).hexdigest() != slot["original_sha256"]
                or data == background_bytes or image_occurrences[slot["original_sha256"]] != 1
                or original.find(f".//{q(A,'srcRect')}") is not None):
            raise ValueError("独立保真图片未以原始字节嵌入、存在裁切或嵌入路径异常")
        transform = original.find(f".//{q(A,'xfrm')}")
        offset, extent = transform.find(q(A,"off")), transform.find(q(A,"ext"))
        actual = [int(offset.get(k)) for k in ("x","y")] + [int(extent.get(k)) for k in ("cx","cy")]
        if any(abs(value - expected * 6350) > 1 for value, expected in zip(
                actual, bounds(slot["placed_bbox_px"]), strict=True)):
            raise ValueError("原件在 PPTX 中的位置或比例变化")
    companion_tables = 0
    for region in regions:
        shape = objects[f"Data_{region['slot_id']}"]
        table = shape.find(f".//{q(A, 'tbl')}")
        if region["kind"] == "table":
            if table is None:
                raise ValueError("数据表缺少独立的 PowerPoint 原生表格")
            rows = [["".join(node.text or "" for node in cell.iter(q(A,"t"))) for cell in row.findall(q(A,"tc"))]
                    for row in table.findall(q(A,"tr"))]
            if rows != region["data"]["rows"]:
                raise ValueError("原生表格与正式结构化数据不一致")
            if unit := region["data"].get("unit"):
                unit_label = objects[f"Unit_{region['slot_id']}"]
                if "".join(node.text or "" for node in unit_label.iter(q(A, "t"))) != f"单位：{unit}":
                    raise ValueError("原生单位标注与正式数据不一致")
        else:
            chart = shape.find(f".//{q(C,'chart')}")
            chart_part = rels[chart.get(q(R,'id'))]
            chart_xml = xml(parts[chart_part])
            from decimal import Decimal
            data = region["data"]
            unit = data.get("unit") or "／".join(region.get("units", []))
            if region["kind"] != "pie_chart":
                axis_title = chart_xml.find(f".//{q(C,'valAx')}/{q(C,'title')}")
                if axis_title is None or "".join(node.text or "" for node in axis_title.iter(q(A, "t"))) != unit:
                    raise ValueError("原生图表轴单位与正式数据不符")
            rows = data.get("rows")
            labels_expected, values_expected, names_expected = (
                (rows[0][1:], [row[1:] for row in rows[1:]], [row[0] for row in rows[1:]]) if rows else
                ([item["label"] for item in data["values"]], [[item["value"] for item in data["values"]]],
                 [region["label"]]))
            def number(value):
                return Decimal(value.replace(",", "").rstrip("%")) / (100 if value.endswith("%") else 1)
            series = chart_xml.findall(f".//{q(C,'ser')}")
            for row, wanted, name in zip(series, values_expected, names_expected, strict=True):
                labels = [x.text for x in row.find(q(C,"cat")).iter(q(C,"v"))]
                values = [Decimal(x.text) for x in row.find(q(C,"val")).iter(q(C,"v"))]
                if (labels != labels_expected or values != [number(x) for x in wanted]
                        or [x.text for x in row.find(q(C, "tx")).iter(q(C, "v"))] != [name]):
                    raise ValueError("原生图表标签或数值与正式数据不一致")
            chart_rels = xml(parts[relationships_path(chart_part)])
            workbook = next(resolve_target(chart_part, node.get("Target"))
                            for node in chart_rels if node.get("Type") == R + "/package")
            from openpyxl import load_workbook
            sheet = load_workbook(BytesIO(parts[workbook]), read_only=True, data_only=True)
            try:
                rows = list(sheet.active.values)
                if (list(rows[0][1:]) != names_expected or [r[0] for r in rows[1:]] != labels_expected
                        or [[Decimal(str(r[i])) for r in rows[1:]] for i in range(1, len(rows[0]))] !=
                        [[number(v) for v in series] for series in values_expected]):
                    raise ValueError("图表可编辑工作簿与正式数据不一致")
            finally:
                sheet.close()
            if (companion := objects.get(f"Companion_{region['slot_id']}")) is not None:
                table = companion.find(f".//{q(A, 'tbl')}")
                if table is None:
                    raise ValueError("伴随图表的可编辑表格缺失")
                displayed = [
                    ["".join(node.text or "" for node in cell.iter(q(A, "t")))
                     for cell in row.findall(q(A, "tc"))]
                    for row in table.findall(q(A, "tr"))
                ]
                if displayed != data.get("rows"):
                    raise ValueError("图表下方原生表格与正式结构化数据不一致")
                companion_tables += 1
    return {**counts, "native_text": len(texts), "independent_originals": len(slots),
            "native_tables": sum(row["kind"] == "table" for row in regions) + companion_tables,
            "native_charts": sum(row["kind"] != "table" for row in regions)}


def convert(project, checkpoint, page, submission, runtime, runtime_package):
    content, design, slots, regions = load_page(project, checkpoint, page)
    if submission.get("design_sha256") != page["design_image_sha256"]:
        raise ValueError("实际测量与当前确认设计图不符")
    if submission.get("page_id") != page["page_id"]:
        raise ValueError("实际测量与当前页号不符")
    sys.path.insert(0, str(runtime))
    from newpath.renderer import TEXT_FIT_POLICY, build_presentation
    from newpath.version import runtime_identity

    identity = runtime_identity(runtime_package)
    basis = object_hash([FORMAT, TEXT_REPAIR_VERSION, REPAIR_CODE_HASH, page["design_image_sha256"], page["content_ref"], slots, regions, submission,
                         identity["source_snapshot_sha256"]])
    directory = project.output(f"rebuild/content-pages/{page['page_id']}-{basis[:20]}")
    receipt_path = directory / "receipt.json"
    output = directory / "page.pptx"
    if receipt_path.is_file():
        receipt = read_json(receipt_path)
        if receipt["basis"] != basis:
            raise ValueError("转换回执与当前输入不符")
        require_hash(output, receipt["sha256"])
        verify_slide(output, content, slots, regions)
        return receipt
    directory.mkdir(parents=True, exist_ok=True)
    write_json(directory / "measurement.json", submission)
    warnings = []
    if not output.is_file():
        scene, background, assets = observe_scene(content, design, slots, regions, submission, directory)
        write_json(directory / "scene.json", scene)
        raw_deck = directory / "r28-native.pptx"
        render_receipt = directory / "renderer.json"
        if not raw_deck.is_file():
            write_json(render_receipt, build_presentation(scene, background, assets, raw_deck,
                                                         textfit_policy=TEXT_FIT_POLICY))
        if render_receipt.is_file():
            raw = read_json(render_receipt)
            require_hash(raw_deck, raw["sha256"])
            warnings = raw["warnings"]
        native_data(raw_deck, output, regions, submission)
    editability = verify_slide(output, content, slots, regions)
    receipt = {"format": FORMAT, "kind": "done", "basis": basis, "page_id": page["page_id"],
               "status": "verified", "image_sha256": page["image_sha256"],
               "input_image": page["design_image_path"], "design_sha256": page["design_image_sha256"],
               "raw_image_path": page["raw_image_path"], "preview_path": page["final_image_path"],
               "content_ref": page["content_ref"], "originals": slots, "data_regions": regions,
               "text_correction": "official_display_text_matched", "data_correction": "native_objects_verified",
               "editable_objects": editability, "font": FONT, "warnings": warnings,
               "pptx": output.relative_to(project.root).as_posix(), "sha256": file_hash(output),
               "receipt": receipt_path.relative_to(project.root).as_posix(), "runtime": identity,
               "applied_issues": page.get("text_issues", []) + [issue for r in regions for issue in r["issues"]],
               "compatibility": "requires_application_render"}
    write_json(receipt_path, receipt)
    return receipt
