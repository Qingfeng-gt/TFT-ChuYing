"""在留出帧上评估棋盘占位模型，并生成虚拟棋盘报告。

只在验证集上选阈值，再在测试集上统计格子命中 / 漏检 / 误报。
需要先构建 `board-pilot.exe`（见 board/README.md）。

运行：
    python native/vision/board/evaluate.py
    python native/vision/board/evaluate.py --image path/to/frame.png
"""
from __future__ import annotations

import argparse
import html
import json
import statistics
import subprocess
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
EVAL = HERE / 'eval'
TRUTH = EVAL / 'truth.json'
MODEL = HERE / 'model' / 'friendly-unit.onnx'
GEO = HERE / 'geometry.json'
OUT = EVAL / 'results'
GRID = [.10, .15, .20, .25, .30, .35, .40, .45, .50, .55, .60, .65, .70, .75, .80, .85, .90]


def find_exe(explicit: str | None) -> Path:
    if explicit:
        path = Path(explicit)
        if not path.is_file():
            raise SystemExit(f'找不到 board-pilot.exe: {path}')
        return path
    local = HERE.parent / '.local'
    candidates = [local / 'board' / 'board-pilot.exe']
    selected = local / 'selected-runtime.txt'
    if selected.is_file():
        runtime = selected.read_text(encoding='ascii').strip()
        candidates.insert(0, local / f'bin-{runtime}' / 'board-pilot.exe')
    candidates.extend(sorted(local.glob('bin-*/board-pilot.exe')))
    for path in candidates:
        if path.is_file():
            return path
    raise SystemExit('找不到 board-pilot.exe，请先运行 native/vision/setup-board-detector.ps1')


def infer(exe: Path, frames: list[dict], thresholds: list[float]) -> list[dict]:
    requests = []
    for frame in frames:
        path = Path(frame['imagePath'])
        if not path.is_absolute():
            path = (EVAL / path).resolve()
        for threshold in thresholds:
            requests.append({
                'version': 1, 'id': f'{frame["id"]}@{threshold:.2f}', 'method': 'observe',
                'params': {'imagePath': str(path), 'threshold': threshold},
            })
    completed = subprocess.run(
        [str(exe), str(MODEL), str(GEO)],
        input=''.join(json.dumps(request, ensure_ascii=False) + '\n' for request in requests),
        capture_output=True, text=True, encoding='utf-8', check=True, timeout=180,
    )
    responses = [json.loads(line) for line in completed.stdout.splitlines()]
    if [value['id'] for value in responses] != [request['id'] for request in requests]:
        raise RuntimeError('NDJSON request/response mismatch')
    for response in responses:
        if 'error' in response:
            raise RuntimeError(response)
    return responses


def hits(result: dict, region: str) -> set[str]:
    return {key for key, value in result[region].items() if value['status'] == 'occupied'}


def tally(pairs: list[tuple[dict, dict]]) -> dict:
    result = {}
    for region in ('board', 'bench'):
        scores = dict(tp=0, fp=0, fn=0)
        for frame, response in pairs:
            truth = {obj['slot'] for obj in frame['objects'] if obj['slot'].startswith('SLOT_') == (region == 'bench')}
            predicted = hits(response, region)
            scores['tp'] += len(truth & predicted)
            scores['fp'] += len(predicted - truth)
            scores['fn'] += len(truth - predicted)
        result[region] = scores
    result['total'] = {key: result['board'][key] + result['bench'][key] for key in ('tp', 'fp', 'fn')}
    return result


def f1(metrics: dict) -> float:
    a, b, c = (metrics['total'][key] for key in ('tp', 'fp', 'fn'))
    return 2 * a / max(1, 2 * a + b + c)


