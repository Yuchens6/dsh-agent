#!/usr/bin/env python3
"""Apply PPT Master OOXML motion to an existing editable PowerPoint package."""
import argparse
from collections import Counter
from dataclasses import asdict, dataclass
import json
import os
from pathlib import Path
import posixpath
import re
import shutil
import tempfile
from urllib.parse import unquote, urlsplit
from zipfile import ZipFile

from lxml import etree as XML

from .pptx_animations import (
    create_sequence_timing_xml, describe_animation_effect, get_available_animations,
    validate_generated_animation_xml,
)
from .pptx_transitions import (
    AdvanceUpdate, EnterUpdate, NATIVE_TRANSITION_KEYS, PML_NS, MC_NS,
    apply_slide_motion, describe_transition_effect, read_slide_transition,
    set_package_use_timings, transition_carriers, validate_slide_transition_xml,
)

A = "http://schemas.openxmlformats.org/drawingml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
REL = "http://schemas.openxmlformats.org/package/2006/relationships"
PRESENTATION = "ppt/presentation.xml"
PRESENTATION_RELS = "ppt/_rels/presentation.xml.rels"
CONTENT_TYPES = "[Content_Types].xml"
SHAPE_METADATA = {
    "sp": "nvSpPr", "pic": "nvPicPr", "grpSp": "nvGrpSpPr",
    "cxnSp": "nvCxnSpPr", "graphicFrame": "nvGraphicFramePr",
    "contentPart": "nvContentPartPr",
}
BACKGROUND_NAME = re.compile(r"^(?:background|bg|slide background|背景|幻灯片背景)(?:$|[\s_.#-]|\d)", re.I)


def q(namespace, tag):
    return f"{{{namespace}}}{tag}"


def p(tag):
    return q(PML_NS, tag)


def parse(data):
    return XML.fromstring(
        data, XML.XMLParser(resolve_entities=False, no_network=True, strip_cdata=False)
    )


def related_part(owner, target):
    url = urlsplit(target)
    if url.scheme or url.netloc or not url.path:
        raise ValueError(f"Unsupported internal package target: {target!r}")
    name = unquote(url.path)
    path = posixpath.normpath(
        name.lstrip("/") if name.startswith("/") else posixpath.join(
            posixpath.dirname(owner), name
        )
    )
    if path.startswith("../"):
        raise ValueError(f"Target escapes the package: {target!r}")
    return path


def list_slides(package):
    presentation = parse(package.read(PRESENTATION))
    if presentation.tag != p("presentation"):
        raise ValueError("Expected Transitional PresentationML")
    rels = parse(package.read(PRESENTATION_RELS))
    by_id = {rel.get("Id"): rel for rel in rels.findall(q(REL, "Relationship"))}
    size = presentation.find(p("sldSz"))
    dimensions = tuple(int(size.get(axis)) for axis in ("cx", "cy"))
    parts = []
    for entry in presentation.findall(f"{p('sldIdLst')}/{p('sldId')}"):
        relationship = by_id[entry.get(q(R, "id"))]
        if relationship.get("Type") != f"{R}/slide" or relationship.get("TargetMode") == "External":
            raise ValueError("Invalid slide relationship")
        parts.append(related_part(PRESENTATION, relationship.get("Target")))
    if len(parts) != len(set(parts)):
        raise ValueError("Duplicate slide parts in presentation order")
    return parts, dimensions


@dataclass
class Shape:
    shape_id: int
    name: str
    kind: str
    text: str
    parent: int | None
    box: tuple[int, int, int, int] | None
    placeholder: str | None
    font_size: int
    excluded: str | None


def frame(shape):
    for path in (
        f"{p('spPr')}/{q(A, 'xfrm')}",
        f"{p('grpSpPr')}/{q(A, 'xfrm')}",
        p("xfrm"),
    ):
        transform = shape.find(path)
        if transform is not None:
            offset, extent = transform.find(q(A, "off")), transform.find(q(A, "ext"))
            if offset is not None and extent is not None:
                return tuple(int(node.get(key)) for node, key in (
                    (offset, "x"), (offset, "y"), (extent, "cx"), (extent, "cy")
                ))
    return None


def full_bleed(box, dimensions):
    if box is None:
        return False
    width, height = dimensions
    x, y, w, h = box
    return (
        x <= width * .025 and y <= height * .025
        and x + w >= width * .975 and y + h >= height * .975
    )


