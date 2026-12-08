from hashlib import sha256
from collections import defaultdict
from math import cos, radians, sin
from pathlib import Path
import re

from layout_io import PAGES, write_bytes


IDENTITY = (1, 0, 0, 1, 0, 0)
PLACEHOLDER_TITLE = {'TITLE', 'CENTER_TITLE', 'VERTICAL_TITLE'}


def compose(outer, inner):
    a, b, c, d, e, f = outer
    g, h, i, j, k, l = inner
    return (a*g + c*h, b*g + d*h, a*i + c*j, b*i + d*j,
            a*k + c*l + e, b*k + d*l + f)


def around(x, y, rotation, flip_h=False, flip_v=False):
    angle = radians(rotation)
    h, v = (-1 if flip_h else 1), (-1 if flip_v else 1)
    return compose((1, 0, 0, 1, x, y), compose(
        (cos(angle)*h, sin(angle)*h, -sin(angle)*v, cos(angle)*v, 0, 0), (1, 0, 0, 1, -x, -y)))


def polygon_box(points):
    xs, ys = zip(*points)
    return [min(xs), min(ys), max(xs), max(ys)]


def transform_box(matrix, x, y, w, h):
    a, b, c, d, e, f = matrix
    return polygon_box([(a*u+c*v+e, b*u+d*v+f) for u, v in ((x, y), (x+w, y), (x, y+h), (x+w, y+h))])


def normalize_box(box, width, height):
    return [round(value / (width if index % 2 == 0 else height), 5) for index, value in enumerate(box)]


def asset_path(root, document_id, blob, ext):
    ext = re.sub(r'[^a-z0-9]', '', ext.casefold())[:8] or 'bin'
    rel = Path(PAGES) / '_原始元素' / document_id / 'assets' / f'{sha256(blob).hexdigest()}.{ext}'
    if not (root / rel).is_file():
        write_bytes(root / rel, blob)
    return rel.as_posix()


def pptx_shapes(shapes, size, root, document_id, warnings, source, parent=IDENTITY, z=(), groups=()):
    from pptx.oxml.ns import qn

    output = []
    for order, shape in enumerate(shapes):
        z_path = (*z, order)
        kind = 'unknown'
        try:
            shape_type = shape.shape_type
            kind = shape_type.name.lower() if shape_type is not None else 'unknown'
            placeholder = shape.placeholder_format.type.name if shape.is_placeholder else None
            if source != 'slide' and shape.is_placeholder:
                continue  # A layout/master placeholder is a slot, not another rendered text object.
            x, y, w, h = shape.left, shape.top, shape.width, shape.height
            if None in (x, y, w, h):
                raise ValueError('未取得元素边界。')
            xf = shape._element.find('.//a:xfrm', namespaces={'a': qn('a:xfrm').split('}')[0][1:]})
            rotation = float(shape.rotation or 0)
            matrix = compose(parent, around(x + w/2, y + h/2, rotation,
                                             xf is not None and xf.get('flipH') in ('1', 'true'),
                                             xf is not None and xf.get('flipV') in ('1', 'true')))
            identifier = f'{source}-{shape.shape_id}'
            bounds = transform_box(matrix, x, y, w, h)
            item = {'id': identifier, 'kind': kind, 'source': source, 'name': shape.name,
                    'bbox': normalize_box(bounds, *size), 'raw_bbox': [round(number, 1) for number in bounds],
                    'z_path': list(z_path), 'group_path': list(groups), 'rotation_deg': rotation}
            if placeholder is not None:
                item['placeholder'] = placeholder
            if shape.has_table:
                item['kind'] = 'table'
                item['rows'] = [[cell.text for cell in row.cells] for row in shape.table.rows]
                item['text'] = '\n'.join('\t'.join(row) for row in item['rows']).strip()
            elif shape.has_chart:
                item['kind'] = 'chart'
                chart = shape.chart
                item['chart_type'] = chart.chart_type.name
                if chart.has_title:
                    item['text'] = chart.chart_title.text_frame.text
                item['series'] = [series.name for series in chart.series]
            elif shape.has_text_frame and shape.text.strip():
                item['kind'] = 'text'
                item['text'] = shape.text
                item['paragraphs'] = [
                    {'text': p.text, 'indent_level': p.level, 'alignment': p.alignment.name if p.alignment else None,
                     'runs': [{'text': run.text, 'pt': round(run.font.size.pt, 2) if run.font.size else None,
                               'bold': run.font.bold} for run in p.runs]}
                    for p in shape.text_frame.paragraphs
                ]
            if shape._element.tag == qn('p:pic'):
                item['kind'] = 'image'
                try:
                    image = shape.image
                    item['image_asset'] = asset_path(root, document_id, image.blob, image.ext)
                    item['crop'] = [shape.crop_left, shape.crop_top, shape.crop_right, shape.crop_bottom]
                except (AttributeError, ValueError, KeyError) as error:
                    warnings.append(f'{identifier} 图片可能仅有外部链接或不可读 · {error}')
            output.append(item)
            if kind == 'group' and xf is not None:
                origin, extent = xf.find(qn('a:chOff')), xf.find(qn('a:chExt'))
                if origin is None or extent is None:
                    raise ValueError('缺少组合内部坐标。')
                sx, sy = w / int(extent.get('cx')), h / int(extent.get('cy'))
                local = (sx, 0, 0, sy, x-sx*int(origin.get('x')), y-sy*int(origin.get('y')))
                output.extend(pptx_shapes(shape.shapes, size, root, document_id, warnings, source,
                                          compose(matrix, local), z_path, (*groups, identifier)))
        except Exception as error:
            warnings.append(f'{source} 元素 {z_path} ({kind}) · {type(error).__name__} · {error}')
    return output


