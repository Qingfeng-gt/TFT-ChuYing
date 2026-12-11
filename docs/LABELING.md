# 数据标注

首页侧边栏新增「数据标注」页面，用来人工确认 / 修正数据采集裁图里的英雄身份，导出后直接训练身份分类器。

## 使用流程

1. 先跑数据采集，打开侧边栏「数据标注」；
2. 用顶部的 session / 对局下拉框缩小范围；
3. 用筛选按钮查看：
   - 全部
   - 身份未知
   - 历史身份（自动标签来自缓存）
   - 自动新鲜
   - 已标注
   - 已忽略
4. 点左侧裁图，在右侧详情里：
   - 搜索并选择英雄；
   - 选择星级（未知 / 1 / 2 / 3）；
   - 点「确认并下一张」保存；
   - 坏图、UI 遮挡、特效帧点「忽略」；
5. 标完后点「导出标注」。

快捷键：

- `Enter`：确认并下一张；
- `←` / `→`：上一张 / 下一张；
- `Esc`：取消当前选择。

## 标注存在哪

人工标注追加写入：

```text
collected/manual-labels.jsonl
```

每行记录裁图相对路径、英雄 ID / 名称、星级、状态（`confirmed` / `ignored`）和更新时间。重复标注同一张图时，后写入的覆盖前面的。

## 导出

点「导出标注」后写入：

```text
dataset-export/labeled/index.jsonl
dataset-export/labeled/summary.json
```

默认只导出：

- 人工确认的裁图；
- 以及勾选「导出时包含自动新鲜标签」后，原版识别确认过的自动新鲜裁图。

已忽略的裁图不会导出。导出格式和 `npm run data:export` 的 `index.jsonl` 一致，可直接给训练脚本：

```powershell
python native/vision/board/train_identity.py --index dataset-export/labeled/index.jsonl --val-match <对局目录名>
```

或在 npm 脚本后加参数：

```powershell
npm run board:train:identity -- --index dataset-export/labeled/index.jsonl --val-match 002-game-...
```

`train_identity.py` 在 `dataset-export/labeled/index.jsonl` 存在时会默认优先使用它。

## 自动标签的来源

- `fresh`：采集时 15 秒内原版右键详情刚确认的身份；
- `stale` / 历史：身份来自上一帧缓存，可能是错的；
- `unknown`：原版没认出，需要人工补标；
- `YOLO` 分数和血条只表示检测情况，不代表身份正确。

自动标签只是弱标签，训练前建议优先处理「身份未知」和「历史身份」。

## 当前范围

- 目前只标注英雄身份和星级；
- 装备图标还没有单独的标注界面；
- 裁图来自数据采集的槽位裁图，不对整帧重新画框；
- 标注文件是本机 JSONL，导出的训练索引在 `dataset-export/`，两者都已被 `.gitignore` 忽略。
