#!/usr/bin/env python3
"""补齐 S19 采集导出目录并盘点现有图片。只写清单和缺少的目录。"""
import csv
import json
from collections import Counter
from pathlib import Path

from build_native_datasets import ROOT, is_val_frame, load_index, safe_name

EXPORT = ROOT / 'dataset-export'
NATIVE = EXPORT / 'native-recognition'
REPORT = EXPORT / 'S19补图清单'
IMAGE_TYPES = {'.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff'}
GROUPS = {'英雄': ('units', 'heroes'), '装备': ('items', 'equipment')}
CATEGORIES = {'1': '散件', '2': '成装', '3': '光明装备', '5': '纹章',
              '6': '神器', '7': '神器', '9': '特殊道具'}
THRESHOLD = 10  # data:split 默认 --min-train


def season_data(name):
    path = ROOT / 'public/TFTInfo/S19' / f'{name}.ts'
    return json.loads(path.read_text(encoding='utf-8').split(' = ', 1)[1].strip().rstrip(';'))


def catalog():
    # 与 generate_s19_chess_data.cjs 和 generate_s19_equip_data.cjs 的筛选规则一致。
    for unit in sorted(season_data('chess'), key=lambda x: int(x['price'])):
        if unit['price'] in ('1', '2', '3', '4', '5', '7'):
            key = unit['hero_EN_name']
            name = '真实伤害阿卡丽' if key == 'DA_Akali_TrueDamage19' else unit['displayName']
            yield '英雄', unit['price'] + '费', name, key
    for item in sorted(season_data('equip'), key=lambda x: x['type']):
        if item['type'] == '4':  # 羁绊任务和专属道具
            continue
        category = CATEGORIES[item['type']]
        if item['type'] == '2' and 'emblem' in item['englishName'].lower():
            category = '纹章'
        yield '装备', category, item['name'], safe_name(item['name'])


def pictures(folder):
    if not folder.is_dir():
        return set()
    return {p for p in folder.iterdir() if p.suffix.lower() in IMAGE_TYPES and p.is_file() and p.stat().st_size}


def manual_counts():
    labels = ROOT / 'collected/manual-labels.jsonl'
    if not labels.is_file():
        return Counter()
    latest = {r['key']: r for r in load_index(labels)}
    return Counter(r['championId'] for key, r in latest.items()
                   if r['status'] == 'confirmed' and (labels.parent / key).is_file())


def inventory():
    index = EXPORT / 'index.jsonl'
    rows = load_index(index) if index.is_file() else []
    summary = NATIVE / 'summary.json'
    games = sorted({r['match'] for r in rows if '-game-' in r.get('match', '')})
    test = json.loads(summary.read_text(encoding='utf-8'))['testMatch'] if summary.is_file() else next(iter(games), None)
    indexed, candidates, videos = set(), set(), set()
    for r in rows:
        if r['kind'] == 'unit' and r.get('fresh'):
            folder = EXPORT / 'units' / safe_name(r['championId'])
        elif r['kind'] == 'item' and r.get('name'):
            folder = EXPORT / 'items' / safe_name(r['name'])
        else:
            continue
        p = Path(r['path'])
        if p.parent != folder:
            continue
        indexed.add(p)
        if r.get('source') == 'video_confirmed' and r.get('status') == 'confirmed':
            videos.add(p)
        if test and r['match'] != test and not is_val_frame(r):
            candidates.add(p)

    manual = manual_counts()
    result = []
    for kind, category, name, key in catalog():
        source, target = GROUPS[kind]
        folder = EXPORT / source / key
        folder.mkdir(parents=True, exist_ok=True)
        raw = pictures(folder)
        train, val, holdout = [len(pictures(NATIVE / target / split / key))
                               for split in ('train', 'val', 'test')]
        confirmed = manual[key] if kind == '英雄' else 0
        eligible = len(raw & candidates)
        status = '已入训练集' if train else '有图未入训练集' if raw or confirmed or val or holdout else '缺图'
        result.append({
            '类型': kind, '分组': category, '名称': name, '状态': status,
            '原图': len(raw), '待索引': len(raw - indexed), '人工确认': confirmed + len(raw & videos),
            '其中录像': len(raw & videos),
            '训练候选': eligible, '距10张': max(0, THRESHOLD - eligible),
            '训练': train, '验证': val, '测试': holdout,
            '补图目录': folder.relative_to(EXPORT).as_posix() + '/',
        })
    return result, test


