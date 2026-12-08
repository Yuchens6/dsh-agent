"""Merge R28 single-slide decks in manifest order without rasterizing them."""

import posixpath as posix
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.parse import unquote
from zipfile import ZIP_DEFLATED, ZipFile

from lxml import etree


P = "http://schemas.openxmlformats.org/presentationml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
RELS = "http://schemas.openxmlformats.org/package/2006/relationships"
CT = "http://schemas.openxmlformats.org/package/2006/content-types"
PRESENTATION = "ppt/presentation.xml"
TYPES = "[Content_Types].xml"
SHARED = ("ppt/slideLayouts/", "ppt/slideMasters/", "ppt/notesMasters/", "ppt/theme/")
LOCAL = ("ppt/slides/", "ppt/notesSlides/", "ppt/media/", "ppt/charts/", "ppt/embeddings/",
         "ppt/diagrams/", "ppt/drawings/", "ppt/tags/", "ppt/comments/")


def q(ns, tag):
    return f"{{{ns}}}{tag}"


def xml(data):
    return etree.fromstring(data, parser=etree.XMLParser(resolve_entities=False, no_network=True))


def serialize(root):
    return etree.tostring(root, encoding="UTF-8", xml_declaration=True, standalone=True)


def relationships_path(part):
    folder, name = posix.split(part)
    return posix.join(folder, "_rels", name + ".rels")


def resolve_target(part, target):
    target = unquote(target)
    path = posix.normpath(target.lstrip("/") if target.startswith("/") else
                         posix.join(posix.dirname(part), target))
    if path.startswith("../") or path == ".." or "\\" in path:
        raise ValueError(f"无效的 PPTX 关系路径 {target}")
    return path


def package(path):
    with ZipFile(path) as deck:
        names = [entry.filename for entry in deck.infolist() if not entry.is_dir()]
        if len(set(names)) != len(names) or any(
                name.startswith("/") or posix.normpath(name) != name or "\\" in name for name in names):
            raise ValueError(f"PPTX 包路径无效 {path}")
        return {name: deck.read(name) for name in names}


def slides(parts):
    presentation = xml(parts[PRESENTATION])
    ids = presentation.find(q(P, "sldIdLst"))
    relationships = xml(parts[relationships_path(PRESENTATION)])
    targets = {rel.get("Id"): resolve_target(PRESENTATION, rel.get("Target")) for rel in relationships
               if rel.get("Type") == R + "/slide"}
    if ids is None or any(node.get(q(R, "id")) not in targets for node in ids):
        raise ValueError("PPTX 缺少有效页序")
    paths = [targets[node.get(q(R, "id"))] for node in ids]
    return presentation, ids, relationships, paths


def inspect_slide(data):
    tree = xml(data).find(f".//{q(P, 'spTree')}")
    if tree is None:
        raise ValueError("PPTX 页面缺少对象树")
    counts = {tag: len(tree.findall(q(P, tag))) for tag in
              ("sp", "pic", "cxnSp", "graphicFrame", "grpSp")}
    counts["text"] = sum(
        any(node.text and node.text.strip() for node in body.findall(".//{*}t"))
        for body in tree.iter(q(P, "txBody"))
    )
    if not any(counts.values()):
        raise ValueError("PPTX 页面没有可独立编辑的对象")
    return counts


def verify_graph(parts, slide_paths):
    visited = set()
    pending = [(PRESENTATION, path) for path in slide_paths]
    while pending:
        parent, part = pending.pop()
        if part in visited:
            continue
        if part not in parts:
            raise ValueError(f"PPTX 关系目标缺失 {parent} → {part}")
        visited.add(part)
        rel_path = relationships_path(part)
        if rel_path in parts:
            pending.extend((part, resolve_target(part, rel.get("Target"))) for rel in xml(parts[rel_path])
                           if rel.get("TargetMode") != "External")


def single_slide(path):
    parts = package(path)
    presentation, _, _, paths = slides(parts)
    if len(paths) != 1:
        raise ValueError(f"需要 R28 单页 PPTX {path}")
    verify_graph(parts, paths)
    size = presentation.find(q(P, "sldSz"))
    if size is None:
        raise ValueError(f"缺少 PPTX 画布尺寸 {path}")
    return parts, paths[0], dict(size.attrib), inspect_slide(parts[paths[0]])


