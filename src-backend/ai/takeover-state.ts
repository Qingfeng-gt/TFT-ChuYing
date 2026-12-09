/**
 * AI 接管运行状态
 *
 * 后端（GameRunningState / StrategyService）写入，主进程通过 IPC 推给首页面板。
 * 这里只保存最近的回合计划，不参与决策。
 */

import { BrowserWindow } from 'electron';
import { IpcChannel } from '../../electron/protocol';
import type { AiTakeoverState, TakeoverPlanEntry } from './takeover-types';

export type { AiTakeoverState, TakeoverPlanEntry } from './takeover-types';

const INITIAL: AiTakeoverState = {phase: 'idle', message: '未启动', history: []};

let state: AiTakeoverState = INITIAL;

function broadcast(): void {
    for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
            win.webContents.send(IpcChannel.AI_TAKEOVER_STATE, state);
        }
    }
}

export const takeoverState = {
    /** 当前状态快照（给 IPC 初始化用） */
    snapshot(): AiTakeoverState {
        return state;
    },

    /** 更新状态；entry 可选，用于追加一条回合计划 */
    publish(patch: Partial<Omit<AiTakeoverState, 'history'>>, entry?: TakeoverPlanEntry): void {
        state = {
            ...state,
            ...patch,
            history: entry ? [entry, ...state.history].slice(0, 8) : state.history,
        };
        broadcast();
    },

    /** 回到未启动状态 */
    reset(message = '未启动'): void {
        state = {...INITIAL, message};
        broadcast();
    },
};
