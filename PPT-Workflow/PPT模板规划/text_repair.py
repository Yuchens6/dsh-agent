"""Locate source lettering before reconstructing editable copy.

OCR supplies geometry only. Displayed wording always comes from approved content.
No interpolation between rows containing glyphs is used for text removal.
"""
from difflib import SequenceMatcher
from functools import lru_cache
import re
import unicodedata

import cv2
import numpy as np
from PIL import ImageFont

VERSION = "ocr-span-inpaint/v3"


@lru_cache(maxsize=1)
def recognizer():
    from rapidocr_onnxruntime import RapidOCR
    return RapidOCR(intra_op_num_threads=2, inter_op_num_threads=2)


def normalized(text):
    return ''.join(c.lower() for c in unicodedata.normalize('NFKC', text) if c.isalnum())


def indexed(text):
    chars, offsets = [], []
    for i, char in enumerate(text):
        value = normalized(char)
        chars.extend(value); offsets.extend([i]*len(value))
    return ''.join(chars), offsets


def span_box(box, text, start, end):
    """A partial OCR block can serve multiple distinct official text rows."""
    _, offsets = indexed(text)
    if start==0 and end==len(offsets): return list(box)
    a, b = offsets[start], offsets[end-1]+1
    x,y,r,bottom = box
    if bottom-y > (r-x)*1.8:
        return [x, round(y+(bottom-y)*a/len(text)), r, round(y+(bottom-y)*b/len(text))]
    return [round(x+(r-x)*a/len(text)), y, round(x+(r-x)*b/len(text)), bottom]


def paths(candidates):
    """Spatially adjacent OCR blocks, including columns and wrapped lines."""
    ordered = sorted(range(len(candidates)), key=lambda i:(candidates[i][0][1], candidates[i][0][0]))
    # Build rows before sorting left-to-right; OCR order is not always reading order.
    bands=[]
    for i in ordered:
        box=candidates[i][0]
        band=next((v for v in reversed(bands) if abs(v[0]-((box[1]+box[3])/2)) < (box[3]-box[1])*.5),None)
        if band is None: bands.append([((box[1]+box[3])/2),[i]])
        else: band[1].append(i)
    order=[i for _,group in bands for i in sorted(group,key=lambda i:candidates[i][0][0])]
    groups=set()
    for start in range(len(order)):
        chain=[]
        for i in order[start:start+12]:
            if chain:
                a,b=candidates[chain[-1]][0],candidates[i][0]
                h=max(a[3]-a[1],b[3]-b[1])
                same_row=abs((a[1]+a[3]-b[1]-b[3])/2)<h*.6 and 0<=b[0]-a[2]<h*6
                next_row=0<=b[1]-a[3]<h*2.5 and abs(a[0]-b[0])<h*3
                if not (same_row or next_row): break
            chain.append(i);groups.add(tuple(chain))
    # Column-wise alternatives avoid interleaved rows in a neighboring column.
    for start in ordered:
        chain=[start]
        for _ in range(11):
            a=candidates[chain[-1]][0]; h=a[3]-a[1]
            options=[i for i in ordered if i not in chain and 0<=candidates[i][0][1]-a[3]<h*2.5
                     and abs(candidates[i][0][0]-a[0])<h*2]
            if not options: break
            chain.append(min(options,key=lambda i:candidates[i][0][1]));groups.add(tuple(chain))
    return groups


