"""S19 screenshot recovery on a 480-line reference grid. No frame history or labels."""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass

import numpy as np
from PIL import Image

from board_review import slots, traits

VIDEO_SIZE = (852, 480)
CLIENT_SIZE = (1280, 720)


@dataclass(frozen=True)
class Anchor:
    x: int
    y: int
    bar_x: int
    bar_y: int

    def boxes(self):
        # Center on the body. Also sample a tighter view without most of the
        # health bar and an expanded view for larger units and edge effects.
        x, y = self.x, self.y
        return [
            (x - 24, y - 44, x + 24, y + 9),
            (x - 19, y - 35, x + 19, y + 3),
            (x - 27, y - 48, x + 27, y + 6),
            (x - 22, y - 36, x + 22, y + 8),
        ]

    def tall_boxes(self):
        # At high star levels the head may sit outside the usual body crop.
        x, y, h = self.x, self.y, self.bar_y
        return [
            (x - 30, h, x + 30, y + 4),
            (x - 26, h, x + 26, y + 8),
            (x - 25, h + 7, x + 25, y + 1),
            (x - 31, h - 4, x + 31, y + 8),
        ]


def client_box(box):
    return [round(n * CLIENT_SIZE[i % 2] / VIDEO_SIZE[i % 2]) for i, n in enumerate(box)]


def _mean_line(pixels, width=27):
    summed = np.pad(pixels.cumsum(axis=1, dtype=np.int32), ((0, 0), (1, 0)))
    return (summed[:, width:] - summed[:, :-width]) / np.float32(width)


def _short_lines(g, green):
    """A smaller window tolerates JPEG color bleeding along the ends of a bar."""
    def mean(values):
        # Leave line centers aligned with the longer 27-pixel templates.
        return _mean_line(values, 23)[:, 2:-2]

    peak = mean(g)
    chroma = mean(green)
    above = np.minimum.reduce([np.roll(peak, i, 0) for i in (1, 2, 3)])
    below = np.minimum.reduce([np.roll(peak, -i, 0) for i in (1, 2, 3)])
    fraction = mean((green > 10) & (g > 100))
    mask = ((peak > 115) & (chroma > 12) & (fraction > .6) & (above < 113) & (below < 92)
            & (peak - above > 35) & (peak - below > 55))
    return mask, 3 * peak - below - above + chroma + 50 * fraction


def green_bars(image: Image.Image) -> list[tuple[int, int]]:
    """Find narrow green lines with a dark backing. Reject wide/tall player nameplates."""
    if image.size != VIDEO_SIZE:
        raise ValueError('Expected a normalized 852x480 image')
    rgb = np.asarray(image, dtype=np.int16)[108:338, 140:667]
    r, g, b = rgb.transpose(2, 0, 1)
    green = g - np.maximum(r, b)
    peak = _mean_line(g)
    chroma = _mean_line(green)
    fraction = _mean_line((green > 28) & (g > 115))
    above = np.minimum(np.roll(peak, 1, 0), np.roll(peak, 2, 0))
    below = np.minimum(np.roll(peak, -2, 0), np.roll(peak, -3, 0))
    mask = ((peak > 122) & (chroma > 58) & (fraction > .68) &
            (peak - above > 34) & (peak - below > 66) & (below < 91))
    # Washed-out recordings keep a high-contrast two-sided outline even
    # when the green channel is only slightly brighter than red and blue.
    pale = ((peak > 135) & (chroma > 14) & (_mean_line((green > 6) & (g > 110)) > .70)
            & (peak - above > 42) & (peak - below > 72) & (below < 90) & (above < 115))
    short, fallback_quality = _short_lines(g, green)
    strong = mask | pale
    valid = strong | short
    valid[:4] = valid[-4:] = False
    quality = peak - below + .65 * (peak - above) + chroma + 75 * fraction
    # Prefer full-width, saturated peaks. Suppress duplicates across templates.
    quality = np.where(strong, quality + 1000 * (1 + mask.astype(int)), fallback_quality)
    ys, xs = np.nonzero(valid)
    points = []
    strong_count = 0
    for i in np.argsort(-quality[ys, xs]):
        row, col = int(ys[i]), int(xs[i]) + 13
        x, y = col + 140, row + 108
        # A player bar can be as green as a unit bar, but has a broad plateau.
        profile = g[row - 3:row + 4, col - 11:col + 12].mean(axis=1)
        if np.count_nonzero(profile > max(120., profile[3] * .75)) >= 4:
            continue
        full = strong[row, col - 13]
        if not mask[row, col - 13]:
            # Reject long, continuous lines (tooltips, player nameplates).
            if col < 26 or col + 26 > g.shape[1]:
                continue
            sides = g[row, col - 26:col - 17], g[row, col + 17:col + 26]
            ends = sum(side.mean() < profile[3] - 12 for side in sides)
            if full and ends < 2:
                continue
            if not full and (not ends or min(profile[4:6]) > 75):
                continue
        if not any(abs(x - px) < 24 and abs(y - py) < 6 for px, py in points):
            points.append((x, y))
            strong_count += int(full)
            if len(points) > len(slots):
                return []  # Too many peaks to be a friendly board.
    # Two uncertain UI edges on their own do not establish a grid.
    return points if strong_count >= 2 or len(points) >= 3 else []