def inspect_shapes(root, dimensions):
    """Read IDs from cNvPr; group children retain coordinates in their own group."""
    tree = root.find(f"{p('cSld')}/{p('spTree')}")
    if tree is None:
        raise ValueError("Slide is missing its shape tree")
    shapes = {}

    def visit(container, parent=None, inherited=None):
        for node in (child for child in container if isinstance(child.tag, str)):
            if node.tag == q(MC_NS, "AlternateContent"):
                fallback = node.find(q(MC_NS, "Fallback"))
                branch = fallback if fallback is not None else node.find(q(MC_NS, "Choice"))
                if branch is not None:
                    visit(branch, parent, inherited or "markup-compatibility branch")
                continue
            name = XML.QName(node).localname
            if node.tag != p(name) or name not in SHAPE_METADATA:
                continue
            metadata = node.find(p(SHAPE_METADATA[name]))
            properties = metadata.find(p("cNvPr")) if metadata is not None else None
            if properties is None:
                continue
            shape_id = int(properties.get("id"))
            if shape_id <= 0 or shape_id in shapes:
                raise ValueError(f"Invalid or duplicate shape ID: {shape_id}")
            label = properties.get("name", "")
            tx_body = node.find(p("txBody"))
            text = "".join(tx_body.itertext(q(A, "t"))).strip() if tx_body is not None else ""
            kind = {"grpSp": "group", "pic": "picture", "graphicFrame": "graphic",
                    "contentPart": "content-part"}.get(name, "text" if text else "shape")
            box = frame(node)
            ph = metadata.find(f"{p('nvPr')}/{p('ph')}")
            placeholder = ph.get("type", "obj") if ph is not None else None
            font_size = max((int(t.get("sz")) for t in tx_body.iter()
                             if t.tag in {q(A, "rPr"), q(A, "defRPr")}
                             and t.get("sz", "").isdigit()), default=0) if tx_body is not None else 0
            excluded = inherited
            if properties.get("hidden") in {"1", "true"}:
                excluded = excluded or "hidden"
            if kind in {"picture", "shape", "group"} and BACKGROUND_NAME.match(label):
                excluded = excluded or "background name"
            # The two required shape-tree property elements precede the first object.
            if not shapes and parent is None and kind in {"picture", "shape"} and full_bleed(box, dimensions):
                excluded = excluded or "bottom full-bleed object"
            if placeholder in {"sldNum", "ftr", "dt", "hdr"}:
                excluded = excluded or "page furniture"
            shapes[shape_id] = Shape(
                shape_id, label, kind, text, parent, box, placeholder, font_size, excluded
            )
            if kind == "group":
                visit(node, shape_id, excluded)

    visit(tree)
    return shapes


def carriers(root, name):
    tag = p(name)
    return [child for child in root if child.tag == tag or (
        child.tag == q(MC_NS, "AlternateContent")
        and any(branch.find(tag) is not None for branch in child
                if isinstance(branch.tag, str))
    )]


def can_replace(node, name):
    return node.tag == p(name) or all(
        piece.tag == p(name) for branch in node for piece in branch
        if isinstance(piece.tag, str)
    )


def action_for(existing, policy, name):
    if not existing:
        return "applied"
    if len(existing) > 1:
        raise ValueError(f"Ambiguous existing {name}: {len(existing)} carriers")
    if policy == "preserve":
        return "preserved"
    if policy == "error":
        raise ValueError(f"Slide already has {name}")
    if not can_replace(existing[0], name):
        raise ValueError(f"Cannot replace {name} in a shared AlternateContent carrier")
    return "replaced"


def serialization(root, data):
    declaration = re.match(rb"(?:\xef\xbb\xbf)?<\?xml[^?]*\?>", data)
    body = XML.tostring(root.getroottree(), encoding="UTF-8", xml_declaration=False)
    if declaration is None:
        return body
    # Preserve declaration and the original whitespace immediately after it.
    header = re.sub(rb'(?i)(encoding\s*=\s*["\x27])[^"\x27]+', rb'\g<1>UTF-8',
                    declaration.group())
    gap = re.match(rb"\s*", data[declaration.end():]).group()
    return header + gap + body


