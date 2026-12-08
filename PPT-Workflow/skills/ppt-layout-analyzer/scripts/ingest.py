from collections import Counter
from datetime import datetime, timezone
import json
from pathlib import Path
import shutil
import sqlite3
from tempfile import TemporaryDirectory

from catalog import publish, status
from extract import add_pdf_image_regions, extract_pdf, extract_slide
from geometry import describe, similarity, visual_hash
from layout_io import (ARCHIVE, INBOX, PAGES, RECORDS, archive_copy, atomic_target, event,
                       file_hash, json_text, now, write_json)


SUPPORTED = {'.ppt', '.pptx', '.pdf'}


def input_paths(folder):
    for path in sorted(folder.rglob('*'), key=lambda item: str(item).casefold()):
        if (path.suffix.casefold() in SUPPORTED and not path.name.startswith(('~$', '.'))
                and not path.is_symlink() and path.is_file() and path.resolve().is_relative_to(folder.resolve())):
            yield path


def register(db, root, path, stats):
    rel = path.relative_to(root).as_posix()
    stat = path.stat()
    snapshot = (stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
    known = db.execute('SELECT size,mtime,ctime,document FROM inputs WHERE path=?', (rel,)).fetchone()
    if known and tuple(known)[:3] == snapshot:
        document_id = known['document']
    else:
        digest = file_hash(path)
        document_id = digest[:20]
        existing = db.execute('SELECT sha256,archived FROM documents WHERE id=?', (document_id,)).fetchone()
        if existing and existing['sha256'] != digest:
            raise ValueError('触发文件标识冲突，原始档案已保留。')
        with db:
            if existing:
                archive_copy(path, root / existing['archived'], digest)
                stats['known_content'] += 1
                event(db, 'existing_content', rel, document_id)
            else:
                archive = Path(ARCHIVE) / document_id / path.name
                archive_copy(path, root / archive, digest)
                db.execute('INSERT INTO documents VALUES (?,?,?,?,?,?,NULL,?,NULL)', (
                    document_id, digest, path.name, archive.as_posix(), path.suffix.casefold(), 'new', now()))
                stats['new_files'] += 1
                event(db, 'archived', rel, document_id)
            db.execute('INSERT INTO inputs VALUES (?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET '
                       'size=excluded.size,mtime=excluded.mtime,ctime=excluded.ctime,document=excluded.document',
                       (rel, *snapshot, document_id))
    return db.execute('SELECT * FROM documents WHERE id=?', (document_id,)).fetchone()


def related_page(db, identifier, image_sha, fingerprint, bucket, structure):
    hit = db.execute('''SELECT id FROM pages WHERE image_sha=? AND id<>?
        AND state NOT IN ('exact_duplicate','failed') ORDER BY rowid LIMIT 1''', (image_sha, identifier)).fetchone()
    if hit:
        return 'exact_duplicate', hit['id'], 1.0, '解码后的页面像素完全一致。'
    if not fingerprint:
        return 'pending', None, None, None
    hit = db.execute('''SELECT id FROM pages WHERE fingerprint=? AND id<>?
        AND state IN ('pending','accepted') ORDER BY (state='accepted') DESC,rowid LIMIT 1''', (fingerprint, identifier)).fetchone()
    if hit:
        return 'similar', hit['id'], 1.0, '页型初判及归一化元素区域一致，等待核对实际结构。'
    other_type = {'封面页': '结束页', '结束页': '封面页'}.get(structure['type'])
    other_bucket = (bucket.replace(f'|{structure["type"]}|', f'|{other_type}|', 1)
                    if other_type else bucket)
    candidates = db.execute('''SELECT id,structure FROM pages WHERE bucket IN (?,?) AND id<>?
        AND state IN ('pending','accepted') ORDER BY (state='accepted') DESC,rowid DESC LIMIT 200''',
                            (bucket, other_bucket, identifier))
    scores = [(similarity(structure, json.loads(row['structure'])), row['id']) for row in candidates]
    if scores:
        score, target = max(scores)
        if score >= 0.88:
            return 'similar', target, score, '对应区域的位置和尺度接近，等待核对对齐、阅读路径及页面功能。'
    return 'pending', None, None, None


def store_raw(root, document, identifier, number, renderer, saved_image, pixels, raw, metric=None):
    rel = Path(PAGES) / '_原始元素' / document['id'] / f'{identifier}.json'
    write_json(root / rel, {'page_id': identifier, 'page': number, 'source_file': document['filename'],
                           'renderer': renderer, 'reference_image': saved_image, 'pixels': pixels,
                           **raw, 'measures': metric})
    return rel.as_posix()


def process_page(db, root, document, number, total, renderer, stats, get_image, get_raw):
    document_id = document['id']
    identifier = f'{document_id}-p{number:04d}'
    existing = db.execute('SELECT state FROM pages WHERE id=?', (identifier,)).fetchone()
    if existing and existing['state'] != 'failed':
        stats['skipped_pages'] += 1
        return
    image_rel = Path(PAGES) / '_按来源' / document_id / f'{identifier}.png'
    saved_image = rendered_sha = saved_raw = None
    metric = fingerprint = bucket = structure = primary = related = score = None
    pixels = blank = None
    problems = []
    try:
        image_path = get_image()
        rendered_sha, blank, pixels = visual_hash(image_path)
        with atomic_target(root / image_rel) as temp:
            shutil.copyfile(image_path, temp)
        saved_image = image_rel.as_posix()
    except Exception as error:
        problems.append(f'渲染 · {type(error).__name__} · {error}')
    try:
        raw = get_raw()
        width, height = raw['page_size']
        if pixels and abs((width/height)/(pixels[0]/pixels[1]) - 1) > 0.035:
            raw['warnings'].append('原始结构与渲染页长宽比不一致，复核时请以页面图确认区域位置。')
        if saved_image and raw['geometry'] == 'pdf_objects':
            add_pdf_image_regions(raw, root, document_id, root / image_rel)
        metric, fingerprint, bucket, structure = describe(raw, number, total)
        primary = metric['primary_hint']
        saved_raw = store_raw(root, document, identifier, number, renderer, saved_image, pixels, raw, metric)
    except Exception as error:
        problems.append(f'结构 · {type(error).__name__} · {error}')

    if problems:
        final, reason = 'failed', ' | '.join(problems)
    elif blank and metric['element_counts']:
        final, reason = 'uncertain', '画面近乎纯色，但原始结构存在内容，需要检查可见性或渲染缺失。'
    elif blank:
        final, reason = 'low_quality', '画面近乎纯色，且没有可提取的有效内容区域。'
    else:
        final, related, score, reason = related_page(db, identifier, rendered_sha, fingerprint, bucket, structure)
    with db:
        db.execute('''INSERT INTO pages(id,document,number,state,image,raw,renderer,image_sha,primary_hint,
                       metric,fingerprint,bucket,structure,related,related_score,reason,updated)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
            state=excluded.state,image=excluded.image,raw=excluded.raw,renderer=excluded.renderer,
            image_sha=excluded.image_sha,primary_hint=excluded.primary_hint,metric=excluded.metric,
            fingerprint=excluded.fingerprint,bucket=excluded.bucket,structure=excluded.structure,
            related=excluded.related,related_score=excluded.related_score,reason=excluded.reason,updated=excluded.updated''',
                   (identifier, document_id, number, final, saved_image, saved_raw, renderer, rendered_sha, primary,
                    json_text(metric, compact=True) if metric else None, fingerprint, bucket,
                    json_text(structure, compact=True) if structure else None, related, score, reason, now()))
        event(db, f'page_{final}', reason or renderer, document_id, identifier)
    stats[final] += 1


def process_pdf(db, root, document, source, renderer, work, stats):
    import pdfplumber

    with pdfplumber.open(source) as pdf:
        total = len(pdf.pages)
        if total == 0:
            raise ValueError('此 PDF 没有页面。')
        for page in pdf.pages:
            number = page.page_number

            def raw():
                region = page.crop(page.cropbox, strict=False) if page.cropbox != page.bbox else page
                return extract_pdf(region, root, document['id'])

            process_page(db, root, document, number, total, 'poppler', stats,
                         lambda: renderer.render_pdf_page(source, number, work / f'page-{number}.png'), raw)
            page.close()
    return total


def process_presentation(db, root, document, source, renderer, work, stats):
    from pptx import Presentation

    deck = Presentation(source) if document['file_type'] == '.pptx' else None
    count = len(deck.slides) if deck is not None else None
    if count == 0:
        raise ValueError('此 PPTX 没有幻灯片。')
    try:
        with renderer.presentation(source, work, count=count,
                                   longest_emu=max(deck.slide_width, deck.slide_height) if deck is not None else None) as rendered:
            if deck is None:
                deck = Presentation(rendered['ooxml'])
            total = len(deck.slides)
            if total != rendered['count'] or total == 0:
                raise ValueError('结构页数与渲染页数不匹配。')
            if rendered['fallback_from']:
                with db:
                    event(db, 'renderer_fallback', ' | '.join(rendered['fallback_from']), document['id'])

            def image(number):
                if number in rendered['errors']:
                    raise RuntimeError(rendered['errors'][number])
                output = rendered['folder'] / f'page-{number}.png'
                if rendered['pdf']:
                    return renderer.render_pdf_page(rendered['pdf'], number, output)
                return output

            for number in range(1, total+1):
                process_page(db, root, document, number, total, rendered['name'], stats,
                             lambda: image(number), lambda: extract_slide(deck, number, root, document['id']))
            return total
    except Exception as error:
        if count:
            def unavailable():
                raise RuntimeError(str(error))

            for number in range(1, count+1):
                process_page(db, root, document, number, count, 'unavailable', stats,
                             unavailable, lambda: extract_slide(deck, number, root, document['id']))
        raise


def process_document(db, root, document, renderer, stats):
    identifier = document['id']
    with db:
        db.execute("UPDATE documents SET state='processing',updated=? WHERE id=?", (now(), identifier))
    error_message = None
    total = None
    try:
        with TemporaryDirectory(prefix='_render-', dir=root / RECORDS) as work:
            source = root / document['archived']
            if not source.is_file():
                raise FileNotFoundError(f'档案文件缺失 {source}')
            if document['file_type'] == '.pdf':
                total = process_pdf(db, root, document, source, renderer, Path(work), stats)
            else:
                total = process_presentation(db, root, document, source, renderer, Path(work), stats)
    except Exception as error:
        error_message = f'{type(error).__name__} · {error}'
    seen, failed = db.execute("SELECT count(*),count(CASE WHEN state='failed' THEN 1 END) FROM pages WHERE document=?",
                              (identifier,)).fetchone()
    done = total is not None and failed == 0 and not error_message
    outcome = 'complete' if done else 'partial' if seen and failed < seen else 'failed'
    if failed and not error_message:
        error_message = f'{failed} 页失败，详见页面记录。'
    with db:
        db.execute('UPDATE documents SET state=?,page_count=?,updated=?,error=? WHERE id=?',
                   (outcome, total if total is not None else seen or None, now(), error_message, identifier))
        event(db, f'document_{outcome}', error_message or f'{seen} 页', identifier)
    stats[f'documents_{outcome}'] += 1


def ingest(db, root, renderer, retry):
    stats = Counter()
    first_event = db.execute('SELECT coalesce(max(id),0) FROM events').fetchone()[0]
    processed = set()
    for path in input_paths(root / INBOX):
        stats['scanned_files'] += 1
        try:
            document = register(db, root, path, stats)
        except (OSError, ValueError, sqlite3.Error) as error:
            stats['input_errors'] += 1
            with db:
                event(db, 'input_failed', f'{path.relative_to(root)} · {error}')
            continue
        if document['id'] not in processed and (document['state'] in ('new', 'processing') or
                                                 retry and document['state'] in ('failed', 'partial')):
            process_document(db, root, document, renderer, stats)
            processed.add(document['id'])
        else:
            stats['skipped_files'] += 1
    resume = "state IN ('failed','partial','new','processing')" if retry else "state IN ('new','processing')"
    for document in list(db.execute(f'SELECT * FROM documents WHERE {resume}')):
        if document['id'] not in processed:
            process_document(db, root, document, renderer, stats)
    publish(db, root)
    noteworthy = [dict(row) for row in db.execute('''SELECT id,at,stage,message,document,page FROM events WHERE id>?
        AND (stage LIKE '%fail%' OR stage IN ('renderer_fallback','document_partial')) ORDER BY id''', (first_event,))]
    result = {'at': now(), 'run': dict(stats), 'catalog': status(db), 'issues': noteworthy}
    timestamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
    write_json(root / RECORDS / '运行记录' / f'{timestamp}.json', result)
    write_json(root / RECORDS / 'last_run.json', result)
    return result
