/**
 * 数据标注 IPC
 *
 * 标注服务依赖 sharp 和赛季数据，延迟加载，避免在原生模块检查前导入。
 */

import { ipcMain } from 'electron';
import type { LabelQuery, SaveLabelInput } from '../src-backend/labeling/types';
import { IpcChannel } from './protocol';

type ServiceModule = typeof import('../src-backend/labeling/LabelingService');

export function registerLabelingIpc() {
    let modulePromise: Promise<ServiceModule> | null = null;
    const service = async () => {
        modulePromise ??= import('../src-backend/labeling/LabelingService');
        return (await modulePromise).getLabelingService();
    };

    ipcMain.handle(IpcChannel.LABEL_GET, async () => {
        return (await service()).query({filter: 'all', page: 1, pageSize: 40});
    });

    ipcMain.handle(IpcChannel.LABEL_QUERY, async (_event, query: LabelQuery) => {
        return (await service()).query({
            session: typeof query?.session === 'string' ? query.session : undefined,
            match: typeof query?.match === 'string' ? query.match : undefined,
            filter: query?.filter ?? 'all',
            page: Number(query?.page) || 1,
            pageSize: Number(query?.pageSize) || 40,
        });
    });

    ipcMain.handle(IpcChannel.LABEL_SAVE, async (_event, input: SaveLabelInput) => {
        if (!input || typeof input.key !== 'string' || (input.status !== 'confirmed' && input.status !== 'ignored')) {
            throw new Error('标注参数无效');
        }
        return (await service()).save(input);
    });

    ipcMain.handle(IpcChannel.LABEL_REFRESH, async () => {
        return (await service()).refresh();
    });

    ipcMain.handle(IpcChannel.LABEL_EXPORT, async (_event, includeAuto: unknown) => {
        return (await service()).exportLabels(includeAuto === true);
    });
}
