/**
 * 原生识别引擎的路径和选项
 *
 * 开发版默认从 native/vision/.local 自动发现，也可以在「识别设置」里手动选择。
 * 打包版必须手动配置，不会把模型和 exe 塞进安装包。
 */

import { app } from 'electron';
import Store from 'electron-store';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_AI_OPTIONS, type AiOptions, type AiSelections } from './types';
import { getSeasonIdByMode } from '../TFTInfo/SeasonRegistry';
import { TFTMode } from '../TFTProtocol';

export interface NativeVisionPaths {
    /** tft-vision.exe 的完整路径 */
    nativeExe: string;
    /** PP-OCR 模型目录 */
    models: string;
    /** 推理 provider / 截图后端等选项（与离线识别实验共用 ai-lab 配置） */
    options: AiOptions;
}

/** 原生识别读取的 electron-store（与离线识别实验共用） */
function store() {
    return new Store<{ options: AiOptions; paths: AiSelections }>({
        name: 'ai-lab',
        defaults: { options: DEFAULT_AI_OPTIONS, paths: {} },
    });
}

/** 静态资源根目录：开发版是项目 public，打包版是 resources */
export function nativeVisionPublicRoot(): string {
    return app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'public');
}

/**
 * 解析原生识别程序和模型目录
 * @throws 未配置或文件不存在时抛出带用户提示的错误
 */
export function resolveNativeVision(): NativeVisionPaths {
    const settings = store();
    const paths = {...settings.get('paths')};

    if (!app.isPackaged && (!paths.nativeExe || !paths.models)) {
        const root = join(app.getAppPath(), 'native', 'vision', '.local');
        const selected = join(root, 'selected-runtime.txt');
        const variant = existsSync(selected) && readFileSync(selected, 'utf8').trim() === 'cpu' ? 'cpu' : 'directml';
        const nativeExe = join(root, `bin-${variant}`, 'tft-vision.exe');
        const models = join(root, 'models');
        if (!paths.nativeExe && existsSync(nativeExe)) paths.nativeExe = nativeExe;
        if (!paths.models && existsSync(models)) paths.models = models;
    }

    if (!paths.nativeExe || !existsSync(paths.nativeExe)) {
        throw new Error('未找到原生识别程序，请先在「设置 → 识别引擎」中选择 tft-vision.exe');
    }
    if (!paths.models || !existsSync(paths.models)) {
        throw new Error('未找到原生 OCR 模型目录，请先在「设置 → 识别引擎」中选择模型目录');
    }

    return {
        nativeExe: paths.nativeExe,
        models: paths.models,
        options: {...DEFAULT_AI_OPTIONS, ...settings.get('options')},
    };
}

/**
 * 启动前的同步检查
 * @throws 原生程序/模型缺失时抛出
 * @description 发条鸟和 S4 等原生不支持的模式会直接回退原版识别，不在这里拦截
 */
export function assertNativeVisionReady(mode: TFTMode): void {
    const season = getSeasonIdByMode(mode);
    if (mode === TFTMode.CLOCKWORK_TRAILS || (season !== 'S18' && season !== 'S19')) {
        return;
    }
    resolveNativeVision();
}
