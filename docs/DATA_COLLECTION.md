# 数据采集模式

首页「数据采集」面板用于**边玩边收集**棋盘、备战席和装备素材，为 YOLO 棋子检测、棋子身份分类和装备识别继续补充训练数据。采集过程只读屏幕，不点击、不移动鼠标、不发送游戏输入。

## 开始使用

1. 确认 `native/vision/.local/` 下已构建 `board-pilot.exe`（见下方“检测器准备”）；
2. 打开首页，在「数据采集」面板点「开始采集」；
3. 正常玩（或运行原版挂机 / AI 接管）；
4. 面板会显示保存帧数、占位棋子数、身份未知数、困难样本数和回合；
5. 点「数据集目录」在资源管理器中查看。

采集与挂机互相独立：可以先开始采集，再开始挂机；也可以只手动玩，此时没有原版识别提供的身份标签，只会保存整帧 / 槽位裁图。

### 跟随挂机自动采集

在「采集设置」里勾选 **跟随挂机自动开始 / 停止** 后：

- 开始原版挂机或 AI 接管时，自动开始采集；
- 停止挂机时，自动停止采集；
- 手动点「停止采集」后，本次挂机不会自己重启，下次开始挂机再自动开始。

不勾选时，需要手动点一次「开始采集」；手动游玩也用这种方式。

## 检测器准备

棋盘占位检测源码、模型和训练资料已经合并到主工程：

```text
native/vision/board_pilot.cpp
native/vision/board/geometry.json
native/vision/board/model/friendly-unit.onnx
native/vision/board/dataset/          # 750×390 ROI 训练集
native/vision/board/train.py
native/vision/board/evaluate.py
```

首次或更新源码后构建：

```powershell
.\native\vision\setup-board-detector.ps1
```

脚本只编译 `board-pilot`，把 exe 和 ONNX Runtime DLL 安装到 `native/vision/.local/board/`；模型和几何配置直接读取 `native/vision/board/`。详细说明见 [棋盘检测 README](../native/vision/board/README.md)。

## 输出结构

默认输出到主工程 `collected/session-YYYYMMDD-HHmmss-SSS/`；打包版输出到 `%APPDATA%/tft-chuying/datasets/`。

```text
session-*/
  session.json              本次采集参数、检测器路径、应用版本
  README.md                 会话说明
  .tmp/                     临时截图（正常结束后为空）
  001-game-*/               一局游戏一个目录
    frames/                 1280×720 JPEG 整帧
    crops/board-roi/        750×390 棋盘 + 备战席 ROI（和棋盘检测训练输入一致）
    crops/units/board/      棋盘槽位裁图
    crops/units/bench/      备战席槽位裁图
    crops/items/            装备栏图标裁图
    manifest.jsonl          每行一帧的完整观测
    hard-cases.jsonl        需要人工检查的困难样本
```

`manifest.jsonl` 的关键字段：

| 字段 | 含义 |
| --- | --- |
| `frameId`, `image` | 帧编号和整帧文件（关闭保存整帧时为 null） |
| `boardRoi` | 750×390 棋盘 + 备战席 ROI；可直接作为棋盘检测训练输入 |
| `round`, `stageType` | 原版识别的回合 / 阶段类型 |
| `snapshotAgeMs` | 原版状态快照距采集时刻的毫秒数；超过 30 秒不再用于判断占位，超过 120 秒不再提供身份候选 |
| `formationTrusted` | 快照足够新、可以把槽位当备战阵面；`false` 时画面可能是战斗移动，槽位标签仅供参考 |
| `slots[]` | 每个棋盘 / 备战席槽位的占位、血条、身份、星级、装备和 YOLO 预测框 |
| `slots[].healthBar` | 本帧是否看到己方棋子血条；不依赖 YOLO 或原版识别 |
| `slots[].identity.fresh` | 本帧 15 秒内原版识别确认过的身份，可作为弱标签 |
| `slots[].identity.stale` | 身份来自历史缓存，不宜直接当本帧标签 |
| `inventory` | 原版识别到的装备栏条目 |
| `inventoryCrops` | 本次保存的装备图标裁图；`name=null` 表示亮图标但原版没认出 |
| `yolo.detections[]` | `board-pilot` 的预测框；这是模型预测，**不是人工标注** |
| `hardCases[]` | `yolo_missed`、`identity_unknown`、`identity_stale`、`yolo_unmapped_*` |

## 采集策略

- 默认每 4 秒尝试一次；
- 用棋盘 / 备战席上方的己方血条判断“这格有棋子”，因此 YOLO 漏检、没有运行原版识别的对局也能触发保存；
- 阵面、身份、YOLO 落格、血条、回合和装备栏都没变化时，同一状态在 20 秒内只保存一次；
- 没有检测到任何己方棋子（大厅、加载、战斗移动中）时不写盘；
- 身份来自 `GameStateManager` 的融合快照，只有 15 秒内由原版右键详情确认过的槽位才标记 `fresh=true`。

采集参数可在面板的「采集设置」里调整：间隔、同状态冷却、检测阈值、是否保存整帧 / 槽位裁图 / 装备图标。

## 导出分类素材

```bash
npm run data:export
```

默认读取 `collected/`，输出到 `dataset-export/`。也可显式指定输入输出：

```bash
node scripts/dataset/export.mjs "D:\path\to\collected" "D:\path\to\export"
```

输出：

- `units/<championId>/`：原版识别确认过身份且 15 秒内刷新过的裁图，可直接作为棋子分类训练集；
- `units/_stale/<championId>/`：身份来自历史缓存，不建议直接训练，需人工复核；
- `units/_unknown/`：有棋子但身份未知，建议人工复核后补标；
- `items/<装备名>/`：装备图标裁图；
- `index.jsonl`：每张图的来源、帧、槽位、身份、星级。

如果自动标签不够用，可以打开侧边栏「数据标注」页人工确认 / 修正身份和星级，导出后再训练。见 [数据标注文档](LABELING.md)。

要把英雄和装备拆成独立的训练 / 验证 / 测试目录：

```powershell
npm run data:split
```

输出到 `dataset-export/native-recognition/`，说明见 [原生识别数据集整理](NATIVE_DATASETS.md)。

## 训练检测模型时注意

`yolo.detections` 是当前模型的预测，不是人工标注。直接把预测框写成 YOLO 标签会造成确认偏差，模型只会学习自己已经会的东西。推荐流程：

1. 用 `hard-cases.jsonl` 找到漏检、错检和身份未知的帧；
2. 人工复核 `frames/` 与 `crops/`；
3. 在标注工具里重新画框 / 改标签；
4. 把新数据加入 `native/vision/board/dataset`，再运行 `npm run board:train` 重训；
5. 用 `npm run board:evaluate` 重新选阈值并生成留出报告。

## 限制

- 目前只针对 S19 / S18 标准 1280×720 参考布局和己方棋盘；
- 原版识别未运行时没有棋子身份，只能收集无标签素材；
- 检测模型只在有限对局上训练过，不能把它的缺检当作“空格”；
- 采集期间不要同时用调试页频繁截图，避免和挂机识别争用屏幕采集。
