# 全字段单帧识别（full-state）

从 `TFT-Vision-Screenshot-Lab` 合并进来的单帧识别实验，输入一张 1280×720 截图，输出：

- `round` / `phase` / `gold` / `level` / `xp` / `nextLevel`
- 商店 5 格、刷新费用和免费次数
- 玩家血量 / 排名 / 右侧玩家列表
- 左侧装备栏、棋盘 / 备战席占位
- 已激活羁绊和可见羁绊行

它只读图片，不连接游戏窗口、不点击、不发送输入。棋盘身份仍由 `board-pilot + heroes.onnx` 另行分类，`full-state` 自己的 `identity` 字段没有配置外观库时保持 unknown。

## 构建

`native/vision/CMakeLists.txt` 提供 `full-state` 目标：

```powershell
.\native\vision\setup.ps1 -Runtime directml
# 或只构建 board-pilot + full-state
.\native\vision\setup-board-detector.ps1
```

运行需要：

- `native/vision/.local/models` 下的 PP-OCRv4 模型和字典；
- `native/vision/board/model/friendly-unit.onnx`；
- `native/vision/board/geometry.json`；
- 本目录的 `catalog.json` 和 `item-templates/`。

## 协议

```json
{"version":1,"id":"frame","method":"observe","params":{"imagePath":"D:/path/frame.png"}}
```

响应一行 JSON，`result` 是完整识别结果。命令行调用示例：

```powershell
$req = '{"version":1,"id":"f","method":"observe","params":{"imagePath":"D:/path/frame.png"}}'
$req | .\native\vision\.local\bin-directml\full-state.exe `
  .\native\vision\.local\models `
  .\native\vision\board\model\friendly-unit.onnx `
  .\native\vision\board\geometry.json `
  .\native\vision\full-state\catalog.json
```

应用内测试页 `npm run board:test-frame` / 「原生识别测试」会自动调用它，并结合英雄、装备分类模型。

## 来源与限制

- 代码来自实验室 `full-state`，只保留生产测试需要的源码、目录和装备模板；
- 需要 1280×720 参考布局，其他尺寸会先缩放；
- OCR 约 1.5–2 秒/帧，适合离线测试，不是实时挂机路径；
- 单帧不能验证游戏阶段、是否己方棋盘、遮挡和布局变化；
- `unknown` / `candidate` 不能当成确认值。
