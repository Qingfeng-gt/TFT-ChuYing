# 识别 / AI 实验使用指南

首页运行区可在「原版挂机」和「AI 模拟」之间切换，两者互斥。原版流程保留；AI 模拟只读，不改游戏窗口大小和设置。新识别与策略路径由 Electron 主进程通过本地子进程管道串联，不开放网络端口。

## 桌面端快速体验

1. 启动 Windows 测试版，或在安装项目依赖后运行 `npm run dev`；在首页运行区切换到 **AI 模拟**。
2. 首次默认用内置回放，直接点「开始模拟」即可，无需模型或游戏客户端。已有配置的用户可在「识别设置」改为「状态回放」和「内置示例规则」。运行状态、预览和决策都在首页查看。
3. 试用自定义大脑时选「自定义 Python」，选择 `python.exe` 和 [`scripts/ai-replay/example-brain.py`](../scripts/ai-replay/example-brain.py)。也可替换成实现下方协议的脚本。
4. 在首页点「立即停止」，或按 `Ctrl+Shift+F10`（运行区显示快捷键时可用）。超时、无效协议、识别进程退出均不会触发原版挂机。

### Windows 原生识别

> 设置页的「识别引擎」现在可以在原版和原生之间切换。原生识别接管 HUD、商店和阶段，棋盘/备战席仍用原版右键详情；坐标层会把截图归一化到 1280×720，并把鼠标坐标按实际客户区缩放，因此支持任意 16:9 窗口化分辨率。

在 Windows x64 安装 CMake 3.20+、VS C++ x64 工具链和 Windows SDK。在仓库根目录的 PowerShell 执行：

```powershell
.\native\vision\setup.ps1              # DirectML 运行时（同一包也可选 CPU）
.\native\vision\setup.ps1 -Runtime cpu # 可选：仅 CPU 的独立运行时
```

若使用 LLVM-MinGW，请传入 `-CxxCompiler <x86_64 C++ 编译器绝对路径> -Ninja <ninja.exe 绝对路径>`。如需要忽略失效的系统代理，可选 `-NoProxy`。脚本固定下载版本、校验 SHA-256，在被 Git 忽略的 `native/vision/.local/` 下生成 `bin-directml/` 或 `bin-cpu/` 和 `models/`。运行时 DLL 放在可执行文件同目录。默认 Electron 安装包不包含原生引擎、模型或 CUDA。

- 开发版会自动发现本地构建；也可在「识别设置」手动选择 `tft-vision.exe` 和 `models`。图片测试选「图片文件」、赛季 S18 和 `public/gamePhotos/S18/备战环节.png`，返回首页启动后查看标出 OCR 区域的预览、耗时和观察 JSON。
- 用「TFT 窗口」时，手动把国服 TFT 游戏窗口切到前台。DXGI 捕获显示器输出、在 GPU 拷贝时裁出客户区再下载到 CPU；GDI 回退也只读可见客户区。游戏离开前台、跨屏、最小化、黑屏或比例不支持时不发给大脑。它不是后台窗口独占采集。
- 当前是 S18/S19 简体中文标准 16:9 布局的 MVP。将 720p 参考坐标映射到原图，在原始像素上截取 ROI，**不把全帧先缩到 720p**。未验证 HUD 缩放、非标准模式及真实 2K/4K 准确率。阶段横幅消失、模板不匹配或 OCR 不可靠时返回 `unknown`。
- 已接入 PP-OCRv4 识别模型（`ch_PP-OCRv4_rec_infer.onnx` 和 `ppocr_keys_v1.txt`）；用 BGR 的 `N×3×48×320` 文本 ROI 与 CTC 解码，不要求全屏文字检测。支持金币、回合、部分阶段/弹窗、等级、经验、商店名称和价格、局部占位。价格必须与赛季字典一致才会写入；空备战席需匹配模板，不把未识别当空。没有棋子身份/星级/装备 YOLO 权重，也没有血量、强化选项或选秀内容识别。
- 「自动」在提供方存在时尝试 CUDA、DirectML；已安装 GPU EP 但初始化失败时，须显式允许才降级到 CPU。明确选择 CPU 或使用仅 CPU 包的「自动」无需降级开关。界面显示实际会话 provider。CUDA 需另外准备兼容的 x64 ORT GPU 运行时和 DLL 依赖，当前只接入了 API，未实测。

### 只读采集与性能基准

手动进入测试局并让游戏窗口保持在前台。在仓库根目录运行：

