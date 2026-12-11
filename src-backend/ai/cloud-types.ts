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
    /** 棋子的战斗定位，例如“魔法坦克”“物理射手” */
    combatRole?: string;
    attackRange?: number;
    /** 实际商店槽位（1-5），未识别的槽位不会被重新编号 */
    shopSlot?: number;
    /** 买这张牌可立即合星，不需要空备战席（商店单位） */
    mergesOnBuy?: boolean;
    /** 该棋子当前已穿戴的装备（棋盘单位有，商店单位没有） */
    items?: string[];
    /**
     * 棋盘位置（仅棋盘单位），如 "R1_C4"。
     * @description R1 是最前排，R4 是最后排；用于判断当前前排/后排和站位是否合理。
     */
    position?: string;
    /** 备战席槽位（仅备战席单位），1-9 */
    benchSlot?: number;
    /**
     * 身份可信度来源：action=本回合我方操作确认；observed=本帧识别；
     * stale=身份来自历史推断、本帧没有重新识别。stale 棋子不能作为卖牌/给装备的唯一依据。
     */
    verification?: 'action' | 'observed' | 'stale';
}

export interface CloudLineupStage {
    /** 人口等级（4-10） */
    level: number;
    /** 该人口阶段的过渡棋子 */
    champions: string[];
    /** 该阶段的核心棋子 */
    core?: string[];
    /** 该阶段需要追三星的棋子（不依赖是否配置了装备） */
    threeStarTargets?: string[];
    coreItems?: CloudCoreItems[];
    /** 阵容配置里自带的过渡说明 */
    tips?: string;
}

/** 核心棋子的推荐装备 */
export interface CloudCoreItems {
    champion: string;
    items: string[];
    /** 目标星级（1-3） */
    starTarget?: number;
}