def locate(points: list[tuple[int, int]]) -> dict[str, Anchor]:
    """Fit a shared horizontal shift and health bar height before assigning to slots."""
    if not 2 <= len(points) <= len(slots):
        return {}
    names = list(slots)
    bench = np.array([name.startswith('SLOT_') for name in names])
    col = np.array([int(name[-1]) for name in names]) - np.where(bench, 5, 4)
    sx = np.array([slots[s]['x'] for s in names]) * VIDEO_SIZE[0] / CLIENT_SIZE[0]
    sy = np.array([slots[s]['y'] for s in names]) * VIDEO_SIZE[1] / CLIENT_SIZE[1]
    sx += col * np.where(bench, 1.8, 1.2)
    shifts, heights = np.meshgrid(np.arange(-12, 25, 2), np.arange(33, 65, 3))
    shifts, heights = shifts.reshape(-1, 1, 1), heights.reshape(-1, 1, 1)
    x, y = np.array(points, dtype=float).T
    dx = sx + shifts - x[:, None]
    distance = sy - y[:, None]
    dy = distance - np.where(bench, .68 * heights + 7, heights)
    cost = (dx / 15)**2 + (dy / 22)**2
    invalid = np.where(bench, (distance < 21) | (distance > 61), (distance < 16) | (distance > 84))
    cost += 10 * invalid
    fit = np.maximum(0, 1 - cost.min(axis=2) * .62).sum(axis=1)
    best = np.argmax(fit - .0004 * shifts.ravel()**2 - .00035 * (heights.ravel() - 43)**2)
    pairs = {}
    for (cx, cy), row in zip(points, cost[best]):
        i = int(row.argmin())
        if row[i] > 1.57 or np.partition(row, 1)[1] - row[i] < .18:
            continue
        if i not in pairs or row[i] < pairs[i][0]:
            pairs[i] = (row[i], cx, cy)
    if len(pairs) < 2:
        return {}
    return {names[i]: Anchor(round(x - col[i] * 1.5), round(sy[i]), x, y)
            for i, (_, x, y) in pairs.items()}


def stable(ranks: list[list[dict]]) -> bool:
    """A common top pick alone is not sufficient on blurry or occluded crops."""
    if len(ranks) != 4 or any(len(r) < 2 for r in ranks):
        return False
    key = ranks[0][0].get('key')
    if not key or not all(r[0]['key'] == key for r in ranks):
        return False
    margins = sum(r[0]['score'] >= 3 * r[1]['score'] for r in ranks)
    return margins >= 3 and sum(r[0]['score'] for r in ranks) >= 4 * .30


def read_anchor(image, anchor, classifier, topk):
    boxes = anchor.boxes()
    first = classifier.topk(image.crop(boxes[0]), max(2, topk))
    if first[0]['score'] >= .65 and first[0]['score'] - first[1]['score'] >= .40:
        return boxes, [first], True
    if anchor.y - anchor.bar_y >= 56:
        tall = anchor.tall_boxes()
        large = classifier.topk(image.crop(tall[0]), max(2, topk))
        if large[0]['score'] > max(.30, first[0]['score']):
            ranks = [large] + [classifier.topk(image.crop(box), 2) for box in tall[1:]]
            if stable(ranks):
                return tall, ranks, True
    ranks = [first] + [classifier.topk(image.crop(box), 2) for box in boxes[1:]]
    return boxes, ranks, stable(ranks)


def _obscured(image, anchor):
    # A shop tooltip may leave a complete green bar above a dark panel.
    x, y = anchor.x, anchor.y
    body = np.asarray(image.crop((x - 14, y - 23, x + 14, y + 3)))
    return np.mean(body.max(axis=2) < 48) > .65


def _overlap(a, b):
    x, y, u, v = a
    l, t, r, bottom = b
    area = min((u - x) * (v - y), (r - l) * (bottom - t))
    return area > 0 and max(0, min(u, r) - max(x, l)) * max(0, min(v, bottom) - max(y, t)) > .4 * area


