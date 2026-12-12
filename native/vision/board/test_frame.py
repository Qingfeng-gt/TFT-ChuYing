"""在单张 1280×720 截图上测试原生识别模型。

流程：
1. board-pilot 检测棋盘 / 备战席棋子占位；
2. 对每个检测框裁图，跑 heroes.onnx 做英雄身份分类；
3. 对左侧装备栏 10 格裁图，跑 equipment.onnx 做装备分类；
4. 输出 JSON 和叠框图。

运行：
    python -X utf8 native/vision/board/test_frame.py path/to/frame.png
    python -X utf8 native/vision/board/test_frame.py path/to/frame.png --threshold 0.35 --topk 5
"""
from __future__ import annotations

import argparse
import json
import subprocess
import tempfile
from pathlib import Path

import numpy as np
import onnxruntime as ort
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
NATIVE = HERE.parent
LOCAL = NATIVE / '.local'
MODEL_DIR = HERE / 'model' / 'S19'
OCCUPANCY_MODEL = HERE / 'model' / 'friendly-unit.onnx'
GEOMETRY = HERE / 'geometry.json'
HERO_MODEL = MODEL_DIR / 'heroes.onnx'
HERO_LABELS = MODEL_DIR / 'heroes.labels.json'
EQUIPMENT_MODEL = MODEL_DIR / 'equipment.onnx'
EQUIPMENT_LABELS = MODEL_DIR / 'equipment.labels.json'
FULL_STATE_DIR = HERE.parent / 'full-state'
FULL_STATE_CATALOG = FULL_STATE_DIR / 'catalog.json'
OCR_MODELS = LOCAL / 'models'

# 和 TFTProtocolS18.equipmentRegion 一致：左侧装备栏 10 格，宽 25、高 24、间距 36
EQUIPMENT_SLOTS = [(9, 176 + 36 * index, 34, 200 + 36 * index) for index in range(10)]


def find_board_pilot(explicit: str | None) -> Path:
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


def find_full_state(explicit: str | None) -> Path | None:
    if explicit:
        path = Path(explicit)
        return path if path.is_file() else None
    candidates = [LOCAL / 'board' / 'full-state.exe']
    selected = LOCAL / 'selected-runtime.txt'
    if selected.is_file():
        runtime = selected.read_text(encoding='ascii').strip()
        candidates.insert(0, LOCAL / f'bin-{runtime}' / 'full-state.exe')
    candidates.extend(sorted(LOCAL.glob('bin-*/full-state.exe')))
    return next((path for path in candidates if path.is_file()), None)


def run_full_state(exe: Path | None, image_path: Path) -> tuple[dict | None, str | None]:
    """运行 full-state.exe，读取 HUD / 商店 / 玩家 / 羁绊 / 装备 / 占位。"""
    if not exe:
        return None, '找不到 full-state.exe'
    if not OCR_MODELS.is_dir():
        return None, f'找不到 OCR 模型目录: {OCR_MODELS}'
    if not FULL_STATE_CATALOG.is_file():
        return None, f'找不到 full-state catalog: {FULL_STATE_CATALOG}'
    request = json.dumps({
        'version': 1, 'id': 'frame', 'method': 'observe',
        'params': {'imagePath': str(image_path.resolve())},
    }, ensure_ascii=False) + '\n'
    try:
        completed = subprocess.run(
            [str(exe), str(OCR_MODELS), str(OCCUPANCY_MODEL), str(GEOMETRY), str(FULL_STATE_CATALOG)],
            input=request, capture_output=True, text=True, encoding='utf-8',
            cwd=str(FULL_STATE_DIR), check=True, timeout=120,
        )
        reply = json.loads(completed.stdout.strip())
        if 'error' in reply:
            return None, str(reply['error'])
        result = reply['result']
        player = result.get('player')
        if isinstance(player, dict) and not player.get('rank'):
            for row in player.get('leaderboard', []):
                self_field = row.get('self') or {}
                if self_field.get('status') == 'known' and self_field.get('value') is True:
                    player['rank'] = {
                        'status': 'known', 'value': row.get('row'),
                        'source': 'leaderboard_self_row', 'confidence': 1.0,
                    }
                    break
        return result, None
    except Exception as error:
        return None, str(error)


def preprocess(image: Image.Image, size: int) -> np.ndarray:
    """对齐 Ultralytics 分类验证预处理：短边缩放到 size，中心裁剪，0-1，不归一化。"""
    image = image.convert('RGB')
    width, height = image.size
    scale = size / min(width, height)
    resized = image.resize((max(size, round(width * scale)), max(size, round(height * scale))), Image.BILINEAR)
    left = (resized.width - size) // 2
    top = (resized.height - size) // 2
    cropped = resized.crop((left, top, left + size, top + size))
    array = np.asarray(cropped, dtype=np.float32) / 255.0
    return array.transpose(2, 0, 1)[None]


class Classifier:
    def __init__(self, model: Path, labels: Path, size: int):
        if not model.is_file():
            raise SystemExit(f'找不到分类模型: {model}')
        self.session = ort.InferenceSession(str(model), providers=['CPUExecutionProvider'])
        self.input_name = self.session.get_inputs()[0].name
        self.size = size
        self.labels = json.loads(labels.read_text(encoding='utf-8'))

    def topk(self, image: Image.Image, k: int = 3) -> list[dict]:
        output = self.session.run(None, {self.input_name: preprocess(image, self.size)})[0][0]
        output = np.asarray(output, dtype=np.float64)
        if output.min() < 0 or abs(float(output.sum()) - 1.0) > 1e-3:
            output = np.exp(output - output.max())
            output /= output.sum()
        order = np.argsort(output)[::-1][:k]
        return [
            {
                'id': int(index),
                'key': self.labels[index]['key'],
                'name': self.labels[index]['name'],
                'score': round(float(output[index]), 4),
            }
            for index in order
        ]


