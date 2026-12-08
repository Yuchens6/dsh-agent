"""Extract source material without summarizing or rewriting it."""

from collections import defaultdict
from datetime import date, time, timedelta
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re
import sys
from tempfile import TemporaryDirectory


PARSER_VERSIONS = {"docx": 2}
DEPENDENCIES = {
    "docx": ("docx",),
    "pdf": ("pdfplumber", "pypdf"),
    "pptx": ("pptx",),
    "xlsx": ("openpyxl",),
}
TEXT_KINDS = {"text", "txt", "markdown"}


def image_metadata(blob, suffix):
    from PIL import Image

    try:
        with Image.open(BytesIO(blob)) as image:
            result = {"media_type": Image.MIME.get(image.format), "width": image.width, "height": image.height}
            image.verify()
        return result
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
        if suffix == ".svg":
            from lxml import etree

            try:
                root = etree.fromstring(blob, parser=etree.XMLParser(resolve_entities=False, no_network=True))
                if root.tag == "{http://www.w3.org/2000/svg}svg":
                    return {"media_type": "image/svg+xml", "width": None, "height": None}
            except etree.XMLSyntaxError:
                pass
        return None


class Extraction:
    def __init__(self, directory):
        self.directory = directory
        self.blocks = []
        self.images = []
        self.warnings = []

    def block(self, kind, location, text=None, **fields):
        self.blocks.append({"kind": kind, "location": location, "text": text, **fields})

    def warning(self, message, **location):
        self.warnings.append({"message": message, "location": location})

    def image(self, blob, name, location):
        suffix = Path(name).suffix.lower()
        metadata = image_metadata(blob, suffix)
        if metadata is None:
            self.warning(f"内嵌图片无法识别或验证：{name}", **location)
            return
        if not re.fullmatch(r"\.[a-z0-9]{1,8}", suffix):
            suffix = ".bin"
        digest = sha256(blob).hexdigest()
        filename = f"image-{digest}{suffix}"
        path = self.directory / filename
        if not path.is_file() or sha256(path.read_bytes()).hexdigest() != digest:
            path.write_bytes(blob)
        self.images.append({"name": name, "file": filename, "sha256": digest, "location": location,
                            **metadata})


def decode_text(data):
    if data.startswith((b"\xff\xfe\x00\x00", b"\x00\x00\xfe\xff")):
        return data.decode("utf-32"), "utf-32"
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        return data.decode("utf-16"), "utf-16"
    try:
        return data.decode("utf-8-sig"), "utf-8"
    except UnicodeDecodeError:
        return data.decode("gb18030"), "gb18030"


def markdown_cells(line):
    cells = re.split(r"(?<!\\)\|", line.strip())
    if cells and not cells[0]:
        cells.pop(0)
    if cells and not cells[-1]:
        cells.pop()
    return [cell.strip() for cell in cells]


def text_extract(path, out, kind):
    text, encoding = decode_text(path.read_bytes())
    lines = text.splitlines()
    if "\x00" in text:
        raise ValueError("文件包含无法作为纯文本处理的空字符")
    if not text.strip():
        out.warning("文字资料为空")
    if kind != "markdown":
        out.block("text", {"line_start": 1, "line_end": max(len(lines), 1)}, text, encoding=encoding)
        return

    section = []
    start = 0
    fence = None
    index = 0
    while index < len(lines):
        line = lines[index]
        fence_line = re.match(r"^ {0,3}(\x60{3,}|~{3,})(.*)$", line)
        if fence_line:
            mark, tail = fence_line.groups()
            if fence is None:
                fence = mark
            elif mark[0] == fence[0] and len(mark) >= len(fence) and not tail.strip():
                fence = None
            index += 1
            continue
        if fence is not None:
            index += 1
            continue
        atx = re.match(r"^ {0,3}(#{1,6})(?:[ \t]+(.*)|\s*)$", line)
        underline = (re.fullmatch(r" {0,3}(=+|-+)[ \t]*", lines[index+1])
                     if index + 1 < len(lines) and line.strip() and not line.startswith(("    ", "\t"))
                     else None)
        if atx or underline:
            if start < index:
                out.block("text", {"line_start": start+1, "line_end": index, "section": section},
                          "\n".join(lines[start:index]))
            if atx:
                level = len(atx[1])
                title = re.sub(r"(?:^|[ \t]+)#+[ \t]*$", "", atx[2] or "").strip()
                stop = index + 1
            else:
                level, title, stop = (1 if underline[1][0] == "=" else 2), line.strip(), index + 2
            section = [part for part in section if part["level"] < level] + [{"level": level, "title": title}]
            out.block("heading", {"line_start": index+1, "line_end": stop, "section": section},
                      "\n".join(lines[index:stop]), title=title, level=level)
            start = index = stop
            continue
        if index + 1 < len(lines) and "|" in line and "|" in lines[index+1]:
            header = markdown_cells(line)
            delimiter = markdown_cells(lines[index+1])
            if len(header) == len(delimiter) and all(re.fullmatch(r":?-+:?", cell) for cell in delimiter):
                if start < index:
                    out.block("text", {"line_start": start+1, "line_end": index, "section": section},
                              "\n".join(lines[start:index]))
                stop = index + 2
                rows = [header]
                while stop < len(lines) and "|" in lines[stop] and lines[stop].strip():
                    rows.append(markdown_cells(lines[stop]))
                    stop += 1
                out.block("table", {"line_start": index+1, "line_end": stop, "section": section},
                          "\n".join(lines[index:stop]), rows=rows, header_rows=1)
                start = index = stop
                continue
        index += 1
    if start < len(lines):
        out.block("text", {"line_start": start+1, "line_end": len(lines), "section": section},
                  "\n".join(lines[start:]), encoding=encoding)