def render(frame: dict, result: dict, target: Path) -> None:
    dark, panel, teal, grey, light, amber = '#121c2b', '#1c2b3d', '#58f5cc', '#9eb0c7', '#e8f0f7', '#ffba6e'
    fonts = Path('C:/Windows/Fonts')
    regular, bold = fonts / 'segoeui.ttf', fonts / 'segoeuib.ttf'
    font = lambda size, b=False: ImageFont.truetype(str(bold if b else regular), size)
    canvas = Image.new('RGB', (1260, 555), dark)
    draw = ImageDraw.Draw(canvas)
    text = lambda x, y, value, fill=light, size=17, b=False: draw.text((x, y), value, fill=fill, font=font(size, b))
    text(22, 15, 'S19  /  SINGLE-FRAME BOARD SCAN', teal, 23, True)
    board, bench = hits(result, 'board'), hits(result, 'bench')
    text(22, 50, f'{frame["id"]}  ·  ONNX Runtime CPU  ·  {result["timings"]["totalMs"]:.0f} ms  ·  '
                 f'confidence ≥ {result["threshold"]:.2f}', grey)
    image_path = Path(frame['imagePath'])
    if not image_path.is_absolute():
        image_path = (EVAL / image_path).resolve()
    left, top, right, bottom = json.loads(GEO.read_text(encoding='utf-8'))['roi']
    with Image.open(image_path) as image:
        canvas.paste(image.crop((left, top, right, bottom)), (22, 101))
    for detection in result['detections']:
        a, c, e, g = detection['xyxy']
        x, y = detection['anchor']
        slot = detection['slot']
        color = teal if slot else amber
        draw.rectangle((a - left + 22, c - top + 101, e - left + 22, g - top + 101), outline=color, width=2)
        x, y = x - left + 22, y - top + 101
        draw.ellipse((x - 3, y - 3, x + 3, y + 3), fill=color)
        label = (slot or '?').replace('SLOT_', 'B').replace('_', '') + f' {detection["score"]:.2f}'
        box_x, box_y = a - left + 22, max(103, c - top + 83)
        width = font(13, True).getlength(label)
        draw.rectangle((box_x, box_y, box_x + width + 8, box_y + 18), fill=dark)
        text(box_x + 4, box_y, label, color, 13, True)
    draw.rounded_rectangle((794, 101, 1238, 491), radius=12, fill=panel)
    text(816, 121, 'VIRTUAL BOARD', light, 20, True)
    text(816, 151, f'{len(board)} board  /  {len(bench)} bench  ·  Identity unknown', grey, 15)
    for row in range(1, 5):
        for col in range(1, 8):
            x = 834 + (col - 1) * 55 + (row % 2 == 0) * 26
            y = 208 + (row - 1) * 49
            slot = f'R{row}_C{col}'
            occupied = slot in board
            vertices = [(x, y - 20), (x + 21, y - 10), (x + 21, y + 10), (x, y + 20), (x - 21, y + 10), (x - 21, y - 10)]
            draw.polygon(vertices, fill='#22695c' if occupied else dark, outline=teal if occupied else '#3c526b', width=2)
            text(x - 13, y - 9, f'{row}:{col}', light if occupied else grey, 13, occupied)
    text(816, 399, 'BENCH', grey, 15, True)
    for col in range(1, 10):
        x, y = 829 + (col - 1) * 45, 451
        occupied = f'SLOT_{col}' in bench
        draw.rounded_rectangle((x - 16, y - 16, x + 16, y + 16), radius=6,
                               fill='#22695c' if occupied else dark, outline=teal if occupied else '#3c526b', width=2)
        text(x - 4, y - 10, str(col), light if occupied else grey, 14, occupied)
    text(22, 514, 'Teal: mapped detection     Amber: unmapped detection     Dark slot: unknown, not confirmed empty', grey, 16)
    canvas.save(target, quality=92)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--image', type=Path)
    parser.add_argument('--threshold', type=float)
    parser.add_argument('--exe')
    args = parser.parse_args()

    exe = find_exe(args.exe)
    OUT.mkdir(parents=True, exist_ok=True)
    if args.image:
        threshold = args.threshold
        if threshold is None:
            summary = OUT / 'summary.json'
            threshold = json.loads(summary.read_text(encoding='utf-8'))['threshold'] if summary.is_file() else 0.35
        frame = {'id': 'single-image', 'imagePath': str(args.image.resolve(strict=True))}
        response, = infer(exe, [frame], [threshold])
        render(frame, response['result'], OUT / 'single-image.jpg')
        print(json.dumps(response, ensure_ascii=False))
        return

    frames = json.loads(TRUTH.read_text(encoding='utf-8'))
    validation = [frame for frame in frames if frame['split'] == 'val']
    test = [frame for frame in frames if frame['split'] == 'test']
    if not validation or not test:
        raise SystemExit('truth.json 需要同时包含 val 和 test 帧')

    val_results = {value['id']: value['result'] for value in infer(exe, validation, GRID)}
    key = lambda frame, threshold: f'{frame["id"]}@{threshold:.2f}'
    calibration = [
        {'threshold': threshold, 'counts': tally([(frame, val_results[key(frame, threshold)]) for frame in validation])}
        for threshold in GRID
    ]
    threshold = max(calibration, key=lambda item: (f1(item['counts']), item['threshold']))['threshold']
    test_results = infer(exe, test, [threshold])
    pairs = list(zip(test, [value['result'] for value in test_results]))
    counts = tally(pairs)

    detail, cards = [], []
    for frame, result in pairs:
        name = f'{frame["id"]}.jpg'
        render(frame, result, OUT / name)
        truth = {obj['slot'] for obj in frame['objects']}
        predicted = hits(result, 'board') | hits(result, 'bench')
        delta = {
            'id': frame['id'], 'truth': sorted(truth), 'predicted': sorted(predicted),
            'missed': sorted(truth - predicted), 'extra': sorted(predicted - truth),
            'unmapped': [item['unmappedReason'] for item in result['detections'] if item['slot'] is None],
        }
        detail.append(delta)
        line = lambda key: html.escape(', '.join(delta[key]) or '—')
        cards.append(f'<section><h2>{frame["id"]}</h2><img src="{name}" alt="{frame["id"]} virtual board">'
                     f'<p>漏检格：{line("missed")}　误报格：{line("extra")}　未落格：{line("unmapped")}</p></section>')

    summary = {
        'threshold': threshold, 'counts': counts, 'validation': calibration,
        'testFrames': len(test), 'testGroups': len({frame['group'] for frame in test}),
        'medianTotalMs': statistics.median(result['timings']['totalMs'] for _, result in pairs),
        'details': detail,
    }
    (OUT / 'observations.ndjson').write_text(''.join(json.dumps(result, ensure_ascii=False) + '\n' for result in test_results),
                                             encoding='utf-8')
    (OUT / 'summary.json').write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding='utf-8')
    stats = '；'.join(f'{region}: {value["tp"]} 命中 / {value["fn"]} 漏检 / {value["fp"]} 误报'
                     for region, value in (('棋盘', counts['board']), ('备战席', counts['bench'])))
    (OUT / 'report.html').write_text(
        '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        '<title>S19 单帧虚拟棋盘</title><style>body{margin:0;background:#101827;color:#e8f0f7;font:16px system-ui}'
        'main{max-width:1260px;margin:auto;padding:28px 18px}h1{font-size:32px}section{margin-top:30px;'
        'background:#1c2b3d;border-radius:12px;padding:12px}h2,p{margin:12px}img{display:block;width:100%;height:auto;border-radius:7px}'
        '</style><main><h1>S19 单帧虚拟棋盘</h1>'
        f'<p>{stats}。阈值 {threshold:.2f}（只在验证集挑选）。</p>'
        '<p>测试为同一留出对局的三张截图，不代表跨对局准确率。只识别占位，深色格表示未知，不是确认空格。</p>'
        + ''.join(cards) + '</main></html>', encoding='utf-8')
    print(json.dumps({key: value for key, value in summary.items() if key != 'validation'}, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