def extract_slide(deck, page, root, document_id):
    slide = deck.slides[page - 1]
    size = (deck.slide_width, deck.slide_height)
    warnings = []
    elements = []
    layout = slide.slide_layout
    if slide._element.get('showMasterSp') not in ('0', 'false'):
        if layout._element.get('showMasterSp') not in ('0', 'false'):
            elements.extend(pptx_shapes(layout.slide_master.shapes, size, root, document_id, warnings, 'master'))
        elements.extend(pptx_shapes(layout.shapes, size, root, document_id, warnings, 'layout'))
    elements.extend(pptx_shapes(slide.shapes, size, root, document_id, warnings, 'slide'))
    if any(item['kind'] in ('diagram', 'igx_graphic', 'embedded_ole_object', 'media', 'unknown')
           for item in elements):
        warnings.append('部分复合对象只提取外框，内部结构以页面图为依据。')
    return {'geometry': 'pptx_shapes', 'units': 'EMU', 'page_size': list(size), 'elements': elements,
            'layer_model': 'master → layout → slide，每级 z_path 从底到顶，组合按 group_path 嵌套。',
            'hidden': slide._element.get('show') in ('0', 'false'), 'warnings': warnings}


def extract_pdf(page, root, document_id):
    from PIL import Image
    from io import BytesIO
    from pdfplumber.utils import cluster_objects

    x0, top, _, _ = page.bbox
    width, height = float(page.width), float(page.height)
    elements = []
    warnings = []

    def object_key(item):
        return (item.get('object_type'), *(round(float(item[field]), 5) for field in ('x0', 'top', 'x1', 'bottom')),
                item.get('text') or item.get('name'))

    order = defaultdict(list)
    base = page.root_page
    # pdfplumber with the default laparams=None preserves the PDF interpreter's traversal order.
    for index, item in enumerate(base.iter_layout_objects(base.layout._objs)):
        if all(field in item for field in ('x0', 'top', 'x1', 'bottom')):
            order[object_key(item)].append(index)

    def sequence(item):
        indices = order.get(object_key(item), [])
        return indices[0] if len(indices) == 1 else None

    def add(kind, entry, **fields):
        raw = [float(entry['x0'])-x0, float(entry['top'])-top,
               float(entry['x1'])-x0, float(entry['bottom'])-top]
        elements.append({'id': f'pdf-{len(elements) + 1}', 'kind': kind, 'source': 'pdf',
                         'raw_bbox': raw, 'bbox': normalize_box(raw, width, height), **fields})

    words = page.extract_words(return_chars=True)
    upright = [word for word in words if word['upright']]
    lines = [[word] for word in words if not word['upright']]
    for same_height in cluster_objects(upright, 'bottom', tolerance=3):
        group = []
        for word in sorted(same_height, key=lambda item: item['x0']):
            if group:
                previous = group[-1]
                gap = word['x0']-previous['x1']
                threshold = max(0.016*width, 0.7*(previous['bottom']-previous['top']))
                if gap > threshold:
                    lines.append(group)
                    group = []
            group.append(word)
        if group:
            lines.append(group)
    for line in sorted(lines, key=lambda items: (min(item['top'] for item in items), items[0]['x0'])):
        chars = [char for word in line for char in word['chars']]
        sizes = sorted(float(char['size']) for char in chars if str(char['text']).strip())
        layers = [index for char in chars if (index := sequence(char)) is not None]
        bounds = {field: function(word[field] for word in line) for field, function in (
            ('x0', min), ('top', min), ('x1', max), ('bottom', max))}
        add('text', bounds, text=' '.join(word['text'] for word in line).strip(),
            median_font_pt=round(sizes[len(sizes)//2], 2) if sizes else None,
            paint_order=[min(layers), max(layers)] if layers else None)

    for item in page.images:
        fields = {'resource_name': item.get('name'), 'image_asset_type': 'rendered_region'}
        try:
            stream = item['stream']
            blob = stream.get_rawdata()
            if blob.startswith((b'\xff\xd8\xff', b'\x89PNG', b'\x00\x00\x00\x0cjP')):
                with Image.open(BytesIO(blob)) as original:
                    ext = 'jp2' if original.format == 'JPEG2000' else original.format.lower()
                    fields.update(image_asset=asset_path(root, document_id, blob, ext),
                                  image_asset_type='embedded_original')
        except (KeyError, AttributeError, OSError, ValueError, TypeError):
            pass  # Most PDF streams need their PDF color space/mask. Save a rendered crop instead.
        add('image', item, paint_order=sequence(item), **fields)

    for prop, kind in (('rects', 'rect'), ('curves', 'curve'), ('lines', 'line')):
        for drawing in getattr(page, prop):
            add(kind, drawing, paint_order=sequence(drawing), filled=bool(drawing.get('fill')),
                stroked=bool(drawing.get('stroke')))
    if not any(item['kind'] == 'text' for item in elements):
        warnings.append('没有可提取的文字层；可能为扫描件或轮廓文字。')
    if any(item.get('image_asset_type') == 'rendered_region' for item in elements):
        warnings.append('部分 PDF 图像仅有可见区域裁片，遮挡、混色和裁切以原页为准。')
    return {'geometry': 'pdf_objects', 'units': 'PDF pt', 'page_size': [width, height], 'elements': elements,
            'layer_model': 'paint_order 为解释器对象顺序，从底到顶；文本为字符顺序范围。裁切、重复同位元素、遮罩及透明混合可能无法映射。',
            'hidden': False, 'warnings': warnings}


def add_pdf_image_regions(raw, root, document_id, image):
    from io import BytesIO
    from PIL import Image

    with Image.open(image) as raster:
        width, height = raster.size
        for item in raw['elements']:
            if item.get('image_asset_type') != 'rendered_region':
                continue
            coords = [round(max(0, min(1, n)) * (width if i % 2 == 0 else height))
                      for i, n in enumerate(item['bbox'])]
            x0, y0, x1, y1 = coords
            if x0 < x1 and y0 < y1:
                buffer = BytesIO()
                raster.crop(coords).save(buffer, 'PNG')
                item['image_asset'] = asset_path(root, document_id, buffer.getvalue(), 'png')
