import argparse
from pathlib import Path
import sqlite3
import sys

from catalog import apply_reviews, connection, contact_sheet, inspect, publish, queue, rescue_index, serialized, status
from ingest import ingest
from layout_io import json_text, read_json
from render import Renderers


DEFAULT_ROOT = Path(__file__).resolve().parents[3] / 'PPT版式知识库'


def positive(text):
    value = int(text)
    if value < 1:
        raise argparse.ArgumentTypeError('需要正整数。')
    return value


def cli():
    parser = argparse.ArgumentParser(description='本地提取演示文稿页面并维护 PPT 版式知识库。')
    parser.add_argument('--root', type=Path, default=DEFAULT_ROOT, help='知识库根目录')
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('init', help='补齐知识库目录与索引')
    commands.add_parser('status', help='输出文件及页面处理状态')
    commands.add_parser('rebuild-index', help='使用已保存的审核结果修复索引与归档视图')
    for name in ('doctor', 'ingest'):
        sub = commands.add_parser(name, help='检查渲染依赖' if name == 'doctor' else '处理待处理目录中的新文件')
        sub.add_argument('--soffice', help='LibreOffice 可执行文件的绝对路径')
        if name == 'ingest':
            sub.add_argument('--pixels', type=positive, default=2400, help='页面参考图长边像素，默认 2400')
            sub.add_argument('--backend', default='auto', choices=('auto', 'powerpoint', 'libreoffice', 'artifact'))
            sub.add_argument('--retry-failed', action='store_true', help='按原始归档重试失败文件和失败页面')
    commands.add_parser('queue', help='列出新代表页与已具备复核条件的相似页').add_argument('--limit', type=positive, default=12)
    view = commands.add_parser('inspect', help='查看指定页的量化结构和相关样本')
    view.add_argument('page_id')
    view.add_argument('--member-limit', type=positive, default=8)
    preview = commands.add_parser('contact-sheet', help='将少量页面拼成低成本的复核预览')
    preview.add_argument('page_ids', nargs='+')
    preview.add_argument('--out', type=Path, required=True)
    review = commands.add_parser('apply-review', help='验证并导入真实视觉复核结果')
    review.add_argument('path', type=Path)
    review.add_argument('--reviewer', default='codex_visual_review', choices=('codex_visual_review', 'manual_visual_review'))
    listing = commands.add_parser('log', help='读取近期处理与错误事件')
    listing.add_argument('--limit', type=positive, default=30)
    return parser.parse_args()


def main():
    args = cli()
    root = args.root.resolve()
    command = args.command
    if command == 'doctor':
        return {'root': str(root), 'python': sys.executable, **Renderers(soffice=args.soffice).doctor()}
    with serialized(root):
        recovered = rescue_index(root) if command == 'rebuild-index' else None
        with connection(root) as db:
            result = dispatch(db, root, args)
        if recovered:
            result['backed_up_index'] = recovered
        return result


def dispatch(db, root, args):
    command = args.command
    if command == 'ingest':
        if not 600 <= args.pixels <= 6000:
            raise ValueError('--pixels 需要在 600 到 6000 之间。')
        return ingest(db, root, Renderers(args.pixels, args.backend, args.soffice), args.retry_failed)
    if command in ('init', 'rebuild-index'):
        publish(db, root)
        return status(db)
    if command == 'queue':
        return queue(db, args.limit)
    if command == 'inspect':
        return inspect(db, args.page_id, args.member_limit)
    if command == 'contact-sheet':
        return contact_sheet(db, root, args.page_ids, args.out.resolve())
    if command == 'apply-review':
        result = apply_reviews(db, read_json(args.path), args.reviewer)
        publish(db, root)
        return {'reviewed': result, 'catalog': status(db)}
    if command == 'log':
        return [dict(row) for row in db.execute('SELECT * FROM events ORDER BY id DESC LIMIT ?', (args.limit,))]
    return status(db)


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
    try:
        print(json_text(main()), end='')
    except (OSError, ValueError, RuntimeError, sqlite3.Error) as error:
        print(json_text({'error': str(error)}), file=sys.stderr, end='')
        sys.exit(1)
