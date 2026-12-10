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
    /**
     * 棋盘位置（仅棋盘单位），如 "R1_C4"。
     * @description R1 是最前排，R4 是最后排；用于判断当前前排/后排和站位是否合理。
     */
    position?: string;
    /** 备战席槽位（仅备战席单位），1-9 */
    benchSlot?: number;
}

export interface CloudLineup {
    id: string;
    name: string;
    core: string[];
    champions: string[];
    /** 阵容成型后的主要羁绊（中文名、棋子数、激活阈值），用于云端判断是否值得变阵 */
    traits?: {name: string; count: number; levels: number[]}[];
    /** 当前已经拥有的阵容棋子（棋盘 + 备战席） */
    owned?: string[];
    /** 当前已经拥有的核心棋子 */
    ownedCore?: string[];
    /** 还缺的核心棋子 */
    missingCore?: string[];
}

/** 棋盘 + 备战席按“同名棋子只算一次”统计出的羁绊状态 */
export interface CloudTraitStatus {
    name: string;
    count: number;
    /** 该羁绊的激活阈值，例如 [2, 4, 6] */
    levels: number[];
    /** 已达到的最高档位下标（0 起）；未激活为 null */
    activeTier: number | null;
    /** 距离下一个档位还差几个棋子；已达最高档为 null */
    nextTierGap: number | null;
}

export interface CloudObservation {
    round: string;
    phase: 'planning' | 'augment';
    gold: number | null;
    level: number | null;
    xp: {current: number; total: number} | null;
    streak: {type: 'win' | 'loss' | 'none'; count: number} | null;
    /**
     * 最近几场 PVP 的输赢（旧 → 新）
     * @description result 为 win/loss/unknown；hpDelta 正数表示该场掉了多少血。
     *              用于判断当前阵容是不是打得过，避免连胜时乱变阵。
     */
    recentResults?: {round: string; result: 'win' | 'loss' | 'unknown'; hpDelta: number | null}[];
    survivalRisk?: {desperate: boolean; lossesSurvivable: number | null};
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
    /** 棋盘 + 备战席里已经成型的羁绊（同名棋子只算一次），用于判断哪些高羁绊不该拆 */
    ownedTraits?: CloudTraitStatus[];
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
    /** 本回合希望优先留在场上 / 上场的棋子（来自棋盘或备战席），用于保住已成型的高羁绊 */
    fieldPriority: string[];
    /** 装备优先给谁（装备和棋子都用当前赛季中文名；已有同名装备/装备已满会被跳过） */
    equipFor: {item: string; champion: string}[];
}
