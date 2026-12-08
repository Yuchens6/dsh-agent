from contextlib import contextmanager
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


INBOX = '00_待处理PPT'
ARCHIVE = '01_原始PPT归档'
PAGES = '02_页面参考图'
SPECS = '03_版式规范库'
REJECTED = '04_低质量与重复样本'
RECORDS = '05_处理记录'
TAXONOMY = (
    '封面页', '目录页', '章节页', '纯文字页', '图文页', '多图展示页', '多栏内容页',
    '对比分析页', '数据图表页', '流程图页', '时间轴页', '逻辑关系页', '案例展示页',
    '核心观点页', '总结页', '结束页', '其他类型',
)


def now():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def json_text(value, *, compact=False):
    if compact:
        return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
    return json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + '\n'


def read_json(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


@contextmanager
def atomic_target(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=f'.{path.name[:30]}.', suffix='.tmp', dir=path.parent)
    os.close(fd)
    temp = Path(name)
    try:
        yield temp
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def write_json(path, value):
    with atomic_target(path) as temp:
        temp.write_text(json_text(value), encoding='utf-8')


def write_bytes(path, value):
    with atomic_target(path) as temp:
        temp.write_bytes(value)


def file_hash(path):
    with path.open('rb') as stream:
        return sha256_stream(stream)


def sha256_stream(stream):
    digest = sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b''):
        digest.update(chunk)
    return digest.hexdigest()


def archive_copy(source, target, expected):
    if target.exists():
        if file_hash(target) != expected:
            raise ValueError(f'归档路径存在不同内容，已保留原文件 {target}')
        return
    with atomic_target(target) as temp:
        shutil.copyfile(source, temp)
        if file_hash(temp) != expected:
            raise ValueError('文件在复制期间发生变化，可在复制完成后重试。')


def safe_label(label):
    invalid = '<>:"/\\|?*'
    if (not isinstance(label, str) or label.strip() != label or not 2 <= len(label) <= 36
            or any(char in invalid or ord(char) < 32 for char in label)
            or label.endswith('.') or label.upper().split('.')[0] in {
                'CON', 'PRN', 'AUX', 'NUL', *(f'COM{i}' for i in range(1, 10)),
                *(f'LPT{i}' for i in range(1, 10)),
            }):
        raise ValueError(f'无效的页型名称 {label!r}')
    return label


def event(db, stage, message, document=None, page=None):
    db.execute('INSERT INTO events(at,stage,message,document,page) VALUES (?,?,?,?,?)',
               (now(), stage, message, document, page))


def run(args, *, timeout=180):
    proc = subprocess.run([os.fspath(arg) for arg in args], capture_output=True,
                          text=True, encoding='utf-8', errors='replace', timeout=timeout)
    if proc.returncode:
        error = (proc.stderr or proc.stdout).strip()
        raise RuntimeError(f'{Path(args[0]).name} 退出码 {proc.returncode} {error[-1700:]}')
    return proc.stdout


def runtime_root():
    root = os.environ.get('CODEX_PRIMARY_RUNTIME_ROOT')
    if root:
        return Path(root)
    poppler = shutil.which('pdftoppm')
    if poppler:
        for parent in Path(poppler).parents:
            if (parent / 'node' / 'node_modules' / '@oai' / 'artifact-tool').is_dir():
                return parent
    return None
