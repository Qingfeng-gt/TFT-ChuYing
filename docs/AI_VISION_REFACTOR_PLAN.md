# TFT 可插拔识别引擎与 AI 大脑改造方案（V2）

> 基于仓库 v2.1.0（`fb04d0c`）的代码审查，2026-12-08。以下架构和验收目标用于逐步迁移，当前覆盖范围以使用指南为准。

**实施状态：** 已保留原版挂机入口，并接入 Electron 的回放 / 原生识别与内置 / Python 大脑。原生 MVP 采用 C++17、DXGI/GDI、WIC 和固定 ROI PP-OCR（没有引入 OpenCV C++）；使用本地管道，不启动监听服务。已验证 CPU / DirectML 图片推理和桌面 IPC，真实输入只开放单独授权的一次买牌测试，尚未进行对局验收。启动、协议和实测见[使用指南](AI_REPLAY.md)。原版耗时基准、原生 2K/4K 实测、棋子检测模型、完整策略和打包分发仍待完成。

## 1. 目标与现状校正

保留 Electron 控制面板、游戏生命周期、赛季/阵容资源和现有输入实现。引入相互独立的识别引擎与策略大脑，逐步支持高分辨率截图、GPU 推理、标准化状态和自定义策略。首轮不改变默认运行路径。

| 模块 | 仓库实际现状 | 改造方向 |
| --- | --- | --- |
| 识别 | `package.json`、`src-backend/tft/recognition/`：nut-js、sharp、OpenCV.js 模板匹配、Tesseract.js OCR | 保留 Legacy 引擎；新增 Native 引擎，不是迁移现有 ONNX 模型 |
| 画面尺寸 | `states/StartState.ts` 调用 `utils/TftWindowLocator.ts`，强制客户区为 1280×720；`TFTProtocolS18.ts` 记录固定像素点位 | Legacy 保持原行为；Native 不主动降分辨率，使用独立布局和坐标映射 |
| 棋盘/备战席 | `TftOperator.getBenchInfo()` / `getFightBoardInfo()` 先判断血条占位，再右键打开详情读取名称、星级和装备 | 分离被动观察与主动查询，逐步消除对详情面板的依赖 |
| 金币 | `TftOperator.getCoinCount()` 失败时会点击强化槽位和商店 | 新识别接口只能读取，不以点击作为失败恢复手段 |
| 状态 | `services/GameStateManager.ts` 已有棋盘、备战席、商店、装备、等级、经验和金币快照；由策略采集，也会在操作后更新缓存 | 扩展为带时效、置信度和来源的独立观察协议，区分实测与推断 |
| 策略 | `services/StrategyService.ts` 已有阶段驱动、阵容锁定、购买、刷新、升级、装备等逻辑，与识别和动作耦合 | 保留完整旧路径，逐步提取纯决策规则，不一次重写约四千行策略代码 |
| 生命周期 | `services/HexService.ts`、`states/GameRunningState.ts`、`services/GameStageMonitor.ts` | 复用生命周期与阶段事件，统一新引擎和大脑的启动、取消、退出与异常处理 |
| 赛季资源 | `TFTInfo/SeasonRegistry.ts` 当前配置 S19，`lineup/`、`public/resources/` 已有相应资源 | 复用棋子 ID/装备 ID、赛季与阵容数据；向外部大脑导出版本化规则数据 |

**尚缺的资产：** PP-OCR 权重由 `native/vision/setup.ps1` 下载，不提交到仓库。`public/gamePhotos/S18/` 有 1280×720 完整截图和少量裁剪图；没有现成的 2K/4K 标注评测集和经过验证的 TFT YOLO 权重。

## 2. 总体架构与可选项

```text
React / Electron UI（现有面板）
   │ 设置、状态、诊断、停止（IPC）
Electron Main / MatchCoordinator（复用既有生命周期）
   │
   ├─ VisionEngine ── Legacy adapter / Native process / Replay
   │         └─ Observation（只读、统一状态）
   │                      │
   ├─ StateStore / StateTracker（事实与推断分开）
   │                      │
   ├─ Brain ───────── Built-in rules / External process
   │         └─ Decision（语义动作，关联观察版本）
   │                      │
   └─ ActionExecutor ─ 校验、单步执行/模拟、确认、停止保护
                           └─ MouseController（仅授权测试中的实际输入）
```

控制面是唯一协调者。识别服务和大脑之间不另外建立直连通道，双方都不决定全局生命周期，也不直接操作鼠标。高频截图和推理留在识别进程，Electron 和大脑常规只接收小体积状态。

三组设置彼此独立：

