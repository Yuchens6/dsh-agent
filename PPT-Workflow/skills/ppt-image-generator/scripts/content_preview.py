"""Attach measured slot placements and data observations to an image version."""

from hashlib import sha256
from io import BytesIO

from PIL import Image, ImageOps

from inputs import file_hash, image_size, label, object_hash, path_at, read_json
from state import write_file


def box_px(box, size):
    if (not isinstance(box, list) or len(box) != 4
            or any(type(value) not in (int, float) or not 0 <= value <= 1 for value in box)):
        raise ValueError("实际区域需使用 0–1 归一化左、上、右、下坐标")
    left, top, right, bottom = (round(value * size[i % 2]) for i, value in enumerate(box))
    if right <= left or bottom <= top:
        raise ValueError("实际区域没有可用空间")
    return left, top, right, bottom


def original_asset(project, slot, page_id):
    usage = read_json(project.output("content/asset_usage.json"))
    index = read_json(project.output("inputs/asset_index.json"))
    asset_id, digest = slot["asset_id"], slot["asset_sha256"]
    asset = next((row for row in index["assets"] if row["asset_id"] == asset_id), {})
    placed = [rule for row in usage["assets"] if row["asset_id"] == asset_id
              for rule in row["placements"] if rule["page_id"] == page_id
              and rule["usage_mode"] == "preserve_original"]
    if (asset.get("sha256") != digest or len(placed) != 1 or placed[0]["sha256"] != digest
            or not slot["independent"] or slot["stretch_allowed"] or slot["crop_planned"]
            or slot["ai_replacement_allowed"] or slot["fit"] != "contain"):
        raise ValueError(f"原件、使用计划或等比限制不匹配 {asset_id}")
    source = path_at(slot["original_path"])
    if source != path_at(asset["path"], project.root) or file_hash(source) != digest:
        raise ValueError(f"原件路径或哈希不匹配 {asset_id}")
    return source


def overlaps(a, b):
    return max(a[0], b[0]) < min(a[2], b[2]) and max(a[1], b[1]) < min(a[3], b[3])


def checked_slot(image, slot, measured, used):
    rect = box_px(measured, image.size)
    planned = box_px(slot["visible_bbox_ltrb"], image.size)
    width, height = rect[2] - rect[0], rect[3] - rect[1]
    if width < 0.65 * (planned[2] - planned[0]) or height < 0.65 * (planned[3] - planned[1]):
        raise ValueError(f"{slot['slot_id']} 实际槽位空间不足")
    if any(overlaps(rect, box) for box in used):
        raise ValueError(f"{slot['slot_id']} 实际槽位与其他区域重叠")
    # The stage-six contract requests a clean, light placeholder. Refuse
    # busy patches even when the measured geometry says they are clear.
    extrema = image.crop(rect).getextrema()
    if any(low < 140 or high - low > 48 for low, high in extrema):
        raise ValueError(f"{slot['slot_id']} 实际区域含纹理、文字或其他非净空像素，请校准槽位")
    return rect


def data_reading(data):
    if data.get("rows"):
        return {"rows": data["rows"], "unit": data["unit"]}
    if data.get("values"):
        return {"values": [{key: row[key] for key in ("label", "value", "unit")} for row in data["values"]]}
    return None