```powershell
$vision = '.\native\vision\.local\bin-directml\tft-vision.exe'
$run = Join-Path 'native/vision/.local' ('s19-recording-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
& $vision --probe-window 30 --capture gdi --interval-ms 1000 --output-dir $run
npm run ai:benchmark -- --season S19 --manifest (Join-Path $run 'capture.ndjson')
npm run ai:benchmark -- --season S19 --live 20 --capture gdi --provider directml
```

- 原生采样不加载模型、不启动大脑，也不接受输入授权。只保存前台 TFT 客户区的原始尺寸 PNG 和 `capture.ndjson`；输出目录必须尚不存在，省略则只测截屏。前台丢失或黑屏会写入 `unavailable`，不保存该帧。不上传；游戏截图可能包含玩家昵称，请勿直接分享或提交。
- 基准命令需要 Node.js 22.7+。文件模式让不同 provider 顺序处理相同的帧；实时模式单独测当前窗口。两者都不启动大脑或发送游戏输入，默认丢弃 3 次预热。`inferenceMs` 是模型执行耗时，`workerMs` 是 Node 到原生进程的请求往返耗时，包含截图或文件解码、推理与解析，不含 AI 决策和 Electron 渲染。图片模式可选 `--ocr-text` 调试取框、识别文本和置信度。
- `--capture gdi` 显式选择现有 GDI 可见窗口截屏。DXGI 若报告 `显示输出包含受保护内容` 会跳过该帧，不会因此自动切到 GDI。

数值和准确率见 [S19 真实对局测试记录](S19_LIVE_TEST.md)。

### 单次买牌测试

首页「开始模拟」永远不发送输入。「识别设置 → 开发者测试 · 单次买牌」里的「授权单次买牌…」是独立入口，只用于你有权限自动化的测试对局：需要原生实时窗口、可用的急停快捷键和本机确认对话框，不会记住授权。手动切到 **1280×720 标准布局** 的测试对局，30 秒内最多尝试一次；不排队、不刷新、不升级。任意回放和截图文件不能授权输入。

大脑不传鼠标坐标，只指定商品槽位和预期棋子 ID。执行器重新截图，核对窗口、回合、备战状态、弹窗、实读费用、金币以及同一个已确认空的备战席，任一不符则不点。发出点击后，再用新帧检查金币扣减、商品消失和占位变化；证据不足只记 `unconfirmed`，不会重试。急停不能撤回已经提交的点击。本机尚未在真实对局验证这条路径。

## 命令行回放

下面的命令只读状态或图像文件，不打开游戏、不截图或发送鼠标输入。Node.js 20+ 即可运行，不依赖 Electron 或 `node_modules`。此处的内置决策是演示规则，不是原版 `StrategyService`。

```powershell
npm run ai:replay
npm run ai:replay -- --brain python --brain-arg scripts/ai-replay/example-brain.py
node scripts/ai-replay/run.mjs --replay scripts/ai-replay/example.json
```

每帧输出一行 `{ observation, decision, result }`。机器读取时直接运行 `node`，避免 npm 的命令提示文本。内置规则选第一个通过校验的商品；Python 示例先保留 10 金倍数的预算（最多 50 金），用已确认的场上棋子及可选赛季字典计算羁绊重叠，再按价格选择。没有字典或棋子身份时不臆测羁绊；战斗帧和不能确认空备战席的帧都等待。这是示例规则，不做卡池推断和搜索。回放中的 2K 尺寸是示例状态，不是 2K 识别结果。

也可把图片交给实现同一协议的识别进程，例如测试本项目的原生 HUD OCR：

```powershell
node scripts/ai-replay/run.mjs --vision .\native\vision\.local\bin-directml\tft-vision.exe --vision-arg=--models --vision-arg .\native\vision\.local\models --vision-arg=--provider --vision-arg directml --image .\public\gamePhotos\S18\备战环节.png
```

CLI 图片模式不发送赛季字典和布局 `hello`，因此原生程序只输出无需字典的 HUD 字段；完整商店与占位输出从桌面端验证。`--image`、`--vision-arg`、`--brain-arg` 可重复。参数含前导 `-` 时用 `--brain-arg=-u` 一类的写法。宿主不通过 shell 执行插件；外部进程仍有当前用户权限，不是沙箱，只运行你信任的程序和脚本。

## 子进程接口