def table_text(rows):
    return "\n".join("\t".join("" if cell is None else str(cell) for cell in row) for row in rows)


def word_heading(paragraph):
    from docx.oxml.ns import qn

    def outline(element):
        node = element.find("./" + qn("w:pPr") + "/" + qn("w:outlineLvl"))
        value = node.get(qn("w:val"), "") if node is not None else ""
        return int(value) + 1 if value in "0 1 2 3 4 5 6 7 8 9".split() else None

    direct = outline(paragraph._p)
    if direct is not None:
        return direct if direct < 10 else None
    style = paragraph.style
    seen = set()
    while style is not None and style.style_id not in seen:
        seen.add(style.style_id)
        level = outline(style._element)
        if level is not None:
            return level if level < 10 else None
        builtin = re.fullmatch(r"Heading\s*([1-9])", style.style_id, re.IGNORECASE)
        if builtin:
            return int(builtin[1])
        style = style.base_style
    return None


def word_blocks(items, container_part, out, origin, block_key):
    from docx.oxml.ns import qn
    from docx.text.paragraph import Paragraph

    section = []
    for number, item in enumerate(items, 1):
        location = {**origin, block_key: number}
        if isinstance(item, Paragraph):
            text = item.text
            level = word_heading(item)
            style = item.style
            fields = {"style_id": style.style_id} if style is not None else {}
            simple = [{"instruction": node.get(qn("w:instr")),
                       "cached_text": "".join(t.text or "" for t in node.iter(qn("w:t")))}
                      for node in item._p.xpath(".//w:fldSimple")]
            complex_fields = [node.text for node in item._p.xpath(".//w:instrText") if node.text]
            if simple or complex_fields:
                fields["fields"] = simple + [{"instruction": code} for code in complex_fields]
            if level is not None and text.strip():
                section = [part for part in section if part["level"] < level] + [{"level": level, "title": text}]
                out.block("heading", {**location, "section": section}, text, title=text, level=level, **fields)
            elif text.strip() or "fields" in fields:
                kind = {"Title": "title", "Subtitle": "subtitle"}.get(fields.get("style_id"), "text")
                out.block(kind, {**location, "section": section}, text, **fields)
        else:
            rows = [[cell.text for cell in row.cells] for row in item.rows]
            out.block("table", {**location, "section": section}, table_text(rows), rows=rows)
            if item._element.xpath(".//w:tbl"):
                out.warning("存在嵌套 Word 表格，当前仅提取外层表格", **location)
        for position, node in enumerate(item._element.xpath(".//a:blip | .//*[local-name()='imagedata']"), 1):
            image_location = {**location, "section": section, "image": position}
            link = node.get(qn("r:embed")) or node.get(qn("r:id"))
            relationship = container_part.rels.get(link)
            if relationship and not relationship.is_external and relationship.reltype.endswith("/image"):
                part = relationship.target_part
                out.image(part.blob, Path(str(part.partname)).name, image_location)
            else:
                out.warning("Word 图片仅有外部链接或缺少内嵌关系", **image_location)