def run_occupancy(exe: Path, image_path: Path, threshold: float) -> dict:
    request = json.dumps({
        'version': 1, 'id': 'frame', 'method': 'observe',
        'params': {'imagePath': str(image_path), 'threshold': threshold},
    }, ensure_ascii=False) + '\n'
    completed = subprocess.run(
        [str(exe), str(OCCUPANCY_MODEL), str(GEOMETRY)],
        input=request, capture_output=True, text=True, encoding='utf-8', check=True, timeout=120,
    )
    reply = json.loads(completed.stdout.strip())
    if 'error' in reply:
        raise SystemExit(f'占位检测失败: {reply["error"]}')
    return reply['result']


def clamp_box(box: list[float], width: int, height: int, padding: int = 6) -> tuple[int, int, int, int]:
    left = max(0, int(box[0]) - padding)
    top = max(0, int(box[1]) - padding)
    right = min(width, int(box[2]) + padding)
    bottom = min(height, int(box[3]) + padding)
    return left, top, max(left + 1, right), max(top + 1, bottom)


def font(size: int) -> ImageFont.ImageFont:
    for name in ('msyh.ttc', 'simhei.ttf', 'arial.ttf'):
        path = Path('C:/Windows/Fonts') / name
        if path.is_file():
            return ImageFont.truetype(str(path), size)
    return ImageFont.load_default()


def annotate(image: Image.Image, detections: list[dict], equipment: list[dict]) -> Image.Image:
    canvas = image.copy()
    draw = ImageDraw.Draw(canvas)
    label_font = font(14)
    for detection in detections:
        left, top, right, bottom = detection['xyxy']
        mapped = detection.get('slot') is not None
        color = (88, 245, 204) if mapped else (255, 186, 110)
        draw.rectangle((left, top, right, bottom), outline=color, width=2)
        top_prediction = detection.get('heroes', [{}])[0] if detection.get('heroes') else {}
        text = detection.get('slot') or '?'
        if top_prediction:
            text += f" {top_prediction.get('name', '?')} {top_prediction.get('score', 0):.2f}"
        x = max(2, min(left, canvas.width - 180))
        y = max(2, top - 18)
        draw.rectangle((x, y, x + 178, y + 16), fill=(12, 20, 32))
        draw.text((x + 3, y + 1), text, fill=color, font=label_font)
    for item in equipment:
        left, top, right, bottom = item['box']
        draw.rectangle((left, top, right, bottom), outline=(88, 245, 204), width=1)
        prediction = item.get('predictions', [{}])[0] if item.get('predictions') else {}
        if prediction:
            draw.text((right + 3, top), f"{prediction.get('name')} {prediction.get('score'):.2f}",
                      fill=(232, 240, 247), font=label_font)
    return canvas


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('image', type=Path)
    parser.add_argument('--threshold', type=float, default=0.35)
    parser.add_argument('--topk', type=int, default=3)
    parser.add_argument('--exe', help='board-pilot.exe 路径')
    parser.add_argument('--full-state-exe', help='full-state.exe 路径')
    parser.add_argument('--out', type=Path, help='叠框图输出路径')
    args = parser.parse_args()

    source = Image.open(args.image).convert('RGB')
    temp_path: Path | None = None
    if source.size != (1280, 720):
        # board-pilot 固定要求 1280×720；检测和分类都使用缩放后的同一张图
        source = source.resize((1280, 720), Image.LANCZOS)
        temp_file = tempfile.NamedTemporaryFile(suffix='.png', delete=False)
        temp_path = Path(temp_file.name)
        temp_file.close()
        source.save(temp_path)
        detection_image = temp_path
    else:
        detection_image = args.image

    try:
        occupancy = run_occupancy(find_board_pilot(args.exe), detection_image, args.threshold)
        full_state, full_state_error = run_full_state(find_full_state(args.full_state_exe), detection_image)
    finally:
        if temp_path:
            temp_path.unlink(missing_ok=True)

    hero_classifier = Classifier(HERO_MODEL, HERO_LABELS, 96)
    equipment_classifier = Classifier(EQUIPMENT_MODEL, EQUIPMENT_LABELS, 64)

    detections = occupancy.get('detections', [])
    for detection in detections:
        left, top, right, bottom = clamp_box(detection['xyxy'], source.width, source.height)
        detection['heroes'] = hero_classifier.topk(source.crop((left, top, right, bottom)), args.topk)

    equipment = []
    for index, box in enumerate(EQUIPMENT_SLOTS):
        crop = source.crop(box)
        # 装备栏是暗底方格；和采集器一样，亮度不超过 23 视为空槽
        if int(np.asarray(crop).max()) <= 23:
            continue
        equipment.append({
            'slot': f'SLOT_{index + 1}', 'box': list(box),
            'predictions': equipment_classifier.topk(crop, args.topk),
        })

    annotated = annotate(source, detections, equipment)
    output = args.out or HERE / 'runs' / 'test-frame' / f'{args.image.stem}-annotated.jpg'
    output.parent.mkdir(parents=True, exist_ok=True)
    annotated.save(output, quality=92)

    result = {
        'image': str(args.image.resolve()),
        'width': source.width, 'height': source.height,
        'board': (full_state or {}).get('board') or occupancy.get('board', {}),
        'bench': (full_state or {}).get('bench') or occupancy.get('bench', {}),
        'detections': detections,
        'equipment': equipment,
        'fullState': full_state,
        'fullStateError': full_state_error,
        'annotated': str(output.resolve()),
        'timings': {
            'occupancy': occupancy.get('timings', {}),
            'fullState': (full_state or {}).get('timings', {}),
        },
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