def write_report(rows, test):
    with REPORT.with_suffix('.csv').open('w', encoding='utf-8-sig', newline='') as f:
        writer = csv.DictWriter(f, fieldnames=rows[0].keys())
        writer.writeheader()
        writer.writerows(rows)

    lines = ['# S19 英雄与装备补图清单', '',
             '| 类别 | 总类数 | 有原图 | 缺图 | 有图未入训练集 | 已入训练集 | 验证有图 | 测试有图 |',
             '|---|---:|---:|---:|---:|---:|---:|---:|']
    for kind in GROUPS:
        part = [r for r in rows if r['类型'] == kind]
        counts = Counter(r['状态'] for r in part)
        raw, val, holdout = [sum(r[k] > 0 for r in part) for k in ('原图', '验证', '测试')]
        lines.append(f"| {kind} | {len(part)} | {raw} | {counts['缺图']} | {counts['有图未入训练集']} | "
                     f"{counts['已入训练集']} | {val} | {holdout} |")
    lines.extend([
        '', '点击名称打开补图目录。可用 [CSV 明细](S19补图清单.csv) 筛选数量和路径。', '',
        '- 英雄放棋盘或备战席单个棋子裁图，装备放单个图标。保留对局和帧信息，文件名避免与原图重复。',
        '- 原图按分类目录实有图片统计，含已入库录像。人工确认含最新人工标注和已确认录像，可能与原图重叠，不相加。待复核录像不计入。',
        f"- 训练候选按当前 index.jsonl 去除测试对局（{test or '未指定'}）及验证帧后统计。距 10 张是按默认门槛还缺的训练候选数。",
        '- 训练、验证、测试列为现有切分目录的图片数。直接放入的图片会计入原图和待索引，补录到索引并重新切分后才能参与训练。',
        '- 在项目根目录执行 npm run data:coverage 刷新清单。不要把补图放入 native-recognition，重新切分会清空该目录。',
        '- 范围按项目 S19 识别表，包含两种阿卡丽、7 费棋子、纹章和特殊道具，排除 0 费衍生单位及 Type 4 羁绊任务和专属道具。',
    ])
    for status in ('有图未入训练集', '缺图', '已入训练集'):
        for kind in GROUPS:
            part = [r for r in rows if r['类型'] == kind and r['状态'] == status]
            if not part:
                continue
            lines.extend(['', f'## {kind} · {status}（{len(part)}）', ''])
            if status == '缺图':
                for group in dict.fromkeys(r['分组'] for r in part):
                    links = [f"[{r['名称']}]({r['补图目录']})" for r in part if r['分组'] == group]
                    lines.extend([f"**{group}（{len(links)}）** " + '、'.join(links), ''])
                continue
            columns = ['原图', '待索引', '人工确认', '其中录像', '训练候选', '距10张', '训练', '验证', '测试']
            lines.append('| 分组 | 名称 | ' + ' | '.join(columns) + ' |')
            lines.append('|---|---|' + '---:|' * len(columns))
            for r in sorted(part, key=lambda x: x['距10张']):
                values = ' | '.join(str(r[c]) for c in columns)
                lines.append(f"| {r['分组']} | [{r['名称']}]({r['补图目录']}) | {values} |")
    REPORT.with_suffix('.md').write_text('\n'.join(lines) + '\n', encoding='utf-8')
    print('\n'.join(lines[:6]))


if __name__ == '__main__':
    write_report(*inventory())
