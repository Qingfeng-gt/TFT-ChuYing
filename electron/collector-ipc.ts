/**
 * 数据采集模式 IPC
 *
 * 主进程只负责启动/停止采集器、查询状态和打开数据集目录。
 * 采集器本身延迟加载：它依赖 nut-js / sharp，必须等原生模块检查通过后再导入。
 */

import { ipcMain, shell, type BrowserWindow } from 'electron';
import { normalizeCollectionOptions, type CollectionOptions, type CollectionStatus } from '../src-backend/collector/types';
import { readCollectionOptions, saveCollectionOptions } from '../src-backend/collector/paths';
import { IpcChannel } from './protocol';

type CollectorModule = typeof import('../src-backend/collector/DataCollector');

export function registerDataCollectionIpc(getWindow: () => BrowserWindow | null) {
    let modulePromise: Promise<CollectorModule> | null = null;
    let lastStatus: CollectionStatus | null = null;
    let created = false;

    const send = (status: CollectionStatus) => {
        lastStatus = status;
        const window = getWindow();
        if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
            window.webContents.send(IpcChannel.DATA_COLLECTION_STATE, status);
        }
    };

    const ensureCollector = async () => {
        modulePromise ??= import('../src-backend/collector/DataCollector');
        const module = await modulePromise;
        created = true;
        return module.getDataCollector(send);
    };

    const payload = async () => {
        const collector = await ensureCollector();
        const status = lastStatus ?? collector.snapshot;
        return {
            options: collector.currentOptions ?? readCollectionOptions(),
            status,
            outputRoot: collector.paths.outputRoot,
            detector: collector.paths.detector,
        };
    };

    ipcMain.handle(IpcChannel.DATA_COLLECTION_GET, () => payload());

    ipcMain.handle(IpcChannel.DATA_COLLECTION_START, async (_event, raw: unknown) => {
        const options: CollectionOptions = normalizeCollectionOptions(
            raw && typeof raw === 'object' ? raw as Partial<CollectionOptions> : readCollectionOptions(),
        );
        saveCollectionOptions(options);
        const collector = await ensureCollector();
        return collector.start(options);
    });

    ipcMain.handle(IpcChannel.DATA_COLLECTION_STOP, async () => {
        const collector = await ensureCollector();
        collector.stop();
        return collector.snapshot;
    });

    ipcMain.handle(IpcChannel.DATA_COLLECTION_OPEN_DIR, async () => {
        try {
            const collector = await ensureCollector();
            const target = await collector.openDir();
            const error = await shell.openPath(target);
            return error ? {error} : {data: target};
        } catch (error) {
            return {error: error instanceof Error ? error.message : String(error)};
        }
    });

    return {
        get status() { return lastStatus; },
        async close() {
            if (!created) return;
            try {
                const collector = await ensureCollector();
                collector.stop();
            } catch {
                // 原生模块未加载时没有可停止的会话
            }
        },
    };
}