| 设置 | 候选值 | 默认与约束 |
| --- | --- | --- |
| `vision.engine` | `legacy`、`native`、`replay`，后续可注册其他实现 | `legacy`；Replay 用于离线开发和回归测试 |
| `vision.provider` | `auto`、`cpu`、`directml`、`cuda`，预留其他 EP | 仅对支持相应 EP 的引擎有效；后端返回实际能力，不将未安装 EP 显示为可用 |
| `brain.type` | `builtin`、`external` | `builtin`；external 由本地可信程序实现语言无关的协议 |

补充设置：截图后端、布局、模型集、GPU 设备、帧率上限、字段置信度阈值、是否允许降级、仅观察/模拟模式。运行中切换引擎/模型须先停止会话，不能无通知地混用坐标和状态。

首次兼容矩阵：`legacy+builtin` 保持现有流程；`replay+external` 最先联调；`native+external` 按观察能力逐步接通；`native+builtin` 在旧策略拆分后接通。原识别存在主动鼠标查询，不能先声称所有组合都能无条件互换。

## 3. 稳定的跨语言协议

### 3.1 接口与传输

先定义版本化 JSON 协议与运行时校验，再选择实现语言。第一版建议由 Electron 使用 `child_process.spawn` 启动本地子进程，通过 UTF-8 NDJSON（逐行 JSON）的 stdin/stdout 通信，stderr 专门记录日志。Windows Named Pipe 可作为后续替代传输；第一版没有必要实现常驻 HTTP 服务、远程监听或 Electron 原生 ABI 插件。

协议覆盖 `hello`（版本及能力协商）、`start`、`observe` / `decide`、`status`、`stop`、错误及结果。请求携带 ID 和会话 ID，具备超时、取消、消息大小限制和有界背压。模型缺失、版本不兼容、进程退出或初始化失败时停止该运行路径并明确告警，不自动开启旧版挂机流程。

拟建立的接口职责（非最终 TS/JSON Schema）：

```text
VisionEngine.start(config) -> capabilities
VisionEngine.observe(request) -> Observation
VisionEngine.stop()

Brain.decide(Observation, DecisionContext) -> Decision

ActionExecutor.execute(Decision, currentObservation) -> ActionResult
ActionExecutor.stop()
```

`VisionEngine` 不依赖输入模块；`Brain` 不依赖截图、屏幕坐标或鼠标。主动详情查询是单独的受控探查任务，不属于只读观察 API。

### 3.2 Observation V1

| 字段 | 语义 |
| --- | --- |
| `schemaVersion`, `sessionId`, `observationId` | 跨进程兼容性、会话隔离、单调观察序列 |
| `capturedAtMs`, `captureSpanMs` | 图像采集时间和多次采集跨度，不用 JSON 发送时间冒充采集时间 |
| `source` | 引擎、模型集版本、赛季/模式、配置与实际 provider |
| `geometry` | 客户区物理像素尺寸、布局 ID/版本、映射有效性；策略不依赖桌面坐标 |
| `round`, `phase`, `shopStatus`, `modalStatus` | 回合、备战/战斗、商店可用性与强化/选秀等独立界面状态；不能用一个枚举描述所有同时发生的状态 |
| `gold`, `level`, `xp`, `playerHp`, `streak` | 基础数值，每个字段可表达已知、未知、过期和置信度 |
| `board`, `bench`, `shop` | 以稳定逻辑槽位 ID 覆盖 28、9、5 格；分别表示明确为空、占用未识别、已识别或不可见 |
| `items`, `augmentOptions`, `carouselOptions` | 装备、强化与选秀；未支持时显式返回未知/能力缺失，不冒充空数组 |

例如，金币识别失败应为 `{ "status": "unknown", "value": null }`，而不是 `0`；棋子被遮挡时不能判为空格。棋子用赛季稳定 ID（参照现有 `TFTUnit`），名称用于展示，星级和装备分别记录识别状态。Legacy 在多次截图中识别的字段要记录各自采集时间，不能标为同一帧的原子状态。

`GameStateManager` 保留为旧策略兼容层，但新 `Observation` 不直接采用其乐观缓存或默认值。例如 `StrategyService.refreshGameState()` 当前将识别失败的金币写为 0，此行为不能进入新协议。

### 3.3 决策与执行结果

自定义大脑获取只读观察、赛季规则数据及上一动作结果，维护自己的历史信念状态。卡池估计、对手持牌推断、经济预测、羁绊收益属于策略域，不是视觉模型的观测事实。