def _align_bench(detections, anchors, bench, counts):
    """An offset camera may map a native detection one bench slot too far.
    Only move to a free neighbor if both bars are visible and the detector
    lies directly below the other bar. Re-read the vacated slot separately.
    """
    for d in detections:
        slot = d.get('slot')
        if (slot not in anchors or not slot.startswith('SLOT_') or counts[slot] != 1
                or d.get('forge') or not d.get('heroes') or d.get('source') == 'healthBar'):
            continue
        cell = bench.get(slot, {})
        if cell.get('healthBar') or cell.get('forge'):
            continue
        left, _, right, bottom = d['xyxy']
        x = (left + right) / 2 * VIDEO_SIZE[0] / CLIENT_SIZE[0]
        y = (bottom - 7) * VIDEO_SIZE[1] / CLIENT_SIZE[1]
        if abs(x - anchors[slot].x) < 33 or abs(y - anchors[slot].y) > 18:
            continue
        for neighbor, a in anchors.items():
            if (not neighbor.startswith('SLOT_') or counts[neighbor] or abs(x - a.x) > 14
                    or abs(int(neighbor[-1]) - int(slot[-1])) != 1 or bench.get(neighbor, {}).get('forge')):
                continue
            counts[slot] -= 1
            counts[neighbor] += 1
            d.update(originalSlot=slot, slot=neighbor)
            bench[neighbor] = dict(bench.get(neighbor, {}), status='occupied', source='videoAligned')
            bench[slot] = dict(status='unknown', reason='videoAligned')
            break


def _check_neighbors(existing, anchors, added, board):
    # One weak detector box can fall into the row above its own bar. Keep
    # its raw box for review, but don't count a second copy as confirmed.
    for slot, d in existing.items():
        if (not slot.startswith('R') or slot in anchors or not d.get('heroes')
                or board.get(slot, {}).get('healthBar') or d.get('score', 0) >= .50):
            continue
        for other in added:
            if (other['slot'].startswith('R') and not other['uncertain']
                    and d['heroes'][0]['key'] == other['heroes'][0]['key']
                    and _overlap(d['xyxy'], other['xyxy'])):
                d.update(uncertain=True, videoConflict=other['slot'])
                break


def recover(result: dict, image: Image.Image, classifier, topk: int) -> None:
    """Augment only the outer result, leaving the native fullState untouched."""
    state = result.get('fullState') or {}
    phase = (state.get('phase') or {}).get('value')
    info = result['videoRecovery'] = dict(phase=phase, anchors=0, added=0, confirmed=0)
    detections = result['detections']
    counts = Counter(d.get('slot') for d in detections)
    if result.get('fullStateError') or result.get('recoveryError'):
        info['skipped'] = 'error'
    elif phase not in (None, 'planning', 'unknown', 'UNKNOWN'):
        info['skipped'] = 'phase'
    elif image.height < 360 or abs(image.width / image.height - 16 / 9) > .025:
        info['skipped'] = 'size'
    for d in detections:
        slot = d.get('slot')
        if d.get('heroes') and ('skipped' in info or slot not in slots or counts[slot] != 1):
            d['uncertain'] = True
    if 'skipped' in info:
        return
    if image.size != VIDEO_SIZE:
        image = image.resize(VIDEO_SIZE, Image.Resampling.LANCZOS)
    anchors = locate(green_bars(image))
    info['anchors'] = len(anchors)
    if not anchors:
        if phase != 'planning':
            info['skipped'] = 'noGrid'
            for d in detections:
                if d.get('heroes'):
                    d['uncertain'] = True
        return

    _align_bench(detections, anchors, result['bench'], counts)
    existing = {d['slot']: d for d in detections if d.get('slot') in slots}
    visible = {t['name'] for t in (state.get('traits') or {}).get('observedActive', [])}
    added = []
    for slot, anchor in anchors.items():
        zone = result['board' if slot.startswith('R') else 'bench']
        cell = zone.get(slot, {})
        old = existing.get(slot)
        if counts[slot] > 1 or cell.get('forge') or (old and old.get('forge')):
            continue
        if _obscured(image, anchor):
            if old and old.get('heroes'):
                old.update(uncertain=True, videoConflict='occluded')
            continue
        if old and (not old.get('uncertain') or not old.get('heroes')):
            continue
        boxes, ranks, accepted = read_anchor(image, anchor, classifier, topk)
        first = ranks[0]
        evidence = [dict(box=client_box(box), predictions=rank[:2]) for box, rank in zip(boxes, ranks)]
        if old:
            old['videoViews'] = evidence
            # An independently placed detector crop can be clearer than
            # the bar crop. Require the latter to support the same hero.
            native = [old['heroes'], *(v['predictions'] for v in old.get('multiView', []))]
            if old.get('score', 0) >= .50 and stable(native):
                accepted = True
            if accepted and old['heroes'][0]['key'] == first[0]['key']:
                old.update(uncertain=False, videoAgreement=True)
                info['confirmed'] += 1
            continue

        if slot.startswith('R'):
            for hero in first:
                hero['matchingTraits'] = sorted(visible.intersection(traits.get(hero['key'], [])))
        box = client_box(boxes[0])
        detection = dict(slot=slot, source='videoBar', score=0, xyxy=box, cropBox=box,
                         heroes=first[:topk], uncertain=not accepted, videoViews=evidence)
        zone[slot] = dict(cell, status='occupied', source='videoBar', reason='videoBar')
        added.append(detection)
    info['added'] = len(added)
    _check_neighbors(existing, anchors, added, result['board'])
    detections.extend(added)