def update_slide(data, spec, defaults, dimensions):
    root = parse(data)
    if root.tag != p("sld"):
        raise ValueError("Invalid slide root")
    report = {}
    auto_advance = False
    original_transition = transition_carriers(root)
    original_timing = carriers(root, "timing")
    changed = False
    if "transition" in spec:
        request = spec["transition"]
        enter = EnterUpdate(
            policy=request.get("policy", "none" if request.get("effect") == "none" else "replace"),
            effect=request.get("effect", "fade"), duration=request.get("duration", .4),
            effect_options=request.get("effect_options"),
        )
        advance = AdvanceUpdate(**request.get("advance", {}))
        decision = action_for(original_transition, defaults["transition"], "transition")
        report["transition"] = decision
        if decision != "preserved":
            auto_advance = apply_slide_motion(root, enter=enter, advance=advance)
            if transition_carriers(root):
                # The upstream insertion handles direct timing nodes. It can place
                # a new transition after a p14 AlternativeContent timing wrapper.
                updated = transition_carriers(root)[0]
                if original_timing and root.index(updated) > root.index(original_timing[0]):
                    root.remove(updated)
                    root.insert(root.index(original_timing[0]), updated)
            report["effect"] = asdict(read_slide_transition(root))
            changed = True
    if "animations" in spec:
        rows = spec["animations"]
        if not isinstance(rows, list):
            raise ValueError("animations must be an ordered list")
        decision = action_for(original_timing, defaults["animation"], "timing")
        report["animation"] = decision
        if decision != "preserved":
            shapes = inspect_shapes(root, dimensions)
            for row in rows:
                for field in ("shape_id", "trigger_shape_id"):
                    if field not in row and field == "trigger_shape_id":
                        continue
                    shape = shapes.get(row.get(field))
                    if shape is None or shape.excluded:
                        raise ValueError(f"Invalid {field} {row.get(field)!r}: "
                                         f"{shape.excluded if shape else 'shape is absent'}")
            timing = create_sequence_timing_xml(rows)
            if original_timing:
                root.remove(original_timing[0])
            if timing:
                wrapper = parse(f'<root xmlns:p="{PML_NS}">{timing}</root>'.encode())
                ext = root.find(p("extLst"))
                root.insert(len(root) if ext is None else root.index(ext), wrapper[0])
            output = serialization(root, data)
            summary = validate_generated_animation_xml(output, rows)
            report["rows"] = [asdict(row) for row in summary.rows]
            changed = bool(timing or original_timing) or changed
    if not changed:
        return data, report, auto_advance
    output = serialization(root, data)
    if report.get("transition") not in {None, "preserved"}:
        errors = validate_slide_transition_xml(output)
        if errors:
            raise ValueError("; ".join(errors))
    return output, report, auto_advance


def read_plan(plan, page_count):
    entries = plan["slides"]
    if not isinstance(entries, dict):
        raise ValueError("slides must be an object keyed by one-based page number")
    for key, entry in entries.items():
        if not key.isdecimal() or key != str(int(key)) or not 1 <= int(key) <= page_count:
            raise ValueError(f"Slide outside the presentation: {key!r}")
        if not isinstance(entry, dict) or set(entry) - {"transition", "animations"}:
            raise ValueError(f"Invalid configuration for slide {key}")
        request = entry.get("transition", {})
        if set(request) - {"policy", "effect", "duration", "effect_options", "advance"}:
            raise ValueError(f"Unknown transition setting on slide {key}")
    policies = {"animation": "preserve", "transition": "preserve", **plan.get("existing", {})}
    if set(policies) != {"animation", "transition"} or (
        set(policies.values()) - {"preserve", "replace", "error"}
    ):
        raise ValueError("Existing animation/transition policy must be preserve, replace or error")
    return entries, policies


def inspect_deck(path):
    with ZipFile(path) as package:
        parts, dimensions = list_slides(package)
        slides = []
        for number, part in enumerate(parts, 1):
            root = parse(package.read(part))
            slides.append({
                "page": number, "part": part,
                "hidden": root.get("show") in {"0", "false"},
                "native_background": root.find(f"{p('cSld')}/{p('bg')}") is not None,
                "transition": asdict(read_slide_transition(root)),
                "has_timing": bool(carriers(root, "timing")),
                "shapes": [asdict(shape) for shape in inspect_shapes(root, dimensions).values()],
            })
        return {"slide_dimensions_emu": dimensions, "slides": slides}