决策仅包含有界语义动作（例如等待、购买指定商店槽位、刷新、升级、移动或选择指定选项），附带 `decisionId`、`basedOnObservationId`、有效期及可选理由。执行层拒绝未知动作、过期/跨会话决策、不可用槽位及不满足前置条件的指令。第一版每次只执行/模拟一个动作，用新观察确认结果后再次决策，不能将已发送鼠标指令等同于成功。结果记录 `accepted` / `rejected` / `confirmed` / `unconfirmed`。

## 4. Native Vision 设计

### 4.1 截图与布局

- Windows Graphics Capture（WGC）优先验证窗口捕获。DXGI Desktop Duplication 捕获显示输出，需要后续裁剪，并非天然的独立窗口截图。GDI 保留作兼容候选，不预设任何方案必然更快。
- 识别帧以客户区物理像素为坐标系，处理边框、DPI、缩放、显示器偏移、窗口移动与尺寸变化。布局绑定赛季/模式/比例；变化后重新校准。Legacy 720p 坐标不能直接用于原生 2K/4K 画面。
- 一帧复用所有 ROI。快速模式允许等比缩放至参考布局，优质模式从原始画面裁剪小文字/棋盘 ROI 再缩放或推理；不强制将全屏 4K 作为单个模型输入。分别测量 CPU/GPU 拷贝、图像预处理、PNG 编解码与计算。
- 被动观察不改变输入或窗口尺寸；遮挡、黑屏、窗口最小化、捕获中断和不支持的布局返回不可用状态。

### 4.2 模型与引擎分层

Native 进程内部采用 `CaptureBackend -> Frame -> Layout/ROI -> Detector/OCR -> Parser -> Observation`。首个实现选 C++17/20、CMake、OpenCV C++、ONNX Runtime C++ API、nlohmann/json。EP 和模型后处理分离，避免每增加一个 provider 就重写识别逻辑。

| 能力 | MVP 实现建议 | 后续优化 |
| --- | --- | --- |
| 回合/金币/等级/经验 | 校准后的固定 UI ROI + OCR，先验证已知数字和短文字 | 专用轻量识别模型、变化检测 |
| 商店 | 五个槽位 ROI，OCR 或棋子图像匹配，利用现有赛季字典 | 评估适合商店的分类与识别模型 |
| 棋盘/备战席 | 先识别占位/未知棋子，再接入目标检测 | 针对棋子身份、星级与遮挡采集标注数据，训练赛季适配模型 |
| 海克斯/选秀/装备 | 先检测界面类型；无法确认选项内容时保持未知 | 特定 UI 模型、OCR 字典与赛季映射 |

普通 YOLO 权重不等于 TFT 棋子识别能力；星级、装备及遮挡信息需独立评测。PP-OCR 需要匹配的识别模型、字符表与解码逻辑，非固定文本区域还可能需要文字检测网络。固定 ROI 优先评估直接识别，避免无意义的全屏 OCR。

模型集应含 manifest：文件、校验值、许可证、赛季适用性、输入形状/颜色与归一化、类别表/字符表、输出解析方式与阈值。没有真实模型时可用公开小模型仅验证 ORT/EP 链路，不能作为 TFT 识别能力交付。

### 4.3 Provider 优先级

- 本机 NVIDIA 显卡优先用 CUDA EP 做同模型加速对比，同时保留 CPU 基线。核对实际 ORT 包、CUDA/cuDNN 版本与 DLL 依赖后再确定环境。
- DirectML 作为 Windows 多品牌兼容路径；核对所选 ORT 版本的 DirectML 会话选项和并发约束，架构不绑定单一 EP，预留 WinML/TensorRT 等扩展。
- 初始化执行能力查询和 warmup，输出真实 provider 与 profiling 数据。部分算子落到 CPU 和 GPU 会话初始化失败是不同情况。仅在配置允许时重建 CPU 会话，并报告降级；否则暂停。
- 每帧推理初始限速建议 5 FPS，预览独立限速，有界最新帧队列。先证明 GPU 实际执行，再优化资源复用、GPU ROI 和 I/O Binding，避免未经验证的零拷贝承诺。

## 5. 外部大脑与控制面

先用 Python 本地进程实现离线回放中的基础决策，验证协议与可重复性；MCTS 不是第一阶段门槛。后续先完善可运行的经济/回合状态、合法动作、状态转移、随机抽样与价值评估，再评估搜索或强化学习收益。复用现有赛季与阵容数据。

Electron 设置页提供引擎、provider、模型、外部大脑选择；首页复用原有启停区，显示实际 provider、观测耗时、进程状态及决策结果。每种组合均走只读模拟入口；不能同时启动旧 `StrategyService` 和新大脑争用状态或输入。