def match_fragment(fragment, candidates, groups, claimed, hint):
    target,_=indexed(fragment); proposals=[]
    if not target: raise ValueError('TEXT_GEOMETRY_REQUIRED: empty lettering fragment')
    for group in groups:
        pieces=[]; valid=True
        for i in group:
            value,_=indexed(candidates[i][1]);available=[j for j in range(len(value)) if (i,j) not in claimed]
            if not available:valid=False;break
            # A multi-block match only joins whole free blocks. Substrings are
            # considered independently so used spans are never silently reused.
            if len(group)>1 and len(available)!=len(value):valid=False;break
            if len(group)>1:pieces.append((i,0,len(value)))
        if len(group)>1:
            if valid:proposals.append(pieces)
            continue
        i=group[0];value,_=indexed(candidates[i][1]);
        if not valid:continue
        for found in re.finditer(re.escape(target),value):
            proposals.append([(i,found.start(),found.end())])
        runs=[];begin=None
        for j in range(len(value)+1):
            if j<len(value) and (i,j) not in claimed:
                if begin is None:begin=j
            elif begin is not None:runs.append((begin,j));begin=None
        for a,b in runs:
            proposals.append([(i,a,b)])
            block=SequenceMatcher(None,target,value[a:b],autojunk=False).find_longest_match()
            if block.size:
                origin=a+block.b-block.a
                for delta in (-2,0,2):
                    lo=max(a,origin+delta);hi=min(b,lo+len(target))
                    if hi>lo:proposals.append([(i,lo,hi)])
    best=None
    for pieces in proposals:
        if any((i,j) in claimed for i,a,b in pieces for j in range(a,b)):continue
        observed=''.join(indexed(candidates[i][1])[0][a:b] for i,a,b in pieces)
        score=SequenceMatcher(None,target,observed,autojunk=False).ratio()
        first=candidates[pieces[0][0]][0]
        distance=((first[0]-hint[0])**2+(first[1]-hint[1])**2)**.5
        rank=(score,-distance,-len(pieces))
        if best is None or rank>best[0]:best=(rank,pieces,observed)
    if best is None or best[0][0]<.64:
        raise ValueError('TEXT_GEOMETRY_REQUIRED: '+str({'expected':fragment,'best_ocr':best[2] if best else '',
                         'similarity':round(best[0][0],3) if best else 0,'recovery':'Check current content binding and actual line breaks; do not rewrite source copy or lower thresholds'}))
    _, pieces,observed=best
    for i,a,b in pieces:claimed.update((i,j) for j in range(a,b))
    return pieces,observed