def register_type(source_types, types, source, target):
    override = next((node for node in source_types if node.get("PartName") == "/" + source), None)
    if override is not None:
        etree.SubElement(types, q(CT, "Override"), PartName="/" + target,
                         ContentType=override.get("ContentType"))
        return
    suffix = posix.splitext(source)[1].lstrip(".")
    default = next((node for node in source_types if node.get("Extension") == suffix), None)
    if default is None:
        raise ValueError(f"PPTX 缺少内容类型 {source}")
    current = next((node for node in types if node.get("Extension") == suffix), None)
    if current is None:
        etree.SubElement(types, q(CT, "Default"), **dict(default.attrib))
    elif current.get("ContentType") != default.get("ContentType"):
        etree.SubElement(types, q(CT, "Override"), PartName="/" + target,
                         ContentType=default.get("ContentType"))


def append_slide(output, incoming, slide, number, types):
    target_slide = f"ppt/slides/slide{number}.xml"
    source_types = xml(incoming[TYPES])
    copied = {slide: target_slide}
    visited = set()

    def copy_part(part):
        if part.startswith(SHARED):
            # R28 uses one common layout and master set. Check both XML and its relationships.
            rel_path = relationships_path(part)
            if any(incoming.get(name) != output.get(name) for name in (part, rel_path)):
                raise ValueError(f"单页使用了不同的 R28 母版或主题 {part}")
            return part
        if not part.startswith(LOCAL):
            raise ValueError(f"当前 R28 合并器不支持此关系目标 {part}")
        if part not in copied:
            folder, name = posix.split(part)
            copied[part] = posix.join(folder, f"page{number}-{name}")
        target = copied[part]
        if part in visited:
            return target
        visited.add(part)
        if target in output:
            raise ValueError(f"PPTX 合并目标重名 {target}")
        output[target] = incoming[part]
        register_type(source_types, types, part, target)
        source_rels = relationships_path(part)
        if source_rels in incoming:
            refs = xml(incoming[source_rels])
            for relation in refs:
                if relation.get("TargetMode") == "External":
                    continue
                resolved = resolve_target(part, relation.get("Target"))
                relation.set("Target", posix.relpath(copy_part(resolved), posix.dirname(target)))
            output[relationships_path(target)] = serialize(refs)
        return target

    return copy_part(slide)


def merge(page_files, destination):
    if not page_files:
        raise ValueError("未收到待合并的单页 PPTX")
    if any(path.resolve() == destination.resolve() for path in page_files):
        raise ValueError("成品路径不能覆盖单页")
    output, first, size, counts = single_slide(page_files[0])
    presentation, ids, relationships, _ = slides(output)
    types = xml(output[TYPES])
    rel_ids = {rel.get("Id") for rel in relationships}
    next_slide_id = max(int(node.get("id")) for node in ids)
    expected = [first]
    statistics = [counts]
    for number, path in enumerate(page_files[1:], 2):
        incoming, source, incoming_size, counts = single_slide(path)
        if incoming_size != size:
            raise ValueError(f"第 {number} 页的画布尺寸与封面不同")
        if {k for k in output if k.startswith(SHARED)} != {k for k in incoming if k.startswith(SHARED)} or any(
                output[k] != incoming[k] for k in incoming if k.startswith(SHARED)):
            raise ValueError(f"第 {number} 页使用了不同的 R28 母版或主题")
        slide = append_slide(output, incoming, source, number, types)
        rel_id = f"rIdWorkflow{number}"
        if rel_id in rel_ids:
            raise ValueError(f"PPTX 演示文稿关系重名 {rel_id}")
        etree.SubElement(relationships, q(RELS, "Relationship"), Id=rel_id,
                         Type=R + "/slide", Target=posix.relpath(slide, "ppt"))
        item = etree.SubElement(ids, q(P, "sldId"), id=str(next_slide_id + number - 1))
        item.set(q(R, "id"), rel_id)
        expected.append(slide)
        statistics.append(counts)
    output[PRESENTATION] = serialize(presentation)
    output[relationships_path(PRESENTATION)] = serialize(relationships)
    output[TYPES] = serialize(types)
    if "docProps/app.xml" in output:
        app = xml(output["docProps/app.xml"])
        for field in ("Slides", "Notes"):
            item = app.find("{*}" + field)
            if item is not None:
                item.text = str(len(expected) if field == "Slides" else sum(
                    name.startswith("ppt/notesSlides/") and "/_rels/" not in name
                    for name in output))
        output["docProps/app.xml"] = serialize(app)
    destination.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=destination.parent, suffix=".pptx", delete=False) as stream:
        temporary = Path(stream.name)
    try:
        with ZipFile(temporary, "w", compression=ZIP_DEFLATED) as deck:
            for name, data in output.items():
                deck.writestr(name, data)
        saved = package(temporary)
        actual = slides(saved)[-1]
        if actual != expected or any(saved[name] != output[name] for name in actual):
            raise ValueError("合并后的页序或单页对象数据不一致")
        verify_graph(saved, actual)
        temporary.replace(destination)
    finally:
        temporary.unlink(missing_ok=True)
    return statistics
