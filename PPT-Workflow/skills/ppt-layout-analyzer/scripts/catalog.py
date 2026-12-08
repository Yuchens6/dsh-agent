from collections import Counter, defaultdict
from contextlib import closing, contextmanager
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3

from layout_io import (ARCHIVE, INBOX, PAGES, RECORDS, REJECTED, SPECS, TAXONOMY,
                       atomic_target, event, json_text, now, read_json, safe_label, write_json)


SCHEMA = '''
CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY, sha256 TEXT NOT NULL UNIQUE, filename TEXT NOT NULL,
    archived TEXT NOT NULL, file_type TEXT NOT NULL, state TEXT NOT NULL,
    page_count INTEGER, updated TEXT NOT NULL, error TEXT
);
CREATE TABLE IF NOT EXISTS inputs (
    path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime INTEGER NOT NULL, ctime INTEGER NOT NULL,
    document TEXT NOT NULL REFERENCES documents(id)
);
CREATE TABLE IF NOT EXISTS pages (
    id TEXT PRIMARY KEY, document TEXT NOT NULL REFERENCES documents(id), number INTEGER NOT NULL,
    state TEXT NOT NULL, image TEXT, raw TEXT, renderer TEXT, image_sha TEXT,
    primary_hint TEXT, metric TEXT, fingerprint TEXT, bucket TEXT, structure TEXT,
    related TEXT REFERENCES pages(id), related_score REAL, review TEXT, reason TEXT,
    updated TEXT NOT NULL, UNIQUE(document, number)
);
CREATE INDEX IF NOT EXISTS page_pixels ON pages(image_sha);
CREATE INDEX IF NOT EXISTS page_structure ON pages(fingerprint);
CREATE INDEX IF NOT EXISTS page_bucket ON pages(bucket);
CREATE INDEX IF NOT EXISTS page_state ON pages(state);
CREATE INDEX IF NOT EXISTS page_related ON pages(related);
CREATE TABLE IF NOT EXISTS taxonomy (label TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY, at TEXT NOT NULL, stage TEXT NOT NULL, message TEXT NOT NULL,
    document TEXT, page TEXT
);
'''


def initialize(root):
    for name in (INBOX, ARCHIVE, PAGES, SPECS, REJECTED, RECORDS):
        (root / name).mkdir(parents=True, exist_ok=True)
    for parent, name in ((PAGES, '_按来源'), (PAGES, '_原始元素'),
                         (RECORDS, '视觉复核'), (RECORDS, '运行记录')):
        (root / parent / name).mkdir(exist_ok=True)
    for label in TAXONOMY:
        (root / PAGES / label).mkdir(exist_ok=True)
    for key in ('低质量', '不确定', '重复', '相似待核', '失败'):
        (root / REJECTED / key).mkdir(exist_ok=True)
    index = root / 'layout_index.json'
    if index.is_file():
        data = read_json(index)
        if not isinstance(data, dict) or data.get('format') != 'ppt-layout-analyzer/v1':
            raise ValueError(f'已存在外部版式索引，程序不会覆盖 {index}')


def rescue_index(root):
    """Preserve a malformed index before rebuilding, when a catalog confirms local ownership."""
    index = root / 'layout_index.json'
    state = root / RECORDS / 'catalog.sqlite3'
    if not index.is_file() or not state.is_file():
        return None
    try:
        read_json(index)
        return None
    except (UnicodeDecodeError, json.JSONDecodeError):
        pass
    with closing(sqlite3.connect(state.as_uri() + '?mode=ro', uri=True)) as db:
        version = db.execute('PRAGMA user_version').fetchone()[0]
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if version != 1 or not {'documents', 'pages', 'events'} <= tables:
        return None
    stem = f'layout_index-{now().replace(":", "-")}'
    backup = root / RECORDS / '索引恢复'
    backup.mkdir(exist_ok=True)
    target = backup / f'{stem}.json'
    sequence = 2
    while target.exists():
        target = backup / f'{stem}-{sequence}.json'
        sequence += 1
    index.rename(target)
    return target.relative_to(root).as_posix()


@contextmanager
def connection(root):
    initialize(root)
    db = sqlite3.connect(root / RECORDS / 'catalog.sqlite3', timeout=25)
    db.row_factory = sqlite3.Row
    try:
        db.execute('PRAGMA foreign_keys=ON')
        if db.execute('PRAGMA user_version').fetchone()[0] not in (0, 1):
            raise ValueError('知识库状态库使用不支持的版本。')
        db.executescript(SCHEMA + 'PRAGMA user_version=1;')
        yield db
    finally:
        db.close()