使用 UTF-8 每行一个 JSON。子进程保持运行，stdin 收到一条请求后，在 stdout 回复一行并刷新缓冲；调试日志写 stderr。每个插件最多一个在途请求，每条请求/响应最多 256 KiB。命令行默认超时 5 秒，可用 `--timeout-ms` 调整；面板大脑超时 3 秒。超时、协议错误或子进程退出导致无法响应时，停止会话并结束本次启动的直接子进程，不回退到原版挂机。

```json
{"version":1,"id":1,"method":"observe","params":{"sessionId":"example-session","observationId":1,"imagePath":"C:\\data\\sample.png"}}
```

桌面端原生识别先接收 `hello`（会话 ID、赛季字典、参考点位和置信度阈值）；返回实际 provider。`observe` 的 `result` 返回一个观察帧（与回放文件的 `frames` 条目相同），或 `{ "unavailable": "原因" }`。`decide` 的 `params` 是 `{ observation, previousResult, roster? }`：`observation` 由宿主校验并补齐；首次调用的 `previousResult` 为 `null`，其余为上一帧的 `{ observationId, status, code }`；桌面端已知赛季时额外传 `{ id, name, cost, traits }[]`。正常与失败响应如下：

```json
{"version":1,"id":1,"result":{"season":"S19","gold":{"status":"known","value":8,"confidence":0.99}}}
{"version":1,"id":1,"error":"model file is missing"}
```

### 帧与决策

- 可用字段：`season`、`capturedAtMs`（Unix 毫秒，非必填）、`geometry`（`width`、`height`，客户区像素）、`round`（如 `2-1`）、`phase`（`planning` / `combat` / `ended`）、`shopStatus`（`open` / `closed`）、`modalStatus`（`none` / `augment` / `carousel` / `other`）。三种状态枚举允许 `unknown`。
- `gold` / `level` / `playerHp` 为 `{status: "known", value, confidence}` 或 `{status: "unknown", value: null}`，省略时为未知。`xp` 为 `{status: "known", current, total, confidence}` 或 `{status: "unknown"}`。槽位以 `board.R1_C1` … `R4_C7`、`bench.SLOT_1` … `SLOT_9`、`shop.SHOP_SLOT_1` … `SHOP_SLOT_5` 表示；省略的槽位为 `unknown`，不是 `empty`。`empty`、`occupied`、`identified` 都需 `confidence`；`identified` 还需 `unitId`，商店费用 `cost` 不明时可省略或填 `null`。置信度范围为 0 到 1。
- `decide` 的响应 `result` 包含 `sessionId`、`basedOnObservationId`、`action`，可附加 `reason`。可以返回 `{ "type": "wait" }`、`{ "type": "buy", "slot": "SHOP_SLOT_1", "expectedUnitId": "DA_Annie19" }`、`{ "type": "refresh" }` 或 `{ "type": "level" }`。刷新和购买经验目前只做基础前置条件模拟，不会提交输入。其他动作会被拒绝。
- 模拟买牌要求**本帧**观测为备战、商店开启且无弹窗，商品、金币、至少一个空备战席均有足够置信度（≥0.9），且金币足够。暂不模拟备战席满时触发的合成。拒绝的决策记录 `rejected` 与原因（例如 `stale-observation`），不会重试；`simulated` 仅代表动作通过离线校验，不会提交鼠标输入或改变下一帧的回放事实。

## 本机验证

| 场景 | 结果 |
| --- | --- |
| S18 `备战环节.png` (1280×720) | CPU / DirectML 均读出 22 金币、2-6、5 级、4/20 经验；5 个商店槽位中确认 3 张棋子的名称和价格；皮肤不同的备战席不判空 |
| S18 `战斗环节.png` 及遮挡样本 | 读出 1 金币、1-3、战斗；选秀、强化、锻造器、投降菜单/确认样本不放行买牌 |
| 同一备战截图，7 次重复暖帧，预览关闭 | 仅模型推理中位数：原生 CPU 500.2 ms，原生 DirectML 81.5 ms；ORT profile 记录到 DirectML 和 CPU 节点 |
| Electron 与失败路径 | 构建和设置页烟测通过，覆盖内置回放、图片预览、无客户端等待、停止；另验证 Python 回放、插件超时/取消、缺模型、无效 EP 及无授权/图片输入限制 |

以上 S18 数字不包括窗口截屏、图片编解码和大脑决策。补充的 [S19 实时测试](S19_LIVE_TEST.md) 使用 720p 实际对局，尚未验证原版 TS 延迟对比或原生 2K。全仓 `npm run typecheck` 仍有原先的项目引用、LCU 与渲染层诊断；可单独使用 `npm exec -- electron-vite build` 构建。
