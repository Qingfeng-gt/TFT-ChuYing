# S19 棋盘 / 备战席棋子占位检测

从 `TFT-Vision-Screenshot-Lab` 精简合并进来的生产检测链路。它只做一件事：输入一张 1280×720 的 TFT 客户区截图，输出棋盘 28 格和备战席 9 格是否有己方棋子，以及每个 YOLO 预测框的屏幕坐标。

- 只检测占位（`friendly_unit`），不识别英雄身份、星级或装备；
- 不读游戏进程、不点击、不发送输入；
- `occupied` 表示检测框成功落格，`unknown` 不代表空格；
- 英雄身份仍由主工程原版右键详情识别，数据采集模式会把两者合并成弱标签。

## 目录

```text
native/vision/
  board_pilot.cpp                 原生检测程序（NDJSON stdin/stdout）
  setup-board-detector.ps1        编译 board-pilot 并安装到 .local
  board/
    geometry.json                 1280×720 棋盘 / 备战席参考点和 ROI
    model/friendly-unit.onnx      512×512 FP32 ONNX（YOLO11n）
    dataset/                      750×390 ROI 训练集（train/val/test + YOLO 标签）
    eval/
      truth.json                  验证 / 测试帧的人工赋格真值
      images/                     6 张 val/test 全帧截图
      evaluate.py                 阈值选择、格子指标和报告
      reference-summary.json      合并前的参考指标
    train.py                      训练 + 导出 ONNX
    requirements.txt
```

## 构建

需要主工程 `native/vision/.local` 里已有的 ONNX Runtime SDK 和 JSON 头文件（由 `native/vision/setup.ps1` 准备）：

```powershell
# 只构建棋盘检测器
.\native\vision\setup-board-detector.ps1

# 或者构建全部原生程序（tft-vision + board-pilot）
.\native\vision\setup.ps1 -Runtime directml
```

脚本会编译 `board_pilot.cpp`，把 `board-pilot.exe` 和 CPU ONNX Runtime DLL 放到 `native/vision/.local/board/`。默认使用已有的 LLVM-MinGW 编译器；换机器时可用 `-Compiler`、`-Ninja` 指定。

也可以直接用 CMake 构建 `board-pilot` 目标；`setup-board-detector.ps1` 内部使用的是 `native/vision/.local/build-board`：

```powershell
cmake --build native/vision/.local/build-board --target board-pilot
```

## 协议

每行一个 JSON 请求：

```json
{"version":1,"id":"demo","method":"observe","params":{"imagePath":"D:/path/frame.png","threshold":0.35}}
```

响应：

```json
{"version":1,"id":"demo","result":{"board":{...},"bench":{...},"detections":[...],"timings":{...}}}
```

- `params.imagePath`：1280×720 的 PNG/JPG/BMP 全帧截图；
- `params.threshold`：默认 0.25；留出评估选出的工作阈值是 0.35；
- `board`：`R1_C1` ~ `R4_C7`；`bench`：`SLOT_1` ~ `SLOT_9`；
- `detections[]`：`score`、`xyxy`（原图像素）、`slot`（落格或 null）、`unmappedReason`；
- 结果固定 `authoritative:false`，不能用来覆盖生产虚拟棋盘。

## 训练

```powershell
$env:PYTHONUTF8 = '1'
python -m pip install -r native/vision/board/requirements.txt
python native/vision/board/train.py
```

默认从 `yolo11n.pt` 开始，512×512、CPU、36 轮，训练集 / 验证集 / 测试集为 15 / 3 / 3 帧（82 / 23 / 35 个标注占位）。训练输出在 `board/runs/friendly-unit/`，ONNX 会覆盖 `board/model/friendly-unit.onnx`。

首次训练如果本地没有基础权重，Ultralytics 会自动下载 `yolo11n.pt`；离线环境可把权重放到 `board/model/yolo11n.pt`，或通过 `--base` / `YOLO_BASE` 指定。

身份分类原型使用数据采集导出的槽位裁图：

```powershell
npm run data:export
python native/vision/board/train_identity.py --val-match <对局目录名>
```

结果和限制见 [英雄身份分类器原型结果](../../../docs/IDENTITY_CLASSIFIER_EXPERIMENT.md)。

数据是 750×390 的棋盘 + 备战席 ROI，标签是单类 `friendly_unit`。新增数据时保持同样的 ROI 和 YOLO 标注格式即可。

## 单帧测试

`test_frame.py` 在一张 1280×720 截图上同时跑：

1. `full-state.exe`：回合、阶段、金币、等级、经验、商店、玩家血量 / 排名、羁绊、装备栏、棋盘占位；
2. `friendly-unit.onnx` 棋盘 / 备战席 YOLO 占位和检测框；
3. `S19/heroes.onnx` 对每个检测框做英雄身份分类；
4. `S19/equipment.onnx` 对左侧装备栏 10 格做装备分类；
5. 输出 JSON 和叠框图。

```powershell
python -X utf8 native/vision/board/test_frame.py D:\path\frame.png --threshold 0.35 --topk 3
# 或
npm run board:test-frame -- D:\path\frame.png --topk 3
```

输出：

- `fullState`：回合 / 阶段 / 金币 / 等级 / 经验 / 商店 / 玩家 / 羁绊 / 装备栏；
- `board` / `bench`：28 / 9 格占位；
- `detections[]`：YOLO 框、落格、`heroes[]` 分类候选；
- `equipment[]`：装备栏非空槽位的分类候选；
- 同目录下 `runs/test-frame/*-annotated.jpg` 或 `--out` 指定的叠框图；
- `timings`：占位检测和全字段识别耗时。

当前英雄模型 56 类、装备模型 14 类；训练集里没有的英雄 / 装备会被猜成其他类别，低置信度只能说明“不确定”，不能当成正确身份。

## 评估

```powershell
$env:PYTHONUTF8 = '1'
python native/vision/board/evaluate.py
python native/vision/board/evaluate.py --image D:/path/frame.png
```

- 阈值只在 val 上按格子 F1 选择，再在 test 上报告；
- 指标是格子命中 / 漏检 / 误报，不是框 IoU mAP；
- 测试集是同一留出对局的三个画面，不代表跨对局、跨皮肤或战斗移动准确率。

合并前的参考结果见 `eval/reference-summary.json`：阈值 0.35，测试 3 帧，棋盘 17 命中 / 5 漏检、备战席 12 命中 / 1 漏检、误报 0。

## 限制

- 只支持 1280×720 参考布局的 S19/S18 标准模式；
- 不验证是否在己方棋盘、是否战斗中、是否被遮挡；
- 单位朝向、装备特效、战斗移动和不同棋盘皮肤仍需更多对局样本；
- 不要把模型预测直接当作人工标注再训练，会形成确认偏差；
- 主工程「数据采集」模式会把整帧、ROI、槽位裁图和弱标签写到 `collected/`，用于持续补数据。
