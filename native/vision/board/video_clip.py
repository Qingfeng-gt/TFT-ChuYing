"""Optional local video seek and same-slot corroboration for S19 test mode."""
from __future__ import annotations

from collections import Counter
from pathlib import Path
import io
import math
import subprocess
import tempfile
import time

import numpy as np
from PIL import Image

import video_recovery as video
from test_frame import annotate

EXTENSIONS = {'.mp4', '.mkv', '.mov', '.webm'}
OFFSETS = (-.25, .25, -.8, .8)


def read_frame(path: Path, seconds: float) -> Image.Image | None:
    if not math.isfinite(seconds) or seconds < 0:
        raise ValueError('请填写非负的录像秒数')
    try:
        process = subprocess.run([
            'ffmpeg', '-nostdin', '-v', 'error', '-ss', str(seconds),
            '-protocol_whitelist', 'file,pipe', '-i', str(path.resolve()),
            '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-',
        ], capture_output=True, timeout=12, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    except FileNotFoundError as error:
        raise ValueError('读取录像需要本机安装 FFmpeg，或直接选择截图') from error
    except subprocess.TimeoutExpired as error:
        raise ValueError('读取录像超时，请检查录像文件和时间点') from error
    if process.returncode:
        raise ValueError('无法解码录像，请检查文件格式及 FFmpeg')
    if not process.stdout:
        return None
    with Image.open(io.BytesIO(process.stdout)) as image:
        return image.convert('RGB')


def similar(image, other, anchor):
    """Reject cuts and movement even when the same slot still has a bar."""
    x, y = anchor.x, anchor.y
    box = (x - 16, y - 28, x + 16, y + 4)
    a, b = (np.asarray(s.crop(box), dtype=np.float32).ravel() for s in (image, other))
    if np.mean(abs(a - b)) > 32:
        return False
    a -= a.mean()
    b -= b.mean()
    denom = np.linalg.norm(a) * np.linalg.norm(b)
    return denom > 0 and a @ b >= .6 * denom


def supports(ranks, missing):
    """Never replace a disagreeing center-frame identity by a temporal vote."""
    if len(ranks) < 3 or any(len(r) < 2 or r[0]['key'] != ranks[0][0]['key'] for r in ranks):
        return False
    if missing:
        return all(r[0]['score'] >= .45 and r[0]['score'] - r[1]['score'] >= .30 for r in ranks)
    clear = sum(r[0]['score'] >= 3 * r[1]['score'] for r in ranks)
    return clear >= 3 and sum(r[0]['score'] for r in ranks) >= .20 * len(ranks)


def refine(result, center, neighbors, classifier, topk):
    info = result['videoRecovery']
    info.update(temporalAdded=0, temporalConfirmed=0)
    if info.get('skipped') or not neighbors:
        return
    images = {t: im.resize(video.VIDEO_SIZE, Image.Resampling.LANCZOS)
              for t, im in {0: center, **neighbors}.items() if im.size == center.size}
    grids = {t: video.locate(video.green_bars(im)) for t, im in images.items()}
    current = grids[0]
    # One or more other stationary anchors establish the same board.
    valid = [t for t, g in grids.items() if t and sum(
        abs(a.x - current[s].x) < 10 for s, a in g.items() if s in current) >= 2]
    if len(valid) < 2:
        return
    ds = result['detections']
    counts = Counter(d.get('slot') for d in ds)
    existing = {d.get('slot'): d for d in ds}
    state = result.get('fullState') or {}
    visible = {t['name'] for t in (state.get('traits') or {}).get('observedActive', [])}
    added = []
    for slot in sorted(set().union(*(grids[t] for t in valid))):
        old = existing.get(slot)
        zone = result['board' if slot.startswith('R') else 'bench']
        if counts[slot] > 1 or zone.get(slot, {}).get('forge'):
            continue
        if old and (not old.get('uncertain') or not old.get('heroes') or old.get('forge') or old.get('videoConflict')):
            continue
        anchor = current.get(slot) or next(grids[t][slot] for t in valid if slot in grids[t])
        if video._obscured(images[0], anchor):
            continue
        usable = [t for t in valid if abs(grids[t].get(slot, anchor).x - anchor.x) < 10
                  and similar(images[0], images[t], anchor)]
        if (len(usable) < 2 or not any(abs(t) == .25 for t in usable)
                or not any(slot in grids[t] for t in usable)):
            continue
        box = anchor.boxes()[0]
        ranked = classifier.topk(images[0].crop(box), max(2, topk))
        if old and ranked[0]['key'] != old['heroes'][0]['key']:
            continue
        if not old and ranked[0]['score'] < .45:
            continue
        ranks = [ranked] + [classifier.topk(images[t].crop(grids[t].get(slot, anchor).boxes()[0]), 2)
                            for t in usable]
        if not supports(ranks, missing=not old):
            continue
        evidence = [dict(offset=t, predictions=r[:2]) for t, r in zip([0, *usable], ranks)]
        if old:
            old.update(uncertain=False, temporalViews=evidence)
            info['temporalConfirmed'] += 1
        else:
            if slot.startswith('R'):
                for hero in ranked:
                    hero['matchingTraits'] = sorted(visible.intersection(video.traits.get(hero['key'], [])))
            client = video.client_box(box)
            d = dict(slot=slot, score=0, xyxy=client, cropBox=client, heroes=ranked[:topk],
                     source='videoTemporal', temporalViews=evidence, uncertain=False)
            zone[slot] = dict(zone.get(slot, {}), status='occupied', source='videoTemporal')
            added.append(d)
    video._check_neighbors({k: d for k, d in existing.items() if k in video.slots}, current, added, result['board'])
    ds.extend(added)
    info['temporalAdded'] = len(added)


def analyze_clip(pipeline, path, output, seconds, threshold, topk):
    start = time.perf_counter()
    if path.suffix.lower() not in EXTENSIONS or not path.is_file():
        raise ValueError('请选择本机 MP4、MKV、MOV 或 WebM 录像')
    if path.resolve() == output.resolve():
        raise ValueError('输出路径不能覆盖录像')
    center = read_frame(path, seconds)
    if center is None:
        raise ValueError('该时间点读不到画面，请检查是否超出录像时长')
    with tempfile.TemporaryDirectory(prefix='s19-frame-') as temp:
        frame = Path(temp) / 'frame.png'
        center.save(frame)
        result = pipeline.analyze(frame, output, threshold, topk)
    result['image'] = str(path.resolve())
    info = result['videoRecovery']
    info['seconds'] = seconds
    timing = result['timings']['python']
    then = time.perf_counter()
    if not info.get('skipped'):
        neighbors = {}
        for offset in OFFSETS:
            if seconds + offset < 0:
                continue
            image = read_frame(path, seconds + offset)
            if image is not None:
                neighbors[offset] = image
        refine(result, center, neighbors, pipeline.base.hero_classifier, topk)
        if info['temporalAdded']:
            canvas = center.resize(video.CLIENT_SIZE, Image.Resampling.LANCZOS)
            annotate(canvas, result['detections'], result['equipment']).save(output, quality=92)
    timing['neighborMs'] = round((time.perf_counter() - then) * 1000, 1)
    timing['totalMs'] = round((time.perf_counter() - start) * 1000, 1)
    return result