def docx_extract(path, out):
    from docx import Document
    from zipfile import ZipFile

    doc = Document(path)
    word_blocks(doc.iter_inner_content(), doc.part, out, {}, "body_block")
    seen = set()
    for section_number, section in enumerate(doc.sections, 1):
        for role in ("header", "footer"):
            for variant, prefix in (("default", ""), ("first_page", "first_page_"), ("even_page", "even_page_")):
                story = getattr(section, prefix + role)
                if story.is_linked_to_previous:
                    continue
                part = story.part
                part_path = str(part.partname).lstrip("/")
                if part_path in seen:
                    continue
                seen.add(part_path)
                location = {"part": role, "part_path": part_path, "section_number": section_number,
                            "variant": variant}
                word_blocks(story.iter_inner_content(), part, out, location, "part_block")
    with ZipFile(path) as package:
        for name in ("word/comments.xml", "word/footnotes.xml", "word/endnotes.xml"):
            if name in package.namelist():
                out.warning("Word 批注、脚注或尾注当前未提取", part_path=name)


def pdf_extract(path, out):
    import pdfplumber
    from pypdf import PdfReader
    from pypdf.errors import PdfReadError

    with pdfplumber.open(path) as pdf, path.open("rb") as stream:
        reader = PdfReader(stream)
        bookmarks = defaultdict(list)

        def collect(items, level=1):
            for item in items:
                if isinstance(item, list):
                    collect(item, level + 1)
                else:
                    page = reader.get_destination_page_number(item)
                    if page is not None and page >= 0:
                        bookmarks[page + 1].append({"level": level, "title": item.title})

        try:
            collect(reader.outline)
        except (PdfReadError, ValueError, TypeError, KeyError, AttributeError, IndexError, RecursionError) as error:
            out.warning(f"PDF 书签无法完整读取：{type(error).__name__}")
        for number, page in enumerate(pdf.pages, 1):
            location = {"page": number}
            text = page.extract_text() or ""
            if text.strip():
                out.block("text", location, text, bookmarks=bookmarks.get(number, []))
            else:
                if bookmarks.get(number):
                    out.block("navigation", location, bookmarks=bookmarks[number])
                out.warning("PDF 页无可提取文字，可能是扫描页或轮廓文字", **location)
            for table, rows in enumerate(page.extract_tables(), 1):
                out.block("table", {**location, "table": table}, rows=rows, detection="layout_heuristic")
            try:
                images = reader.pages[number - 1].images
                for position, key in enumerate(images.keys(), 1):
                    image_location = {**location, "image": position}
                    try:
                        image = images[key]
                        out.image(image.data, image.name or "image", image_location)
                    except (PdfReadError, OSError, ValueError, TypeError, KeyError, NotImplementedError) as error:
                        out.warning(f"PDF 内嵌图片无法提取：{type(error).__name__}", **image_location)
            except (PdfReadError, OSError, ValueError, TypeError, KeyError, IndexError, NotImplementedError) as error:
                out.warning(f"PDF 图片清单无法读取：{type(error).__name__}", **location)
            page.close()


def pptx_extract(path, out):
    from pptx import Presentation

    analyzer = Path(__file__).resolve().parent.parent / "skills" / "ppt-layout-analyzer" / "scripts"
    sys.path.insert(0, str(analyzer))
    try:
        from extract import PLACEHOLDER_TITLE, pptx_shapes
    finally:
        sys.path.remove(str(analyzer))
    deck = Presentation(path)
    # The analyzer writes nested asset paths. Keep its temporary root short on Windows.
    runs = Path(__file__).resolve().parent / "runs"
    with TemporaryDirectory(prefix="pptx-read-", dir=runs) as temp:
        extract_slides(deck, out, Path(temp), pptx_shapes, PLACEHOLDER_TITLE)


def extract_slides(deck, out, temporary, pptx_shapes, title_placeholders):
    for number, slide in enumerate(deck.slides, 1):
        warnings = []
        with_elements = pptx_shapes(slide.shapes, (deck.slide_width, deck.slide_height),
                                    temporary, "source", warnings, "slide")
        for entry in with_elements:
            location = {"page": number, "shape": entry["id"], "shape_path": entry["z_path"]}
            kind = entry["kind"]
            if kind == "text":
                if entry.get("placeholder") in title_placeholders:
                    out.block("heading", location, entry["text"], title=entry["text"], level=1)
                else:
                    out.block("text", location, entry["text"],
                              paragraph_levels=[p["indent_level"] for p in entry["paragraphs"]])
            elif kind == "table":
                out.block("table", location, table_text(entry["rows"]), rows=entry["rows"])
            elif kind == "image" and entry.get("image_asset"):
                original = temporary / entry["image_asset"]
                out.image(original.read_bytes(), original.name, location)
            elif kind == "chart":
                if entry.get("text"):
                    out.block("text", location, entry["text"], chart_series_names=entry["series"])
                out.warning("PPTX 图表数据当前未提取", **location)
            elif kind in {"diagram", "igx_graphic", "embedded_ole_object", "media", "unknown"}:
                out.warning(f"PPTX 对象的内部资料当前未提取：{kind}", **location)
        for warning in warnings:
            out.warning(warning, page=number)
        if slide.has_notes_slide:
            notes = slide.notes_slide.notes_text_frame
            if notes is not None and notes.text.strip():
                out.block("notes", {"page": number, "part": "speaker_notes"}, notes.text)


