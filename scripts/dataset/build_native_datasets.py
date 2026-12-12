#!/usr/bin/env python3
"""把数据采集导出整理成原生识别的训练集 / 测试集。

输出结构：
    native-recognition/
      occupancy/          棋盘占位检测（friendly_unit）
      heroes/             英雄身份分类：train/<championId>、test/<championId>
      equipment/          装备图标分类：train/<装备名>、test/<装备名>
      summary.json
      README.md

按对局切分：默认第一场游戏作为测试集，其余游戏作为训练集。
训练集里样本数不足的英雄 / 装备不会进入训练；测试集保留这些类别，
并在 manifest 里标记 seenInTrain，方便区分闭集和开集评估。
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
import re
import shutil
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
DEFAULT_INDEX = ROOT / 'dataset-export' / 'index.jsonl'
DEFAULT_OUT = ROOT / 'dataset-export' / 'native-recognition'
BOARD_DATASET = ROOT / 'native' / 'vision' / 'board' / 'dataset'

BAD_CHARS = re.compile(r'[\\/:*?"<>|]+')


def safe_name(value: str) -> str:
    return BAD_CHARS.sub('_', value).strip() or 'unknown'


def load_index(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines() if line.strip()]


def link_file(source: Path, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        return
    try:
        os.link(source, target)
    except OSError:
        shutil.copy2(source, target)


def split_rows(rows: list[dict], test_match: str) -> tuple[list[dict], list[dict]]:
    train = [row for row in rows if row['match'] != test_match]
    test = [row for row in rows if row['match'] == test_match]
    return train, test


def is_val_frame(row: dict) -> bool:
    """从训练对局里按帧切出 20% 做验证集，避免同帧裁图跨训练 / 验证。"""
    if row.get('source') == 'video_confirmed':
        return False  # 同一录像的相似画面不跨训练和验证，保留原有本机评估集。
    key = f"{row.get('session')}:{row.get('match')}:{row.get('frameId')}".encode('utf-8')
    return hashlib.md5(key).digest()[0] % 5 == 0


def split_train_val(rows: list[dict]) -> tuple[list[dict], list[dict]]:
    train, val = [], []
    for row in rows:
        (val if is_val_frame(row) else train).append(row)
    return train, val


def write_manifest(path: Path, rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(''.join(json.dumps(row, ensure_ascii=False) + '\n' for row in rows), encoding='utf-8')


def build_heroes(rows: list[dict], out: Path, test_match: str, min_total: int, min_train: int) -> dict:
    heroes = [
        row for row in rows
        if row.get('kind') == 'unit' and str(row.get('championId', '')).startswith('DA_') and row.get('fresh')
    ]
    total = Counter(row['championId'] for row in heroes)
    train_pool, test_rows = split_rows(heroes, test_match)
    train_rows, val_rows = split_train_val(train_pool)
    train_counts = Counter(row['championId'] for row in train_rows)
    keep_train = {name for name, count in train_counts.items() if count >= min_train}
    keep_test = {name for name, count in total.items() if count >= min_total}
    manifest: list[dict] = []

    for split, source_rows, keep in (
        ('train', train_rows, keep_train),
        ('val', val_rows, keep_train),
        ('test', test_rows, keep_test),
    ):
        for row in source_rows:
            champion = row['championId']
            if champion not in keep:
                continue
            source = Path(row['path'])
            target = out / 'heroes' / split / champion / source.name
            link_file(source, target)
            manifest.append({
                'kind': 'hero', 'split': split, 'path': str(target.relative_to(out)).replace('\\', '/'),
                'sourcePath': str(source), 'session': row.get('session'), 'match': row.get('match'),
                'frameId': row.get('frameId'), 'zone': row.get('zone'), 'slot': row.get('slot'),
                'championId': champion, 'championName': row.get('championName'),
                'star': row.get('star', 0), 'seenInTrain': champion in keep_train,
                'source': row.get('source', 'auto'), 'yoloScore': row.get('yoloScore'),
            })

    write_manifest(out / 'heroes' / 'manifest.jsonl', manifest)
    test_covered = sum(1 for row in manifest if row['split'] == 'test' and row['seenInTrain'])
    test_total = sum(1 for row in manifest if row['split'] == 'test')
    return {
        'trainSamples': sum(1 for row in manifest if row['split'] == 'train'),
        'valSamples': sum(1 for row in manifest if row['split'] == 'val'),
        'testSamples': test_total,
        'testSeenSamples': test_covered,
        'testCoverage': round(test_covered / test_total, 4) if test_total else 0,
        'trainClasses': len(keep_train),
        'valClasses': len({row['championId'] for row in manifest if row['split'] == 'val'}),
        'testClasses': len({row['championId'] for row in manifest if row['split'] == 'test'}),
        'testUnseenClasses': sorted({
            row['championId'] for row in manifest if row['split'] == 'test' and not row['seenInTrain']
        }),
        'droppedRareClasses': {name: count for name, count in total.items()
                               if name not in keep_train and name not in keep_test},
        'classesWithTooFewTrainSamples': {name: train_counts.get(name, 0) for name in keep_test if name not in keep_train},
    }


def build_equipment(rows: list[dict], out: Path, test_match: str, min_total: int, min_train: int) -> dict:
    items = [
        row for row in rows
        if row.get('kind') == 'item' and row.get('name') and row['name'] not in ('None', '未识别装备')
    ]
    total = Counter(row['name'] for row in items)
    train_pool, test_rows = split_rows(items, test_match)
    train_rows, val_rows = split_train_val(train_pool)
    train_counts = Counter(row['name'] for row in train_rows)
    keep_train = {name for name, count in train_counts.items() if count >= min_train}
    keep_test = {name for name, count in total.items() if count >= min_total}
    manifest: list[dict] = []

    for split, source_rows, keep in (
        ('train', train_rows, keep_train),
        ('val', val_rows, keep_train),
        ('test', test_rows, keep_test),
    ):
        for row in source_rows:
            name = row['name']
            if name not in keep:
                continue
            source = Path(row['path'])
            target = out / 'equipment' / split / safe_name(name) / source.name
            link_file(source, target)
            manifest.append({
                'kind': 'equipment', 'split': split, 'path': str(target.relative_to(out)).replace('\\', '/'),
                'sourcePath': str(source), 'session': row.get('session'), 'match': row.get('match'),
                'frameId': row.get('frameId'), 'slot': row.get('slot'), 'name': name,
                'equipId': row.get('equipId'), 'category': row.get('category'),
                'source': row.get('source', 'auto'),
                'seenInTrain': name in keep_train,
            })

    write_manifest(out / 'equipment' / 'manifest.jsonl', manifest)
    test_covered = sum(1 for row in manifest if row['split'] == 'test' and row['seenInTrain'])
    test_total = sum(1 for row in manifest if row['split'] == 'test')
    return {
        'trainSamples': sum(1 for row in manifest if row['split'] == 'train'),
        'valSamples': sum(1 for row in manifest if row['split'] == 'val'),
        'testSamples': test_total,
        'testSeenSamples': test_covered,
        'testCoverage': round(test_covered / test_total, 4) if test_total else 0,
        'trainClasses': len(keep_train),
        'valClasses': len({row['name'] for row in manifest if row['split'] == 'val'}),
        'testClasses': len({row['name'] for row in manifest if row['split'] == 'test'}),
        'testUnseenClasses': sorted({
            row['name'] for row in manifest if row['split'] == 'test' and not row['seenInTrain']
        }),
        'droppedRareClasses': {name: count for name, count in total.items()
                               if name not in keep_train and name not in keep_test},
        'classesWithTooFewTrainSamples': {name: train_counts.get(name, 0) for name in keep_test if name not in keep_train},
    }


def build_occupancy(out: Path) -> dict:
    target = out / 'occupancy'
    if not BOARD_DATASET.is_dir():
        return {'available': False}
    counts = {}
    for split in ('train', 'val', 'test'):
        images = BOARD_DATASET / 'images' / split
        labels = BOARD_DATASET / 'labels' / split
        if images.is_dir():
            for file in images.iterdir():
                link_file(file, target / 'images' / split / file.name)
        if labels.is_dir():
            for file in labels.iterdir():
                link_file(file, target / 'labels' / split / file.name)
        counts[split] = len(list(images.glob('*'))) if images.is_dir() else 0
    (target / 'data.yaml').write_text(
        f"path: {(target).resolve().as_posix()}\n"
        'train: images/train\nval: images/val\ntest: images/test\nnames:\n  0: friendly_unit\n',
        encoding='utf-8',
    )
    return {'available': True, 'splits': counts, 'classes': ['friendly_unit']}


def write_readme(out: Path, summary: dict) -> None:
    (out / 'README.md').write_text(
        '# 原生识别训练集 / 测试集\n\n'
        '由 `scripts/dataset/build_native_datasets.py` 从数据采集导出生成。\n\n'
        '## 目录\n\n'
        '```text\n'
        'occupancy/   棋盘占位检测（friendly_unit）\n'
        'heroes/      英雄身份分类：train/、val/、test/<championId>\n'
        'equipment/   装备图标分类：train/、val/、test/<装备名>\n'
        'summary.json 统计\n'
        '```\n\n'
        f"测试对局为 `{summary['testMatch']}`。其余本机对局按帧切分训练和验证集，已确认录像仅补充训练。\n\n"
        '验证集从训练对局里按帧抽出，不参与最终测试；测试对局完全不参与训练。\n'
        '测试集保留训练集没见过的英雄 / 装备，`manifest.jsonl` 里用 `seenInTrain` 标记。\n'
        '训练集只包含样本数达到阈值的类别；稀有类别记录在 `summary.json` 的 `droppedRareClasses`。\n\n'
        '## 英雄\n\n'
        '```text\n'
        f"训练样本：{summary['heroes']['trainSamples']}，类别：{summary['heroes']['trainClasses']}\n"
        f"验证样本：{summary['heroes']['valSamples']}，类别：{summary['heroes']['valClasses']}\n"
        f"测试样本：{summary['heroes']['testSamples']}，闭集覆盖：{summary['heroes']['testCoverage']:.1%}\n"
        f"测试集没见过的类别：{', '.join(summary['heroes']['testUnseenClasses']) or '无'}\n"
        '```\n\n'
        '## 装备\n\n'
        '```text\n'
        f"训练样本：{summary['equipment']['trainSamples']}，类别：{summary['equipment']['trainClasses']}\n"
        f"验证样本：{summary['equipment']['valSamples']}，类别：{summary['equipment']['valClasses']}\n"
        f"测试样本：{summary['equipment']['testSamples']}，闭集覆盖：{summary['equipment']['testCoverage']:.1%}\n"
        f"测试集没见过的类别：{', '.join(summary['equipment']['testUnseenClasses']) or '无'}\n"
        '```\n\n'
        '## 说明\n\n'
        '- 英雄标签来自原版右键识别的 `fresh` 弱标签；装备标签来自原版装备栏模板匹配。\n'
        '- 测试 / 验证按对局和帧切分，避免同一局连续帧泄漏。\n'
        '- `test` 是留出对局，不参与训练；验证集只来自训练对局。\n'
        '- 图像文件使用硬链接（同盘时）或复制，不改变原始采集目录。\n',
        encoding='utf-8',
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--index', type=Path, default=DEFAULT_INDEX)
    parser.add_argument('--out', type=Path, default=DEFAULT_OUT)
    parser.add_argument('--test-match', help='作为测试集的对局目录名；默认第一场游戏')
    parser.add_argument('--min-total', type=int, default=10, help='测试集类别至少需要的总样本数')
    parser.add_argument('--min-train', type=int, default=10, help='训练集类别至少需要的训练样本数')
    args = parser.parse_args()

    if not args.index.is_file():
        raise SystemExit(f'找不到导出索引: {args.index}，请先运行 npm run data:export')
    rows = load_index(args.index)
    games = sorted({row['match'] for row in rows if '-game-' in str(row.get('match', ''))})
    if not games:
        raise SystemExit('没有找到游戏对局，无法按对局切分')
    test_match = args.test_match or games[0]
    if test_match not in games:
        raise SystemExit(f'测试对局不存在: {test_match}，可选: {", ".join(games)}')

    if args.out.exists():
        shutil.rmtree(args.out)
    args.out.mkdir(parents=True, exist_ok=True)

    summary = {
        'createdAt': datetime.datetime.now().isoformat(timespec='seconds'),
        'index': str(args.index), 'testMatch': test_match,
        'heroes': build_heroes(rows, args.out, test_match, args.min_total, args.min_train),
        'equipment': build_equipment(rows, args.out, test_match, args.min_total, args.min_train),
        'occupancy': build_occupancy(args.out),
    }
    (args.out / 'summary.json').write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding='utf-8')
    write_readme(args.out, summary)
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
