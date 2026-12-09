import type { CloudPlan } from './cloud-types';

export interface TakeoverPlanEntry {
    /** 回合文本，如 "3-2" */
    round: string;
    /** 本回合云端计划；null 表示回退本地规则 */
    plan: CloudPlan | null;
    /** 展示用说明 */
    message: string;
    /** 记录时间戳 */
    at: number;
}

export interface AiTakeoverState {
    phase: 'idle' | 'starting' | 'running' | 'stopped' | 'error';
    message: string;
    /** 云端大脑模型，如 deepseek-v4-flash */
    model?: string;
    /** 当前回合 */
    round?: string;
    /** 当前锁定的阵容 */
    lineup?: string;
    /** 最近一回合的计划 */
    plan?: CloudPlan | null;
    /** 最近几回合的计划，最新的在前 */
    history: TakeoverPlanEntry[];
}
