from contextlib import contextmanager
from importlib.util import find_spec
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory

from layout_io import read_json, run, runtime_root


class Renderers:
    def __init__(self, pixels=2400, backend='auto', soffice=None):
        self.pixels = pixels
        self.backend = backend
        self.poppler = shutil.which('pdftoppm')
        self.soffice = soffice or os.environ.get('PPT_LAYOUT_SOFFICE') or self.find_soffice()
        self.shell = (shutil.which('pwsh') or shutil.which('powershell.exe')) if os.name == 'nt' else None
        self.office_script = Path(__file__).with_name('powerpoint.ps1')
        self.node, self.artifact_entry = self.find_artifact()
        self.com_checked = False
        self.com_error = None

    @staticmethod
    def find_soffice():
        for name in ('soffice.com', 'soffice', 'libreoffice'):
            match = shutil.which(name)
            if match:
                return match
        for name in ('ProgramFiles', 'ProgramFiles(x86)'):
            folder = os.environ.get(name)
            if folder:
                for exe in ('soffice.com', 'soffice.exe'):
                    candidate = Path(folder) / 'LibreOffice' / 'program' / exe
                    if candidate.is_file():
                        return str(candidate)
        mac = Path('/Applications/LibreOffice.app/Contents/MacOS/soffice')
        return str(mac) if mac.is_file() else None

    @staticmethod
    def find_artifact():
        root = runtime_root()
        modules = os.environ.get('CODEX_PRIMARY_RUNTIME_NODE_MODULES')
        if root and not modules:
            modules = root / 'node' / 'node_modules'
        node = os.environ.get('CODEX_PRIMARY_RUNTIME_NODE') or shutil.which('node')
        if modules:
            package = Path(modules) / '@oai' / 'artifact-tool' / 'package.json'
            if package.is_file():
                metadata = read_json(package)
                entry = metadata.get('exports', {}).get('.', metadata.get('main'))
                if isinstance(entry, dict):
                    entry = entry.get('import') or entry.get('default')
                if isinstance(entry, str) and (package.parent / entry).is_file():
                    return node, package.parent / entry
        return node, None

    def office(self, *args, timeout=180):
        return run([self.shell, '-ExecutionPolicy', 'Bypass', '-NoProfile', '-NonInteractive', '-File', self.office_script, *args],
                   timeout=timeout)

    def probe_com(self):
        if not self.com_checked:
            self.com_checked = True
            try:
                if not self.shell:
                    raise RuntimeError('当前平台无 Windows PowerShell COM。')
                self.office('-Probe', timeout=12)
            except (OSError, RuntimeError, subprocess.TimeoutExpired) as error:
                self.com_error = str(error)
        return self.com_error is None

    def doctor(self):
        libreoffice = None
        if self.soffice:
            try:
                libreoffice = run([self.soffice, '--version'], timeout=12).strip() or self.soffice
            except (OSError, RuntimeError, subprocess.TimeoutExpired) as error:
                libreoffice = str(error)
        self.probe_com()
        return {
            'python_packages': {name: find_spec(name) is not None for name in ('PIL', 'pdfplumber', 'pptx')},
            'pdf': {'poppler': self.poppler, 'pdfplumber': find_spec('pdfplumber') is not None},
            'pptx': {'powerpoint_com': self.com_error or 'available', 'libreoffice': libreoffice,
                     'artifact_tool_entry': str(self.artifact_entry) if self.artifact_entry and self.node else None},
            'ppt': {'native_candidates': bool(self.soffice or not self.com_error)},
        }

    def render_pdf_page(self, source, page, output):
        if not self.poppler:
            raise RuntimeError('缺少 pdftoppm。请安装 Poppler，或使用包含 Poppler 的工作环境。')
        prefix = output.with_suffix('')
        run([self.poppler, '-f', str(page), '-l', str(page), '-cropbox', '-png', '-singlefile',
             '-scale-to', str(self.pixels), source, prefix], timeout=90)
        if not output.is_file():
            raise RuntimeError(f'Poppler 未输出第 {page} 页。')
        return output

    @contextmanager
    def presentation(self, source, work, *, count=None, longest_emu=None):
        choices = ('powerpoint', 'libreoffice', 'artifact') if self.backend == 'auto' else (self.backend,)
        failures = []
        for name in choices:
            try:
                with TemporaryDirectory(prefix=f'{name}-', dir=work) as folder:
                    path = Path(folder)
                    result = self.render_presentation(name, source, path, count, longest_emu)
                    result['fallback_from'] = failures
                    break
            except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired) as error:
                failures.append(f'{name} · {error}')
        else:
            raise RuntimeError('没有可用的演示文稿渲染结果。' + ' | '.join(failures))
        yield result

    def render_presentation(self, name, source, path, count, longest_emu):
        ooxml = source if source.suffix.casefold() == '.pptx' else path / 'normalized.pptx'
        if name == 'powerpoint':
            if not self.probe_com():
                raise RuntimeError(self.com_error)
            self.office('-Source', str(source), '-Destination', str(path), '-Pixels', str(self.pixels))
        elif name == 'libreoffice':
            return self.render_libreoffice(source, path, ooxml, count)
        elif name == 'artifact':
            if source.suffix.casefold() != '.pptx' or not self.artifact_entry or not self.node:
                raise RuntimeError('此路径需要 PPTX、Node.js 和 @oai/artifact-tool，旧版 PPT 需 Office 或 LibreOffice。')
            scale = max(1.0, min(12.0, self.pixels / (longest_emu / 9525)))
            run([self.node, Path(__file__).with_name('render_pptx.mjs'), self.artifact_entry,
                 source, path, str(scale)], timeout=300)
        manifest = read_json(path / 'render.json')
        if not ooxml.is_file() or (count is not None and count != manifest['count']):
            raise ValueError('渲染页数与原始结构不一致，无法安全配对。')
        images = list(path.glob('page-*.png'))
        if not images:
            raise RuntimeError(f'没有页面图片。{manifest["errors"]!r}')
        errors = {row['page']: row['message'] for row in manifest['errors']}
        # Copy before the per-backend temporary directory is removed.
        stable = path.parent / 'rendered'
        stable.mkdir(exist_ok=True)
        for image in images:
            image.replace(stable / image.name)
        if ooxml != source:
            normalized = stable / 'normalized.pptx'
            ooxml.replace(normalized)
            ooxml = normalized
        return {'name': name, 'ooxml': ooxml, 'count': manifest['count'],
                'folder': stable, 'errors': errors, 'pdf': None}

    def render_libreoffice(self, source, path, ooxml, count):
        if not self.soffice or not self.poppler:
            raise RuntimeError('需要可执行的 LibreOffice soffice 和 Poppler pdftoppm。')
        profile = f'-env:UserInstallation={(path / "profile").as_uri()}'
        common = [self.soffice, profile, '--headless', '--convert-to']
        if ooxml != source:
            run([*common, 'pptx:Impress MS PowerPoint 2007 XML', '--outdir', path, source], timeout=180)
            (path / f'{source.stem}.pptx').replace(ooxml)
        options = 'pdf:impress_pdf_Export:{"ExportHiddenSlides":{"type":"boolean","value":"true"}}'
        run([*common, options, '--outdir', path, ooxml], timeout=180)
        pdf = path / f'{ooxml.stem}.pdf'
        import pdfplumber
        from pptx import Presentation

        count = count if count is not None else len(Presentation(ooxml).slides)
        with pdfplumber.open(pdf) as rendered:
            if count != len(rendered.pages):
                raise ValueError('LibreOffice PDF 与演示文稿页数不同，无法安全映射页码。')
        stable = path.parent / 'rendered'
        stable.mkdir(exist_ok=True)
        stable_pdf = stable / 'rendered.pdf'
        pdf.replace(stable_pdf)
        if ooxml != source:
            normalized = stable / 'normalized.pptx'
            ooxml.replace(normalized)
            ooxml = normalized
        return {'name': 'libreoffice', 'ooxml': ooxml, 'count': count, 'folder': stable,
                'errors': {}, 'pdf': stable_pdf}