def excel_value(value):
    if isinstance(value, (date, time)):
        return value.isoformat()
    if isinstance(value, timedelta):
        return str(value)
    return value


def xlsx_extract(path, out):
    from openpyxl import load_workbook
    from warnings import catch_warnings, simplefilter

    with catch_warnings(record=True) as warnings:
        simplefilter("always", UserWarning)
        workbook = load_workbook(path, data_only=False, keep_links=False)
    for warning in warnings:
        out.warning(str(warning.message))
    cached_book = None
    try:
        for sheet in workbook.worksheets:
            rows = defaultdict(list)
            for cell in sorted(sheet._cells.values(), key=lambda item: (item.row, item.column)):
                value = cell.value
                if value is None:
                    continue
                value = excel_value(value)
                if not isinstance(value, (str, int, float, bool)):
                    formula = getattr(value, "text", None)
                    out.warning("Excel 特殊公式仅读取可取得的公式文字",
                                sheet=sheet.title, cell=cell.coordinate)
                    if formula is None:
                        continue
                    value = formula
                item = {"cell": cell.coordinate, "column": cell.column, "value": value,
                        "type": cell.data_type, "number_format": cell.number_format}
                if cell.data_type == "f":
                    if cached_book is None:
                        cached_book = load_workbook(path, data_only=True, keep_links=False)
                    item["cached_value"] = excel_value(cached_book[sheet.title][cell.coordinate].value)
                rows[cell.row].append(item)
            location = {"sheet": sheet.title}
            if rows:
                table = [{"row": number, "cells": cells} for number, cells in rows.items()]
                text = "\n".join("\t".join(f'{cell["cell"]}={cell["value"]}' for cell in cells)
                                 for cells in rows.values())
                out.block("table", {**location, "row_start": min(rows), "row_end": max(rows)}, text,
                          cell_rows=table, merged_ranges=sorted(map(str, sheet.merged_cells.ranges)))
            for number, image in enumerate(sheet._images, 1):
                marker = getattr(image.anchor, "_from", None)
                image_location = {**location, "image": number}
                if marker is not None:
                    image_location.update(row=marker.row + 1, column=marker.col + 1)
                try:
                    out.image(image._data(), f"image-{number}.{image.format}", image_location)
                except (OSError, ValueError, AttributeError) as error:
                    out.warning(f"Excel 内嵌图片无法读取：{type(error).__name__}", **image_location)
            if sheet._charts:
                out.warning("Excel 图表对象当前未提取，工作表中的原始单元格照常保留", **location)
    finally:
        if cached_book is not None:
            cached_book.close()
        workbook.close()


def extract(kind, path, directory):
    out = Extraction(directory)
    try:
        if kind in TEXT_KINDS:
            text_extract(path, out, kind)
        else:
            readers = {"docx": docx_extract, "pdf": pdf_extract, "pptx": pptx_extract, "xlsx": xlsx_extract}
            readers[kind](path, out)
    except ImportError as error:
        out.warning(f"解析依赖未就绪：{error}")
        return {"status": "parser_unavailable", "blocks": out.blocks, "images": out.images,
                "warnings": out.warnings}
    except Exception as error:
        out.warning(f"资料读取未完整完成：{type(error).__name__}：{error}")
    available = any((block.get("text") or "").strip() or block["kind"] in {"table", "navigation"}
                    for block in out.blocks) or bool(out.images)
    return {"status": ("partial" if out.warnings else "parsed") if available else "unreadable",
            "blocks": out.blocks, "images": out.images, "warnings": out.warnings}


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    kind, source, directory = sys.argv[1:]
    print(json.dumps(extract(kind, Path(source), Path(directory)), ensure_ascii=False, allow_nan=False))