export interface CloudLineup {
    id: string;
    name: string;
    core: string[];
    champions: string[];
    /** 阵容成型后的主要羁绊（中文名、棋子数、激活阈值），用于云端判断是否值得变阵 */
    traits?: {name: string; count: number; levels: number[]}[];
    /** 各人口阶段的过渡方案（4-10 人口） */
    stages?: CloudLineupStage[];
    /** 核心棋子的推荐装备和星级目标 */
    coreItems?: CloudCoreItems[];
    /** 阵容配置中各次强化的推荐（有配置时才发） */
    augmentRecommendations?: {first?: {name: string; priority: number}[]; second?: {name: string; priority: number}[]; third?: {name: string; priority: number}[]};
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

/**
 * 棋盘 / 备战席的占位状态
 * @description 明确区分“已识别棋子”“识别到有棋子但认不出身份”和“真正空位”。
 *              未识别棋子仍然占用人口/备战席，不能当成空格。
 */
export interface CloudOccupancy {
    board: {
        /** 有棋子的格子（含未识别） */
        occupied: string[];
        /** 已识别出身份的格子 */
        identified: string[];
        /** 有棋子但没认出身份的格子 */
        unidentified: string[];
        /** 真正空着的格子 */
        empty: string[];
        /** 当槽位坐标不完整时，用快照直接提供的实际占位数 */
        occupiedCount?: number;
        /** 识别到有东西但没有身份/坐标的数量 */
        unidentifiedCount?: number;
        /** false 表示 empty/occupied 仅覆盖已知坐标，不能把数组当完整棋盘 */
        complete?: boolean;
    };
    bench: {
        /** 有东西的槽位（含未识别） */
        occupied: number[];
        /** 已识别出身份的槽位 */
        identified: number[];
        /** 有东西但没认出身份的槽位 */
        unidentified: number[];
        /** 真正空着的槽位 */
        empty: number[];
        /** 当槽位坐标不完整时，用快照直接提供的实际占位数 */
        occupiedCount?: number;
        /** 识别到有东西但没有身份/坐标的数量 */
        unidentifiedCount?: number;
        /** false 表示 empty/occupied 仅覆盖已知槽位，不能把数组当完整备战席 */
        complete?: boolean;
    };
}

export interface CloudActionBudget {
    /** 下一次升级的可执行预算；null 表示等级或经验未知/已到上限 */
    levelUp: {
        fromLevel: number;
        toLevel: number;
        xpNeeded: number;
        cost: number;
        affordable: boolean | null;
        goldAfter: number | null;
        requiredMs: number;
        maxGoldFloor: number | null;
        canFieldAnotherUnit: boolean | null;
        /** 不能执行的原因（按当前读数）；null 表示通过已知的预算检查 */
        blockedReason: string | null;
    } | null;
    board: {
        capacity: number | null;
        occupied: number | null;
        free: number | null;
    };
    bench: {
        capacity: number;
        occupied: number | null;
        free: number | null;
    };
    roll: {
        cost: number;
        maxByGold: number | null;
        estimatedMaxByTime: number | null;
        /** 一次搜买和收尾的总预留时间 */
        requiredMs: number;
    };
}

export type CloudPrimaryAction = 'stabilize' | 'level' | 'roll' | 'economy' | 'pivot';

export interface CloudSellTarget {
    champion: string;
    benchSlot: number;
}

/**
 * 本地权威状态模型的健康度
 * @description reliable=false 表示存在历史推断或身份冲突；此时只应依据已确认棋子和当前商店做低风险决策。
 */
export interface CloudStateHealth {
    version: number;
    board: {identified: number; stale: number; unidentified: number; empty: number};
    bench: {identified: number; stale: number; unidentified: number; empty: number};
    conflicts: number;
    reliable: boolean;
}

export interface CloudObservation {
    round: string;
    phase: 'planning' | 'augment';
    /** 本地权威状态版本；云端原样返回会被本地校验 */
    stateVersion?: number;
    /** 当前状态模型健康度 */
    stateHealth?: CloudStateHealth;
    /** 本回合剩余可操作时间的保守估算（毫秒）；未知为 null */
    timeLeftMs?: number | null;
    /** 倒计时来源：当前客户端尚无可靠 OCR 时明确标为 estimated */
    timeLeftSource?: 'observed' | 'estimated' | 'unknown';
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
    /** 当前上场的羁绊（只统计棋盘棋子），用于判断即时战力 */
    boardTraits?: CloudTraitStatus[];
    /** 备战席棋子的羁绊（只统计备战席），用于判断换人后能补哪些羁绊 */
    benchTraits?: CloudTraitStatus[];
    /** 棋盘 + 备战席里已经成型的羁绊（同名棋子只算一次），用于判断哪些高羁绊不该拆 */
    ownedTraits?: CloudTraitStatus[];
    /** 本局已经选择的海克斯（旧 → 新） */
    selectedAugments?: {round: string; name: string; slot?: number}[];
    /** 棋盘 / 备战席占位：区分未识别棋子与真正空位 */
    occupancy?: CloudOccupancy;
    /** 本回合升级、人口和备战席的可执行预算 */
    actionBudget?: CloudActionBudget;
    /** 当前阵容最近一次切换信息；用于防止每回合反复横跳 */
    lineupState?: {changedAt: string | null; roundsSinceChange: number | null};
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
    /** 本回合唯一的主要目标，便于本地执行层处理冲突 */
    primaryAction?: CloudPrimaryAction;
    /** 本回合要使用的阵容；null 表示沿用当前阵容 */
    lineupId: string | null;
    targetLevel: number | null;
    levelGoldFloor: number;
    rollGoldFloor: number | null;
    maxRolls: number;
    /** 搜牌时允许本地额外拾取可立即合星的 4/5 费棋子；不会放宽留金或刷新上限 */
    highCostRoll: boolean;
    reason: string;
    /** 本回合商店里优先购买的棋子（当前赛季中文名，可以用尚未出现的高费棋子） */
    buyPriority: string[];
    /** 希望棋子站前排还是后排（新上场与已有棋子） */
    positioning: {champion: string; role: 'frontline' | 'backline'}[];
    /** 本回合希望优先留在场上 / 上场的棋子（来自棋盘或备战席），用于保住已成型的高羁绊 */
    fieldPriority: string[];
    /** 按顺序卖出已识别的备战席棋子；同时匹配槽位和名称，优先腾位置，不直接卖场上棋子 */
    sellPriority?: CloudSellTarget[];
    /** 装备优先给谁（装备和棋子都用当前赛季中文名；已有同名装备/装备已满会被跳过） */
    equipFor: {item: string; champion: string}[];
}
