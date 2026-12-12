/// <reference types="vite/client" />

import {ConfigApi, HexApi, IpcApi, LcuApi, TftApi, LineupApi, UtilApi, SettingsApi, StatsApi, DebugToolsApi, WindowControlsApi, IpcRendererBridge} from "../electron/preload.ts";
import type { AiApi } from '../src-backend/ai/types';
import type { DataCollectionApi } from '../src-backend/collector/types';
import type { NativeTestApi } from '../src-backend/native-test/types';

export {}   // 让文件变成模块，避免全局污染

//  typescript里面，一个.ts or .d.ts文件如果没有任何import和export，ts会把它视为脚本文件，可能污染全局命名空间。

declare global {
    interface Window {
        ipcRenderer:IpcRendererBridge
        ipc:IpcApi
        lcu:LcuApi
        config:ConfigApi
        hex:HexApi
        tft:TftApi
        lineup:LineupApi      // 阵容配置 API
        util:UtilApi          // 通用工具 API
        settings:SettingsApi  // 通用设置 API（与后端 SettingsStore 对接）
        aiLab: AiApi
        dataCollection: DataCollectionApi  // 数据采集模式
        nativeTest: NativeTestApi          // 原生识别测试
        stats:StatsApi        // 统计数据 API
        debugTools:DebugToolsApi  // 调试工具 API（仅开发版可用）
        windowControls:WindowControlsApi  // 自绘标题栏的窗口控制
    }
}
