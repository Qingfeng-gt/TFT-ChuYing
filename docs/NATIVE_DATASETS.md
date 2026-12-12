# 原生识别训练集 / 测试集

把采集导出的英雄裁图和装备图标整理成独立的训练 / 验证 / 测试目录。

## 生成

```powershell
npm run data:export
npm run data:split
```

默认输出：

```text
dataset-export/native-recognition/
  occupancy/                 棋盘占位检测（friendly_unit）
  heroes/                    英雄身份分类
    train/<championId>/
    val/<championId>/
    test/<championId>/
    manifest.jsonl
  equipment/                 装备图标分类
    train/<装备名>/
    val/<装备名>/
    test/<装备名>/
    manifest.jsonl
  summary.json
  README.md
```

`dataset-export/` 已被 `.gitignore` 忽略，图片使用硬链接（同盘时）或复制，不改变原始采集目录。

## S19 补图清单

在项目根目录运行 `npm run data:coverage`，可在采集前建好分类目录，也可以在补图后刷新统计。

- `dataset-export/S19补图清单.md` 按缺图、有图未入训练集、已入训练集分组，点击名称可打开对应目录。
- `dataset-export/S19补图清单.csv` 可按费用、装备类别、训练缺口或各数据集的实际图片数筛选。
- 英雄裁图放入 `dataset-export/units/<championId>/`，装备图标放入 `dataset-export/items/<装备名>/`。按项目 S19 识别表建目录，`K/DA纹章` 对应 `K_DA纹章`。

手动添加的图片请保留对局、帧和槽位信息，使用独立文件名。清单会把尚未写入 `dataset-export/index.jsonl` 的图片列为「待索引」。`data:split` 只读取索引，手动补图需先按现有索引格式补录到单独的合并索引，再通过 `--index` 指定。重新运行 `data:export` 会覆盖默认索引，重新切分会清空 `native-recognition/`。盘点命令不会改写图片、索引和已有切分。

## S19 录像入库

待复核裁图和复核页导出的 JSONL 不会自动进入训练集。确认标签后，将裁图复制到对应的英雄或装备目录，保留视频编号、帧号和槽位。将路径指向正式文件，记录来源 `video_confirmed`、确认状态 `confirmed`、赛季 `S19`、SHA-256 和原视频时间，英雄需标记 `fresh: true`。按图片哈希去重后将记录加入 `dataset-export/s19-confirmed.jsonl`。

重新运行 `data:export` 时，脚本校验正式文件的哈希并将确认记录合并回默认索引。请一起备份确认索引和正式图片。使用默认测试对局时，确认的录像只补充训练集，未达到训练门槛的类别仍保留原图。切分后运行 `npm run data:coverage` 刷新清单。

## 切分规则

- 默认把第一场游戏作为 `test`，完全不参与训练；
- 其余本机对局按帧切出约 20% 作为 `val`，剩余作为 `train`；
- 训练集里样本数不足 10 的英雄 / 装备不进入训练；
- 测试集保留训练集没见过的类别，`manifest.jsonl` 的 `seenInTrain` 标记是否在训练集出现；
- `summary.json` 记录样本数、类别数、测试覆盖率、被丢弃的稀有类别和只在测试集出现的类别。

最初三局本机采集的统计（不包含后续入库的录像）

| 数据集 | train | val | test | 测试闭集覆盖 |
| --- | --- | --- | --- | --- |
| 英雄 | 1288 / 26 类 | 312 / 26 类 | 808 / 18 类 | 74.0% |
| 装备 | 1293 / 11 类 | 332 / 11 类 | 487 / 9 类 | 100% |
| 占位 | 15 帧 | 3 帧 | 3 帧 | — |

英雄测试集有 6 个训练集没见过的类别：Braum、Briar、Jinx、Lucian、Renekton、Yunara；其中 Yunara 训练样本只有 1 张，未进入训练。

装备稀有类别 `幸运装备宝箱`（1）和 `坚定之心`（3）未进入训练，记录在 `summary.json`。

## 指定其他测试对局

```powershell
npm run data:split -- --test-match 002-game-1797001437413-20261211-230400
```

可用对局名来自 `dataset-export/index.jsonl` 的 `match` 字段。

## 训练

目录结构符合 Ultralytics 分类数据集约定，可以直接指向 `heroes` 或 `equipment`：

```powershell
python -c "from ultralytics import YOLO; YOLO('yolo11-cls.yaml').train(data='dataset-export/native-recognition/heroes', imgsz=96, epochs=50, device='cpu')"
```

`test` 是独立留出对局，只用于最终评估，不要拿它调参。`val` 来自训练对局的帧切分，只用于训练过程。

## 说明

- 英雄标签来自原版右键识别的 `fresh` 弱标签；
- 装备标签来自原版装备栏模板匹配，旧导出里 `equipId` 可能为空，分类文件夹按中文装备名；
- 占位数据集是从 `native/vision/board/dataset` 复制过来的 `friendly_unit` 检测集；
- 需要人工修正英雄标签时，先用「数据标注」页导出 `dataset-export/labeled/index.jsonl`，再把这个索引传给整理脚本：

```powershell
python scripts/dataset/build_native_datasets.py --index dataset-export/labeled/index.jsonl
```
