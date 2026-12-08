"""Trusted PPTAgent adapter, invoked ONLY inside the mount/network/PID sandbox.

Optional native visual review uses a parent-owned transport; no model keys/network here.
Deck review and repair remain absent. The artifact is always an unreviewed draft.
"""
import asyncio
import json
import re
import resource
import shutil
import sys
import zipfile
from html.parser import HTMLParser
from pathlib import Path
from xml.etree import ElementTree as ET

resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
resource.setrlimit(resource.RLIMIT_NOFILE, (512, 512))
resource.setrlimit(resource.RLIMIT_CPU, (120, 120))


class StaticSlide(HTMLParser):
    """Reduce active HTML surface; namespaces remain the security boundary."""
    def handle_starttag(self, tag, attrs):
        if tag == "meta" and dict(attrs) == {"charset": "utf-8"}:
            return
        if tag in {"script", "iframe", "frame", "frameset", "object", "embed", "link", "base", "meta", "form", "input", "button", "video", "audio", "source"}:
            raise ValueError("Active or external HTML is unsupported")
        for name, value in attrs:
            if name.startswith("on") or name in {"src", "srcset", "href", "xlink:href", "action", "formaction", "srcdoc"}:
                raise ValueError("Resource references and event handlers are unsupported")


def check_slide(source):
    # CSS obfuscation is not a security boundary: the renderer has no network/host data.
    if re.search(r"@import|url\s*\(|expression\s*\(", source, re.I):
        raise ValueError("External CSS resources are unsupported")
    parser = StaticSlide(convert_charrefs=True)
    parser.feed(source)
    parser.close()


def check_pptx(path):
    if not path.stat().st_size:
        raise ValueError("Empty presentation")
    with zipfile.ZipFile(path) as archive:
        items = archive.infolist()
        if len(items) > 2048 or sum(item.file_size for item in items if not item.filename.startswith("ppt/media/")) > 64 * 1024 * 1024:
            raise ValueError("Oversized package")
        names = [item.filename for item in items]
        if len(names) != len(set(names)):
            raise ValueError("Duplicate package entries")
        if not {"[Content_Types].xml", "ppt/presentation.xml"}.issubset(names):
            raise ValueError("Invalid PPTX package")
        for item in items:
            name = item.filename
            if name.startswith("/") or ".." in name.split("/") or "\\" in name or item.flag_bits & 1:
                raise ValueError("Invalid package entry")
            if "vbaproject" in name.lower() or "/embeddings/" in name.lower():
                raise ValueError("Active package content is unsupported")
            if name.endswith(".rels"):
                root = ET.fromstring(archive.read(item))
                if any(node.attrib.get("TargetMode", "").lower() == "external" for node in root.iter()):
                    raise ValueError("External package relationships are unsupported")
        if archive.testzip():
            raise ValueError("Corrupt PPTX")


async def main():
    sys.path.insert(0, sys.argv[1])
    from pptagent_runtime import core
    workspace = Path("/work")
    shutil.copytree("/input/slides", workspace / "slides")
    shutil.copyfile("/input/task.json", workspace / "task.json")
    (workspace / "assets").mkdir()
    for slide in core.slide_files(workspace):
        check_slide(slide.read_text(encoding="utf-8"))
    config = {"mode": "multimodal", "delivery": {"mode": "best-effort"}}
    await core.render_slides(workspace)
    if json.loads(Path("/input/task.json").read_text(encoding="utf-8")).get("visual_review"):
        # Python -I omits the script directory; only add our administrator-owned bridge tree.
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from visual_bridge import review_slides
        from pptagent_runtime import visual
        review_slides(core, visual, workspace)
    await core.build(workspace, config)
    report = core.finalize(workspace, config)
    if not report["delivery_ready"] or report["complete"]:
        raise ValueError("Unexpected draft status")
    artifact = workspace / "answer.pptx"
    check_pptx(artifact)
    # Only this pre-created file is writable on the host. All intermediate files use bounded tmpfs.
    shutil.copyfile(artifact, "/output/answer.pptx")
    print(json.dumps({"quality": "unreviewed-draft", "slides": report["slides"]}))


if __name__ == "__main__":
    asyncio.run(main())
