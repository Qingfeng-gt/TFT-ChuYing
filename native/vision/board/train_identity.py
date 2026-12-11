"""用数据采集导出的槽位裁图训练英雄身份分类器（原型）。

输入：`npm run data:export` 生成的 `dataset-export/index.jsonl`。
只使用 `fresh=true` 的原版识别弱标签，并排除锻造器、装备钥匙等非英雄单位。

为了避免同一局连续帧泄漏，训练 / 验证按对局（match）切分：
默认留出最后一场游戏作为验证集，验证集只保留训练集里出现过的英雄，
并单独报告被排除的“训练集没见过的英雄”样本数。

运行：
    npm run data:export
    python native/vision/board/train_identity.py --val-match 004-game-...
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
from collections import Counter
from pathlib import Path

from PIL import Image, ImageStat

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent.parent
LABELED_INDEX = ROOT / 'dataset-export' / 'labeled' / 'index.jsonl'
DEFAULT_INDEX = LABELED_INDEX if LABELED_INDEX.is_file() else ROOT / 'dataset-export' / 'index.jsonl'
DEFAULT_OUT = ROOT / 'dataset-export' / 'identity-cls'


def load_rows(index: Path) -> list[dict]:
    rows = []
    for line in index.read_text(encoding='utf-8').splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        if row.get('kind') != 'unit':
            continue
        champion = row.get('championId', '')
        if not champion.startswith('DA_') or not row.get('fresh'):
            continue
        score = row.get('yoloScore')
        if score is not None and score < 0.25:
            continue
        rows.append(row)
    return rows


def materialize(rows: list[dict], target: Path) -> None:
    target.mkdir(parents=True, exist_ok=True)
    for row in rows:
        source = Path(row['path'])
        folder = target / row['championId']
        folder.mkdir(parents=True, exist_ok=True)
        name = f"{row['session']}__{row['match']}__{row['frameId']}__{row['slot']}{source.suffix}"
        destination = folder / name
        if destination.exists():
            continue
        try:
            os.link(source, destination)
        except OSError:
            shutil.copy2(source, destination)


def image_std(path: Path) -> float:
    try:
        with Image.open(path) as image:
            return float(ImageStat.Stat(image.convert('L')).stddev[0])
    except OSError:
        return 0.0


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--index', type=Path, default=DEFAULT_INDEX)
    parser.add_argument('--out', type=Path, default=DEFAULT_OUT)
    parser.add_argument('--val-match', help='留出验证的对局目录名；默认最后一场游戏')
    parser.add_argument('--min-count', type=int, default=10, help='训练集里样本数少于该值的英雄不参加训练')
    parser.add_argument('--min-std', type=float, default=12, help='灰度标准差低于该值的空白 / 纯色裁图会被丢弃')
    parser.add_argument('--epochs', type=int, default=15)
    parser.add_argument('--imgsz', type=int, default=96)
    parser.add_argument('--batch', type=int, default=16)
    parser.add_argument('--device', default='cpu')
    parser.add_argument('--base', default='yolo11-cls.yaml', help='默认从零训练；也可传 .pt 权重')
    parser.add_argument('--init-det', help='可选：用 YOLO 检测权重初始化分类模型主干')
    args = parser.parse_args()

    rows = load_rows(args.index)
    if args.min_std > 0:
        rows = [row for row in rows if image_std(Path(row['path'])) >= args.min_std]
    matches = sorted({row['match'] for row in rows})
    games = [match for match in matches if '-game-' in match]
    if not games:
        raise SystemExit('没有找到游戏对局，只有手动采集数据无法做按对局切分')
    val_match = args.val_match or games[-1]
    if val_match not in matches:
        raise SystemExit(f'验证对局不存在: {val_match}，可选: {", ".join(games)}')

    train_rows_all = [row for row in rows if row['match'] != val_match]
    train_counts = Counter(row['championId'] for row in train_rows_all)
    keep = {champion for champion, count in train_counts.items() if count >= args.min_count}
    train_rows = [row for row in train_rows_all if row['championId'] in keep]
    val_rows_all = [row for row in rows if row['match'] == val_match]
    val_rows = [row for row in val_rows_all if row['championId'] in keep]
    unseen = [row for row in val_rows_all if row['championId'] not in keep]
    train_classes = set(keep)

    if args.out.exists():
        shutil.rmtree(args.out)
    materialize(train_rows, args.out / 'train')
    materialize(val_rows, args.out / 'val')

    summary = {
        'index': str(args.index), 'valMatch': val_match,
        'trainSamples': len(train_rows), 'valSamplesClosedSet': len(val_rows),
        'valSamplesUnseenClasses': len(unseen),
        'valCoverage': round(len(val_rows) / max(1, len(val_rows_all)), 4),
        'trainClasses': len(train_classes),
        'valClassesClosedSet': len({row['championId'] for row in val_rows}),
        'unseenClasses': sorted({row['championId'] for row in unseen}),
        'trainCounts': dict(Counter(row['championId'] for row in train_rows).most_common()),
        'valCounts': dict(Counter(row['championId'] for row in val_rows).most_common()),
    }
    (args.out / 'dataset.json').write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({key: summary[key] for key in (
        'valMatch', 'trainSamples', 'valSamplesClosedSet', 'valSamplesUnseenClasses',
        'valCoverage', 'trainClasses', 'valClassesClosedSet',
    )}, ensure_ascii=False, indent=2))

    os.environ.setdefault('YOLO_CONFIG_DIR', str(HERE / '.ultralytics'))
    os.environ.setdefault('YOLO_AUTOINSTALL', 'false')
    from ultralytics import YOLO
    import torch

    torch.set_num_threads(min(8, os.cpu_count() or 1))
    model = YOLO(args.base)
    if args.init_det:
        checkpoint = torch.load(args.init_det, map_location='cpu', weights_only=False)
        source = checkpoint.get('ema') or checkpoint.get('model') or checkpoint
        source_state = source.state_dict() if hasattr(source, 'state_dict') else source
        target = model.model.state_dict()
        matched = {
            key: value for key, value in source_state.items()
            if key in target and hasattr(value, 'shape') and tuple(value.shape) == tuple(target[key].shape)
        }
        target.update(matched)
        model.model.load_state_dict(target)
        print(f'初始化主干: {len(matched)}/{len(target)} 个张量来自 {args.init_det}')
    model.train(
        data=str(args.out), epochs=args.epochs, imgsz=args.imgsz, device=args.device,
        batch=args.batch, workers=0, project=str(args.out / 'runs'), name='identity',
        exist_ok=True, plots=False, pretrained=False, patience=8, seed=42,
    )
    best = args.out / 'runs' / 'identity' / 'weights' / 'best.pt'
    if not best.is_file():
        raise SystemExit(f'训练结束但没有找到权重: {best}')
    tuned = YOLO(str(best))
    metrics = tuned.val(data=str(args.out), split='val', imgsz=args.imgsz, device=args.device, plots=False)
    result = {
        **summary,
        'weights': str(best),
        'top1': float(metrics.top1), 'top5': float(metrics.top5),
        'valSpeedMs': {key: float(value) for key, value in metrics.speed.items()},
    }
    (args.out / 'metrics.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({'top1': result['top1'], 'top5': result['top5']}, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
