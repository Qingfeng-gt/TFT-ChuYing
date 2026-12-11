/**
 * 数据采集路径解析
 *
 * 开发版默认使用 native/vision 下的 board-pilot 构建产物和 board/ 里的模型；
 * 数据集写到主工程 collected/，打包版写到应用 userData/datasets。
 * 路径都可以在 electron-store 的 data-collection 中覆盖。
 */

import { app } from 'electron';
import Store from 'electron-store';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BoardDetectorPaths, CollectionOptions } from './types';
import { DEFAULT_COLLECTION_OPTIONS, normalizeCollectionOptions } from './types';

interface DataCollectionSettings {
    options: CollectionOptions;
    outputRoot?: string;
    boardPilotExe?: string;
    boardModel?: string;
    boardGeometry?: string;
}

function store() {
    return new Store<DataCollectionSettings>({
        name: 'data-collection',
        defaults: { options: DEFAULT_COLLECTION_OPTIONS },
    });
}

export function readCollectionOptions(): CollectionOptions {
    return normalizeCollectionOptions({...DEFAULT_COLLECTION_OPTIONS, ...store().get('options')});
}

export function saveCollectionOptions(options: CollectionOptions): void {
    store().set('options', options);
}

/** 默认检测器目录：开发版用 .local 里的构建产物和 board/ 里的模型；打包版在 resources/board-detector */
function defaultBoardPaths(): {exe: string; model: string; geometry: string} {
    if (app.isPackaged) {
        const root = join(process.resourcesPath, 'board-detector');
        return {
            exe: join(root, 'board-pilot.exe'),
            model: join(root, 'friendly-unit.onnx'),
            geometry: join(root, 's19-1280x720.geometry.json'),
        };
    }

    const vision = join(app.getAppPath(), 'native', 'vision');
    const local = join(vision, '.local');
    const selected = join(local, 'selected-runtime.txt');
    const runtime = existsSync(selected) && readFileSync(selected, 'utf8').trim() === 'cpu' ? 'cpu' : 'directml';
    const candidates = [
        join(local, `bin-${runtime}`, 'board-pilot.exe'),
        join(local, 'board', 'board-pilot.exe'),
    ];
    return {
        exe: candidates.find(existsSync) ?? candidates[1],
        model: join(vision, 'board', 'model', 'friendly-unit.onnx'),
        geometry: join(vision, 'board', 'geometry.json'),
    };
}

/** 解析棋子检测程序、模型和几何配置 */
export function resolveBoardDetector(): BoardDetectorPaths {
    const settings = store();
    const defaults = defaultBoardPaths();
    const exe = settings.get('boardPilotExe') || defaults.exe;
    const model = settings.get('boardModel') || defaults.model;
    const geometry = settings.get('boardGeometry') || defaults.geometry;

    const missing = [
        !existsSync(exe) && `检测程序 ${exe}`,
        !existsSync(model) && `棋子占位模型 ${model}`,
        !existsSync(geometry) && `棋盘几何配置 ${geometry}`,
    ].filter(Boolean) as string[];

    return {
        exe, model, geometry,
        available: missing.length === 0,
        error: missing.length ? `缺少${missing.join('、')}` : undefined,
    };
}

/** 解析数据集根目录 */
export function resolveCollectionOutputRoot(): string {
    const configured = store().get('outputRoot');
    if (configured) return configured;

    if (!app.isPackaged) return join(app.getAppPath(), 'collected');
    return join(app.getPath('userData'), 'datasets');
}

/** 供设置页或诊断使用 */
export function collectionPaths(): { outputRoot: string; detector: BoardDetectorPaths } {
    return {outputRoot: resolveCollectionOutputRoot(), detector: resolveBoardDetector()};
}
