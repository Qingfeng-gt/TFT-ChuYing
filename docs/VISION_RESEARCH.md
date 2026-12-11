# 识别试验结论（已合并 / 未合并）

`TFT-Vision-Screenshot-Lab` 最初是临时试验目录。棋盘占位检测链路已经合并到主工程；这里保留结论和边界，避免以后再从旧目录找资料。

## 已合并

| 内容 | 新位置 |
| --- | --- |
| 棋盘 / 备战席 YOLO 占位检测 | `native/vision/board_pilot.cpp` |
| CMake 目标 / 构建 | `native/vision/CMakeLists.txt`、`setup-board-detector.ps1` |
| 几何配置 | `native/vision/board/geometry.json` |
| `friendly_unit` ONNX | `native/vision/board/model/friendly-unit.onnx` |
| 750×390 ROI 训练集 | `native/vision/board/dataset/` |
| 训练 / 评估 | `native/vision/board/train.py`、`evaluate.py` |
| 留出真值和评估指标 | `native/vision/board/eval/` |
| 数据采集与导出 | 首页「数据采集」、`scripts/dataset/export.mjs` |

留出评估（3 张同局测试图，阈值 0.35）：棋盘 17 命中 / 5 漏检，备战席 12 命中 / 1 漏检，误报 0。指标按格子，不是框 IoU mAP；测试集来自同一场，不能代表跨对局准确率。

## 未合并

- `full-state`：血条几何 + YOLO + 装备模板 + 外观候选检索的完整单帧实验。它的装备模板是从主工程 `public/resources/assets/images/equipment` 再导出的，属于重复资源；外观候选库只有少量弱标签，身份识别仍不可用。相关思路已用于当前数据采集（血条 + YOLO + 原版身份弱标签），但 222MB 的实验产物没有搬。
- `shop-pilot`：商店卡片 YOLO + OCR 试验。主工程商店识别仍以现有 OCR／原生识别为准，未被生产流程使用。
- `board-baseline`、`deps`、`yolo11n.pt`、训练过程截图、报告图片、`__pycache__` 等临时产物。
- 旧 `collected/` 采集目录（如需保留，直接复制到主工程 `collected/` 再用 `npm run data:export`）。

## 仍待补充

- 棋子身份分类 / 多类检测的训练数据；
- 装备图标在棋盘 / 备战席上的完整识别；
- 战斗移动、不同棋盘皮肤、遮挡、2K/4K 和不同对局的盲测集；
- 采集数据的人工复核与标注流程。当前 `manifest.jsonl` 中的 YOLO 预测不是人工标注，不能直接当训练标签。

完整的替换右键识别路线见 [被动识别替换右键识别](PASSIVE_RECOGNITION_ROADMAP.md)。