@contextmanager
def serialized(root):
    """An OS-owned lock covers processing and file projections; a stopped process releases it."""
    (root / RECORDS).mkdir(parents=True, exist_ok=True)
    with (root / RECORDS / 'catalog.lock').open('a+b') as handle:
        if handle.seek(0, os.SEEK_END) == 0:
            handle.write(b'\0')
            handle.flush()
        handle.seek(0)
        if os.name == 'nt':
            import msvcrt

            def lock():
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            def lock():
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            lock()
        except OSError as error:
            raise RuntimeError('此知识库正在处理另一项写入，请在那项操作结束后重试。') from error
        yield


def page_summary(row):
    metric = json.loads(row['metric']) if row['metric'] else {}
    return {'page_id': row['id'], 'source_file': row['filename'], 'source_page': row['number'],
            'status': row['state'], 'primary_hint': row['primary_hint'],
            'hint_basis': metric.get('hint_basis'), 'title_excerpt': metric.get('lead_text'),
            'density_hint': metric.get('density_hint'), 'reference_image': row['image'],
            'render_source': row['renderer'], 'related_page_id': row['related'],
            'similarity': row['related_score'], 'reason': row['reason']}


PAGE_JOIN = 'SELECT pages.*,documents.filename,documents.archived FROM pages JOIN documents ON pages.document=documents.id'


def queue(db, limit):
    rows = db.execute(PAGE_JOIN + ' WHERE pages.state=\'pending\' ORDER BY document,number LIMIT ?', (limit,))
    pending = []
    for row in rows:
        item = page_summary(row)
        count = db.execute('SELECT count(*) FROM pages WHERE state=\'similar\' AND related=?', (row['id'],)).fetchone()[0]
        item['similar_count'] = count
        pending.append(item)
    ready = db.execute(PAGE_JOIN + ''' WHERE pages.state='similar' AND related IN
        (SELECT id FROM pages WHERE state NOT IN ('pending','similar'))
        ORDER BY document,number LIMIT ?''', (limit,))
    return {'representatives': pending, 'similar_after_review': [page_summary(row) for row in ready],
            'counts': status(db)['pages']}


def page_by_id(db, identifier):
    row = db.execute(PAGE_JOIN + ' WHERE pages.id=?', (identifier,)).fetchone()
    if row is None:
        raise ValueError(f'未知页面编号 {identifier}')
    return row


def inspect(db, identifier, member_limit=12):
    row = page_by_id(db, identifier)
    relatives = db.execute(PAGE_JOIN + ' WHERE related=? ORDER BY document,number LIMIT ?', (identifier, member_limit))
    metrics = json.loads(row['metric']) if row['metric'] else None
    if metrics and len(metrics['regions']) > 45:
        metrics['omitted_regions'] = len(metrics['regions']) - 45
        metrics['regions'] = metrics['regions'][:45]
    return {**page_summary(row), 'raw_elements': row['raw'], 'measures': metrics,
            'review': json.loads(row['review']) if row['review'] else None,
            'related_samples': [page_summary(item) for item in relatives]}


