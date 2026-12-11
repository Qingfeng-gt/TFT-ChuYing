"""训练 S19 棋盘 / 备战席棋子占位模型（friendly_unit）。

数据来自 `dataset/`：750×390 的棋盘 + 备战席 ROI 裁图，YOLO 格式单类标签。
训练完成后导出固定 512×512 的 FP32 ONNX 到 `model/friendly-unit.onnx`。

运行：
    python native/vision/board/train.py
可选环境变量：
    YOLO_BASE   基础权重路径，默认 yolo11n.pt（Ultralytics 会自动下载）
    EPOCHS      训练轮数，默认 36
"""
from __future__ import annotations

import argparse
import os
import shutil
from pathlib import Path

HERE = Path(__file__).resolve().parent
DATA = HERE / 'dataset' / 'data.yaml'
MODEL_DIR = HERE / 'model'


def resolved_data_yaml() -> Path:
    """把 data.yaml 的 path 解析成绝对路径，避免依赖当前工作目录。"""
    import yaml

    config = yaml.safe_load(DATA.read_text(encoding='utf-8'))
    config['path'] = str((HERE / 'dataset').resolve())
    target = HERE / 'dataset' / '.resolved.yaml'
    target.write_text(yaml.safe_dump(config, allow_unicode=True, sort_keys=False), encoding='utf-8')
    return target


def default_base() -> str:
    local = HERE / 'model' / 'yolo11n.pt'
    return str(local) if local.is_file() else 'yolo11n.pt'


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--epochs', type=int, default=int(os.environ.get('EPOCHS', '36')))
    parser.add_argument('--base', default=os.environ.get('YOLO_BASE', default_base()))
    parser.add_argument('--device', default='cpu')
    args = parser.parse_args()

    os.environ.setdefault('YOLO_CONFIG_DIR', str(HERE / '.ultralytics'))
    os.environ.setdefault('YOLO_AUTOINSTALL', 'false')

    from ultralytics import YOLO
    import torch

    torch.set_num_threads(min(8, os.cpu_count() or 1))
    data = resolved_data_yaml()
    model = YOLO(args.base)
    model.train(
        data=str(data),
        epochs=args.epochs,
        imgsz=512,
        device=args.device,
        batch=4,
        workers=0,
        project=str(HERE / 'runs'),
        name='friendly-unit',
        exist_ok=True,
        plots=False,
        mosaic=0.5,
        close_mosaic=6,
        fliplr=0.5,
        scale=0.3,
        translate=0.12,
        freeze=10,
        seed=42,
    )

    best = HERE / 'runs' / 'friendly-unit' / 'weights' / 'best.pt'
    if not best.is_file():
        raise SystemExit(f'训练结束但没有找到权重: {best}')
    exported = YOLO(str(best)).export(
        format='onnx', imgsz=512, opset=17, dynamic=False, nms=False, simplify=False, device=args.device,
    )
    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    target = MODEL_DIR / 'friendly-unit.onnx'
    shutil.copy2(exported, target)
    print(f'ONNX 已导出: {target}')


if __name__ == '__main__':
    main()