def compose(project, entry, version, observation):
    expected = version["image_sha256"]
    if observation.get("image_sha256") != expected:
        raise ValueError("测量记录必须绑定当前归档底图的哈希")
    image_path = project.output(version["image_path"])
    if file_hash(image_path) != expected:
        raise ValueError("测量使用的归档底图已经变化")
    if not observation.get("method", "").strip():
        raise ValueError("需要记录实际图像的检查方式")
    with Image.open(image_path) as opened:
        image = opened.convert("RGB")
    slots = [slot for slot in entry["image_slots"] if slot["usage_mode"] == "preserve_original"]
    measures = observation.get("image_slots", {})
    measures_data = observation.get("data_regions", {})
    if measures.keys() != {slot["slot_id"] for slot in slots}:
        raise ValueError("需要记录本页所有保真原图的实际净空槽位")
    if measures_data.keys() != {region["slot_id"] for region in entry["data_regions"]}:
        raise ValueError("需要记录本页所有数据区域的位置或明确缺失")
    if slots and not observation.get("protected_regions"):
        raise ValueError("合成前需标记底图上实际的正文及其他受保护区域")
    protected = [box_px(box, image.size) for box in observation.get("protected_regions", [])]
    regions = []
    for region in entry["data_regions"]:
        observed = measures_data[region["slot_id"]]
        actual = observed.get("bbox_ltrb")
        if actual is not None:
            protected.append(box_px(actual, image.size))
        elif not observed.get("issues"):
            raise ValueError("数据区域未找到时需要登记缺失说明")
        transcription = observed.get("observed_data")
        issues = list(observed.get("issues", []))
        expected_reading = data_reading(region.get("data") or {})
        comparable = actual is not None and bool(transcription) and expected_reading is not None
        matched = comparable and transcription == expected_reading
        if comparable and not matched:
            issues.append("观察到的标签、顺序、数值或单位与正式数据不符")
        regions.append({**region, "planned_bbox_ltrb": region["bbox_ltrb"], "actual_bbox_ltrb": actual,
                        "actual_bbox_px": list(box_px(actual, image.size)) if actual is not None else None,
                        "observed_data": transcription, "issues": issues,
                        "image_data_status": ("matched_visual_transcription" if matched else
                                              "correction_pending" if issues else "unverified"),
                        "reconstruction_status": "pending"})
    placements = []
    for slot in slots:
        source = original_asset(project, slot, entry["page_id"])
        measured = measures[slot["slot_id"]]
        rect = checked_slot(image, slot, measured, protected)
        left, top, right, bottom = rect
        protected.append(rect)
        with Image.open(source) as opened:
            original = ImageOps.exif_transpose(opened).convert("RGBA")
            fitted = ImageOps.contain(original, (right - left, bottom - top), Image.Resampling.LANCZOS)
        x, y = left + (right - left - fitted.width) // 2, top + (bottom - top - fitted.height) // 2
        image.paste(fitted, (x, y), fitted)
        placed = [x, y, x + fitted.width, y + fitted.height]
        placements.append({"slot_id": slot["slot_id"], "asset_id": slot["asset_id"],
                           "original_path": label(source), "original_sha256": slot["asset_sha256"],
                           "original_size": list(original.size), "fit": "contain", "cropped": False,
                           "planned_bbox_ltrb": slot["bbox_ltrb"], "actual_bbox_ltrb": measured,
                           "actual_bbox_px": list(rect), "placed_bbox_px": placed,
                           "placed_bbox_ltrb": [value / image.size[i % 2] for i, value in enumerate(placed)]})
    report = {"base_image_sha256": expected, "inspection_method": observation["method"],
              "protected_regions": observation.get("protected_regions", []),
              "image_slots": placements, "data_regions": regions,
              "text_issues": observation.get("text_issues", [])}
    if placements:
        name = f"page_previews/composed/{entry['stem']}_v{version['version']:03}_{object_hash(report)[:16]}.png"
        buffer = BytesIO()
        image.save(buffer, format="PNG")
        digest = sha256(buffer.getvalue()).hexdigest()
        target = project.output(name)
        if not target.is_file() or file_hash(target) != digest:
            write_file(target, buffer.getvalue())
        report.update(preview_path=name, preview_sha256=digest)
    return report


def latest_image(entry):
    return next((item for item in entry["versions"] if item["version"] == entry.get("latest_version")), None)


def content_delivery(project, entry, version):
    raw = project.output(version["raw_path"])
    raw_digest = file_hash(raw)
    if version.get("raw_sha256", raw_digest) != raw_digest or image_size(raw) != version["original_size"]:
        raise ValueError("生图原始回图的哈希或尺寸不符")
    if version["mode"] == "agent_native" and not version.get("reference_receipt"):
        raise ValueError("等待登记原生工具实际发送的图片附件")
    review = version.get("content_review") or {}
    if version.get("content_issue"):
        raise ValueError(version["content_issue"])
    if (any(slot["usage_mode"] == "preserve_original" for slot in entry["image_slots"]) or entry["data_regions"]
            ) and review.get("base_image_sha256") != version["image_sha256"]:
        raise ValueError("等待定位实际原图槽或实际数据区域")
    if review.get("preview_path") and file_hash(project.output(review["preview_path"])) != review["preview_sha256"]:
        raise ValueError("原图合成预览已变化，请从当前底图重新合成")
    return {"raw_image_path": version["raw_path"], "raw_image_sha256": raw_digest,
            "design_image_path": version["image_path"], "design_image_sha256": version["image_sha256"],
            "source_reference_receipt": version.get("reference_receipt"), "content_ref": entry["content_ref"],
            "image_slots": review.get("image_slots", []), "data_regions": review.get("data_regions", []),
            "text_issues": review.get("text_issues", []), "content_review": review}