def align_text(image, lines, rows, protected, font_path):
    pixels = cv2.cvtColor(np.asarray(image.convert("RGB")), cv2.COLOR_RGB2BGR)
    detections, _ = recognizer()(pixels)
    candidates = []

    def include(found, origin=(0, 0), local=False):
        for polygon, text, confidence in found or []:
            if float(confidence) < 0.5:
                continue
            points = np.asarray(polygon) + np.asarray(origin)
            x, y = points.min(axis=0); r, b = points.max(axis=0)
            box = [max(0, int(x)-3), max(0, int(y)-3), min(image.width, int(r)+4), min(image.height, int(b)+4)]
            if box[2] <= box[0] or box[3] <= box[1]:
                continue
            if any(max(box[0],p[0]) < min(box[2],p[2]) and max(box[1],p[1]) < min(box[3],p[3]) for p in protected):
                continue
            # A crop must not create a second owner for letters already located
            # by the page OCR, including a substring of a larger used block.
            if local and any(
                max(0,min(box[2],old[2])-max(box[0],old[0])) *
                max(0,min(box[3],old[3])-max(box[1],old[1])) >
                .5 * min((box[2]-box[0])*(box[3]-box[1]), (old[2]-old[0])*(old[3]-old[1]))
                for old, _ in candidates):
                continue
            candidates.append((box, text))

    include(detections)
    cropped = set()
    claimed = set(); result = {}; groups=paths(candidates)
    # Reserve distinctive long phrases first; short repeated labels must not
    # consume the same OCR letters needed by a complete paragraph.
    for row in sorted(rows,key=lambda r:len(normalized(lines[r['line']-1])),reverse=True):
        text = lines[row["line"]-1]
        cuts = row.get("break_after", [])
        if cuts!=sorted(set(cuts)) or any(not 0<c<len(text) for c in cuts):
            raise ValueError('Invalid supplied line breaks')
        # Submitted breaks are layout hints, not OCR ownership boundaries. Match
        # the complete official row first; stale/manual cuts otherwise consume
        # letters before the remaining part can be associated with its block.
        fragments = [text]
        boxes=[];sizes=[];parts=[]
        for number,fragment in enumerate(fragments):
            hint=row['boxes'][min(number,len(row['boxes'])-1)]
            try:
                pieces,observed=match_fragment(fragment,candidates,groups,claimed,hint)
            except ValueError as failure:
                if not str(failure).startswith('TEXT_GEOMETRY_REQUIRED:'):
                    raise
                # Small labels can be missed on the full page. Re-run the same
                # OCR on real pixels near the model's hints, never treating a
                # hint or the approved string itself as recognition evidence.
                for left,top,right,bottom in row['boxes']:
                    if not all(np.isfinite(v) for v in (left,top,right,bottom)) or right<=left or bottom<=top:
                        continue
                    margin=max(16, round((bottom-top)*.25))
                    area=(max(0,int(left)-margin),max(0,int(top)-margin),
                          min(image.width,int(right)+margin),min(image.height,int(bottom)+margin))
                    l,t,r,b=area
                    if r<=l or b<=t or area in cropped:
                        continue
                    cropped.add(area)
                    found,_=recognizer()(pixels[t:b,l:r])
                    include(found,(l,t),local=True)
                groups=paths(candidates)
                pieces,observed=match_fragment(fragment,candidates,groups,claimed,hint)
            value, offsets=indexed(fragment)
            matched=SequenceMatcher(None,value,observed,autojunk=False).get_matching_blocks()
            consumed=0;begin=0
            for j,(i,a,b) in enumerate(pieces):
                consumed+=b-a
                if j==len(pieces)-1:end=len(fragment)
                else:
                    positions=[m.a+k for m in matched for k in range(m.size) if m.b+k<consumed]
                    cut=max(positions)+1 if positions else round(len(value)*consumed/max(1,len(observed)))
                    end=offsets[min(cut,len(offsets)-1)] if cut<len(offsets) else len(fragment)
                if end<=begin:raise ValueError('TEXT_GEOMETRY_REQUIRED: ambiguous OCR span segmentation')
                part=fragment[begin:end];begin=end
                box=span_box(candidates[i][0],candidates[i][1],a,b)
                # Vertical title lettering becomes native individual glyph boxes;
                # it is not squeezed into one narrow horizontal text box.
                if box[3]-box[1]>(box[2]-box[0])*1.8 and len(part)>1:
                    height=(box[3]-box[1])/len(part)
                    for k,char in enumerate(part):
                        boxes.append([box[0],round(box[1]+k*height),box[2],round(box[1]+(k+1)*height)])
                        parts.append(char)
                else:boxes.append(box);parts.append(part)
        for fragment,box in zip(parts,boxes):
            width, height = box[2]-box[0], box[3]-box[1]
            # Keep the observed visual scale rather than an unchecked model font size.
            size = max(12, height-6)
            while size > 12:
                font = ImageFont.truetype(str(font_path), size)
                if font.getlength(fragment) <= width-4: break
                size -= 1
            sizes.append(size)
        lengths=[];position=0
        for part in parts[:-1]:position+=len(part);lengths.append(position)
        result[row['line']]={**row,"boxes":boxes,"erase":boxes,"break_after":lengths,"size":min(sizes),"geometry_source":VERSION}
    result=[result[row['line']] for row in rows]
    # Generated pages sometimes place a prefix such as “原文” in a separate OCR
    # box. The approved editable line already contains it; leaving that box
    # would duplicate the prefix. Keep unrelated labels and evidence untouched.
    if result:
        result[0]["extra_erase"] = [box for i,(box,text) in enumerate(candidates)
                                    if not any((i,j) in claimed for j in range(len(normalized(text)))) and normalized(text) and
                                    any(normalized(text) in normalized(line) for line in lines)]
    return result


def remove_lettering(pixels, boxes, protected=()):
    """Repair only dark/colored strokes in measured glyph boxes, preserving other pixels."""
    mask = np.zeros(pixels.shape[:2], dtype=np.uint8)
    for x,y,r,b in boxes:
        if not 0 <= x < r <= pixels.shape[1] or not 0 <= y < b <= pixels.shape[0]:
            raise ValueError("Invalid lettering bounds")
        section = pixels[y:b,x:r]
        # This route supports dark lettering on a light background. Other designs
        # must supply a clean background; never silently wipe a photographic region.
        luminance = cv2.cvtColor(section, cv2.COLOR_RGB2GRAY)
        if np.percentile(luminance, 80) < 205:
            raise ValueError("CLEAN_BACKGROUND_REQUIRED: lettering is not on a light background")
        strokes = (luminance < 205).astype(np.uint8)*255
        strokes = cv2.dilate(strokes, np.ones((3,3), np.uint8), iterations=1)
        mask[y:b,x:r] |= strokes
    for x,y,r,b in protected:
        if mask[y:b,x:r].any():
            raise ValueError("Lettering mask intersects protected artwork")
    if not mask.any(): return pixels.copy()
    repaired = cv2.inpaint(pixels, mask, 3, cv2.INPAINT_TELEA)
    # Enforce exact preservation of every pixel outside the mask.
    return np.where(mask[...,None] != 0, repaired, pixels)