独立停止信号由宿主管理。停止、观察超时、进程退出或窗口状态变化后，清空排队决策、拒绝迟到消息、取消剩余输入并确保按键释放；需要明确恢复，不自动重试旧指令。新路径的所有实际输入经过单一执行层。异常不应卡住控制面。只在离线回放或获得授权的测试场景开展自动化实验，不涉及客户端注入、反作弊规避或绕过游戏访问限制。

## 6. 目录与实施计划

```text
protocol/                       # JSON Schema、版本协议、样例消息
src-backend/vision/
  VisionEngine.ts               # 识别接口、能力协商和工厂
  LegacyVisionAdapter.ts        # 原有只读识别的兼容实现
  NativeVisionClient.ts         # 本地进程通信及生命周期
  ReplayVisionEngine.ts         # 从截图/状态 fixtures 回放
src-backend/brain/              # 决策接口、内置/外部适配器
src-backend/execution/          # 统一动作校验、模拟和结果
src-backend/services/           # 保留现有生命周期，新增协调器
native/vision/                  # CMake 独立项目、截图、推理、解析、CLI
brains/python/                  # 可运行的外部接口示例
fixtures/                       # 版本化状态、离线截图及期望值
```

以上是建议新增目录，不在 P0 搬动旧文件。Native 二进制、模型及 DLL 后续按 provider 独立构建和分发到 `resources` 目录，避免 Electron 的纯 Legacy 安装也必须构建 C++ 和安装 CUDA。

| 里程碑 | 实施任务 | 可验证交付 |
| --- | --- | --- |
| P0：基准与环境 | 安装原版依赖；确认 MSVC/Windows SDK；给原版分阶段计时；采集有真值的截图；制定协议与 replay fixtures | 原版可运行、离线可重复回放；记录截图、OCR、模板匹配、鼠标等待、快照总耗时，不编造帧率 |
| P1：插拔骨架 | Observation/Decision 协议校验、引擎/大脑接口、Replay、模拟执行器、独立设置入口 | 不改变 `legacy+builtin` 默认行为；不启动游戏也能完成 observation→decision→result；异常/超时停止 |
| P2：原生识别 | C++ 图像文件/窗口输入；ORT CPU/GPU demo；接入首个合法模型集；商店、金币、回合、占位输出与布局校准 | 同输入验证 CPU/GPU 正确性、实际 EP、延迟；2K 原生观察可用；未支持字段标未知 |
| P3：大脑联调 | Python 大脑、状态追踪、规则数据与决策回放；逐步抽离原业务规则 | 同一状态序列可对比多策略；无需游戏、无需鼠标验证；过期/非法动作有明确结果 |
| P4：完整能力与保护 | 棋子身份/星级/装备/海克斯的数据集与模型；其他布局；授权环境单步确认与停止演练；进程管理及打包 | 字段准确率达到目标；中断/崩溃演练通过；无重复动作和未经确认的成功状态；不影响 Legacy 用户 |

P0/P1 与数据集准备优先。模型训练和高分辨率准确率尚无测量，不适合将完整识别承诺为固定 3–5 天。P1 完成后 Native 与外部大脑可以独立推进。

## 7. 验收与基准口径

| 指标 | 测量方法 / 初始目标 |
| --- | --- |
| 正确性 | 人工标注同一赛季截图/片段，按字段统计金币/等级/商店文字准确率、槽位占位/身份准确率及未知率；未知不算正确空格 |
| 分辨率 | 1280×720、1920×1080、2560×1440、3840×2160；使用真实原生截图而非仅放大旧图；覆盖 HUD、窗口位置/DPI、不同阶段与弹窗 |
| 耗时 | 记录采集、ROI/预处理、GPU 推理、后处理/组装和端到端延迟的 P50/P95；冷启动与 warmup 分开；同模型/ROI 比较 CPU 和 GPU |
| 性能目标 | 2K 快速 HUD 观察初始目标 5 Hz、P95 不超过 200 ms；完整观察按字段覆盖率及 P0 基线另设门槛，不以少识别字段换取虚假速度优势 |
| 资源 | Electron 事件循环延迟、进程 CPU、GPU 利用率、峰值显存、队列长度；预览关闭/开启分别评测 |
| 大脑 | 固定 replay、模型/规则版本和随机种子，验证结果可比较及未知信息处理 |
| 异常与停止 | 模拟模型缺失、进程崩溃、版本不匹配、过期/重复决策、捕获中断、窗口变化；停止后无新输入，迟到决策不执行，错误在 UI 可见 |

以上为建议验收项，不是当前版本已经达到的实测结论。更新 Windows SDK、ONNX Runtime 或模型时，应核对版本的 API、依赖矩阵与许可，并重新做同图基准和隔离烟测。