def contact_sheet(db, root, identifiers, output):
    from PIL import Image, ImageDraw

    if not 1 <= len(identifiers) <= 12:
        raise ValueError('一次可预览 1–12 张页面。')
    columns = 2 if len(identifiers) > 1 else 1
    cell_width, cell_height = 680, 408
    canvas = Image.new('RGB', (columns*cell_width, ((len(identifiers)+columns-1)//columns)*cell_height), '#ececec')
    draw = ImageDraw.Draw(canvas)
    for index, identifier in enumerate(identifiers):
        row = page_by_id(db, identifier)
        if not row['image']:
            raise ValueError(f'{identifier} 没有可预览的图像。')
        with Image.open(root / row['image']) as original:
            tile = original.convert('RGB')
            tile.thumbnail((cell_width-20, cell_height-38))
            x, y = index % columns * cell_width, index // columns * cell_height
            canvas.paste(tile, (x+(cell_width-tile.width)//2, y+(cell_height-25-tile.height)//2))
            draw.text((x+12, y+cell_height-21), identifier, fill='#222222')
    with atomic_target(output) as temp:
        canvas.save(temp, 'PNG')
    return {'image': str(output), 'pages': identifiers}


def status(db):
    counts = lambda name, column: dict(db.execute(f'SELECT {column},count(*) FROM {name} GROUP BY {column}'))
    return {'documents': counts('documents', 'state'), 'pages': counts('pages', 'state'),
            'known_input_paths': db.execute('SELECT count(*) FROM inputs').fetchone()[0]}


def require_text(value, field, minimum=2):
    if not isinstance(value, str) or len(value.strip()) < minimum:
        raise ValueError(f'{field} 需要长度至少为 {minimum} 的文字。')
    return value.strip()


def require_list(value, field):
    if not isinstance(value, list) or not value:
        raise ValueError(f'{field} 需要非空数组。')
    return value


def validate_spec(data):
    if not isinstance(data, dict):
        raise ValueError('layout 需要 JSON 对象。')
    for field in ('name', 'composition', 'grid', 'alignment', 'visual_focus', 'whitespace'):
        require_text(data.get(field), field, minimum=4 if field == 'name' else 14)
    safe_label(data.get('primary_type'))
    text_arrays = ('use_cases', 'reading_order', 'strengths', 'constraints')
    for field in text_arrays:
        for value in require_list(data.get(field), field):
            require_text(value, field)
    tags = data.get('tags')
    if not isinstance(tags, list) or len(tags) > 12 or len(set(require_text(tag, 'tags') for tag in tags)) != len(tags):
        raise ValueError('tags 需要至多 12 个互异的文字值。')
    if data.get('density') not in ('低', '中', '高'):
        raise ValueError('density 需要使用低、中、高。')
    if type(data.get('image_count')) is not int or data['image_count'] < 0:
        raise ValueError('image_count 需要非负整数。')
    volume = data.get('text_capacity')
    if not isinstance(volume, dict) or type(volume.get('suggested_max_chars')) is not int or volume['suggested_max_chars'] < 0:
        raise ValueError('text_capacity 需要 suggested_max_chars 非负整数和各区容量说明。')
    require_text(volume.get('guidance'), 'text_capacity.guidance', 8)
    roles = set()
    for region in require_list(data.get('regions'), 'regions'):
        if not isinstance(region, dict):
            raise ValueError('regions 的元素需要 JSON 对象。')
        role = require_text(region.get('role'), 'regions.role')
        if role in roles:
            raise ValueError(f'区域名称重复 {role}')
        roles.add(role)
        require_text(region.get('placement'), 'regions.placement', 6)
        bbox = region.get('bbox')
        if (not isinstance(bbox, list) or len(bbox) != 4 or
                any(type(n) not in (float, int) or not 0 <= n <= 1 for n in bbox) or
                not (bbox[0] < bbox[2] and bbox[1] < bbox[3])):
            raise ValueError('regions.bbox 需要四个 0–1 坐标，格式 [左, 上, 右, 下]。')
    fields = ('name', 'primary_type', 'tags', 'use_cases', 'density', 'image_count', 'text_capacity',
              'composition', 'grid', 'alignment', 'visual_focus', 'whitespace', 'regions',
              'reading_order', 'strengths', 'constraints')
    clean = {field: data[field] for field in fields}
    secondary = data.get('secondary_types', [])
    if not isinstance(secondary, list) or len(secondary) > 6:
        raise ValueError('secondary_types 需要至多 6 个页型。')
    secondary = [safe_label(label) for label in secondary]
    if len(set(secondary)) != len(secondary) or data['primary_type'] in secondary:
        raise ValueError('secondary_types 内的页型应互异，并与主类型不同。')
    if secondary:
        clean['secondary_types'] = secondary
    clean['text_capacity'] = {field: volume[field] for field in ('suggested_max_chars', 'guidance')}
    clean['regions'] = [{field: region[field] for field in ('role', 'bbox', 'placement')} for region in data['regions']]
    return clean


def apply_reviews(db, payload, reviewer):
    if not isinstance(payload, dict):
        raise ValueError('复核文件需要 JSON 对象。')
    items = require_list(payload.get('reviews'), 'reviews')
    seen = set()
    result = Counter()
    with db:
        for choice in items:
            if not isinstance(choice, dict):
                raise ValueError('reviews 的元素需要 JSON 对象。')
            page_id = require_text(choice.get('page_id'), 'page_id')
            if page_id in seen:
                raise ValueError(f'同一批次重复提交 {page_id}')
            seen.add(page_id)
            page = page_by_id(db, page_id)
            decision = choice.get('decision')
            if page['state'] in ('exact_duplicate', 'failed'):
                raise ValueError(f'{page_id} 当前状态 {page["state"]}，需要先处理原页或重新提取。')
            if decision not in ('accepted', 'duplicate', 'low_quality', 'uncertain', 'reopen'):
                raise ValueError(f'未知决定 {decision}')
            reason = require_text(choice.get('reason'), 'reason', 8)
            evidence = choice.get('evidence')
            if decision != 'reopen':
                for note in require_list(evidence, 'evidence'):
                    require_text(note, 'evidence', 5)
            record = {'reviewer': reviewer, 'at': now(), 'decision': decision, 'reason': reason, 'evidence': evidence}
            related = None
            primary = page['primary_hint']
            if decision == 'accepted':
                record['layout'] = validate_spec(choice.get('layout'))
                primary = record['layout']['primary_type']
                page_types = [primary, *record['layout'].get('secondary_types', [])]
                db.executemany('INSERT OR IGNORE INTO taxonomy(label) VALUES (?)', ((label,) for label in page_types))
            elif decision == 'duplicate':
                target = page_by_id(db, choice.get('same_as'))
                if target['state'] != 'accepted' or target['id'] == page_id:
                    raise ValueError('重复页需要指向已收录的代表页。')
                related = target['id']
            if page['state'] == 'accepted' and decision != 'accepted':
                if db.execute("SELECT 1 FROM pages WHERE related=? AND state='duplicate' LIMIT 1", (page_id,)).fetchone():
                    raise ValueError(f'{page_id} 已被已确认的重复页引用，先复核那些页面。')
            final = 'pending' if decision == 'reopen' else decision
            db.execute('UPDATE pages SET state=?,related=?,related_score=NULL,review=?,reason=?,primary_hint=?,updated=? WHERE id=?',
                       (final, related, json_text(record, compact=True), reason, primary, now(), page_id))
            event(db, 'review', f'{decision} · {reason}', page['document'], page_id)
            result[decision] += 1
    return dict(result)


def make_prompt(layout):
    parts = [f'采用「{layout["name"]}」版式。{layout["composition"]}', f'网格规则。{layout["grid"]}',
             f'对齐规则。{layout["alignment"]}', f'视觉重心。{layout["visual_focus"]}',
             f'留白。{layout["whitespace"]}']
    for region in layout['regions']:
        bounds = ' / '.join(f'{coordinate:.1%}' for coordinate in region['bbox'])
        parts.append(f'{region["role"]}的边界从画布左上计，按左、上、右、下为 {bounds}。{region["placement"]}')
    volume = layout['text_capacity']
    parts.append(f'阅读顺序依次为 {" → ".join(layout["reading_order"])}。建议容纳 {layout["image_count"]} 张图。'
                 f'页面文字建议最多约 {volume["suggested_max_chars"]} 字。{volume["guidance"]}')
    parts.extend(layout['constraints'])
    return '\n'.join(parts) + '\n'


def link_image(root, source, destination):
    source = root / source
    destination.parent.mkdir(parents=True, exist_ok=True)
    with atomic_target(destination) as temp:
        temp.unlink()
        try:
            os.link(source, temp)
        except OSError:
            shutil.copyfile(source, temp)


def publish(db, root):
    index_file = root / 'layout_index.json'
    if index_file.is_file():
        previous = read_json(index_file)
    else:
        previous = None
    projection_file = root / RECORDS / 'generated_paths.json'
    previous_paths = set(read_json(projection_file)) if projection_file.is_file() else set()
    accepted = list(db.execute(PAGE_JOIN + " WHERE pages.state='accepted' ORDER BY document,number"))
    buckets = {'low_quality': '低质量', 'uncertain': '不确定', 'duplicate': '重复',
               'exact_duplicate': '重复', 'similar': '相似待核', 'failed': '失败'}
    archives = list(db.execute(PAGE_JOIN + " WHERE pages.state IN ('low_quality','uncertain','duplicate','exact_duplicate','similar','failed')"))
    duplicates = defaultdict(list)
    for row in archives:
        if row['state'] in ('exact_duplicate', 'duplicate') and row['related']:
            duplicates[row['related']].append(row)

    files = {}
    entries = []
    for row in accepted:
        review = json.loads(row['review'])
        layout = review['layout']
        identifier = f'LAY-{row["id"]}'
        ref = Path(PAGES) / layout['primary_type'] / f'{row["id"]}.png'
        spec = Path(SPECS) / layout['primary_type'] / f'{identifier}.json'
        prompt = spec.with_suffix('.prompt.md')
        prompt_text = make_prompt(layout)
        trace = []
        todo = list(duplicates[row['id']])
        while todo:
            duplicate = todo.pop()
            trace.append({'page_id': duplicate['id'], 'source_file': duplicate['filename'],
                          'source_page': duplicate['number'], 'reference_image': duplicate['image'],
                          'match': duplicate['state']})
            todo.extend(duplicates[duplicate['id']])
        reference = {'source_file': row['filename'], 'source_page': row['number'],
                     'page_id': row['id'], 'archived_source': row['archived'],
                     'reference_image': ref.as_posix(), 'canonical_reference_image': row['image'],
                     'raw_elements': row['raw'], 'renderer': row['renderer']}
        files[spec] = ('json', {'format': 'ppt-layout-spec/v1', 'layout_id': identifier, **layout,
                               'prompt': prompt_text, 'review': {key: review[key] for key in ('reviewer', 'at', 'reason', 'evidence')},
                               'source': reference, 'related_samples': trace})
        files[prompt] = ('text', prompt_text)
        files[ref] = ('image', row['image'])
        entry = {'layout_id': identifier, 'name': layout['name'], 'primary_type': layout['primary_type'],
                 'tags': layout['tags'], 'density': layout['density'], 'image_count': layout['image_count'],
                 'suggested_max_chars': layout['text_capacity']['suggested_max_chars'],
                 'composition': layout['composition'][:75], 'spec': spec.as_posix(), 'prompt': prompt.as_posix(),
                 'reference_image': ref.as_posix()}
        if secondary := layout.get('secondary_types'):
            entry['secondary_types'] = secondary
        entries.append(entry)
    for row in archives:
        folder = Path(REJECTED) / buckets[row['state']]
        files[folder / f'{row["id"]}.json'] = ('json', {**page_summary(row), 'raw_elements': row['raw'],
                                                        'review': json.loads(row['review']) if row['review'] else None})
        if row['image']:
            files[folder / f'{row["id"]}.png'] = ('image', row['image'])
    for row in db.execute("SELECT * FROM documents WHERE state IN ('failed','partial')"):
        files[Path(REJECTED) / '失败' / f'{row["id"]}-document.json'] = ('json', dict(row))
    current_paths = {rel.as_posix() for rel in files}
    if current_paths != previous_paths:
        write_json(projection_file, sorted(current_paths | previous_paths))
    for rel, (kind, value) in files.items():
        destination = root / rel
        if kind == 'json':
            if not destination.is_file() or read_json(destination) != value:
                write_json(destination, value)
        elif kind == 'text':
            if not destination.is_file() or destination.read_text(encoding='utf-8') != value:
                with atomic_target(destination) as temp:
                    temp.write_text(value, encoding='utf-8')
        elif not destination.is_file():
            link_image(root, value, destination)
    for old in previous_paths - current_paths:
        rel = Path(old)
        if (len(rel.parts) == 3 and rel.parts[0] in (SPECS, PAGES, REJECTED) and
                re.fullmatch(r'(?:LAY-)?[0-9a-f]{20}-(?:p[0-9]{4,}\.(?:png|json|prompt\.md)|document\.json)', rel.name)):
            (root / rel).unlink(missing_ok=True)
    if current_paths != previous_paths:
        write_json(projection_file, sorted(current_paths))
    entries.sort(key=lambda item: (item['primary_type'], item['name'], item['layout_id']))
    taxonomy = set(TAXONOMY) | {row['label'] for row in db.execute('SELECT label FROM taxonomy')}
    taxonomy.update(entry['primary_type'] for entry in entries)
    taxonomy.update(label for entry in entries for label in entry.get('secondary_types', []))
    data = {'format': 'ppt-layout-analyzer/v1', 'taxonomy': sorted(taxonomy),
            'layout_count': len(entries), 'layouts': entries}
    if previous is None or {key: value for key, value in previous.items() if key != 'updated'} != data:
        write_json(index_file, {**data, 'updated': now()})
