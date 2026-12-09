export type CloudPlatform = 'deepseek' | 'compatible';

export const DEEPSEEK_DEFAULTS = {
    platform: 'deepseek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-flash',
} as const;

export interface CloudSettings {
    platform: CloudPlatform;
    baseUrl: string;
    model: string;
}

export interface CloudProfile extends CloudSettings {
    hasKey: boolean;
    storageAvailable: boolean;
}

export interface CloudDraft extends CloudSettings {
    apiKey?: string;
}

export interface CloudUnit {
    name: string;
    cost: number;
    stars?: number;
    traits: string[];
    /** 该棋子当前已穿戴的装备（棋盘单位有，商店单位没有） */
    items?: string[];
}

export interface CloudLineup {
    id: string;
    name: string;
    core: string[];
    champions: string[];
}

export interface CloudObservation {
    round: string;
    phase: 'planning' | 'augment';
    gold: number | null;
    level: number | null;
    xp: {current: number; total: number} | null;
    streak: {type: 'win' | 'loss' | 'none'; count: number} | null;
    /** 自己的血量；未知为 null */
    playerHp: number | null;
    /** 当前排名（1 为第一名）；未知为 null */
    playerRank: number | null;
    board: CloudUnit[];
    bench: CloudUnit[];
    shop: CloudUnit[];
    items: string[];
    /** 全部候选阵容；lineupId 可以从中任选一套 */
    lineups: CloudLineup[];
    /** 当前正在使用的阵容；null 表示尚未锁定 */
    currentLineupId: string | null;
    /** 海克斯三选一的候选（仅 augment 阶段）；refreshCount 是该槽位剩余刷新次数 */
    augmentOptions?: {slot: number; name: string; refreshCount?: number}[];
}

export interface CloudAugmentChoice {
    action: 'choose' | 'refresh';
    slot: number;
    reason: string;
}

export interface CloudPlan {
    round: string;
    /** 本回合要使用的阵容；null 表示沿用当前阵容 */
    lineupId: string | null;
    targetLevel: number | null;
    levelGoldFloor: number;
    rollGoldFloor: number | null;
    maxRolls: number;
    /** 梭哈高费：本回合优先购买任意 4/5 费棋子，用于转九五这类搏命打法 */
    highCostRoll: boolean;
    reason: string;
    /** 本回合商店里优先购买的棋子（当前赛季中文名，可以用尚未出现的高费棋子） */
    buyPriority: string[];
    /** 希望棋子站前排还是后排（只影响新上场的棋子） */
    positioning: {champion: string; role: 'frontline' | 'backline'}[];
    /** 装备优先给谁（装备和棋子都用当前赛季中文名；已有同名装备/装备已满会被跳过） */
    equipFor: {item: string; champion: string}[];
}