def apply_deck(source, destination, plan):
    """Build and verify a copy before publishing it to a new output path."""
    destination = Path(destination)
    if destination.exists() or destination.resolve() == Path(source).resolve():
        raise FileExistsError(f"Choose a new output path: {destination}")
    changes, audit = {}, {}
    with ZipFile(source) as original:
        if any(count > 1 for count in Counter(original.namelist()).values()):
            raise ValueError("Duplicate ZIP part names")
        if any(name.lower().startswith("_xmlsignatures/") for name in original.namelist()):
            raise ValueError("Signed presentation: amending it would invalidate the signature")
        parts, dimensions = list_slides(original)
        entries, policies = read_plan(plan, len(parts))
        auto_advance = False
        for number, part in enumerate(parts, 1):
            spec = entries.get(str(number))
            if not spec:
                continue
            original_xml = original.read(part)
            try:
                updated_xml, report, uses_timings = update_slide(original_xml, spec, policies, dimensions)
            except (TypeError, ValueError) as exc:
                raise ValueError(f"Slide {number} ({part}): {exc}") from exc
            if updated_xml != original_xml:
                changes[part] = updated_xml
            audit[number] = report
            mode = spec.get("transition", {}).get("advance", {}).get("mode")
            auto_advance |= uses_timings and mode in {"after", "both", "narration"}
        if auto_advance:
            rel_root = parse(original.read(PRESENTATION_RELS))
            props_part = next((related_part(PRESENTATION, rel.get("Target")) for rel in rel_root
                               if rel.get("Type") == f"{R}/presProps"), None)
            settings = {key: original.read(key) for key in (PRESENTATION_RELS, CONTENT_TYPES)}
            if props_part is not None:
                settings[props_part] = original.read(props_part)
            set_package_use_timings(settings)
            changes.update({key: value for key, value in settings.items()
                            if key not in original.namelist() or original.read(key) != value})
        with tempfile.TemporaryDirectory(prefix=".motion-", dir=destination.parent) as temp:
            working = Path(temp) / destination.name
            if not changes:
                shutil.copyfile(source, working)
            else:
                with ZipFile(working, "w") as output:
                    output.comment = original.comment
                    for info in original.infolist():
                        payload = changes[info.filename] if info.filename in changes else original.read(info)
                        output.writestr(info, payload)
                    for name in changes.keys() - set(original.namelist()):
                        output.writestr(name, changes[name])
            with ZipFile(working) as candidate:
                failure = candidate.testzip()
                if failure is not None:
                    raise ValueError(f"ZIP CRC check failed: {failure}")
                if list_slides(candidate) != (parts, dimensions):
                    raise ValueError("Slide order or dimensions changed")
            if os.name == "nt":
                os.rename(working, destination)  # Windows refuses an existing destination.
            else:
                os.link(working, destination)
    return audit


def write_json(value, target=None):
    text = json.dumps(value, ensure_ascii=False, indent=2) + "\n"
    if target:
        with Path(target).open("x", encoding="utf-8") as handle:
            handle.write(text)
    else:
        print(text, end="")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    inspect = commands.add_parser("inspect", help="list slides and their actual shape IDs")
    inspect.add_argument("source", type=Path)
    inspect.add_argument("--output", type=Path)
    apply = commands.add_parser("apply", help="apply a JSON plan to a new PPTX")
    apply.add_argument("source", type=Path)
    apply.add_argument("destination", type=Path)
    apply.add_argument("--plan", type=Path, required=True)
    apply.add_argument("--audit", type=Path)
    presets = commands.add_parser("presets", help="list or describe upstream settings")
    presets.add_argument("kind", choices=("animation", "transition"))
    presets.add_argument("effect", nargs="?")
    args = parser.parse_args()
    try:
        if args.command == "inspect":
            write_json(inspect_deck(args.source), args.output)
        elif args.command == "apply":
            if args.audit and (args.audit.exists() or args.audit.resolve() == args.destination.resolve()):
                raise FileExistsError("Choose a new audit path")
            report = apply_deck(args.source, args.destination, json.loads(
                args.plan.read_text(encoding="utf-8-sig")
            ))
            if args.audit:
                write_json(report, args.audit)
            else:
                print(f"{args.destination} ({len(report)} configured slides)")
        elif args.kind == "animation":
            write_json(describe_animation_effect(args.effect) if args.effect else get_available_animations())
        else:
            write_json(describe_transition_effect(args.effect) if args.effect else NATIVE_TRANSITION_KEYS)
    except (OSError, ValueError, KeyError, XML.XMLSyntaxError) as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()
