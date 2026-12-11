/**
 * 策略服务
 * @module StrategyService
 * @description 负责游戏内的决策逻辑，如选牌、站位、装备合成等 "大脑" 工作
 *              同时负责协调数据采集：调用 TftOperator 获取数据，更新到 GameStateManager
 *
 * 架构说明：
 * - StrategyService 是 GameStageMonitor 的订阅者
 * - 当 GameStageMonitor 检测到阶段变化时，会发出事件
 * - StrategyService 监听事件并执行相应的策略逻辑
 *
 * 职责分离：
 * - TftOperator：纯粹的"眼睛和手"，负责识别和操作
 * - GameStateManager：纯粹的"记忆"，负责存储状态
 * - GameStageMonitor：纯粹的"感知器"，负责检测阶段变化并发出事件
 * - StrategyService：纯粹的"大脑"，负责决策和协调（作为订阅者）
 */
import {IdentifiedEquip, tftOperator} from "../TftOperator";
import {logger} from "../utils/Logger";
import {
    TFTUnit,
    GameStageType,
    ChampionKey,
    ShopSlotIndex,
    EquipKey,
    // S17 星神赛季专属点位（S18 不会走到星神 / 恩赐分支）
    starGodSlot,
    grandBlessingPoint,
    minorBlessingSlot,
    benchSlotPoints,
    TFTMode,
} from "../TFTProtocol";
// 界面点位：S18 虚幻客户端
import {
    fightBoardSlotPoint,
    sharedDraftPoint,
    hexSlot,
    clockworkTrailsFightButtonPoint,
    littleLegendDefaultPoint,
    lootRegion,
    lootClickRegion,
    forgeCardSlot,
} from "../TFTProtocolS18";
// 使用统一的赛季管理接口：业务代码不再直接依赖具体赛季常量
import {
    getCurrentEquipData,
    getCurrentTraitData,
    getChessDataByMode,
    getTraitDataS4,
    getChampionRange,
    getSeasonIdByMode,
    CURRENT_SEASON,
} from "../TFTInfo/SeasonRegistry";
import {getChampionCombatRole} from "../TFTInfo/championRole";
import {gameStateManager, type GameStateSnapshot} from "./GameStateManager";
import {gameStageMonitor, GameStageEvent} from "./GameStageMonitor";
import {settingsStore} from "../utils/SettingsStore";
import {lineupLoader} from "../lineup";
import {LineupConfig, StageConfig, ChampionConfig, AugmentRecommendation} from "../lineup/LineupTypes";
// 羁绊/装备/棋子数据都通过上面 SeasonRegistry 的 getXxx 函数获取，
// 这里不再直接 import 具体赛季常量（避免赛季硬编码扩散）
import {UNSELLABLE_BOARD_UNITS} from "../TFTInfo/chess";
import {mouseController, MouseButtonType, BenchUnit, BenchLocation, BoardUnit, BoardLocation, LootOrb, StreakInfo} from "../tft";
import {sleep} from "../utils/HelperTools";
import type {
    CloudAugmentChoice,
    CloudObservation,
    CloudOccupancy,
    CloudPlan,
    CloudTraitStatus,
    CloudUnit,
} from '../ai/cloud-types';
import {
    buildCloudActionBudget, canPivotCloudLineup, canSellCloudBenchUnit, cloudBudgetAtTime, cloudShopGoldFloor, isNormalCloudChampion,
    CLOUD_ROLL_START_MS, CLOUD_SALE_START_MS, MIN_ROLL_PURCHASE_GOLD, reviewCloudPlan, SHOP_ROLL_COST,
} from '../ai/cloud-policy';
import {takeoverState} from '../ai/takeover-state';
import {playerHpNeedsConfirmation, playerHpReadIssue,
    type LevelReading, type PlayerReading} from '../tft/recognition/HudValidation';
import {assessLevelPurchase, estimatedPlanningDurationMs, EXPERIENCE_CLICK_MS, shopRollTimeNeeded} from './RoundActionBudget';

export interface CloudRoundAdvisor {
    lineups: LineupConfig[];
    advise(observation: CloudObservation): Promise<CloudPlan | null>;
    assertTurn(): void;
    /** 海克斯三选一：返回选择/刷新动作；不可用时返回 null 由本地兜底 */
    chooseAugment?(
        options: {slot: number; name: string; refreshCount: number}[],
        observation: CloudObservation,
    ): Promise<CloudAugmentChoice | null>;
}

/**
 * 阵容选择状态枚举
 * @description 用于追踪当前阵容的锁定状态
 */
enum LineupSelectionState {
    /** 未初始化：尚未读取用户选择的阵容 */
    NOT_INITIALIZED = "NOT_INITIALIZED",
    /** 已锁定：只有一个阵容，或已通过匹配算法确定阵容 */
    LOCKED = "LOCKED",
    /** 待定中：有多个候选阵容，等待第一个 PVP 阶段进行匹配 */
    PENDING = "PENDING",
}

/**
 * 阵容匹配结果
 */
interface LineupMatchResult {
    /** 阵容配置 */
    lineup: LineupConfig;
    /** 匹配分数（匹配到的棋子数量） */
    score: number;
    /** 匹配到的棋子名称列表 */
    matchedChampions: string[];
}

/**
 * 棋盘 / 备战席上的候选棋子（同名棋子只保留一个，优先星级高的那份）
 * @description 用于按“羁绊组合”整体评估最强阵容，而不是逐个棋子独立打分。
 */
interface BoardCandidate {
    name: ChampionKey;
    price: number;
    starLevel: number;
    /** 棋子当前所在位置 */
    source: 'board' | 'bench';
    /** 在备战席时的槽位（需要上场时用） */
    benchLocation?: BenchLocation;
    /** 在棋盘时的位置（需要换下时用） */
    boardLocation?: BoardLocation;
    /** 云端调阵不挪走已带装备或三星的在场棋子。 */
    locked?: boolean;
}

/** 阵容评分上下文：避免在组合搜索里反复计算核心 / 当前等级棋子集合 */
interface BoardScoringContext {
    targetChampions: Set<ChampionKey>;
    coreChampionNames: Set<ChampionKey>;
    currentLevelChampionNames: Set<ChampionKey>;
}

/**
 * 容错评估结果
 * @description “容错”指还能承受几次失败而不被淘汰；没有容错时应放弃利息、放手一搏。
 */
interface SurvivalRisk {
    /** 是否已经没有了继续贪经济的空间 */
    desperate: boolean;
    /** 便于日志排查的原因 */
    reason: string;
    /** 当前血量，未知为 null */
    hp: number | null;
    /** 当前排名（1 为第一名），未知为 null */
    rank: number | null;
    /** 按当前阶段伤害估算还能承受的失败次数，血量未知时为 null */
    tolerance: number | null;
}

/**
 * 购买结果枚举
 * @description 用于区分购买行为的不同结果
 */
enum BuyResult {
    /** 成功购买了至少一个棋子 */
    BOUGHT = "BOUGHT",
    /** 商店没有想买的棋子 */
    NOTHING_TO_BUY = "NOTHING_TO_BUY",
    /** 备战席已满，无法购买（卖棋子也腾不出位置） */
    BENCH_FULL = "BENCH_FULL",
}

/**
 * 单次购买结果枚举（内部使用）
 * @description 用于 buyAndUpdateState 返回更详细的购买结果
 */
enum SingleBuyResult {
    /** 购买成功 */
    SUCCESS = "SUCCESS",
    /** 金币不足 */
    NOT_ENOUGH_GOLD = "NOT_ENOUGH_GOLD",
    /** 备战席已满（卖棋子也腾不出位置） */
    BENCH_FULL = "BENCH_FULL",
    /** 未确认：不重复点击，也不基于旧阵面继续操作。 */
    UNCONFIRMED = "UNCONFIRMED",
    /** 已拒绝或没有发出点击 */
    FAILED = "FAILED",
}

/** 游戏允许投降的最早回合 */
const EARLIEST_SURRENDER = { stage: 2, round: 7 };

/** 连败达到这个次数才会为了止血 D 牌 */
const LOSS_STREAK_ROLL_MIN_COUNT = 3;

/** 连败时金币超过这个数才会 D 牌 */
const LOSS_STREAK_ROLL_MIN_GOLD = 50;

/** 连败 D 牌的几种力度，每回合按概率选一种。floor 是最多 D 到剩多少金币 */
const LOSS_STREAK_ROLL_PLANS = [
    { probability: 0.6, floor: 50, description: "保住利息" },
    { probability: 0.3, floor: 30, description: "多 D 一些" },
    { probability: 0.1, floor: 10, description: "大幅 D 牌" },
];

// ============================================================
// 容错（还能承受几次失败）阈值
// ============================================================
// 血量低到淘汰线附近，或者按当前阶段的伤害估算只能再输 1~2 局时，
// 再留着 50 利息已经没有意义：本回合把搜牌/升级的留金压到 0，放手一搏。

/** 再输一局基本就淘汰的血量 */
const LAST_STAND_HP = 15;

/** 后期血量低于这个值视为没有容错（前中期伤害低，不能只看血量） */
const DESPERATE_HP = 30;

/** 8 人局里排名倒数到这个名次，且血量不健康时也视为没有容错 */
const DESPERATE_RANK = 7;

/** 没有容错时，只为“离升级很近”的等级补经验，剩余金币留给搜牌 */
const DESPERATE_LEVEL_XP = 20;

/** 判定法球是否还是同一个球的位置容差（参考坐标像素） */
const LOOT_ORB_MATCH_RADIUS = 28;

/**
 * 估算某个阶段一次失败大约掉多少血
 * @description TFT 的失败伤害随阶段上升；这里取保守值，用于估算还能承受几次失败。
 */
function estimateDamagePerLoss(stage: number): number {
    if (stage >= 6) return 15;
    if (stage >= 5) return 12;
    if (stage >= 4) return 10;
    return 8;
}

/** 窃贼手套：占满 3 个装备格，只能给身上没有任何装备的棋子 */
const THIEF_GLOVES_NAMES = new Set(['窃贼手套', '光明版窃贼手套']);

/** 重铸器类道具：把棋子身上的装备卸下并随机重铸回装备栏 */
const REFORGER_ITEM_NAMES = new Set(['装备重铸器', '重铸器']);

/**
 * 幸运装备宝箱：拖到某个棋子身上会打开一个"推荐装备武器库"（四选一），
 * 选中后直接穿到该棋子身上。它不是普通装备，不能按"拖上去就穿上"处理。
 * 普通版和光明版都要识别。
 */
const LUCKY_ITEM_CHEST_NAMES = new Set(['幸运装备宝箱', '光明版幸运装备宝箱']);

/**
 * 重铸时保护的装备关键词：纹章/冠冕/光明/神器/窃贼手套等
 * @description 这些装备要么价值高，要么重铸结果不可控，宁可留着也不重铸。
 */
const REFORGE_PROTECTED_KEYWORDS = ['纹章', '冠冕', '铲铲', '锅锅', '窃贼', '光明', '神器', '锻造'];

/** 装备/棋子定位：法术、物理、坦克 */
type ItemAffinity = 'AP' | 'AD' | 'tank';

/** 基础散件 → 定位 */
const ITEM_COMPONENT_AFFINITY: Record<string, ItemAffinity> = {
    '暴风大剑': 'AD',
    '暴风之剑': 'AD',
    '反曲之弓': 'AD',
    '无用大棒': 'AP',
    '女神之泪': 'AP',
    '锁子甲': 'tank',
    '负极斗篷': 'tank',
    '巨人腰带': 'tank',
};

/** 拳套：暴击装，AP/AD 都能用；单独作为散件时不默认给坦克 */
const CRIT_COMPONENT_NAMES = new Set(['拳套']);

/** 金铲铲/金锅锅：转职/人口装，任何定位都能用 */
const UTILITY_COMPONENT_NAMES = new Set(['金铲铲', '金锅锅']);

/**
 * 少数装备的定位和散件配方不一致，按实际效果覆盖
 * @description 例如海妖之怒是反曲之弓 + 负极斗篷，但它是纯物理输出装，不该给坦克。
 */
const ITEM_AFFINITY_OVERRIDES: Record<string, readonly ItemAffinity[]> = {
    '适应性头盔': ['tank'],
    '冕卫': ['tank'],
    '振奋盔甲': ['tank'],
    '圣盾使的誓约': ['tank'],
    '水银': ['AD'],
    '强袭者的链枷': ['AD'],
    '海妖之怒': ['AD'],
    '饮血剑': ['AD'],
    '夜之锋刃': ['AD'],
    '斯特拉克的挑战护手': ['AD'],
    '正义之手': ['AP', 'AD'],
    '泰坦的坚决': ['AP', 'AD'],
    '海克斯科技枪刃': ['AP', 'AD'],
    '鬼索的狂暴之刃': ['AP', 'AD'],
    '朔极之矛': ['AP', 'AD'],
    '虚空之杖': ['AP'],
    '纳什之牙': ['AP'],
    '莫雷洛秘典': ['AP'],
    '珠光护手': ['AP'],
    '无尽之刃': ['AD'],
    '红霸符': ['AD'],
    '巨人杀手': ['AD'],
    '最后的轻语': ['AD'],
    '死亡之刃': ['AD'],
    '蓝霸符': ['AP'],
    '大天使之杖': ['AP'],
    '灭世者的死亡之帽': ['AP'],
    '离子火花': ['AP', 'tank'],
    '狂徒铠甲': ['tank'],
    '棘刺背心': ['tank'],
    '巨龙之爪': ['tank'],
    '石像鬼石板甲': ['tank'],
    '日炎斗篷': ['tank'],
    '薄暮法袍': ['tank'],
    '坚定之心': ['tank'],
    '金铲铲冠冕': ['AP', 'AD', 'tank'],
    '金锅铲冠冕': ['AP', 'AD', 'tank'],
    '金锅锅冠冕': ['AP', 'AD', 'tank'],
};

/** 棋子的装备定位：主定位 + 次定位（例如战士主物理、次坦克） */
interface ChampionItemProfile {
    primary: ItemAffinity | 'hybrid';
    secondary: ItemAffinity | null;
}

/** 最近战绩最多保留的场次 */
const RECENT_RESULT_LIMIT = 8;

/** 一回合最多重铸几次，防止把重铸器一口气用完 */
const MAX_REFORGE_PER_ROUND = 1;

/** 最近一场 PVP 的输赢判定 */
interface RoundResultRecord {
    /** 被判定的是哪一回合 */
    round: string;
    /** 胜 / 负 / 数据不足 */
    result: 'win' | 'loss' | 'unknown';
    /** 正数表示掉了多少血；未知为 null */
    hpDelta: number | null;
}

/**
 * 策略服务类 (单例)
 * @description 负责根据选中的阵容配置，执行自动下棋的决策逻辑
 *              作为 GameStageMonitor 的订阅者，监听阶段变化事件并执行策略
 *
 * 阵容选择流程：
 * 1. 游戏开始后，读取用户选择的阵容列表
 * 2. 如果只有 1 个阵容 → 直接锁定
 * 3. 如果有多个阵容 → 进入 PENDING 状态，等待第一个 PVP 阶段
 * 4. 第一个 PVP 阶段时，根据备战席 + 商店的棋子，匹配最合适的阵容并锁定
 */
export class StrategyService {
    private static instance: StrategyService;
    private cloud: CloudRoundAdvisor | null = null;
    private cloudPlan: CloudPlan | null = null;
    private cloudHud: Pick<CloudObservation, 'gold' | 'level' | 'xp'> | null = null;
    private lastConfirmedLevel: LevelReading | null = null;
    private goldReference: number | null = null;
    /** 合星/不确定操作后，战斗中的棋盘坐标不能作为下一次操作的依据。 */
    private unitPositionsDirty = false;
    private stuckLoot: {orb: LootOrb; retryAt: number; lastSeenAt: number; freedSlot: boolean}[] = [];
    private lastConfirmedHealth: {hp: number; round: number} | null = null;
    private inputQueue = Promise.resolve();
    private gameGeneration = 0;
    private roundStartedAt = 0;
    private cloudLineupChangedAt = '';

    /** 上一回合的结算快照，用来判断上一场输赢 */
    private lastRoundSnapshot: { round: string; stageType: GameStageType; hp: number | null; streak: StreakInfo | null } | null = null;

    /** 最近几场 PVP 的输赢（旧 → 新），会发给云端辅助变阵决策 */
    private recentRoundResults: RoundResultRecord[] = [];

    /** 已经记录过战绩的回合，防止同一回合多次刷新重复记录 */
    private lastRoundResultRound = '';

    /** 最近一次识别到的连胜/连败，refreshGameState 更新，planCloudTurn 复用 */
    private lastKnownStreak: StreakInfo | null = null;

    /** 本局已经选择的海克斯（旧 → 新），发给云端避免后续决策与已选海克斯冲突 */
    private selectedAugments: { round: string; name: string; slot?: number }[] = [];

    /** 重铸器本回合使用次数 / 所属回合 */
    private reforgeCount = 0;
    private reforgeRound = '';

    /** 备战席满时暂存的目标棋子：锁定商店等腾出位置后再买 */
    private pendingPurchase: { slot: ShopSlotIndex; champion: string; price: number; roundsHeld: number } | null = null;

    /** 云端模式下是否沿用用户的定时投降设置（AI 接管开启；未开启时保持不投降） */
    private allowCloudSurrender = false;

    /** 当前选中的阵容配置（运行时缓存，锁定后才有值） */
    private currentLineup: LineupConfig | null = null;

    /** 候选阵容列表（多阵容时使用，锁定后清空） */
    private candidateLineups: LineupConfig[] = [];

    /**
     * 本局全部可选阵容
     * @description 与 candidateLineups 不同，锁定后仍保留；
     *              AI 接管会把它们全部发给云端，允许云端中途变阵。
     */
    private availableLineups: LineupConfig[] = [];

    /** 阵容选择状态 */
    private selectionState: LineupSelectionState = LineupSelectionState.NOT_INITIALIZED;

    /** 当前阶段的目标棋子名称列表（缓存，避免重复计算） */
    private targetChampionNames: Set<ChampionKey> = new Set();

    /**
     * 当前阶段号（如 "2-1" 中的 2）
     * @description 阶段变化意味着进入新的大阶段（如从 1 阶段进入 2 阶段）
     */
    private currentStage: number = 0;

    /**
     * 当前回合号（如 "2-1" 中的 1）
     * @description 回合变化意味着同一阶段内的小回合切换
     */
    private currentRound: number = 0;

    /** 是否已订阅 GameStageMonitor 事件 */
    private isSubscribed: boolean = false;

    /**
     * 游戏是否已结束
     * @description 当收到 TFT_BATTLE_PASS 事件（玩家死亡）时设为 true
     *              此时虽然游戏窗口还开着，但玩家已经无法操作
     *              其他玩家可能还在游戏，会触发新阶段事件，但我们不应该响应
     *              在 initialize() 时会重置为 false（每局开始时重新初始化）
     */
    private isGameEnded: boolean = false;

    /**
     * 当前游戏模式
     * @description 用于区分不同模式的策略逻辑：
     *              - NORMAL/RANK：普通模式，执行完整的自动下棋策略
     *              - CLOCKWORK_TRAILS：发条鸟模式，执行速通刷经验策略
     */
    private gameMode: TFTMode = TFTMode.NORMAL;

    /** 这一回合因为连败要 D 牌的安排，null 表示不用 */
    private lossStreakRoll: { stageRound: string; floor: number; reason: string } | null = null;

    /**
     * 事件处理器引用（⚠️ 必须缓存同一个函数引用，才能在 unsubscribe 时成功 off）
     * @description
     * - EventEmitter 的 on/off 是按"函数引用"匹配的
     * - 如果每次都写 this.onStageChange.bind(this)，会生成新函数 → off 失败
     */
    private readonly onStageChangeHandler: (event: GameStageEvent) => void;
    private readonly onFightingStartHandler: () => void;

    private constructor() {
        // 缓存绑定后的 handler，确保 subscribe/unsubscribe 用的是同一个引用。
        // EventEmitter 不会 await 异步监听器，这里统一兜住异常，避免 AI 回合失效等错误变成未处理的 Promise 拒绝。
        this.onStageChangeHandler = (event: GameStageEvent) => {
            const generation = this.gameGeneration;
            const startedAt = Date.now();
            void this.queueInput(async () => {
                if (generation !== this.gameGeneration || gameStageMonitor.stageText !== event.stageText) return;
                this.roundStartedAt = startedAt;
                await this.onStageChange(event);
            }).catch(error => this.logHandlerError('stageChange', error));
        };
        this.onFightingStartHandler = () => {
            void this.onFightingStart().catch(error => this.logHandlerError('fightingStart', error));
        };
    }

    private queueInput<T>(action: () => Promise<T>): Promise<T> {
        const next = this.inputQueue.then(action);
        this.inputQueue = next.then(() => undefined, () => undefined);
        return next;
    }

    private readonly canActInPlanning = (): boolean =>
        !this.isGameEnded && !gameStageMonitor.isFighting &&
        gameStageMonitor.stage === this.currentStage && gameStageMonitor.round === this.currentRound;

    /** 记录事件监听器里的异常；回合作废属于正常流程，只记 debug */
    private logHandlerError(kind: string, error: unknown): void {
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof Error && error.name === 'AbortError') {
            logger.debug(`[StrategyService] ${kind} 已取消: ${message}`);
        } else {
            logger.warn(`[StrategyService] ${kind} 处理中断: ${message}`);
        }
    }


    /**
     * 获取单例实例
     */
    public static getInstance(): StrategyService {
        if (!StrategyService.instance) {
            StrategyService.instance = new StrategyService();
        }
        return StrategyService.instance;
    }

    // ============================================================
    // 🔔 事件订阅管理
    // ============================================================

    /**
     * 订阅 GameStageMonitor 事件
     * @description 开始监听阶段变化事件，执行相应策略
     *              调用此方法后，StrategyService 会自动响应游戏阶段变化
     */
    public subscribe(): void {
        if (this.isSubscribed) {
            logger.debug("[StrategyService] 已订阅事件，跳过重复订阅");
            return;
        }

        // 订阅阶段变化事件（使用缓存的 handler 引用，便于取消订阅）
        gameStageMonitor.on('stageChange', this.onStageChangeHandler);

        // 订阅战斗阶段开始事件
        gameStageMonitor.on('fightingStart', this.onFightingStartHandler);


        this.isSubscribed = true;
        logger.info("[StrategyService] 已订阅 GameStageMonitor 事件");
    }

    /**
     * 取消订阅 GameStageMonitor 事件
     * @description 停止监听阶段变化事件
     */
    public unsubscribe(): void {
        if (!this.isSubscribed) {
            logger.debug("[StrategyService] 未订阅事件，跳过取消订阅");
            return;
        }

        // 注意：off 必须传入 subscribe 时的同一个函数引用
        gameStageMonitor.off('stageChange', this.onStageChangeHandler);
        gameStageMonitor.off('fightingStart', this.onFightingStartHandler);


        this.isSubscribed = false;
        logger.info("[StrategyService] 已取消订阅 GameStageMonitor 事件");
    }

    /**
     * 标记游戏已结束
     * @description 当收到 TFT_BATTLE_PASS 事件（玩家死亡）时调用
     *              设置后，onStageChange 将不再响应新阶段事件
     *              避免在等待退出按钮期间，因其他玩家触发的新阶段而执行操作
     */
    public setGameEnded(): void {
        if (this.isGameEnded) return;
        this.isGameEnded = true;
        const {hp} = gameStateManager.getPlayerStatus();
        logger.info(`[StrategyService] 游戏已标记为结束，最后已知状态: 回合 ${this.getCurrentStageText()}，` +
            `金币 ${gameStateManager.getKnownGold() ?? '未知'}，血量 ${hp ?? '未知'}，后续阶段事件将被忽略`);
    }

    public startCloudBrain(advisor: CloudRoundAdvisor, mode: TFTMode = TFTMode.NORMAL, options?: {allowSurrender?: boolean}): boolean {
        this.reset();
        this.cloud = advisor;
        this.allowCloudSurrender = options?.allowSurrender === true;
        return this.initialize(mode);
    }

    // ============================================================
    // 🎯 事件处理器
    // ============================================================

    /**
     * 阶段变化事件处理器
     * @param event 阶段变化事件数据
     * @description 当 GameStageMonitor 检测到阶段/回合变化时触发
     *              这是整个策略服务的核心入口！
     */
    private async onStageChange(event: GameStageEvent): Promise<void> {
        // 游戏已结束（玩家已死亡），忽略后续阶段事件
        // 避免在等待退出按钮期间，因其他玩家触发的新阶段而执行操作
        if (this.isGameEnded) {
            logger.debug(`[StrategyService] 游戏已结束，忽略阶段事件: ${event.stageText}`);
            return;
        }

        const {type, stage, round} = event;

        // 更新当前阶段/回合，后续仍需通过 canActInPlanning 才能点击。
        this.currentStage = stage;
        this.currentRound = round;

        // 每个回合重新获取云端计划；没有新计划时按本地规则执行（避免沿用上一回合的升级/搜牌参数）
        if (this.cloud) this.cloudPlan = null;

        // 暂存购买依靠商店锁定跨回合保留；超过 2 回合仍买不到就放弃，避免一直不刷新商店
        if (this.pendingPurchase) {
            this.pendingPurchase.roundsHeld++;
            if (this.pendingPurchase.roundsHeld > 2 && this.canActInPlanning()) {
                await this.releasePendingPurchase(this.canActInPlanning, '超过 2 回合未能腾位');
            }
        }

        // ====== 发条鸟模式：走专用的速通逻辑 ======
        if (this.gameMode === TFTMode.CLOCKWORK_TRAILS) {
            await this.handleClockworkTrailsStage(stage, round);
            return; // 发条鸟模式不走普通逻辑
        }

        // ====== 以下是普通模式（匹配/排位）的处理逻辑 ======

        // 定时投降：到了设置的回合就投降，不再执行这一回合的运营
        // AI 接管沿用用户设置；未开启时云端模式保持不投降
        if ((!this.cloud || this.allowCloudSurrender) && await this.trySurrenderOnSchedule(stage, round)) return;

        // 确保已初始化
        if (this.selectionState === LineupSelectionState.NOT_INITIALIZED) {
            const success = this.initialize(this.gameMode);
            if (!success) {
                logger.error("[StrategyService] 策略服务未初始化，跳过执行");
                return;
            }
        }

        // 等待，让游戏画面稳定，再进行后续操作（如 UI 识别、购买等）
        await sleep(500);
        if (!this.canActInPlanning()) return;

        // 【2-1 回合】阵容匹配：在进入 2-1 时锁定阵容
        // 放在 onStageChange 而不是 handleAugment，原因：
        // - 阵容匹配是"进入 2-1"时的决策，跟"海克斯选择"是两件独立的事
        // - 这样 handleAugment 可以根据已锁定的阵容来选择合适的海克斯
        if (!this.cloud && stage === 2 && round === 1 && this.selectionState === LineupSelectionState.PENDING) {
            logger.info("[StrategyService] 检测到 2-1 回合，开始阵容匹配...");
            await this.matchAndLockLineup();
        }

        // 刷新游戏状态（采集所有数据，包括等级、商店、棋盘等）
        // 注意：部分阶段不需要在这里刷新，由各自的 handler 自行决定
        if (this.shouldRefreshStateOnStageChange(type)) {
            await this.refreshGameState(this.canActInPlanning);
            if (!this.canActInPlanning()) return;
            if (this.cloud && type === GameStageType.PVP) await this.planCloudTurn();
        }

        // 根据阶段类型分发到对应的 handler
        switch (type) {
            case GameStageType.EARLY_PVE:
                await this.handleEarlyPVE();
                break;
            case GameStageType.PVE:
                await this.handlePVE();
                break;
            case GameStageType.PVP:
                await this.handlePVP();
                break;
            case GameStageType.CAROUSEL:
                // S17 曾下线选秀，S18 恢复（2-4 截图确认）
                await this.handleCarousel();
                break;
            case GameStageType.AUGMENT:
                await this.handleAugment();
                break;
            // ====== S17 星神赛季新增阶段 ======
            // 三种阶段的骨架逻辑完全一致（等待 → 点击 → 刷新 → 运营），
            // 唯一差别就是"点哪里"，所以合并到同一个 handler 并通过入参区分
            case GameStageType.STAR_GOD_CHOOSE:  // 星神选择 (2-4, 3-4, 4-4)：2 选 1
            case GameStageType.GRAND_BLESSING:   // 大恩赐 (4-7)：点右下角按钮
            case GameStageType.MINOR_BLESSING:   // 小恩赐 (5-4, 6-4, 7-4)：4 选 1
                await this.handleStarGodChoose(type);
                break;
            case GameStageType.UNKNOWN:
            default:
                logger.debug(`[StrategyService] 未处理的阶段: ${type}`);
                break;
        }
    }

    /**
     * 战斗开始事件处理器
     * @description 当检测到"战斗环节"文字时触发
     *              根据当前阶段类型分发到不同的战斗阶段处理器
     *
     * 战斗阶段的操作：
     * - EARLY_PVE / PVE 阶段：打野怪，拾取战利品球
     * - PVP / AUGMENT 阶段：观战（海克斯选完后就是普通 PVP 战斗）
     * - CAROUSEL 阶段 (选秀)：不会触发战斗
     */
    private async onFightingStart(): Promise<void> {
        // 游戏已结束，忽略战斗事件
        if (this.isGameEnded) {
            logger.debug("[StrategyService] 游戏已结束，忽略战斗开始事件");
            return;
        }

        // 发条鸟模式：战斗阶段不需要做任何事情，等死就行
        if (this.gameMode === TFTMode.CLOCKWORK_TRAILS) {
            logger.debug("[StrategyService] 发条鸟模式：战斗阶段无需处理，等待死亡...");
            return;
        }

        logger.info("[StrategyService] 战斗阶段开始");

        // 获取当前阶段类型（从 GameStageMonitor 获取最新的阶段信息）
        const currentStageType = gameStageMonitor.currentStageType;
        const round = gameStageMonitor.stageText;
        const generation = this.gameGeneration;
        const stillFighting = () => generation === this.gameGeneration && !this.isGameEnded &&
            gameStageMonitor.stageText === round && this.isFighting();

        // 根据阶段类型分发到对应的战斗阶段处理器
        switch (currentStageType) {
            case GameStageType.EARLY_PVE:
            case GameStageType.PVE:
                // 所有 PVE 战斗阶段共用同一个处理器（打野怪、捡战利品）
                await this.handlePVEFighting(stillFighting);
                break;
            case GameStageType.PVP:
            case GameStageType.AUGMENT:
                // 海克斯阶段选完强化后就是普通 PVP 战斗，共用同一个处理器
                await this.handlePVPFighting(stillFighting);
                break;
            // 【S17 新增阶段均不进入战斗】不在 switch 中列出，自动落入 default：
            //   - STAR_GOD_CHOOSE (2-4/3-4/4-4)：选完星神直接进入下一回合，无战斗
            //   - GRAND_BLESSING  (4-7)        ：点完大恩赐按钮直接进入下一回合，无战斗
            //     （注意：4-7 虽然大阶段编号为 4、round=7，但 S17 已改制，
            //      不再是 PVE 野怪回合，而是纯粹的"领取大恩赐"事件回合）
            //   - MINOR_BLESSING  (5-4/6-4/7-4)：选完装备直接进入下一回合，无战斗
            //   这些阶段不会触发 onFightingStart，即便触发也无需额外处理。
            default:
                logger.debug(`[StrategyService] 战斗阶段：当前阶段类型 ${currentStageType} 无需特殊处理`);
                break;
        }
    }

    /**
     * 检查当前是否处于战斗阶段
     * @description 战斗阶段时，涉及棋盘的操作应暂停
     *              进入新回合时会自动重置为非战斗状态
     * @returns 是否处于战斗阶段
     */
    public isFighting(): boolean {
        return gameStageMonitor.isFighting;
    }

    /**
     * 判断：进入新回合时是否应该刷新游戏状态
     * @param stageType 阶段类型
     * @returns 是否应该刷新
     *
     * @description
     * 以下情况 **不需要** 在 onStageChange 里刷新状态：
     * - EARLY_PVE 的 1-1、1-2：商店未开放，没有什么可识别的
     * - CAROUSEL（选秀）：界面完全不同，刷新无意义
     * - AUGMENT（海克斯）：界面被三个海克斯挡住，必须先选完再刷新
     *   （handleAugment 内部会自行调用 refreshGameState）
     * - 【S17】STAR_GOD_CHOOSE（星神选择）：界面被星神选项挡住
     * - 【S17】GRAND_BLESSING（大恩赐）：进入 4-7 瞬间会有按钮弹出，界面也不稳定
     * - 【S17】MINOR_BLESSING（小恩赐）：界面被 4 个装备选项挡住
     *   上述 3 个新阶段均由各自 handler 自行在选完后刷新
     */
    private shouldRefreshStateOnStageChange(stageType: GameStageType): boolean {
        // 1-1、1-2 回合：商店未开放，不需要刷新
        if (stageType === GameStageType.EARLY_PVE && this.currentStage === 1 && this.currentRound <= 2) {
            logger.debug(`[StrategyService] 跳过刷新：EARLY_PVE 1-${this.currentRound}（商店未开放）`);
            return false;
        }

        // 选秀阶段：界面完全不同，不需要刷新
        if (stageType === GameStageType.CAROUSEL) {
            logger.debug("[StrategyService] 跳过刷新：CAROUSEL（选秀阶段）");
            return false;
        }

        // 海克斯阶段：界面被海克斯选项挡住，由 handleAugment 自行刷新
        if (stageType === GameStageType.AUGMENT) {
            logger.debug("[StrategyService] 跳过刷新：AUGMENT（海克斯阶段，由 handler 自行刷新）");
            return false;
        }

        // 【S17】星神选择 / 大恩赐 / 小恩赐：界面均被选项/按钮挡住
        // 统一由各自 handler 在完成点击后自行调用 refreshGameState
        if (
            stageType === GameStageType.STAR_GOD_CHOOSE ||
            stageType === GameStageType.GRAND_BLESSING ||
            stageType === GameStageType.MINOR_BLESSING
        ) {
            logger.debug(`[StrategyService] 跳过刷新：${stageType}（S17 新增阶段，由 handler 自行刷新）`);
            return false;
        }

        // 其他阶段：正常刷新
        return true;
    }

    /**
     * 获取当前阶段类型
     * @description
     * 这里直接读 `GameStageMonitor` 的缓存值，因为它是全局轮询的"最新真值"。
     */
    private getCurrentStageType(): GameStageType {
        return gameStageMonitor.currentStageType;
    }

    /**
     * 判断：某个"装备栏物品"是否是真正可穿戴的装备
     * @description
     * TFT 的装备栏里可能出现一些"特殊道具"，它们并不是给棋子穿的：
     * - 装备拆卸器：对目标棋子使用后，会把身上装备全部拆下来回到装备栏
     * - 金质装备拆卸器：同上，但可无限次使用
     * - 装备重铸器：对目标棋子使用后，会把身上装备全部重铸并回到装备栏
     *
     * 这类道具当前版本暂不支持自动使用（风险较高，容易误操作），因此先在装备策略里跳过。
     *
     * TODO: 实现特殊道具的使用策略（拆卸器/金拆/重铸器等），并加入更严格的目标选择与安全保护。
     */
    private isWearableEquipmentName(itemName: string): boolean {
        // 幸运装备宝箱（含光明版）是消耗品：拖给棋子后还要从武器库里四选一，
        // 不能当成普通装备直接穿上，交给 tryUseLuckyItemChest 单独处理。
        if (this.isLuckyItemChest(itemName)) {
            return false;
        }

        const data = getCurrentEquipData()[itemName as EquipKey];

        // 未知物品：为了安全，默认按"不可穿戴"处理，避免误把道具当装备拖到棋子身上。
        if (!data) {
            return false;
        }

        // 当前协议里 specialEquip 统一用 equipId = "-1" 标记（例如：装备拆卸器/重铸器/强化果实/复制器等）
        // 这些都不是"穿上去就生效"的传统装备。
        if (data.equipId === "-1") {
            return false;
        }

        return true;
    }

    /** 是否是窃贼手套（含光明版）：这种装备占满 3 个格子，只能给 0 装备棋子 */
    private isThiefGloves(itemName: string): boolean {
        return THIEF_GLOVES_NAMES.has(itemName);
    }

    /** 是否是幸运装备宝箱（普通/光明版）：使用后需要从武器库四选一 */
    private isLuckyItemChest(itemName: string): boolean {
        return LUCKY_ITEM_CHEST_NAMES.has(itemName);
    }

    /** 找到装备栏里的第一个幸运装备宝箱 */
    private findLuckyItemChest(equipments: IdentifiedEquip[]): IdentifiedEquip | undefined {
        return equipments.find(equip => this.isLuckyItemChest(equip.name));
    }

    /**
     * 选择一个值得用幸运装备宝箱的棋子
     * @description 武器库里的装备是按目标棋子的推荐装定制的，所以优先给核心；
     *              核心不在场时退而求其次给场上价值最高的棋子。
     *              目标必须还有装备格（<3 件）且没有窃贼手套。
     */
    private findLuckyChestTarget(coreChampions: ChampionConfig[] = this.getCoreChampions()): BoardUnit | null {
        const candidates = gameStateManager.getBoardUnitsWithLocation().filter(unit =>
            unit.equips.length < 3 && !unit.equips.some(equip => this.isThiefGloves(equip.name)));
        if (candidates.length === 0) return null;

        const coreNames = new Set<string>(coreChampions.map(config => config.name));
        const coreTargets = candidates.filter(unit => coreNames.has(unit.tftUnit.displayName));
        const pool = coreTargets.length > 0 ? coreTargets : candidates;

        return [...pool].sort((a, b) =>
            this.calculateUnitScore(b.tftUnit, b.starLevel, this.targetChampionNames) -
            this.calculateUnitScore(a.tftUnit, a.starLevel, this.targetChampionNames)
        )[0];
    }

    /** 当前装备栏里是否有"能用出去"的幸运装备宝箱（有箱子且场上有合适目标） */
    private hasUsableLuckyItemChest(equipments: IdentifiedEquip[]): boolean {
        return this.findLuckyItemChest(equipments) !== undefined && this.findLuckyChestTarget() !== null;
    }

    /**
     * 该棋子现在能不能接受这件装备
     * @description 普通装备要求未满 3 件且没有同名装备；
     *              窃贼手套占满 3 格，只能给身上没有任何装备的棋子。
     */
    private canUnitTakeItem(unit: BoardUnit, itemName: string): boolean {
        if (unit.equips.some(equip => this.isThiefGloves(equip.name))) return false;
        if (unit.equips.some(equip => equip.name === itemName)) return false;
        return this.isThiefGloves(itemName) ? unit.equips.length === 0 : unit.equips.length < 3;
    }

    /**
     * 推断：装备更适合"前排"还是"后排"
     * @description
     * 我们没有直接的"装备类型标签"（坦装/输出装），但可以利用当前赛季装备数据的 `formula` 字段：
     * - 基础散件：formula 为空
     * - 成装：formula 是 "散件ID1,散件ID2"
     *
     * 基于散件做一个非常粗粒度的启发式（足够让"随便上装备"变得更像人）：
     * - 反曲之弓/暴风之剑/无用大棒/女神之泪 → 倾向后排（输出/攻速/法强/回蓝）
     * - 锁子甲/负极斗篷/巨人腰带 → 倾向前排（抗性/血量）
     * - 拳套/金铲铲/金锅锅 → 偏中性（很多装备/转职比较灵活）
     *
     * TODO: 后续可以结合"阵容配置的前排/后排位"或"英雄定位(主C/主T)"做更准确的分配。
     */
    private getEquipmentRolePreference(itemName: string): 'frontline' | 'backline' | 'any' {
        const data = getCurrentEquipData()[itemName as EquipKey];
        if (!data) return 'any';

        // 取组成它的散件名（成装取 2 个散件；散件本身返回自己）
        const componentNames = this.getComponentNamesOfItem(itemName);
        if (componentNames.length === 0) return 'any';

        const isFrontlineComponent = (name: string): boolean => {
            return name === '锁子甲' || name === '负极斗篷' || name === '巨人腰带';
        };

        const isBacklineComponent = (name: string): boolean => {
            // S18 把"暴风之剑"改名为"暴风大剑"，老赛季仍是旧名
            return name === '反曲之弓' || name === '暴风之剑' || name === '暴风大剑' || name === '无用大棒' || name === '女神之泪';
        };

        const isNeutralComponent = (name: string): boolean => {
            return name === '拳套' || name === '金铲铲' || name === '金锅锅';
        };

        // 只有一个散件（基础散件）时：直接按散件决定倾向
        if (componentNames.length === 1) {
            const c = componentNames[0];
            if (isFrontlineComponent(c)) return 'frontline';
            if (isBacklineComponent(c)) return 'backline';
            if (isNeutralComponent(c)) return 'any';
            return 'any';
        }

        // 两个散件（成装）时：
        // - 双防御散件 → 更像前排装
        // - 双输出散件 → 更像后排装
        // - 混搭 → 暂时按通用装处理（避免误导）
        const frontlineCount = componentNames.filter(isFrontlineComponent).length;
        const backlineCount = componentNames.filter(isBacklineComponent).length;

        if (frontlineCount === 2) return 'frontline';
        if (backlineCount === 2) return 'backline';

        // 混搭/含拳套/转职等，先按通用
        return 'any';
    }

    /**
     * 获取某件装备由哪些"基础散件"组成
     * @returns 散件名称数组：
     * - 基础散件：返回 [自身]
     * - 成装：返回 [散件1, 散件2]
     */
    private getComponentNamesOfItem(itemName: string): string[] {
        const equip = getCurrentEquipData()[itemName as EquipKey];
        if (!equip) return [];

        const formula = (equip.formula ?? '').trim();
        if (!formula) {
            return [itemName];
        }

        const [id1, id2] = formula.split(',');
        const name1 = id1 ? this.findEquipNameById(id1) : undefined;
        const name2 = id2 ? this.findEquipNameById(id2) : undefined;

        return [name1, name2].filter((n): n is string => Boolean(n));
    }

    /** 当前赛季是否有棋子战斗定位数据；没有时回退到原来的前后排判断 */
    private supportsItemRoleMatching(): boolean {
        return getSeasonIdByMode(this.gameMode) === 'S19';
    }

    /**
     * 读取棋子的装备定位
     * @description 术师/射手/专家/刺客是输出位，坦克是前排，战士介于两者之间；
     *              魔法/物理决定它该拿法系还是物理装。
     */
    private getChampionItemProfile(championName: string): ChampionItemProfile | null {
        // 训练假人 / 魔像 / 黑洞这类特殊前排，按坦克处理
        if (championName === '训练假人' || championName === '魔像' || championName.includes('黑洞')) {
            return {primary: 'tank', secondary: null};
        }
        if (!this.supportsItemRoleMatching()) return null;

        const role = getChampionCombatRole(championName);
        if (!role) return null;

        switch (role) {
            case '魔法术师':
            case '魔法射手':
            case '魔法专家':
            case '魔法刺客':
                return {primary: 'AP', secondary: null};
            case '物理术师':
            case '物理射手':
            case '物理专家':
            case '物理刺客':
                return {primary: 'AD', secondary: null};
            case '魔法战士':
                return {primary: 'AP', secondary: 'tank'};
            case '物理战士':
                return {primary: 'AD', secondary: 'tank'};
            case '魔法坦克':
                return {primary: 'tank', secondary: 'AP'};
            case '物理坦克':
                return {primary: 'tank', secondary: 'AD'};
            case '混伤专家':
                return {primary: 'hybrid', secondary: null};
            default:
                return null;
        }
    }

    /**
     * 读取装备的定位（法术 / 物理 / 坦克）
     * @description 优先用人工覆盖表处理“配方和实际效果不一致”的装备，
     *              其余按散件配方推断；光明版装备按去掉前缀后的原装备判断。
     */
    private getItemAffinities(itemName: string): Set<ItemAffinity> {
        const all = new Set<ItemAffinity>(['AP', 'AD', 'tank']);

        // 光明版装备：按原装备判断
        const radiant = /^光明版(.+)$/.exec(itemName);
        if (radiant) {
            const base = this.getItemAffinities(radiant[1]);
            return base.size > 0 ? base : all;
        }

        const override = ITEM_AFFINITY_OVERRIDES[itemName];
        if (override) return new Set(override);

        // 纹章/冠冕/转职类：任何定位都能带
        if (itemName.includes('纹章') || itemName.includes('冠冕')) return all;

        const components = this.getComponentNamesOfItem(itemName);
        if (components.length === 0) return all;

        // 基础散件
        if (components.length === 1 && components[0] === itemName) {
            if (UTILITY_COMPONENT_NAMES.has(itemName)) return all;
            if (CRIT_COMPONENT_NAMES.has(itemName)) return new Set<ItemAffinity>(['AP', 'AD']);
            const affinity = ITEM_COMPONENT_AFFINITY[itemName];
            return affinity ? new Set<ItemAffinity>([affinity]) : all;
        }

        const affinities = new Set<ItemAffinity>();
        let hasUtility = false;
        let hasCrit = false;
        for (const component of components) {
            if (UTILITY_COMPONENT_NAMES.has(component)) {
                hasUtility = true;
                continue;
            }
            if (CRIT_COMPONENT_NAMES.has(component)) {
                hasCrit = true;
                continue;
            }
            const affinity = ITEM_COMPONENT_AFFINITY[component];
            if (affinity) affinities.add(affinity);
        }

        if (hasUtility) return all;
        if (affinities.size === 0) {
            // 只有拳套（例如窃贼手套）或未知配方：不限制
            return hasCrit ? new Set<ItemAffinity>(['AP', 'AD']) : all;
        }
        return affinities;
    }

    /** 阵容配置里是否明确推荐这件装备给这个棋子 */
    private isRecommendedItemForChampion(itemName: string, championName: string): boolean {
        if (!this.currentLineup) return false;

        const stages: Array<StageConfig | undefined> = [
            this.getStageConfigForLevel(gameStateManager.getLevel()),
            this.currentLineup.finalComp,
            this.currentLineup.stages.level8,
            this.currentLineup.stages.level9,
            this.currentLineup.stages.level10,
            this.currentLineup.stages.level7,
            this.currentLineup.stages.level6,
            this.currentLineup.stages.level5,
            this.currentLineup.stages.level4,
        ];
        return stages.some(stage => stage?.champions.some(config => {
            if (config.name !== championName) return false;
            const items = config.items as readonly string[] | undefined;
            return items?.includes(itemName) ?? false;
        }));
    }

    /**
     * 给“装备 → 棋子”的匹配打分
     * @returns 4=阵容明确推荐；3=主定位匹配；2=次定位匹配；0=不匹配
     * @description 非 S19 没有定位数据时返回 1，让旧的“前后排倾向”逻辑继续工作。
     */
    private scoreItemForChampion(itemName: string, unit: BoardUnit): number {
        const championName = unit.tftUnit.displayName;

        // 阵容配置明确推荐这件装备给这个棋子 → 最高优先级
        if (this.isRecommendedItemForChampion(itemName, championName)) return 4;

        // 非当前赛季没有定位数据：返回中性分，保持原行为
        if (!this.supportsItemRoleMatching()) return 1;

        const profile = this.getChampionItemProfile(championName);
        if (!profile) return 0;

        const affinities = this.getItemAffinities(itemName);
        if (profile.primary === 'hybrid') {
            return affinities.has('AP') || affinities.has('AD') ? 3 : 0;
        }
        if (affinities.has(profile.primary)) return 3;
        if (profile.secondary && affinities.has(profile.secondary)) return 2;
        return 0;
    }

    /**
     * 判断某个棋子是否符合装备倾向（这里用"射程"近似判断前排/后排）
     * - 近战(1-2) → 前排
     * - 远程(3+) → 后排
     */
    private doesUnitMatchEquipRole(unit: BoardUnit, role: 'frontline' | 'backline' | 'any'): boolean {
        if (role === 'any') return true;

        const name = unit.tftUnit.displayName;
        const range = getChampionRange(name as ChampionKey) ?? 1;
        const isMelee = range <= 2;

        return role === 'frontline' ? isMelee : !isMelee;
    }

    /**
     * 为某件装备找一个"更合适"的穿戴目标（优先不影响核心装分配，其次按前排/后排倾向选人）
     */
    private findBestEquipmentTargetLocation(itemName: string, coreChampions: ChampionConfig[]): BoardLocation | null {
        // AI 接管：云端指定了这件装备给谁时，优先按计划执行（目标必须已在场上、装备未满且没有同名装备）
        const cloudTarget = this.cloudPlan?.equipFor.find(pair => pair.item === itemName)?.champion;
        if (cloudTarget) {
            const target = gameStateManager.getBoardUnitsWithLocation()
                .find(unit => unit.tftUnit.displayName === cloudTarget && this.canUnitTakeItem(unit, itemName));
            if (target && this.scoreItemForChampion(itemName, target) > 0) {
                logger.info(`[AI接管] ${itemName} 按云端计划优先给 ${cloudTarget}`);
                return target.location;
            }
            if (target) {
                logger.debug(`[AI接管] 跳过定位不匹配的云端装备: ${itemName} -> ${cloudTarget}`);
            } else {
                logger.debug(`[AI接管] 云端指定的装备目标 ${cloudTarget} 不在场上/装备已满/已有同名装备，改用本地选择`);
            }
        }

        // 窃贼手套：只能给 0 装备棋子，优先给非目标/打工仔，避免占用主 C 的装备格
        if (this.isThiefGloves(itemName)) {
            const emptyUnits = gameStateManager.getBoardUnitsWithLocation().filter(unit => unit.equips.length === 0);
            if (emptyUnits.length === 0) return null;
            const nonCore = emptyUnits.filter(unit =>
                !this.targetChampionNames.has(unit.tftUnit.displayName as ChampionKey));
            const candidates = nonCore.length > 0 ? nonCore : emptyUnits;
            return [...candidates].sort((a, b) =>
                this.calculateUnitScore(b.tftUnit, b.starLevel, this.targetChampionNames) -
                this.calculateUnitScore(a.tftUnit, a.starLevel, this.targetChampionNames)
            )[0].location;
        }

        // 1) 阵容配置明确推荐这件装备给某个核心：优先给那个核心（或其同定位打工仔）
        for (const config of coreChampions) {
            const recommendedItems = config.items as readonly string[] | undefined;
            if (!recommendedItems?.includes(itemName)) continue;

            const wrapper = this.findUnitForEquipment(config.name, itemName);
            if (!wrapper) continue;
            if (!this.canUnitTakeItem(wrapper.unit, itemName)) continue;
            return wrapper.unit.location;
        }

        // 2) 没有明确推荐：按装备定位（法术/物理/坦克）选最合适的棋子
        const boardUnits = gameStateManager.getBoardUnitsWithLocation().filter(u => this.canUnitTakeItem(u, itemName));
        if (boardUnits.length === 0) return null;

        if (this.supportsItemRoleMatching()) {
            const scored = boardUnits
                .map(unit => ({unit, score: this.scoreItemForChampion(itemName, unit)}))
                .filter(entry => entry.score > 0)
                .sort((a, b) =>
                    b.score - a.score ||
                    this.calculateUnitScore(b.unit.tftUnit, b.unit.starLevel, this.targetChampionNames) -
                    this.calculateUnitScore(a.unit.tftUnit, a.unit.starLevel, this.targetChampionNames));

            if (scored.length === 0) {
                // 没有能带这件装备的棋子：宁可先留在装备栏，也不乱给
                logger.debug(`[StrategyService] ${itemName} 没有定位匹配的棋子，先留在装备栏`);
                return null;
            }
            return scored[0].unit.location;
        }

        // 3) 非 S19：保持原来的前排/后排倾向
        const role = this.getEquipmentRolePreference(itemName);
        const candidates = role === 'any'
            ? boardUnits
            : boardUnits.filter(u => this.doesUnitMatchEquipRole(u, role));

        const finalCandidates = candidates.length > 0 ? candidates : boardUnits;
        const targetChampions = this.targetChampionNames;

        let best: { location: BoardLocation; score: number } | null = null;
        for (const u of finalCandidates) {
            const score = this.calculateUnitScore(u.tftUnit, u.starLevel, targetChampions);
            if (!best || score > best.score) {
                best = { location: u.location, score };
            }
        }

        return best?.location ?? null;
    }

    /**
     * 判断：当前场上是否存在任意一个"核心棋子"
     * @returns 是否存在核心棋子
     *
     * @description
     * - "核心棋子"来自阵容配置（`ChampionConfig.items` 有装备的那批）。
     * - 这个判断用于装备策略的触发门槛：
     *   - 有核心在场 → 可以更积极给核心做神装
     *   - 核心不在场 → 默认选择"捏装备"等核心，除非装备快满
     */
    private hasAnyCoreChampionOnBoard(): boolean {
        const coreChampions = this.getCoreChampions();
        if (coreChampions.length === 0) return false;

        const boardUnits = gameStateManager.getBoardUnitsWithLocation();
        if (boardUnits.length === 0) return false;

        const boardNames = new Set(boardUnits.map(u => u.tftUnit.displayName as ChampionKey));
        return coreChampions.some(c => boardNames.has(c.name));
    }

    /**
     * 判断：当前是否存在"可执行的上装备动作"
     * @param equipments 当前装备栏（紧凑数组，只包含真实装备）
     *
     * @description
     * 这是为了做"聪明闸门"：
     * - 你说得对：前期的打工仔（item holder）最后会卖掉，装备会回到装备栏。
     *   因此 **核心没到场时，也可以先把核心推荐装挂在打工仔身上**（保血/提速）。
     * - 但我们又不想每回合都"空跑"一遍装备策略，所以这里先做一次轻量判断：
     *   只要发现「能穿」或「能合成并穿」的动作，就允许进入 `executeEquipStrategy()`。
     */
    private canPerformAnyEquipOperation(equipments: IdentifiedEquip[]): { can: boolean; reason: string } {
        // =========================
        // 保前四的装备思路：
        // - 优先：如果能合出"核心推荐装/替代装"，就合成并立刻给（稳定提升战力）
        // - 其次：有散件就先挂到场上（打工仔也行），用即时战力换血量
        // =========================

        // 0) 过滤掉"特殊道具"（拆卸器/重铸器等），这些不属于可穿戴装备。
        const wearableEquipments = equipments.filter(e => this.isWearableEquipmentName(e.name));
        if (wearableEquipments.length === 0) {
            return { can: false, reason: "装备栏里没有可穿戴装备（可能全是拆卸器/重铸器等特殊道具）" };
        }

        // 1) 先检查是否存在"可上装备的单位"（⚠️ 目前只支持给棋盘单位穿装备）
        const boardUnits = gameStateManager.getBoardUnitsWithLocation();

        // 使用与"上棋/替换弱子"一致的价值评分（calculateUnitScore），挑选最值得挂装备的单位。
        // 这样后期即使 4/5 费棋子还没 2★，也不会被低费 2★长期压制而拿不到装备。
        const targetChampions = this.targetChampionNames;

        let equipableUnit: (typeof boardUnits)[number] | null = null;
        let bestScore = -Infinity;

        for (const u of boardUnits) {
            if (u.equips.length >= 3) continue;
            const score = this.calculateUnitScore(u.tftUnit, u.starLevel, targetChampions);
            if (!equipableUnit || score > bestScore) {
                equipableUnit = u;
                bestScore = score;
            }
        }

        if (!equipableUnit) {
            return { can: false, reason: "棋盘上没有可穿戴装备的单位（可能全员满装备/无单位）" };
        }

        // 2) 如果背包里有"散件"，就允许执行装备策略（散件先上，拉即时战力）
        //    这里用 formula 是否为空来粗略判断"基础散件"（暴风大剑/反曲弓/女神泪等）
        const component = wearableEquipments.find(e => {
            const data = getCurrentEquipData()[e.name as EquipKey];
            return data && (data.formula ?? "") === "";
        });
        if (component) {
            return { can: true, reason: `存在散件可穿戴：${component.name} -> ${equipableUnit.tftUnit.displayName}` };
        }

        // 3) 再判断"能否合成/穿戴核心装"（没有核心配置时，直接跳过这一段）
        const coreChampions = this.getCoreChampions();
        if (coreChampions.length === 0) {
            return { can: false, reason: "阵容配置中没有核心棋子/核心装备配置" };
        }

        // 建立装备背包快照（模拟数量）
        const bagSnapshot = new Map<string, number>();
        for (const equip of equipments) {
            bagSnapshot.set(equip.name, (bagSnapshot.get(equip.name) || 0) + 1);
        }

        for (const config of coreChampions) {
            // 注意：这里复用 `findUnitForEquipment()`
            // - 核心在场 → 返回核心
            // - 核心不在场 → 返回打工仔（item holder）
            const targetWrapper = this.findUnitForEquipment(config.name);
            if (!targetWrapper) continue;

            // 装备已满（3件）就不考虑
            if (targetWrapper.unit.equips.length >= 3) continue;

            // 取推荐装备列表（items 是纯字符串数组）
            const desiredItems: string[] = [];
            if (config.items) {
                desiredItems.push(...config.items);
            }
            if (desiredItems.length === 0) continue;

            // 只要存在一个"能执行"的动作就放行
            for (const itemName of desiredItems) {
                const alreadyHas = targetWrapper.unit.equips.some(e => e.name === itemName);
                if (alreadyHas) continue;

                if ((bagSnapshot.get(itemName) || 0) > 0) {
                    return {
                        can: true,
                        reason: `存在可穿戴动作：${itemName} -> ${targetWrapper.isCore ? '核心' : '打工'}(${targetWrapper.unit.tftUnit.displayName})`,
                    };
                }

                const synthesis = this.checkSynthesis(itemName, bagSnapshot);
                if (synthesis) {
                    return {
                        can: true,
                        reason: `存在可合成动作：${itemName}(${synthesis.component1}+${synthesis.component2}) -> ${targetWrapper.isCore ? '核心' : '打工'}(${targetWrapper.unit.tftUnit.displayName})`,
                    };
                }
            }
        }

        return { can: false, reason: "当前没有可执行的上装备/合成动作" };
    }

    /**
     * 装备策略触发门槛
     * @returns should: 是否执行；reason: 便于日志排查的原因
     *
     * @description
     * 触发原则（更激进 / 保前四向）：
     * - 只要"不在战斗中"且"装备栏非空" → 就执行装备策略
     * - 原因：前期即使把散件/成装先挂到打工仔，也能显著提升即时战力，提高前四率
     *
     * 注意：装备拖拽是高风险操作，所以仍然严格禁止在战斗中执行。
     */
    private getEquipStrategyGateDecision(): { should: boolean; reason: string } {
        const stageType = this.getCurrentStageType();

        if (this.isFighting()) {
            return { should: false, reason: "战斗中" };
        }

        const rawEquipments = gameStateManager.getEquipments();
        if (rawEquipments.length === 0) {
            return { should: false, reason: "装备栏为空" };
        }

        // 幸运装备宝箱虽然被 isWearableEquipmentName 排除，但仍然值得单独执行：
        // 拖给核心 → 武器库四选一 → 直接拿到一件推荐装备。
        const luckyChest = this.findLuckyItemChest(rawEquipments);
        if (luckyChest) {
            const target = this.findLuckyChestTarget();
            if (target) {
                return {
                    should: true,
                    reason: `存在可使用的${luckyChest.name} -> ${target.tftUnit.displayName}(${target.location})`,
                };
            }
        }

        // 过滤掉"特殊道具"（拆卸器/重铸器等），只对可穿戴装备执行策略。
        const equipments = rawEquipments.filter(e => this.isWearableEquipmentName(e.name));
        const skipped = rawEquipments.filter(e => !this.isWearableEquipmentName(e.name));

        if (equipments.length === 0) {
            const skippedHint = skipped.length > 0
                ? `（已跳过特殊道具: ${skipped.map(s => s.name).join(', ')}）`
                : "";
            // 只有重铸器时，如果场上已经有"全身垃圾成装"的棋子，仍然值得重铸
            if (this.hasReforgeCandidate()) {
                return { should: true, reason: `装备栏只有特殊道具，存在可重铸的垃圾成装${skippedHint}` };
            }
            // 只有拆卸器时，仍然可能通过拆卸器把装备转移到正确的棋子身上
            if (this.findRemoverInBag() &&
                ((this.cloudPlan?.equipFor.length ?? 0) > 0 || this.getCoreChampions().some(config => (config.items?.length ?? 0) > 0))) {
                return { should: true, reason: `装备栏只有特殊道具，尝试用拆卸器调整装备${skippedHint}` };
            }
            return { should: false, reason: `装备栏无可穿戴装备${skippedHint}` };
        }

        return {
            should: true,
            reason: `可穿戴装备非空(${equipments.length})，激进策略：有装备就上（当前阶段=${stageType}）`,
        };
    }


    /**
     * 初始化策略服务
     * @param mode 游戏模式（匹配/排位/发条鸟）
     * @description 加载用户选中的阵容配置，准备执行策略
     *              - 发条鸟模式：不需要阵容，直接返回成功
     *              - 单阵容：直接锁定
     *              - 多阵容：进入 PENDING 状态，等待匹配
     * @returns 是否初始化成功
     */
    public initialize(mode: TFTMode = TFTMode.NORMAL): boolean {
        // 重置游戏结束标记（每局开始时重新初始化）
        this.isGameEnded = false;

        // 保存当前游戏模式
        this.gameMode = mode;
        logger.info(`[StrategyService] 初始化，游戏模式: ${mode}`);

        // 发条鸟模式：不需要阵容配置，直接初始化成功
        if (mode === TFTMode.CLOCKWORK_TRAILS) {
            this.selectionState = LineupSelectionState.LOCKED; // 标记为已锁定，避免后续检查
            logger.info("[StrategyService] 发条鸟模式：速通刷经验，无需阵容配置");
            return true;
        }

        // 防止重复初始化
        if (this.selectionState !== LineupSelectionState.NOT_INITIALIZED) {
            logger.debug("[StrategyService] 已初始化，跳过");
            return true;
        }

        // 1. 获取用户选中的阵容 ID 列表
        const selectedIds: string[] = this.cloud ? this.cloud.lineups.map(lineup => lineup.id) : settingsStore.get('selectedLineupIds');

        if (!selectedIds || selectedIds.length === 0) {
            logger.warn("[StrategyService] 未选择任何阵容，请先在阵容页面选择要使用的阵容");
            return false;
        }

        // 2. 加载所有选中的阵容配置
        const lineups: LineupConfig[] = [];
        for (const lineupId of selectedIds) {
            const lineup = this.cloud?.lineups.find(candidate => candidate.id === lineupId) ?? lineupLoader.getLineup(lineupId);
            if (lineup) {
                lineups.push(lineup);
            } else {
                logger.warn(`[StrategyService] 找不到阵容配置: ${lineupId}，已跳过`);
            }
        }

        if (lineups.length === 0) {
            logger.error("[StrategyService] 所有选中的阵容都无法加载");
            return false;
        }

        // 2.5 【赛季白名单过滤】只保留属于当前赛季 (CURRENT_SEASON) 的阵容
        //
        // 背景：settingsStore.selectedLineupIds 是一个扁平的字符串数组，不带赛季信息，
        //       前端允许用户"跨赛季 Tab"累计勾选；赛季切换后，老赛季的阵容 ID
        //       仍然残留在 selectedLineupIds 中，会被上面的 getLineup() 成功找回，
        //       然后混入匹配算法。
        //
        // 风险：老赛季阵容的 level4 棋子名可能与当前赛季重名（比如"薇恩"两赛季都有，
        //       但羁绊完全不同），会让 calculateLineupMatchScore 误锁定错误阵容，
        //       导致整局运营方向出错。
        //
        // 修复：在进入"单阵容锁定 / 多阵容 PENDING"之前，直接剔除非当前赛季的阵容，
        //       用户在 LineupsPage 上的历史勾选状态仍然保留（不碰 settingsStore），
        //       只是本局不参与决策。
        const validLineups: LineupConfig[] = [];
        const skippedBySeason: string[] = [];

        for (const lineup of lineups) {
            if (lineup.season !== CURRENT_SEASON) {
                // 收集被跳过的阵容名+赛季，用于一次性输出友好日志
                skippedBySeason.push(`${lineup.name}(${lineup.season ?? '未知赛季'})`);
                continue;
            }
            validLineups.push(lineup);
        }

        if (skippedBySeason.length > 0) {
            logger.warn(
                `[StrategyService] 已跳过 ${skippedBySeason.length} 个非当前赛季(${CURRENT_SEASON})阵容: ` +
                skippedBySeason.join(', ')
            );
        }

        if (validLineups.length === 0) {
            logger.error(
                `[StrategyService] 所有选中阵容都不属于当前赛季 ${CURRENT_SEASON}，` +
                `请到阵容页面重新勾选 ${CURRENT_SEASON} 赛季的阵容`
            );
            return false;
        }

        // 本局全部可选阵容：AI 接管锁定阵容后仍会保留，允许云端中途变阵
        this.availableLineups = validLineups;

        // 3. 根据阵容数量决定状态
        if (validLineups.length === 1) {
            // 单阵容：直接锁定
            this.currentLineup = validLineups[0];
            this.selectionState = LineupSelectionState.LOCKED;
            logger.info(`[StrategyService] 单阵容模式，已锁定: ${this.currentLineup.name}`);

            // 初始化目标棋子列表
            this.updateTargetChampions(4);
        } else {
            // 多阵容：进入待定状态
            this.candidateLineups = validLineups;
            this.selectionState = LineupSelectionState.PENDING;
            logger.info(
                `[StrategyService] 多阵容模式，候选阵容: ${validLineups.map(l => l.name).join(', ')}，` +
                `等待第一个 PVP 阶段进行匹配...`
            );
        }

        return true;
    }

    // ============================================================
    // 📊 状态查询方法
    // ============================================================

    /**
     * 获取当前选中的阵容
     */
    public getCurrentLineup(): LineupConfig | null {
        return this.currentLineup;
    }

    /**
     * 获取阵容选择状态
     */
    public getSelectionState(): LineupSelectionState {
        return this.selectionState;
    }

    /**
     * 检查阵容是否已锁定
     */
    public isLineupLocked(): boolean {
        return this.selectionState === LineupSelectionState.LOCKED;
    }

    /**
     * 获取当前人口等级
     * @description 从 GameStateManager 获取
     */
    public getCurrentLevel(): number {
        return gameStateManager.getLevel();
    }

    /**
     * 获取当前阶段文本
     * @returns 格式化的阶段文本（如 "2-1"）
     */
    public getCurrentStageText(): string {
        if (this.currentStage === 0) return "";
        return `${this.currentStage}-${this.currentRound}`;
    }

    /**
     * 获取当前阶段的目标棋子配置列表
     * @returns 棋子配置数组
     */
    public getTargetChampions(): ChampionConfig[] {
        if (!this.currentLineup) return [];

        const stageConfig = this.getStageConfigForLevel(gameStateManager.getLevel());
        return stageConfig?.champions ?? [];
    }

    /**
     * 获取当前阶段的核心棋子配置列表
     * @returns 核心棋子配置数组
     */
    public getCoreChampions(): ChampionConfig[] {
        return this.getTargetChampions().filter(c => c.isCore);
    }

    // ============================================================
    // 🔧 内部辅助方法
    // ============================================================
    /**
     * 更新目标棋子列表
     * @param level 当前人口等级
     * @description 根据人口等级获取目标棋子
     *
     * 策略说明：
     * - 目标棋子 = 当前等级及以上所有等级配置中的棋子（合并去重）
     * - 例如：4 级时，目标 = level4 + level5 + ... + level10 的所有棋子
     * - 升到 5 级时，目标 = level5 + level6 + ... + level10（剔除 level4 的低费打工仔）
     *
     * 这样随着等级提升，低费打工仔会被逐渐剔除，只保留当前等级及以上的目标棋子
     */
    private updateTargetChampions(level: number): void {
        if (!this.currentLineup) {
            this.targetChampionNames.clear();
            return;
        }

        // 清空旧的目标棋子
        this.targetChampionNames.clear();

        // 人口等级范围：4-10（配置文件中定义的等级）
        const validLevels = [4, 5, 6, 7, 8, 9, 10] as const;

        // 确定起始等级（最低 4 级，因为配置从 level4 开始）
        const startLevel = Math.max(level, 4);

        // 收集当前等级及以上所有等级的棋子
        for (const checkLevel of validLevels) {
            // 跳过低于当前等级的配置
            if (checkLevel < startLevel) continue;

            const stageKey = `level${checkLevel}` as keyof typeof this.currentLineup.stages;
            const stageConfig = this.currentLineup.stages[stageKey];

            if (stageConfig) {
                for (const champion of stageConfig.champions) {
                    this.targetChampionNames.add(champion.name);
                }
            }
        }
    }

    /**
     * 获取指定等级的阶段配置（支持双向查找）
     * @param level 目标人口等级
     * @returns 阶段配置，如果找不到返回 undefined
     *
     * @description 查找逻辑：
     * 1. 先尝试精确匹配当前等级
     * 2. 如果没有，向下查找（比如 7 级找不到就找 6 级）
     * 3. 如果向下也找不到，向上查找（比如 3 级找不到就找 4 级）
     *
     * 这样可以处理游戏初期（1-3 级）没有配置的情况，自动使用 level4 配置
     */
    private getStageConfigForLevel(level: number, lineup = this.currentLineup): StageConfig | undefined {
        if (!lineup) return undefined;

        // 人口等级范围：4-10（配置文件中定义的等级）
        const validLevels = [4, 5, 6, 7, 8, 9, 10] as const;

        // 1. 先尝试精确匹配
        const exactKey = `level${level}` as keyof typeof lineup.stages;
        if (lineup.stages[exactKey]) {
            return lineup.stages[exactKey];
        }

        // 2. 向下查找（从当前等级往下找最近的配置）
        for (let checkLevel = level - 1; checkLevel >= 4; checkLevel--) {
            const stageKey = `level${checkLevel}` as keyof typeof lineup.stages;
            const config = lineup.stages[stageKey];
            if (config) {
                return config;
            }
        }

        // 3. 向上查找（适用于 1-3 级的情况，找 level4 或更高）
        for (const checkLevel of validLevels) {
            if (checkLevel <= level) continue; // 跳过已经检查过的等级

            const stageKey = `level${checkLevel}` as keyof typeof lineup.stages;
            const config = lineup.stages[stageKey];
            if (config) {
                logger.debug(`[StrategyService] 等级 ${level} 无配置，向上取用 level${checkLevel} 配置`);
                return config;
            }
        }

        return undefined;
    }

    /**
     * 根据当前棋子匹配并锁定最合适的阵容
     * @description 使用 GameStateManager 获取备战席、棋盘和商店的棋子，
     *              计算与各候选阵容 level4 的匹配度，选择匹配度最高的阵容并锁定
     *
     * 匹配优先级：
     * 1. 匹配分数（匹配到的棋子数量）最高
     * 2. 分数相同时，随机选择
     */
    private async matchAndLockLineup(): Promise<void> {
        if (this.candidateLineups.length === 0) {
            logger.error("[StrategyService] 没有候选阵容可供匹配");
            return;
        }

        const currentChampions = gameStateManager.getAllVisibleChampionNames();

        if (currentChampions.size === 0) {
            logger.warn("[StrategyService] 未检测到任何棋子，使用第一个候选阵容");
            this.lockLineup(this.candidateLineups[0]);
            return;
        }

        logger.info(`[StrategyService] 当前棋子: ${Array.from(currentChampions).join(', ')}`);

        // 2. 计算每个候选阵容的匹配分数
        const matchResults: LineupMatchResult[] = [];

        for (const lineup of this.candidateLineups) {
            const result = this.calculateLineupMatchScore(lineup, currentChampions);
            matchResults.push(result);

            logger.info(
                `[StrategyService] 阵容 "${lineup.name}" 匹配分数: ${result.score}，` +
                `匹配棋子: ${result.matchedChampions.join(', ') || '无'}`
            );
        }

        // 3. 按分数降序排序
        matchResults.sort((a, b) => b.score - a.score);

        const highestScore = matchResults[0].score;

        // 4. 筛选出所有最高分的阵容
        const topMatches = matchResults.filter(r => r.score === highestScore);

        // 5. 如果有多个最高分，随机选择
        let bestMatch: LineupMatchResult;
        if (topMatches.length > 1) {
            const randomIndex = Math.floor(Math.random() * topMatches.length);
            bestMatch = topMatches[randomIndex];
            logger.info(
                `[StrategyService] 有 ${topMatches.length} 个阵容分数相同 (${highestScore})，` +
                `随机选择: "${bestMatch.lineup.name}"`
            );
        } else {
            bestMatch = topMatches[0];
        }

        // 6. 锁定阵容
        this.lockLineup(bestMatch.lineup);

        logger.info(
            `[StrategyService] 阵容匹配完成！选择: "${bestMatch.lineup.name}"，` +
            `匹配分数: ${bestMatch.score}，匹配棋子: ${bestMatch.matchedChampions.join(', ')}`
        );
    }

    /**
     * 计算阵容与当前棋子的匹配分数
     * @param lineup 阵容配置
     * @param currentChampions 当前拥有的棋子名称集合（备战席 + 棋盘 + 商店）
     * @returns 匹配结果
     */
    private calculateLineupMatchScore(
        lineup: LineupConfig,
        currentChampions: Set<ChampionKey>
    ): LineupMatchResult {
        // 获取阵容的 level4 配置（早期阵容）
        const level4Config = lineup.stages.level4;

        if (!level4Config) {
            logger.warn(`[StrategyService] 阵容 "${lineup.name}" 没有 level4 配置`);
            return {lineup, score: 0, matchedChampions: []};
        }

        // 计算匹配的棋子
        const matchedChampions: string[] = [];

        for (const champion of level4Config.champions) {
            if (currentChampions.has(champion.name)) {
                matchedChampions.push(champion.name);
            }
        }

        // 匹配分数 = 匹配到的棋子数量
        const score = matchedChampions.length;

        return {lineup, score, matchedChampions};
    }

    /**
     * 锁定指定阵容
     * @param lineup 要锁定的阵容配置
     */
    private lockLineup(lineup: LineupConfig): void {
        this.currentLineup = lineup;
        this.selectionState = LineupSelectionState.LOCKED;
        this.candidateLineups = []; // 清空候选列表

        // 初始化目标棋子列表（使用 GameStateManager 的等级）
        this.updateTargetChampions(gameStateManager.getLevel());

        logger.info(`[StrategyService] 阵容已锁定: ${lineup.name} (${lineup.id})`);
    }

    /**
     * 应用云端选择的阵容
     * @description AI 接管不把阵容锁死：云端可以每回合从全部候选阵容里重新选择。
     *              只有 id 有效且与当前不同时才切换，切换后按当前等级重建目标棋子。
     */
    private applyCloudLineup(lineupId: string): boolean {
        if (this.currentLineup?.id === lineupId) return true;
        const target = this.availableLineups.find(lineup => lineup.id === lineupId);
        if (!target) {
            logger.debug(`[AI接管] 云端选择的阵容 ${lineupId} 不在候选列表中，保持当前阵容`);
            return false;
        }

        if (this.currentLineup) {
            const risk = this.getSurvivalRisk();
            if (!canPivotCloudLineup({streak: this.lastKnownStreak, recentResults: this.recentRoundResults,
                playerHp: risk.hp, lineupState: this.describeLineupState()})) {
                logger.info(`[AI接管] 暂缓转 ${target.name}，保留正在连胜或刚完成切换的阵容`);
                return false;
            }

            const level = gameStateManager.getLevel();
            const weights = new Map<string, number>();
            for (const unit of [...gameStateManager.getBoardUnits(), ...gameStateManager.getBenchUnits()]) {
                if (!unit) continue;
                const name = unit.tftUnit.displayName;
                const weight = 2 + Math.max(0, unit.starLevel - 1) * 2 + unit.equips.length;
                weights.set(name, Math.max(weights.get(name) ?? 0, weight));
            }
            const readiness = (lineup: LineupConfig) => (this.getStageConfigForLevel(level, lineup)?.champions ?? [])
                .reduce((score, unit) => {
                    const weight = weights.get(unit.name);
                    return weight === undefined ? score : score + weight + Number(unit.isCore);
                }, 0);
            if (readiness(target) < readiness(this.currentLineup) + (risk.desperate ? 1 : 3)) {
                logger.info(`[AI接管] 暂缓转 ${target.name}，当前已拥有的棋子和装备不足以抬高战力`);
                return false;
            }
        }

        const previous = this.currentLineup?.name ?? '未定';
        this.currentLineup = target;
        this.selectionState = LineupSelectionState.LOCKED;
        this.candidateLineups = [];
        this.cloudLineupChangedAt = this.getCurrentStageText();
        this.updateTargetChampions(gameStateManager.getLevel());
        logger.info(`[AI接管] 变阵: ${previous} -> ${target.name} (${target.id})`);
        return true;
    }

    private describeLineupState(): NonNullable<CloudObservation['lineupState']> {
        const changedAt = this.cloudLineupChangedAt || null;
        const [stage, round] = (changedAt ?? '').split('-').map(Number);
        const roundsSinceChange = changedAt && stage <= this.currentStage
            ? Math.max(0, (this.currentStage - stage) * 7 + this.currentRound - round) : null;
        return {changedAt, roundsSinceChange};
    }

    /** 把本地棋子转成云端观察单位（带星级、已穿戴装备和位置） */
    private toCloudUnit(
        unit: TFTUnit,
        stars?: number,
        equips?: {name: string}[],
        placement?: {position?: string; benchSlot?: number; shopSlot?: number; mergesOnBuy?: boolean},
        verification?: CloudUnit['verification'],
    ): CloudUnit {
        const items = equips?.map(equip => equip.name) ?? [];
        const combatRole = getChampionCombatRole(unit.displayName);
        return {
            name: unit.displayName, cost: unit.price, traits: unit.traits,
            ...(combatRole ? {combatRole} : {}),
            attackRange: unit.attackRange,
            ...(stars && stars > 0 ? {stars} : {}),
            ...(items.length > 0 ? {items} : {}),
            ...(verification ? {verification} : {}),
            ...placement,
        };
    }

    /** 槽位身份可信度：动作确认 > 本帧识别 > 历史推断 */
    private cloudVerification(location: BoardLocation | BenchLocation): CloudUnit['verification'] {
        const meta = gameStateManager.getSlotMeta(location);
        if (!meta) return undefined;
        if (meta.stale) return 'stale';
        return meta.source === 'action' ? 'action' : 'observed';
    }

    /** 没有元数据的旧路径默认放行；有元数据时必须确认过身份才允许移动/换人。 */
    private isUnitSlotTrusted(location: BoardLocation | BenchLocation): boolean {
        return !gameStateManager.getSlotMeta(location) || gameStateManager.isSlotVerified(location);
    }

    /** 本地权威状态模型的健康度快照 */
    private cloudStateHealth(): NonNullable<CloudObservation['stateHealth']> {
        const health = gameStateManager.getStateHealth();
        return {
            version: health.version,
            board: health.board,
            bench: health.bench,
            conflicts: health.conflicts,
            reliable: health.reliable,
        };
    }

    /** 备战席槽位名转数字：SLOT_3 -> 3（用于云端观察） */
    private benchSlotNumber(location: BenchLocation): number {
        const slot = Number(location.replace(/\D/g, ''));
        return Number.isFinite(slot) ? slot : 0;
    }

    /** 发给云端观察的候选阵容（全部可选阵容，而不是只有当前阵容） */
    private toCloudLineups(): CloudObservation['lineups'] {
        const lineups = this.availableLineups.length > 0 ? this.availableLineups : (this.cloud?.lineups ?? []);
        const owned = gameStateManager.getOwnedChampionNames();
        const traitData = this.getTraitDataForMode();
        const describeCoreItems = (stage: StageConfig | undefined) => (stage?.champions ?? [])
            .filter(config => config.isCore && config.items?.length)
            .map(config => ({champion: config.name, items: [...(config.items ?? [])], starTarget: config.starTarget}));

        return lineups.map(lineup => {
            const championConfigs = lineup.stages.level8.champions;
            const championNames = championConfigs.map(unit => unit.name);
            const core = championConfigs.filter(unit => unit.isCore).map(unit => unit.name);

            // 成型羁绊：用 level8 棋子按“同名只算一次”统计，并带上激活阈值
            const traitCounts = new Map<string, number>();
            for (const name of championNames) {
                for (const trait of this.getChampionTraits(name)) {
                    traitCounts.set(trait, (traitCounts.get(trait) || 0) + 1);
                }
            }
            const traits = Array.from(traitCounts.entries())
                .map(([name, count]) => ({name, count, levels: traitData[name]?.levels ?? []}))
                .sort((a, b) => b.count - a.count);

            // 各人口阶段的过渡方案：云端据此判断当前等级该搜牌、升级还是补过渡棋
            const stageLevels = [4, 5, 6, 7, 8, 9, 10] as const;
            const stages: NonNullable<CloudObservation['lineups'][number]['stages']> = [];
            for (const level of stageLevels) {
                const stageConfig = lineup.stages[`level${level}` as keyof typeof lineup.stages];
                if (!stageConfig) continue;
                const coreItems = describeCoreItems(stageConfig);
                stages.push({
                    level,
                    champions: stageConfig.champions.map(config => config.name),
                    core: stageConfig.champions.filter(config => config.isCore).map(config => config.name),
                    threeStarTargets: stageConfig.champions.filter(config => config.starTarget === 3).map(config => config.name),
                    ...(coreItems.length ? {coreItems} : {}),
                    ...(stageConfig.tips ? {tips: stageConfig.tips} : {}),
                });
            }

            // 核心棋子的推荐装备：优先用成型阶段（level8 / finalComp）的配置
            const coreItems = [...new Map([...
                describeCoreItems(lineup.finalComp), ...describeCoreItems(lineup.stages.level8),
            ].map(items => [items.champion, items])).values()];

            return {
                id: lineup.id,
                name: lineup.name,
                core,
                champions: championNames,
                traits,
                stages,
                coreItems,
                ...(lineup.augments ? {augmentRecommendations: lineup.augments} : {}),
                owned: championNames.filter(name => owned.has(name)),
                ownedCore: core.filter(name => owned.has(name)),
                missingCore: core.filter(name => !owned.has(name)),
            };
        });
    }

    /**
     * 统计一组棋子的羁绊状态
     * @param champions 棋子名（同名只算一次，避免棋盘/备战席重复棋子把羁绊数算大）
     * @description 给出当前激活档位和距离下一档的差值，供云端判断“哪些羁绊已经成型、
     *              换人后能不能补到下一档”。
     */
    private describeTraitStatus(champions: Iterable<string>): CloudTraitStatus[] {
        const unique = new Set(champions);
        const traitCounts = new Map<string, number>();
        for (const name of unique) {
            for (const trait of this.getChampionTraits(name)) {
                traitCounts.set(trait, (traitCounts.get(trait) || 0) + 1);
            }
        }

        const traitData = this.getTraitDataForMode();
        const result: CloudTraitStatus[] = [];
        for (const [name, count] of traitCounts) {
            const levels = traitData[name]?.levels ?? [];
            let activeTier: number | null = null;
            for (let i = 0; i < levels.length; i++) {
                if (count >= levels[i]) activeTier = i;
            }
            const nextLevel = levels.find(level => level > count);
            result.push({
                name,
                count,
                levels,
                activeTier,
                nextTierGap: nextLevel === undefined ? null : nextLevel - count,
            });
        }

        // 只保留有成套潜力的羁绊（至少 2 个棋子，或本身就是 1 人激活羁绊）
        return result
            .filter(trait => trait.count >= 2 || trait.activeTier !== null)
            .sort((a, b) => (b.activeTier ?? -1) - (a.activeTier ?? -1) || b.count - a.count)
            .slice(0, 20);
    }

    /** 统计棋盘 + 备战席已经拥有的羁绊（潜在羁绊） */
    private describeOwnedTraits(): CloudTraitStatus[] {
        return this.describeTraitStatus(gameStateManager.getOwnedChampionNames());
    }

    /** 只统计当前上场棋子的羁绊（即时战力） */
    private describeBoardTraits(): CloudTraitStatus[] {
        const snapshot = gameStateManager.getSnapshotSync();
        if (!snapshot) return [];
        return this.describeTraitStatus(
            snapshot.boardUnits.flatMap(unit => unit ? [unit.tftUnit.displayName] : [])
        );
    }

    /** 只统计备战席棋子的羁绊（换人后能补的羁绊） */
    private describeBenchTraits(): CloudTraitStatus[] {
        const snapshot = gameStateManager.getSnapshotSync();
        if (!snapshot) return [];
        return this.describeTraitStatus(
            snapshot.benchUnits.flatMap(unit => unit ? [unit.tftUnit.displayName] : [])
        );
    }

    /**
     * 棋盘 / 备战席占位：区分已识别、未识别和真正空位
     * @description 识别失败但确实有棋子的格子会出现在 unidentified 里，
     *              云端不能把它当成空格去上人或买牌。
     */
    private describeOccupancy(snapshot: GameStateSnapshot): CloudOccupancy {
        const allBoard = Object.keys(fightBoardSlotPoint);
        // 身份是否"本帧/本回合确认"由状态模型元数据决定：
        // 历史延续的 stale 身份仍占位，但不能算已识别。
        const boardIdentified = snapshot.boardUnits.flatMap(unit => unit && gameStateManager.isSlotObservedIdentified(unit.location)
            ? [unit.location as string] : []);
        // 占位集合要和已识别棋子取并集：锻造器等没有血条的特殊单位不会出现在占位扫描里
        const boardOccupiedSet = new Set<string>([
            ...(snapshot.boardOccupiedSlots ?? []),
            ...boardIdentified,
            ...snapshot.boardUnits.flatMap(unit => unit ? [unit.location as string] : []),
        ]);
        const boardIdentifiedSet = new Set(boardIdentified);
        const boardUnidentified = [...boardOccupiedSet].filter(location => !boardIdentifiedSet.has(location));

        const allBench = Object.keys(benchSlotPoints)
            .map(location => this.benchSlotNumber(location as BenchLocation))
            .sort((a, b) => a - b);
        const benchIdentified = snapshot.benchUnits.flatMap(unit => unit && gameStateManager.isSlotObservedIdentified(unit.location)
            ? [this.benchSlotNumber(unit.location)] : []);
        const benchOccupiedSet = new Set<number>([
            ...(snapshot.benchOccupiedSlots ?? []).map(location => this.benchSlotNumber(location)),
            ...benchIdentified,
            ...snapshot.benchUnits.flatMap(unit => unit ? [this.benchSlotNumber(unit.location)] : []),
        ]);
        const benchIdentifiedSet = new Set(benchIdentified);
        const benchUnidentified = [...benchOccupiedSet].filter(slot => !benchIdentifiedSet.has(slot));

        return {
            board: {
                occupied: [...boardOccupiedSet].sort(),
                identified: [...boardIdentifiedSet].sort(),
                unidentified: boardUnidentified.sort(),
                empty: allBoard.filter(location => !boardOccupiedSet.has(location)).sort(),
                occupiedCount: boardOccupiedSet.size,
                unidentifiedCount: boardUnidentified.length,
                complete: true,
            },
            bench: {
                occupied: [...benchOccupiedSet].sort((a, b) => a - b),
                identified: [...benchIdentifiedSet].sort((a, b) => a - b),
                unidentified: benchUnidentified.sort((a, b) => a - b),
                empty: allBench.filter(slot => !benchOccupiedSet.has(slot)),
                occupiedCount: benchOccupiedSet.size,
                unidentifiedCount: benchUnidentified.length,
                complete: true,
            },
        };
    }

    /** 生成给云端和本地归一化共同使用的可执行预算。 */
    private buildCloudActionBudget(observation: CloudObservation): NonNullable<CloudObservation['actionBudget']> {
        const boardOccupied = observation.occupancy?.board.occupiedCount ?? observation.occupancy?.board.occupied.length ?? null;
        const boardCapacity = observation.level === null ? null : gameStateManager.getBoardCapacity();
        const canImproveBoard = observation.bench.some(unit => isNormalCloudChampion(unit.name));
        return buildCloudActionBudget({
            ...observation, timeLeftMs: observation.timeLeftMs ?? null, boardCapacity, boardOccupied,
            benchOccupied: observation.occupancy?.bench.occupiedCount ?? observation.occupancy?.bench.occupied.length ?? null,
            desperate: observation.survivalRisk?.desperate === true,
            canFieldAnotherUnit: boardOccupied === null || boardCapacity === null ? null :
                boardOccupied === boardCapacity && observation.bench.some(unit => isNormalCloudChampion(unit.name) &&
                    !observation.board.some(fielded => fielded.name === unit.name)),
            canImproveBoard,
            equipCount: this.actionableEquipCount(),
        });
    }

    /** 从权威状态模型构建本回合的云端观察 */
    private buildPlanningObservation(): CloudObservation | null {
        const snapshot = gameStateManager.getSnapshotSync();
        if (!snapshot || !this.cloudHud) return null;

        const playerStatus = gameStateManager.getPlayerStatus();
        const risk = this.getSurvivalRisk();
        const observation: CloudObservation = {
            round: this.getCurrentStageText(), phase: 'planning', ...this.cloudHud,
            stateVersion: gameStateManager.getStateVersion(),
            stateHealth: this.cloudStateHealth(),
            timeLeftMs: Math.max(0, Math.round(this.planningTimeLeft())), timeLeftSource: 'estimated',
            playerHp: playerStatus.hp,
            playerRank: playerStatus.rank,
            streak: this.lastKnownStreak,
            recentResults: this.recentRoundResults,
            survivalRisk: {desperate: risk.desperate, lossesSurvivable: risk.tolerance},
            board: snapshot.boardUnits.flatMap(unit => unit ? [this.toCloudUnit(unit.tftUnit, unit.starLevel, unit.equips,
                {position: unit.location}, this.cloudVerification(unit.location))] : []),
            bench: snapshot.benchUnits.flatMap(unit => unit ? [this.toCloudUnit(unit.tftUnit, unit.starLevel, unit.equips,
                {benchSlot: this.benchSlotNumber(unit.location)}, this.cloudVerification(unit.location))] : []),
            shop: snapshot.shopUnits.flatMap((unit, index) => unit ? [this.toCloudUnit(unit, undefined, undefined, {
                shopSlot: index + 1, mergesOnBuy: gameStateManager.canUpgradeAfterBuy(unit.displayName),
            })] : []),
            items: snapshot.equipments.map(item => item.name),
            lineups: this.toCloudLineups(),
            currentLineupId: this.currentLineup?.id ?? null,
            boardTraits: this.describeBoardTraits(),
            benchTraits: this.describeBenchTraits(),
            ownedTraits: this.describeOwnedTraits(),
            selectedAugments: [...this.selectedAugments],
            occupancy: this.describeOccupancy(snapshot),
            lineupState: this.describeLineupState(),
        };
        observation.actionBudget = this.buildCloudActionBudget(observation);
        return observation;
    }

    private async planCloudTurn(): Promise<void> {
        const advisor = this.cloud;
        if (!advisor || !this.canActInPlanning()) return;
        let observation = this.buildPlanningObservation();
        if (!observation) return;
        advisor.assertTurn();
        // 详细日志（设置里的“详细”模式）里保留 AI 的思考输入，简略模式只看操作结果
        logger.debug(`[AI接管] ${observation.round} 观察: ${JSON.stringify(observation)}`);
        let draft = await advisor.advise(observation);
        if (this.cloud !== advisor || !this.canActInPlanning()) return;

        // 计划与状态版本绑定：云端思考期间阵面发生变化时，计划可能已经过期。
        const boundVersion = observation.stateVersion ?? gameStateManager.getStateVersion();
        if (gameStateManager.getStateVersion() !== boundVersion) {
            const before = boundVersion;
            const after = gameStateManager.getStateVersion();
            if (this.planningTimeLeft() < 6_000) {
                logger.warn(`[AI接管] 云端思考期间阵面已变化 (v${before} -> v${after})，时间不足，放弃本次计划`);
                draft = null;
            } else {
                logger.warn(`[AI接管] 云端思考期间阵面已变化 (v${before} -> v${after})，重新生成计划`);
                observation = this.buildPlanningObservation();
                if (!observation) return;
                advisor.assertTurn();
                draft = await advisor.advise(observation);
                if (this.cloud !== advisor || !this.canActInPlanning()) return;
                const retryVersion = observation.stateVersion ?? gameStateManager.getStateVersion();
                if (gameStateManager.getStateVersion() !== retryVersion) {
                    logger.warn('[AI接管] 阵面仍在变化，本回合放弃云端计划');
                    draft = null;
                }
            }
        }

        advisor.assertTurn();
        const timeLeftMs = Math.max(0, Math.round(this.planningTimeLeft()));
        const actionBudget = observation.actionBudget ?? this.buildCloudActionBudget(observation);
        const reviewed = draft ? reviewCloudPlan(draft, {...observation, timeLeftMs,
            actionBudget: cloudBudgetAtTime(actionBudget, timeLeftMs)}) : null;
        let plan = reviewed?.plan ?? null;
        if (plan?.lineupId && !this.applyCloudLineup(plan.lineupId)) {
            reviewed?.issues.push('lineupBlocked');
            plan = {...plan, lineupId: null, primaryAction: 'stabilize', highCostRoll: false, maxRolls: 0, rollGoldFloor: null,
                reason: '拟切换的阵容在手质量不足，保持原阵容。',
                buyPriority: [], fieldPriority: [], positioning: [], sellPriority: [], equipFor: []};
        }
        this.cloudPlan = plan;
        logger.debug(`[AI接管] ${observation.round} 计划记录: ${JSON.stringify({draft, plan, timeLeftMs, issues: reviewed?.issues ?? []})}`);

        if (plan) {
            const level = plan.targetLevel === null ? '不主动升级' : `升到 ${plan.targetLevel} 级`;
            const roll = plan.rollGoldFloor === null || plan.maxRolls === 0 ? '不搜牌' : `最多搜 ${plan.maxRolls} 次`;
            logger.debug(
                `[AI接管] ${observation.round} 云端计划: ${plan.reason}（${plan.primaryAction ?? 'economy'}，${level}，${roll}` +
                `${plan.highCostRoll ? '，梭哈高费' : ''}）` +
                `；留金: 升级 ${plan.levelGoldFloor}，搜牌 ${plan.rollGoldFloor ?? '未安排'}` +
                `；买牌优先: ${plan.buyPriority.join('、') || '无'}` +
                `；站位: ${plan.positioning.map(item => `${item.champion}=${item.role}`).join('、') || '无'}` +
                `；优先保留: ${plan.fieldPriority.join('、') || '无'}` +
                `；卖牌意图: ${(plan.sellPriority ?? []).map(item => `${item.champion}@${item.benchSlot}`).join('、') || '无'}` +
                `；装备: ${plan.equipFor.map(item => `${item.item}→${item.champion}`).join('、') || '无'}`
            );
        } else {
            logger.debug(`[AI接管] ${observation.round} 云端未返回可用计划，本回合按本地规则执行`);
        }
        if (!this.currentLineup) await this.matchAndLockLineup();

        // 推送到首页面板：当前回合计划 + 最近几回合历史
        takeoverState.publish(
            {phase: 'running', round: observation.round, lineup: this.currentLineup?.name, plan},
            {round: observation.round, plan, message: plan ? plan.reason : '本回合使用本地规则', at: Date.now()},
        );
    }

    /**
     * 记录上一回合的输赢
     * @description 每次刷新游戏状态时调用一次（同一回合只记录一次）。
     *              用"上一回合开始时的血量/连胜连败"和"本回合开始时的血量/连胜连败"对比：
     *              优先看连胜/连败是否增加，只有校验后的两次血量才能计算掉血。
     *              只有上一回合是 PVP（或海克斯回合后的 PVP 战斗）才计入战绩。
     */
    private recordRoundResult(): void {
        const roundText = this.getCurrentStageText();
        if (!roundText || this.lastRoundResultRound === roundText) return;
        this.lastRoundResultRound = roundText;

        const hp = gameStateManager.getPlayerStatus().hp;
        const streak = this.lastKnownStreak;
        const previous = this.lastRoundSnapshot;
        this.lastRoundSnapshot = {
            round: roundText,
            stageType: this.getCurrentStageType(),
            hp,
            streak,
        };
        if (!previous) return;

        const wasPvp = previous.stageType === GameStageType.PVP || previous.stageType === GameStageType.AUGMENT;
        if (!wasPvp) return;

        const result = this.judgeCombatResult(previous.hp, hp, previous.streak, streak);
        if (!result) {
            logger.debug(`[AI接管] 上回合 ${previous.round} 输赢无法判断（血量 ${previous.hp ?? '未知'} -> ${hp ?? '未知'}）`);
            return;
        }

        const previousStage = Number(previous.round.split('-')[0]);
        const difference = previous.hp !== null && hp !== null && !playerHpReadIssue(hp, previous.hp, previousStage, 1)
            ? previous.hp - hp : null;
        const hpDelta = difference !== null && (result === 'loss' ? difference > 0 : difference <= 0)
            ? Math.max(0, difference) : null;
        this.recentRoundResults.push({round: previous.round, result, hpDelta});
        if (this.recentRoundResults.length > RECENT_RESULT_LIMIT) {
            this.recentRoundResults.splice(0, this.recentRoundResults.length - RECENT_RESULT_LIMIT);
        }

        logger.info(
            `[AI接管] 上回合 ${previous.round} 战绩: ${result === 'win' ? '胜' : '负'}` +
            `${hpDelta !== null && hpDelta > 0 ? `（掉血 ${hpDelta}）` : ''}；最近战绩: ` +
            this.recentRoundResults.map(item =>
                `${item.round}${item.result === 'win' ? '胜' : item.result === 'loss' ? '负' : '?'}`
            ).join(' ')
        );
    }

    /**
     * 判断上一场 PVP 的输赢
     * @description 新增的连胜/连败优先判断胜负，已校验血量用来补充。
     */
    private judgeCombatResult(
        previousHp: number | null,
        currentHp: number | null,
        previousStreak: StreakInfo | null,
        currentStreak: StreakInfo | null,
    ): 'win' | 'loss' | null {
        if (currentStreak) {
            const previousSameTypeCount = previousStreak?.type === currentStreak.type ? previousStreak.count : 0;
            if (currentStreak.type === 'win' && currentStreak.count > previousSameTypeCount) return 'win';
            if (currentStreak.type === 'loss' && currentStreak.count > previousSameTypeCount) return 'loss';
        }
        if (previousHp === null || currentHp === null || currentHp > previousHp) return null;
        return currentHp < previousHp ? 'loss' : 'win';
    }

    private async readPlayerHealth(canContinue: () => boolean): Promise<PlayerReading> {
        const unknown = {hp: null, rank: null};
        const round = this.currentStage * 7 + this.currentRound;
        const previous = this.lastConfirmedHealth;
        const priorHp = previous?.hp ?? null;
        let first: PlayerReading | null = null;

        for (const threshold of [150, 125]) {
            if (!canContinue()) return unknown;
            const status = await tftOperator.getPlayerStatus(threshold);
            if (!canContinue()) return unknown;
            if (status.hp === null) continue;

            const issue = playerHpReadIssue(status.hp, priorHp, this.currentStage, round - (previous?.round ?? round));
            if (issue) {
                logger.warn(`[StrategyService] 血量读数舍弃: ${priorHp ?? '未知'} → ${status.hp}，${issue}`);
                continue;
            }
            if (!playerHpNeedsConfirmation(status.hp, priorHp) || first?.hp === status.hp) {
                this.lastConfirmedHealth = {hp: status.hp, round};
                return status;
            }
            first = status;
        }

        if (first) logger.warn(`[StrategyService] 血量 ${first.hp} 未获复读确认，本回合按未知处理`);
        return unknown;
    }

    /**
     * 刷新游戏状态快照
     * @description 调用 TftOperator 采集所有游戏数据，更新到 GameStateManager
     *              这是 StrategyService 作为"大脑"协调数据采集的核心方法
     *
     * 注意：getBenchInfo 和 getFightBoardInfo 需要操作鼠标（右键点击棋子），
     *       所以这两个必须串行执行，不能并行！
     */
    public async refreshGameState(canContinue: () => boolean = () => true): Promise<void> {
        logger.info("[StrategyService] 开始采集游戏状态...");

        // 记录采集前的等级，用于检测等级变化
        const previousLevel = gameStateManager.getLevel();
        const startedAt = Date.now();

        // 1. 先并行执行不需要鼠标操作的识别任务
        //    - getShopInfo: 只需要截图 + OCR，不操作鼠标
        //    - getEquipInfo: 只需要截图 + 模板匹配，不操作鼠标
        //    - getLevelInfo: 只需要截图 + OCR，不操作鼠标
        //    - getCoinCount: 只需要截图 + OCR，不操作鼠标
        const previousGold = gameStateManager.getKnownGold() ?? this.goldReference;
        const [shopUnits, equipments, initialLevelInfo, initialGold] = await Promise.all([
            tftOperator.getShopInfo(),
            tftOperator.getEquipInfo(),
            tftOperator.getLevelInfo(this.lastConfirmedLevel),
            tftOperator.getCoinCount(previousGold),
        ]);

        // 2. 串行执行需要鼠标操作的识别任务
        //    - getBenchInfo: 需要右键点击每个槽位
        //    - getFightBoardInfo: 需要右键点击每个槽位
        //    这两个不能并行，否则鼠标会乱跑！
        if (!canContinue()) return;
        const hudReadyAt = Date.now();
        const benchUnits = await tftOperator.getBenchInfo(canContinue);
        if (!canContinue()) return;
        const benchReadyAt = Date.now();
        const boardUnits = await tftOperator.getFightBoardInfo(canContinue);
        if (!canContinue()) return;
        const boardReadyAt = Date.now();
        // 占位信息包含识别失败的棋子，人口/空位判断以它为准
        const benchOccupiedSlots = [...tftOperator.getLastBenchOccupiedSlots()];
        const boardOccupiedSlots = [...tftOperator.getLastBoardOccupiedSlots()];

        // 面板关掉后屏幕更稳定。在给云端发观察前补读缺失的数据。
        const [playerStatus, gold, levelInfo] = await Promise.all([
            this.readPlayerHealth(canContinue).catch((error: unknown) => {
                logger.debug(`[StrategyService] 玩家血量/排名识别失败: ${String(error)}`);
                return {hp: null, rank: null};
            }),
            initialGold === null ? tftOperator.getCoinCount(previousGold) : initialGold,
            !initialLevelInfo || initialLevelInfo.totalXp === 0
                ? tftOperator.getLevelInfo(this.lastConfirmedLevel).then(info => info ?? initialLevelInfo)
                : initialLevelInfo,
        ]);
        if (!canContinue()) return;
        gameStateManager.updatePlayerStatus(playerStatus.hp, playerStatus.rank);

        // AI 接管：每回合刷新时记录血量和连胜/连败，用来判断上一场输赢
        if (this.cloud) {
            try {
                this.lastKnownStreak = await tftOperator.getStreak();
            } catch (error) {
                this.lastKnownStreak = null;
                logger.debug(`[StrategyService] 连胜/连败识别失败: ${error instanceof Error ? error.message : error}`);
            }
            if (!canContinue()) return;
            this.recordRoundResult();
        }

        // 等级只会上升：OCR 偶尔会读低（例如把 8 读成 6），这里不允许回退，
        // 否则人口上限会算小，出现“明明还能上人却不补”的情况。
        const previousSnapshot = gameStateManager.getSnapshotSync();
        if (!canContinue()) return;
        if (!this.unitPositionsDirty) {
            this.reconcileStars(benchUnits, previousSnapshot?.benchUnits);
            this.reconcileStars(boardUnits, previousSnapshot?.boardUnits);
        }
        const useLevelInfo = levelInfo !== null && levelInfo.level >= previousLevel;
        const newLevel = Math.max(previousLevel, levelInfo?.level ?? previousLevel);
        if (useLevelInfo && levelInfo.totalXp > 0) this.lastConfirmedLevel = levelInfo;
        this.goldReference = gold ?? previousGold;
        if (this.cloud) this.cloudHud = {
            gold,
            level: useLevelInfo ? levelInfo.level : null,
            xp: useLevelInfo && levelInfo.totalXp > 0
                ? {current: levelInfo.currentXp, total: levelInfo.totalXp} : null,
        };

        // 3. 融合到权威状态模型：整帧识别只做校正，动作确认过的状态不会被单帧噪声直接覆盖
        gameStateManager.observe({
            benchUnits,
            boardUnits,
            benchOccupiedSlots,
            boardOccupiedSlots,
            shopUnits,
            equipments,
            level: newLevel,
            currentXp: useLevelInfo ? levelInfo.currentXp : 0,
            totalXp: useLevelInfo ? levelInfo.totalXp : 0,
            gold,
        }, {observedAt: Date.now(), confidence: 0.9, source: 'observed'});
        this.unitPositionsDirty = false;

        // 4. 如果等级变化，更新目标棋子列表
        if (newLevel !== previousLevel) {
            logger.info(`[StrategyService] 等级变化: ${previousLevel} → ${newLevel}`);
            this.updateTargetChampions(newLevel);
        }

        logger.info(
            `[StrategyService] 游戏状态采集完成 (${Date.now() - startedAt}ms，` +
            `HUD ${hudReadyAt - startedAt}ms，备战席 ${benchReadyAt - hudReadyAt}ms，棋盘 ${boardReadyAt - benchReadyAt}ms)`
        );
    }

    private reconcileStars(units: (BoardUnit | BenchUnit | null)[], previous?: (BoardUnit | BenchUnit | null)[]): void {
        if (!previous) return;
        for (const [index, unit] of units.entries()) {
            const prior = previous[index];
            // 同位置同名棋子的星级不会自然下降。操作成功后的移动和合成都已写入快照。
            if (unit && prior && unit.location === prior.location &&
                unit.tftUnit.displayName === prior.tftUnit.displayName && prior.starLevel > unit.starLevel) {
                unit.starLevel = prior.starLevel;
            }
        }
    }

    /**
     * 处理 PVE 阶段 (打野怪)
     * @description
     * - 1-3、1-4 回合：商店已开启，执行购买策略
     * - 后续 PVE（野怪回合）：继续购买 + 捡战利品球
     *
     * 注意：1-3、1-4 时阵容可能尚未锁定，此时执行随机购买策略
     */
    private async handlePVE(): Promise<void> {
        logger.info("[StrategyService] PVE阶段：执行通用逻辑...");

        // 通用运营策略
        await this.executeCommonStrategy();
    }

    // ============================================================
    // ⚔️ 战斗阶段处理器 (Fighting Phase Handlers)
    // ============================================================

    /**
     * 处理 PVE 战斗阶段 (所有打野怪的回合)
     * @description 包括前期 PVE (1-1, 1-2) 和后期野怪回合：
     *              - 战斗中会持续掉落战利品球
     *              - 需要边打边捡（小小英雄可以移动拾取）
     *              - 同时执行防挂机操作
     *
     * 循环逻辑：
     * - 使用 while 循环持续扫描和拾取战利品球
     * - 每次拾取完成后等待一小段时间再扫描（避免频繁截图）
     * - 战斗结束（isFighting = false）时自动退出循环
     */
    private async handlePVEFighting(stillFighting: () => boolean): Promise<void> {
        logger.info("[StrategyService] PVE 战斗阶段：开始循环拾取战利品...");
        let lastBenchPrepAt = 0;
        while (stillFighting()) {
            await this.queueInput(async () => {
                if (!stillFighting()) return;
                await this.pickUpLootOrbs();
                if (this.cloud && stillFighting() && Date.now() - lastBenchPrepAt >= 5000) {
                    lastBenchPrepAt = Date.now();
                    await this.prepareBenchDuringCombat(stillFighting);
                }
            });
            if (stillFighting()) await sleep(2000);
        }
        logger.info("[StrategyService] PVE 战斗阶段结束，停止拾取循环");
    }

    /**
     * 处理 PVP 战斗阶段 (玩家对战)
     * @description PVP 回合的战斗阶段：
     *              - 玩家对战通常不会掉落战利品球，但某些海克斯可能会
     *              - 战斗期间可以调整备战席、购买商店里下一回合需要的棋子
     *              - AI 接管：循环做“捡法球 + 备战席整理”，直到战斗结束
     *              - 原版：整理一次后备席后随机走动防挂机
     */
    private async handlePVPFighting(stillFighting: () => boolean): Promise<void> {
        logger.info("[StrategyService] PVP 战斗阶段：观战中...");
        let emptyScans = 0;
        let nextScanAt = 0;
        let previousShopState = "";
        const shopState = () => JSON.stringify([
            gameStateManager.getKnownGold(),
            gameStateManager.getShopUnits().map(unit => unit?.displayName),
            gameStateManager.getBenchUnits().map(unit => unit && [unit.tftUnit.displayName, unit.starLevel]),
        ]);
        for (let pass = 0; pass < 16 && stillFighting(); pass++) {
            await this.queueInput(async () => {
                if (!stillFighting()) return;
                if (Date.now() >= nextScanAt) {
                    const picked = await this.pickUpLootOrbs({fast: true, maxOrbs: 2, budgetMs: 1800});
                    if (!stillFighting()) return;
                    emptyScans = picked ? 0 : emptyScans + 1;
                    nextScanAt = Date.now() + (emptyScans >= 2 ? 8000 : 3000);
                    const gold = await tftOperator.getCoinCount(gameStateManager.getKnownGold() ?? this.goldReference);
                    if (gold !== null && stillFighting()) gameStateManager.updateGold(gold);
                }
                if (stillFighting() && shopState() !== previousShopState) {
                    await this.prepareBenchDuringCombat(stillFighting);
                    previousShopState = shopState();
                }
            });
            if (!this.cloud) {
                if (stillFighting()) await this.antiAfk(true);
                return;
            }
            if (stillFighting()) await sleep(3000);
        }
        logger.info("[StrategyService] 战斗阶段准备结束");
    }

    /**
     * 战斗阶段仅购买当前商店的有效目标；不调整棋盘、不刷新或升级。
     * 备战席一般留待备战窗口整理；拾取受阻时另走经过复核的腾位流程。
     */
    private async prepareBenchDuringCombat(canContinue: () => boolean): Promise<void> {
        if (this.unitPositionsDirty) return;
        try {
            if (this.cloudPlan) {
                // 战斗仅买牌，不执行过期的卖牌/上场意图；已排好的买牌顺序和留金继续有效。
                await this.autoBuyFromShop(this.targetChampionNames, '战斗阶段购买', this.getCloudShopGoldFloor(), false, canContinue);
                return;
            }
            // 战斗不能立即上场，不补纯打工牌。
            if (this.targetChampionNames.size > 0 || this.currentLineup) {
                await this.autoBuyFromShop(this.targetChampionNames, "战斗阶段购买", 0, false, canContinue);
            }
        } catch (error) {
            logger.warn(
                `[StrategyService] 战斗阶段备战席整理失败: ` +
                `${error instanceof Error ? error.message : error}`
            );
        }
    }

    /** 只接受连续有效截图中消失的法球；满席时最多腾一格并重试同一个球。 */
    private async pickUpLootOrbs(options: {fast?: boolean; maxOrbs?: number; budgetMs?: number} = {}): Promise<boolean> {
        const fast = options.fast === true;
        const deadline = Date.now() + (options.budgetMs ?? (fast ? 4_000 : 6_000));
        const initialFighting = this.isFighting();
        const round = gameStageMonitor.stageText;
        const generation = this.gameGeneration;
        const snapshot = gameStateManager.getSnapshotSync();
        const sameGame = () => generation === this.gameGeneration && !this.isGameEnded && gameStateManager.getSnapshotSync() === snapshot;
        const samePhase = () => sameGame() && gameStageMonitor.stageText === round &&
            (initialFighting ? this.isFighting() : this.canActInPlanning());
        const hasTime = (ms: number) => deadline - Date.now() > ms && (initialFighting || this.planningTimeLeft() > ms + 1_400);
        const canContinue = () => samePhase() && hasTime(0);
        if (!canContinue()) return false;
        const found = await tftOperator.readLootOrbs();
        if (!found || !canContinue()) return false;
        const now = Date.now();
        // 一次漏检不能丢掉腾位记录，否则同一个卡住的法球可能反复卖棋。
        this.stuckLoot = this.stuckLoot.filter(item => now - item.lastSeenAt < 75_000);
        for (const item of this.stuckLoot) if (this.findNearbyLootOrb(found, item.orb)) item.lastSeenAt = now;
        const loot = found.filter(orb => !this.stuckLoot.some(item => item.retryAt > now &&
            this.findNearbyLootOrb([item.orb], orb))).sort((a, b) => a.x - b.x);
        if (!loot.length) return false;
        let occupied = snapshot ? await this.readBenchOccupancy() : null;
        if (!canContinue()) return false;
        let position = {...littleLegendDefaultPoint};
        let picked = 0;
        let needRescan = false;
        for (const orb of loot.slice(0, options.maxOrbs ?? (fast ? 3 : 4))) {
            if (!canContinue()) break;
            let tracked = this.stuckLoot.find(item => this.findNearbyLootOrb([item.orb], orb));
            if (!tracked) {
                tracked = {orb, retryAt: 0, lastSeenAt: now, freedSlot: false};
                this.stuckLoot.push(tracked);
            }
            // 优先点棋盘外的延长线：点球心/棋盘内容易被棋子或地形挡住。
            // 只有这个球之前已经失败过，才改回精确点球心。
            const point = tracked.retryAt ? this.clampToLootRegion(orb) : this.getLootOrbExtendedPoint(orb, position, 45);
            let outcome = await this.tryPickUpLootOrb(orb, point, Math.min(deadline, Date.now() + (fast ? 1_450 : 2_300)), canContinue);
            position = point;
            if (outcome === 'present' && canContinue()) {
                occupied = snapshot ? await this.readBenchOccupancy() : null;
                if (occupied?.size === 9) {
                    logger.info(`[StrategyService] ${orb.type} 法球仍在 (${orb.x}, ${orb.y})，备战席实际占满，可能阻塞拾取`);
                    if (!tracked.freedSlot && !this.unitPositionsDirty && (this.currentLineup || this.cloudPlan) &&
                        canContinue() && hasTime(2_600)) {
                        // 复核/卖牌先预留一次拾取时间，预算耗尽就等下个窗口。
                        const canSell = () => samePhase() && hasTime(1_300);
                        if (await this.sellSingleTrashUnit(this.getBenchProtections(), canSell)) {
                            tracked.freedSlot = true;
                            occupied = await this.readBenchOccupancy();
                            if (occupied && occupied.size < 9 && canContinue()) {
                                logger.info(`[StrategyService] 腾位已确认，重试同一 ${orb.type} 法球`);
                                position = this.getLootOrbExtendedPoint(orb, position, 45);
                                outcome = await this.tryPickUpLootOrb(orb, position, deadline, canContinue);
                            }
                        } else logger.info('[StrategyService] 法球暂缓：没有可安全确认并出售的备战棋');
                    }
                } else if (canContinue() && !fast && hasTime(1_200)) {
                    // 有空位时只需换一次点击落点，不能因为路径问题乱卖棋子。
                    position = this.clampToLootRegion(orb);
                    outcome = await this.tryPickUpLootOrb(orb, position, Math.min(deadline, Date.now() + 1_800), canContinue);
                }
            }
            if (outcome === 'picked') {
                picked++;
                this.stuckLoot = this.stuckLoot.filter(item => item !== tracked);
                logger.info(`[StrategyService] ${orb.type} 法球已确认拾取 (${orb.x}, ${orb.y})`);
                if (snapshot && sameGame()) {
                    const after = samePhase() ? await this.readBenchOccupancy() : null;
                    const expected = gameStateManager.getBenchOccupiedSlots();
                    // 同占位也可能发生直接合星，已有对子时不能只对比格数。
                    needRescan = !after || after.size !== expected.size || [...after].some(slot => !expected.has(slot)) ||
                        this.canMergeFromLoot();
                    occupied = after;
                }
            } else {
                if (samePhase()) {
                    tracked.retryAt = Date.now() + 9_000;
                    logger.info(`[StrategyService] ${orb.type} 法球${outcome === 'present' ? '仍在' : '结果未确认'} (${orb.x}, ${orb.y})，暂缓重试`);
                    tftOperator.captureDiagnostic(`loot-${outcome}-${orb.type}-${orb.x}-${orb.y}`);
                }
                // 不可用的截图和回合中断都不能证明没有拾取。
                needRescan = outcome === 'unknown' && snapshot !== null;
            }
            if (needRescan || this.unitPositionsDirty) break;
        }
        if (sameGame() && needRescan) {
            this.unitPositionsDirty = true;
            if (!samePhase()) logger.debug('[StrategyService] 拾取后回合已变化，等待下一次阵面扫描');
            else await this.refreshUnitPositionsAfterMutation('loot', samePhase);
        }
        if (canContinue()) await tftOperator.selfResetPosition();
        return picked > 0;
    }

    private canMergeFromLoot(): boolean {
        for (const name of gameStateManager.getOwnedChampionNames()) {
            if (gameStateManager.canUpgradeAfterBuy(name)) return true;
        }
        return false;
    }

    private async tryPickUpLootOrb(orb: LootOrb, point: {x: number; y: number}, deadline: number,
                                  canContinue: () => boolean): Promise<'picked' | 'present' | 'unknown'> {
        if (!canContinue() || Date.now() >= deadline) return 'unknown';
        logger.debug(`[StrategyService] 尝试拾取 ${orb.type} 法球: (${orb.x}, ${orb.y}) → (${point.x}, ${point.y})`);
        await mouseController.clickAt(point, MouseButtonType.RIGHT);
        let absent = 0;
        let present = false;
        while (canContinue() && Date.now() + 230 < deadline) {
            await sleep(240);
            if (!canContinue()) break;
            const scanned = await tftOperator.readLootOrbs();
            if (!canContinue()) return 'unknown';
            present = scanned !== null && !!this.findNearbyLootOrb(scanned, orb);
            absent = scanned !== null && !present ? absent + 1 : 0;
            if (absent >= 2) return 'picked';
        }
        return present ? 'present' : 'unknown';
    }

    /** 在新截图的法球列表里找同一个球（按位置容差匹配，不严格比较颜色） */
    private findNearbyLootOrb(orbs: LootOrb[], target: LootOrb): LootOrb | undefined {
        let nearest: LootOrb | undefined;
        let nearestDistance = Number.POSITIVE_INFINITY;
        for (const orb of orbs) {
            const distance = Math.hypot(orb.x - target.x, orb.y - target.y);
            if (distance <= LOOT_ORB_MATCH_RADIUS && distance < nearestDistance) {
                nearest = orb;
                nearestDistance = distance;
            }
        }
        return nearest;
    }

    /**
     * 从“小小英雄 -> 法球”方向延长到棋盘外的空地
     * @description 直接点球心或棋盘内的点容易被棋子/地形挡住；沿同一条延长线点到
     *              棋盘外，小小英雄会朝该点走过去，顺路捡起法球。
     *              落点再限制在 lootClickRegion 内（可由调试点位校准）。
     */
    private getLootOrbExtendedPoint(
        orb: LootOrb,
        playerPosition: {x: number; y: number},
        extend: number,
    ): {x: number; y: number} {
        const dx = orb.x - playerPosition.x;
        const dy = orb.y - playerPosition.y;
        const distance = Math.hypot(dx, dy);
        if (distance <= 1) {
            return this.clampToLootClickRegion({x: orb.x + extend, y: orb.y});
        }
        const dirX = dx / distance;
        const dirY = dy / distance;
        // 至少延长 extend；如果还落在棋盘内，一直延到最近的棋盘边界外 32px。
        const exitDistance = this.distanceToLootRegionEdge(orb, dirX, dirY);
        const targetDistance = Math.max(extend, exitDistance + 32);
        return this.clampToLootClickRegion({
            x: orb.x + dirX * targetDistance,
            y: orb.y + dirY * targetDistance,
        });
    }

    /** 沿方向离开棋盘区域的最近距离；用于把点击落点放到棋盘外 */
    private distanceToLootRegionEdge(orb: {x: number; y: number}, dirX: number, dirY: number): number {
        const candidates: number[] = [];
        if (dirX > 0.0001) candidates.push((lootRegion.rightBottom.x - orb.x) / dirX);
        else if (dirX < -0.0001) candidates.push((lootRegion.leftTop.x - orb.x) / dirX);
        if (dirY > 0.0001) candidates.push((lootRegion.rightBottom.y - orb.y) / dirY);
        else if (dirY < -0.0001) candidates.push((lootRegion.leftTop.y - orb.y) / dirY);
        const positive = candidates.filter(value => value > 0);
        return positive.length > 0 ? Math.min(...positive) : 0;
    }

    /** 把点击目标限制在 lootClickRegion 内；该区域由调试点位校准 */
    private clampToLootClickRegion(point: {x: number; y: number}): {x: number; y: number} {
        return {
            x: Math.round(Math.max(lootClickRegion.leftTop.x, Math.min(lootClickRegion.rightBottom.x, point.x))),
            y: Math.round(Math.max(lootClickRegion.leftTop.y, Math.min(lootClickRegion.rightBottom.y, point.y))),
        };
    }

    /** 把点击目标限制在掉落区域内，避免点到棋盘外 */
    private clampToLootRegion(point: {x: number; y: number}): {x: number; y: number} {
        return {
            x: Math.round(Math.max(lootRegion.leftTop.x, Math.min(lootRegion.rightBottom.x, point.x))),
            y: Math.round(Math.max(lootRegion.leftTop.y, Math.min(lootRegion.rightBottom.y, point.y))),
        };
    }

    // ============================================================
    // 🤖 发条鸟模式专用处理器 (Clockwork Trails Mode)
    // ============================================================

    /**
     * 发条鸟模式阶段处理器
     * @param stage 阶段号
     * @param round 回合号
     * @description 发条鸟模式的速通刷经验策略：
     *              - 1-1 回合：卖掉备战席第一个棋子，然后点击右下角开始战斗按钮
     *              - 1-5 回合（选秀兜底）：如果意外打到了选秀，随机选一个棋子后点击战斗按钮
     *              - 其他回合：直接点击右下角开始战斗按钮（连点5次，更健壮）
     *              - 战斗阶段：什么都不做，等待死亡
     *              - 死亡后自动退出，开始下一局
     */
    private async handleClockworkTrailsStage(stage: number, round: number): Promise<void> {
        logger.info(`[StrategyService] 发条鸟模式：阶段 ${stage}-${round}`);

        // 1-1 回合特殊处理：先卖掉备战席第一个棋子
        if (stage === 1 && round === 1) {
            //  要等待一定时间，棋子才会显示在棋盘上
            await sleep(100);
            //  然后我们先点一下屏幕，以免LOL窗口不是焦点。
            await mouseController.clickAt(hexSlot.SLOT_2, MouseButtonType.LEFT);
            await sleep(10);
            logger.info("[StrategyService] 发条鸟模式 1-1：卖掉备战席第一个棋子...");
            await tftOperator.sellUnit('SLOT_1');
            await sleep(100);   //  要等一段时间再下一步操作，避免棋子卖不掉
        }

        // 1-5 回合兜底处理：棋子没卖成功，意外打到了海克斯选择阶段
        // 操作：点击中间海克斯 → 等待动画 → 点击战斗按钮
        if (stage === 1 && round === 5) {
            logger.warn("[StrategyService] 发条鸟模式 1-5（兜底）：意外进入海克斯选择，开始处理...");

            // 1. 等待海克斯选项加载
            await sleep(1500);

            // 2. 点击中间的海克斯槽位（SLOT_2）
            logger.info("[StrategyService] 发条鸟模式 1-5：点击中间海克斯 SLOT_2");
            await mouseController.clickAt(hexSlot.SLOT_2, MouseButtonType.LEFT);
            await sleep(200);
            // 点两次，怕点不上
            await mouseController.clickAt(hexSlot.SLOT_2, MouseButtonType.LEFT);

            // 3. 等待海克斯选择动画完成
            await sleep(500);

        }

        // 点击右下角的"开始战斗"按钮（连点 5 次，更健壮）
        for (let i = 1; i <= 5; i++) {
            await mouseController.clickAt(clockworkTrailsFightButtonPoint, MouseButtonType.LEFT);
            await sleep(100);
        }
    }

    // ============================================================
    // 🎮 普通模式阶段处理器 (Normal/Ranked Mode)
    // ============================================================

    /**
     * 处理游戏前期阶段（第一阶段 1-1 ~ 1-4）
     * @description 整个第一阶段的处理逻辑：
     *              - 1-1、1-2：商店未开放，只执行防挂机
     *              - 1-3、1-4：商店已开放，执行前期特殊运营策略
     */
    private async handleEarlyPVE(): Promise<void> {
        // 前两个回合：商店未开放，只需防挂机
        if (this.currentRound <= 2) {
            logger.info(`[StrategyService] 前期阶段 1-${this.currentRound}：商店未开放，执行防挂机...`);
            return await this.antiAfk();
        }

        // 1-3、1-4 回合：商店已开放，执行前期特殊策略
        logger.info(`[StrategyService] 前期阶段 1-${this.currentRound}：商店已开放，执行前期运营...`);
        await this.executeEarlyPVEStrategy();
    }

    /**
     * 前期 PVE 阶段专用策略 (1-3、1-4 回合)
     * @description 这个阶段的特殊性：
     *              - 阵容尚未锁定（要等到 2-1 第一个 PVP 阶段才匹配）
     *              - 金币有限（通常只有 4-6 金币）
     *              - 目标：尽可能买到候选阵容中的棋子，为后续匹配做准备
     *
     * 购买优先级：
     * 1. 优先购买备战席/场上已有的棋子（方便升星）
     * 2. 优先购买所有候选阵容 level4 中出现的棋子
     * 3. 低费棋子（1-2 费）可以考虑购买（增加后续匹配可能性）
     */
    private async executeEarlyPVEStrategy(): Promise<void> {
        // 小小英雄归位
        await tftOperator.selfResetPosition();

        // 1. 获取所有候选阵容的 level4 目标棋子（合并去重）
        const candidateTargets = this.getCandidateTargetChampions();
        const ownedChampions = gameStateManager.getOwnedChampionNames();

        logger.info(
            `[StrategyService] 前期策略 - 金币: ${gameStateManager.getKnownGold() ?? '未知'}，` +
            `备战席空位: ${gameStateManager.getEmptyBenchSlotCount()}，` +
            `已有棋子: ${Array.from(ownedChampions).join(', ') || '无'}，` +
            `候选目标: ${Array.from(candidateTargets).join(', ') || '无'}`
        );

        // 2. 执行自动购买
        await this.autoBuyFromShop(candidateTargets, "前期决策购买");

        // 3. 购买完成后，优化棋盘阵容（上棋子、替换）
        await this.optimizeBoard(candidateTargets);
    }

    /**
     * 检查是否已拥有指定棋子的 3 星版本
     */
    private hasThreeStarCopy(championName: string): boolean {
        // 检查棋盘
        for (const unit of gameStateManager.getBoardUnits()) {
            if (unit && unit.tftUnit.displayName === championName && unit.starLevel >= 3) {
                return true;
            }
        }
        // 检查备战席
        for (const unit of gameStateManager.getBenchUnits()) {
            if (unit && unit.tftUnit.displayName === championName && unit.starLevel >= 3) {
                return true;
            }
        }
        return false;
    }

    /** 腾位、清理和凑利息共享同一套评估。 */
    private getBenchSaleCandidates(protectedNames: ReadonlySet<string>): {index: number; unit: BenchUnit}[] {
        return gameStateManager.getBenchUnitsWithIndex()
            .filter(({unit}) => !this.benchKeepReason(unit, protectedNames))
            .sort((a, b) => a.unit.starLevel - b.unit.starLevel || a.unit.tftUnit.price - b.unit.tftUnit.price);
    }

    private async sellSingleTrashUnit(protectedNames: ReadonlySet<string>, canContinue: () => boolean): Promise<boolean> {
        if (!canContinue() || this.unitPositionsDirty) return false;
        // 最多复核两格，避免在过期候选上耗完搜买或拾取窗口。
        for (const {index, unit} of this.getBenchSaleCandidates(protectedNames).slice(0, 2)) {
            if (!canContinue() || this.unitPositionsDirty) return false;
            if (!await this.sellVerifiedBenchUnit(index, unit, canContinue)) continue;
            logger.info(`[StrategyService] 腾位置卖出: ${unit.tftUnit.displayName}@${unit.location}（非上场、羁绊或升星候选）`);
            return true;
        }
        return false;
    }

    private getRelevantLineupStages(): StageConfig[] {
        if (!this.currentLineup) return [];
        const level = gameStateManager.getLevel();
        return [this.getStageConfigForLevel(level), this.currentLineup.finalComp,
            ...Object.entries(this.currentLineup.stages).flatMap(([key, stage]) =>
                stage && Number(key.slice(5)) > level ? [stage] : [])
        ].filter((stage): stage is StageConfig => !!stage);
    }

    private starTarget(name: ChampionKey): number {
        return this.getRelevantLineupStages().some(stage =>
            stage.champions.some(champion => champion.name === name && champion.starTarget === 3)) ? 3 : 2;
    }

    /** 保留有用途的备战席棋子，而不是因“曾经买过/费用高”永久持有。 */
    private benchKeepReason(unit: BenchUnit, protectedNames: ReadonlySet<string>): string | null {
        const name = unit.tftUnit.displayName as ChampionKey;
        if (!isNormalCloudChampion(name) || unit.equips.length > 0 || unit.starLevel < 1 || unit.starLevel >= 3) return '特殊、带装、星级未知或高星保护';
        if (this.pendingPurchase?.champion === name) return '当前暂存购买';
        const onBoard = gameStateManager.getBoardUnitsWithLocation().filter(other => other.tftUnit.displayName === name);
        const target = this.starTarget(name);
        if (onBoard.some(other => other.starLevel >= Math.max(unit.starLevel, target))) return null;
        if (protectedNames.has(name)) return '当前阵容、核心追星或云端意图';
        if (onBoard.some(other => other.starLevel >= 1 && other.starLevel < target)) return '场上棋子的升星材料或替补';
        if (this.canStrengthenBoard(unit.tftUnit, unit.starLevel, this.targetChampionNames)) return '可补人口或提升场上组合';
        return null;
    }

    /** 判定非阵容牌是否真的有过渡用途；按当前棋盘而非备战席虚拟羁绊算。 */
    private canStrengthenBoard(unit: TFTUnit, stars: number, targets: Set<ChampionKey>): boolean {
        const name = unit.displayName as ChampionKey;
        const board = gameStateManager.getBoardUnitsWithLocation();
        const onBoard = board.find(other => other.tftUnit.displayName === name);
        if (onBoard) return stars > onBoard.starLevel && onBoard.equips.length === 0;
        if (gameStateManager.getAvailableBoardSlots() > 0) return true;
        return this.findBoardSwap({name, price: unit.price, starLevel: stars, source: 'bench'}, targets) !== null;
    }

    /** 每次只做可证实提升的一对一替换，保护装备、三星和特殊单位。 */
    private findBoardSwap(candidate: BoardCandidate, targets: Set<ChampionKey>): BoardUnit | null {
        const board = gameStateManager.getBoardUnitsWithLocation().filter(u => isNormalCloudChampion(u.tftUnit.displayName));
        const context = this.getBoardScoringContext(this.currentLineup ? new Set(this.getTargetChampions().map(unit => unit.name)) : targets);
        const values: BoardCandidate[] = board.map(unit => ({name: unit.tftUnit.displayName as ChampionKey,
            price: unit.tftUnit.price, starLevel: unit.starLevel, source: 'board', boardLocation: unit.location}));
        const existing = values.findIndex(other => other.name === candidate.name);
        const priorities = this.cloudPlan?.fieldPriority ?? [];
        const incomingRank = priorities.indexOf(candidate.name);
        const base = this.scoreBoardSet(values, context);
        let best: BoardUnit | null = null;
        let bestGain = 0;
        for (const [index, unit] of board.entries()) {
            if (unit.starLevel < 1 || unit.starLevel >= 3 || unit.equips.length > 0 || (existing >= 0 && index !== existing)) continue;
            const old = values[index];
            if (old.name === candidate.name && candidate.starLevel <= old.starLevel) continue;
            const outgoingRank = priorities.indexOf(old.name);
            let gain = this.scoreBoardSet(values.map((other, i) => i === index ? candidate : other), context) - base;
            const explicitlyPreferred = incomingRank >= 0 && (outgoingRank < 0 || incomingRank < outgoingRank);
            // 已点名的场上棋可以被明显更强的替补替换，不能被同强度打工仔来回换下。
            if (!explicitlyPreferred && outgoingRank >= 0 && old.name !== candidate.name) gain -= 270;
            if (explicitlyPreferred && gain >= -150) gain = Math.max(25, gain);
            if (gain > bestGain) {
                best = unit;
                bestGain = gain;
            }
        }
        return best;
    }

    private async sellVerifiedBenchUnit(index: number, unit: BenchUnit, canContinue: () => boolean): Promise<boolean> {
        const snapshot = gameStateManager.getSnapshotSync();
        const canFinish = () => canContinue() && gameStateManager.getSnapshotSync() === snapshot &&
            (!this.canActInPlanning() || this.planningTimeLeft() >= 1_800);
        if (this.unitPositionsDirty || !canFinish() || (this.canActInPlanning() && this.planningTimeLeft() < 3_500) ||
            gameStateManager.getBenchUnits()[index] !== unit) return false;
        if (!await tftOperator.confirmUnequippedBenchUnit(unit.location, unit.tftUnit.displayName, canFinish, unit.starLevel)) {
            tftOperator.captureDiagnostic(`sale-identity-${unit.location}`);
            return false;
        }
        if (!canFinish()) return false;
        this.unitPositionsDirty = true;
        const sold = await tftOperator.sellUnit(unit.location, canFinish, {verifiedBenchSale: true});
        if (!snapshot || gameStateManager.getSnapshotSync() !== snapshot) return false;
        if (!sold || !canContinue()) {
            gameStateManager.updateGold(null);
            gameStateManager.markSlotsStale([unit.location], "sale-unconfirmed");
            tftOperator.captureDiagnostic(`sale-unconfirmed-${unit.location}`);
            logger.warn(`[StrategyService] 卖出未确认，暂停使用旧阵面: ${unit.tftUnit.displayName}@${unit.location}`);
            return false;
        }
        gameStateManager.setBenchSlotEmpty(index);
        this.unitPositionsDirty = false;
        // 二星售价不一定等于基础费用，重读 HUD，不乐观加钱。
        if (unit.starLevel === 1) gameStateManager.creditGold(unit.tftUnit.price);
        else {
            const gold = await tftOperator.getCoinCount(gameStateManager.getKnownGold());
            if (canContinue()) gameStateManager.updateGold(gold);
        }
        return true;
    }

    private async cleanBench(reserve: number, canContinue = this.canActInPlanning, maxSales = 2, proactive = false): Promise<void> {
        if ((!this.currentLineup && !this.cloudPlan) || this.unitPositionsDirty) return;
        const protection = this.getBenchProtections();
        for (let i = 0; i < maxSales && canContinue(); i++) {
            if (gameStateManager.getEmptyBenchSlotCount() >= reserve && (i > 0 || !proactive)) break;
            if (!await this.sellSingleTrashUnit(protection, canContinue)) break;
        }
        if (canContinue() && gameStateManager.getEmptyBenchSlotCount() < reserve) {
            logger.debug(`[StrategyService] 备战席保留原因: ${gameStateManager.getBenchUnitsWithIndex().map(({unit}) =>
                `${unit.tftUnit.displayName}@${unit.location}=${this.benchKeepReason(unit, protection) ?? '待腾位/未通过复核'}`).join('、')}`);
        }
    }

    private getBenchProtections(): Set<string> {
        return new Set([
            ...this.getTargetChampions().map(unit => unit.name),
            ...this.getRelevantLineupStages().flatMap(stage => stage.champions.filter(unit => unit.isCore || unit.starTarget === 3)
                .map(unit => unit.name)),
            ...(this.cloudPlan?.buyPriority ?? []), ...(this.cloudPlan?.fieldPriority ?? []),
            ...(this.cloudPlan?.equipFor.map(pair => pair.champion) ?? []),
        ]);
    }

    private canSellBenchWithCloudGuard(unit: BenchUnit, protectedNames = this.getBenchProtections()): boolean {
        const toUnit = (entry: BenchUnit | BoardUnit) => this.toCloudUnit(entry.tftUnit, entry.starLevel, entry.equips);
        const owned = [...gameStateManager.getBoardUnits(), ...gameStateManager.getBenchUnits()]
            .flatMap(entry => entry ? [toUnit(entry)] : []);
        return canSellCloudBenchUnit(toUnit(unit), owned, protectedNames);
    }

    /** 按观察时的槽位 + 名称逐个确认，不按名字搜索或重试卖刚买到的棋子。 */
    private async executeCloudSellPriority(): Promise<void> {
        const protectedNames = this.getBenchProtections();
        for (const {champion, benchSlot} of this.cloudPlan?.sellPriority ?? []) {
            if (!this.canActInPlanning() || this.unitPositionsDirty || this.planningTimeLeft() < CLOUD_SALE_START_MS) return;
            const index = benchSlot - 1;
            const unit = gameStateManager.getBenchUnits()[index];
            if (!unit || unit.location !== `SLOT_${benchSlot}` || unit.tftUnit.displayName !== champion ||
                !this.canSellBenchWithCloudGuard(unit, protectedNames)) {
                logger.debug(`[AI接管] 跳过过期或受保护的卖牌意图: ${champion}@${benchSlot}`);
                continue;
            }
            // 身份来自历史推断时，不按旧槽位卖牌；等重扫确认后再执行。
            if (gameStateManager.getSlotMeta(unit.location) && !gameStateManager.isSlotVerified(unit.location)) {
                logger.debug(`[AI接管] 跳过未验证的卖牌意图: ${champion}@${benchSlot}`);
                continue;
            }
            if (!await this.sellVerifiedBenchUnit(index, unit, this.canActInPlanning)) continue;
            logger.info(`[AI接管] 按云端卖牌意图卖出: ${champion}@${benchSlot}`);
        }
    }

    /**
     * 批量分析商店购买决策
     * @param shopUnits 商店棋子列表
     * @param ownedChampions 已拥有的棋子名称集合
     * @param targetChampions 目标阵容棋子集合
     * @returns 建议购买的商店槽位索引数组（已按优先级排序）
     *
     * @description 有云端计划时先按排序购买点名棋子，再考虑能合星和当前人口的棋子。
     *              未点名的远期阵容不会因出现在自然商店里就买满备战席。
     */
    private analyzePurchaseDecision(
        shopUnits: (TFTUnit | null)[],
        ownedChampions: Set<ChampionKey>,
        targetChampions: Set<ChampionKey>,
        allowWorkers: boolean = true,
    ): ShopSlotIndex[] {
        const cloudPriority = new Map((this.cloudPlan?.buyPriority ?? []).map((name, rank) => [name, rank]));
        const activeNames = this.currentLineup ? new Set(this.getTargetChampions().map(unit => unit.name)) : targetChampions;
        const fielded = new Set(gameStateManager.getBoardUnitsWithLocation().map(unit => unit.tftUnit.displayName));
        const abandoned = new Set(this.cloudPlan?.sellPriority?.map(target => target.champion));
        const buys: {slot: ShopSlotIndex; priority: number}[] = [];
        for (const [i, unit] of shopUnits.entries()) {
            if (!unit) continue;
            const name = unit.displayName as ChampionKey;
            if (!isNormalCloudChampion(name) || abandoned.has(name) || this.hasReachedStarTarget(name)) continue;
            const rank = cloudPriority.get(name);
            const onBoard = fielded.has(name);
            const active = activeNames.has(name);
            const merge = gameStateManager.canUpgradeAfterBuy(name);
            const improves = (allowWorkers || !!(merge && this.cloudPlan?.highCostRoll && unit.price >= 4)) &&
                this.canStrengthenBoard(unit, merge ? 2 : 1, targetChampions);
            const priority = rank !== undefined ? rank
                : merge && (onBoard || active || improves) ? 10
                : active || onBoard ? 20
                : improves && (!ownedChampions.has(name) || merge) ? 40 - unit.price : null;
            if (priority !== null) buys.push({slot: i as ShopSlotIndex, priority});
        }
        buys.sort((a, b) => a.priority - b.priority || a.slot - b.slot);
        logger.debug(`[StrategyService] 购买候选: ${buys.map(({slot}) => `${shopUnits[slot]?.displayName}@${slot + 1}`).join('、') || '无'}`);
        return buys.map(({slot}) => slot);
    }

    private hasReachedStarTarget(name: ChampionKey): boolean {
        const target = this.starTarget(name);
        return [...gameStateManager.getBoardUnits(), ...gameStateManager.getBenchUnits()]
            .some(unit => unit?.tftUnit.displayName === name && unit.starLevel >= target);
    }

    /**
     * 优化棋盘阵容（通用方法，适用于所有阶段）
     * @param targetChampions 目标棋子集合（用于评估棋子价值）
     * @description
     * - 把“棋盘 + 备战席”当成一个池子，选择整体羁绊最强的组合，而不是逐个棋子独立打分
     * - 有空位：补上组合里最强的备战席棋子
     * - 满员：用组合里更强的备战席棋子替换场上被排除的棋子
     */
    private async optimizeBoard(targetChampions: Set<ChampionKey>, allowReplacement = true): Promise<void> {
        if (!this.canActInPlanning() || this.unitPositionsDirty || this.planningTimeLeft() < 1_800) return;
        logger.info(`[StrategyService] 棋盘人口: ${gameStateManager.getBoardUnitCount()}/${gameStateManager.getBoardCapacity()}，` +
            `可上场 ${gameStateManager.getAvailableBoardSlots()}，备战席 ${gameStateManager.getBenchOccupiedSlots().size}/9`);
        const context = this.getBoardScoringContext(this.currentLineup ? new Set(this.getTargetChampions().map(unit => unit.name)) : targetChampions);
        const canMove = () => this.canActInPlanning() && this.planningTimeLeft() >= 600;
        for (let changes = 0; changes < 4 && canMove() && this.planningTimeLeft() >= 1_800; changes++) {
            const board = gameStateManager.getBoardUnitsWithLocation();
            const onBoard = new Set(board.map(unit => unit.tftUnit.displayName));
            const bench = gameStateManager.getBenchUnitsWithIndex().map(({unit}) => unit)
                .filter(unit => isNormalCloudChampion(unit.tftUnit.displayName) && unit.starLevel > 0);
            const occupied = gameStateManager.getBoardUnitCount();
            const reserved = occupied - board.filter(unit => isNormalCloudChampion(unit.tftUnit.displayName)).length;
            const desired = this.selectBestComposition(context, Math.max(gameStateManager.getBoardCapacity(), occupied) - reserved);
            const getUnit = (candidate: BoardCandidate) => bench.find(unit => unit.location === candidate.benchLocation);
            if (gameStateManager.getAvailableBoardSlots() > 0) {
                const fill = desired.find(candidate => candidate.source === 'bench' && !onBoard.has(candidate.name));
                // 满员时优先组合；有空人口时不必等整套阵容，连同名替补也可临时补上。
                const unit = (fill && getUnit(fill)) ?? bench.sort((a, b) =>
                    Number(onBoard.has(a.tftUnit.displayName)) - Number(onBoard.has(b.tftUnit.displayName)) ||
                    b.starLevel - a.starLevel || b.tftUnit.price - a.tftUnit.price)[0];
                if (!unit) {
                    logger.debug('[StrategyService] 空人口暂未补齐: 备战席没有可识别的常规棋子');
                    return;
                }
                const location = this.findBestPositionForUnit(unit);
                if (!location) return;
                if (!this.isUnitSlotTrusted(unit.location)) {
                    logger.debug(`[StrategyService] 补人口跳过未验证棋子: ${unit.tftUnit.displayName}@${unit.location}`);
                    await this.refreshUnitPositionsAfterMutation('field-stale', this.canActInPlanning, gameStateManager.getBenchOccupiedSlots());
                    return;
                }
                this.unitPositionsDirty = true;
                if (!await tftOperator.moveBenchToBoard(unit.location, location, canMove)) {
                    logger.warn(`[StrategyService] 上场未确认: ${unit.tftUnit.displayName}@${unit.location} → ${location}`);
                    await this.refreshUnitPositionsAfterMutation('field', this.canActInPlanning, gameStateManager.getBenchOccupiedSlots());
                    return;
                }
                if (!this.canActInPlanning()) return;
                gameStateManager.moveBenchToBoard(unit.location, location);
                this.unitPositionsDirty = false;
                logger.info(`[StrategyService] 补人口上场: ${unit.tftUnit.displayName}${unit.starLevel}★ → ${location}`);
                continue;
            }
            if (!allowReplacement || this.planningTimeLeft() < 3_600) return;
            const preferred = desired.flatMap(candidate => candidate.source === 'bench' ? [getUnit(candidate)] : []).filter(Boolean);
            const candidates = [...new Set([...preferred, ...bench])];
            let swapped = false;
            for (const unit of candidates) {
                if (!unit) continue;
                const old = this.findBoardSwap({name: unit.tftUnit.displayName as ChampionKey, price: unit.tftUnit.price,
                    starLevel: unit.starLevel, source: 'bench', benchLocation: unit.location}, targetChampions);
                if (!old) continue;
                if (!this.isUnitSlotTrusted(unit.location) || !this.isUnitSlotTrusted(old.location)) {
                    logger.debug(`[StrategyService] 换人跳过未验证棋子: ${unit.tftUnit.displayName}@${unit.location} ↔ ${old.tftUnit.displayName}@${old.location}`);
                    await this.refreshUnitPositionsAfterMutation('swap-stale', this.canActInPlanning, gameStateManager.getBenchOccupiedSlots());
                    return;
                }
                const empty = gameStateManager.getFirstEmptyBenchSlotIndex();
                this.unitPositionsDirty = true;
                if (empty < 0) {
                    const swap = await tftOperator.swapBenchWithBoard(unit, old, canMove);
                    if (!swap || !this.canActInPlanning()) {
                        logger.warn(`[StrategyService] 满席换人未确认: ${unit.tftUnit.displayName} ↔ ${old.tftUnit.displayName}`);
                        await this.refreshUnitPositionsAfterMutation('swap', this.canActInPlanning, gameStateManager.getBenchOccupiedSlots());
                        return;
                    }
                    gameStateManager.setBenchSlotUnit(gameStateManager.getBenchLocationIndex(unit.location), swap.bench);
                    gameStateManager.setBoardSlotUnit(gameStateManager.getBoardLocationIndex(old.location), swap.board);
                } else {
                    if (!await tftOperator.moveBoardToBench(old.location, empty, canMove)) {
                        await this.refreshUnitPositionsAfterMutation('unfield', this.canActInPlanning, gameStateManager.getBenchOccupiedSlots());
                        return;
                    }
                    if (!this.canActInPlanning()) return;
                    gameStateManager.moveBoardToBench(old.location, empty);
                    if (!await tftOperator.moveBenchToBoard(unit.location, old.location, canMove)) {
                        // 下场已确认、上场未确认，重扫后只补位置，不用旧坐标再试。
                        await this.refreshUnitPositionsAfterMutation('replace', this.canActInPlanning, gameStateManager.getBenchOccupiedSlots());
                        return;
                    }
                    if (!this.canActInPlanning()) return;
                    gameStateManager.moveBenchToBoard(unit.location, old.location);
                }
                this.unitPositionsDirty = false;
                logger.info(`[StrategyService] 换人确认: ${unit.tftUnit.displayName}${unit.starLevel}★ 上场 → ${old.location}，${old.tftUnit.displayName} 回备战席`);
                swapped = true;
                break;
            }
            if (!swapped) {
                if (bench.length) logger.debug('[StrategyService] 备战待命: 当前满人口，没有可安全提升的换人组合');
                return;
            }
        }
    }

    /**
     * 选择当前人口下整体最强的棋子组合
     * @description 贪心构造：每次加入“让整套组合分数提升最多”的棋子。
     *              羁绊档位是阶梯式加分，所以会优先把同一羁绊凑到下一个档位，
     *              而不是把两套半成品羁绊各上几个人。
     */
    private selectBestComposition(context: BoardScoringContext, capacity: number): BoardCandidate[] {
        if (capacity <= 0) return [];

        const remaining = this.buildBoardCandidatePool();
        if (remaining.length === 0) return [];

        const selected: BoardCandidate[] = [];
        const select = (index: number) => {
            if (index >= 0 && selected.length < capacity) selected.push(...remaining.splice(index, 1));
        };
        for (let index = remaining.findIndex(unit => unit.locked); index >= 0 && selected.length < capacity;
             index = remaining.findIndex(unit => unit.locked)) select(index);
        for (const name of this.cloudPlan?.fieldPriority ?? []) select(remaining.findIndex(unit => unit.name === name));
        while (selected.length < capacity && remaining.length > 0) {
            const currentScore = this.scoreBoardSet(selected, context);
            let bestIndex = 0;
            let bestGain = -Infinity;

            for (let i = 0; i < remaining.length; i++) {
                const candidate = remaining[i];
                let gain = this.scoreBoardSet([...selected, candidate], context) - currentScore;

                // 稳定性：同分时优先保留已经在场上的棋子，避免来回换人
                if (candidate.source === 'board') gain += 0.5;
                gain += candidate.price * 0.01 + candidate.starLevel * 0.001;

                if (gain > bestGain) {
                    bestGain = gain;
                    bestIndex = i;
                }
            }

            selected.push(remaining[bestIndex]);
            remaining.splice(bestIndex, 1);
        }

        return selected;
    }

    /**
     * 构建棋盘 + 备战席的候选池
     * @description 同名棋子只保留一个：优先星级高的；星级相同优先棋盘上的（站位已确定，减少拖动）。
     */
    private buildBoardCandidatePool(): BoardCandidate[] {
        const byName = new Map<ChampionKey, BoardCandidate>();

        for (const unit of gameStateManager.getBoardUnitsWithLocation()) {
            const name = unit.tftUnit.displayName as ChampionKey;
            if (!isNormalCloudChampion(name)) continue;
            const locked = !!this.cloudPlan && (unit.equips.length > 0 || unit.starLevel >= 3 || unit.starLevel <= 0);
            const previous = byName.get(name);
            if (previous?.locked || (!locked && previous && previous.starLevel >= unit.starLevel)) continue;
            byName.set(name, {
                name,
                price: unit.tftUnit.price,
                starLevel: Math.max(1, unit.starLevel),
                source: 'board',
                boardLocation: unit.location,
                locked,
            });
        }

        for (const unit of gameStateManager.getBenchUnits()) {
            if (!unit) continue;
            const name = unit.tftUnit.displayName as ChampionKey;
            if (!isNormalCloudChampion(name)) continue;

            const existing = byName.get(name);
            if (!existing || (!existing.locked && unit.starLevel > existing.starLevel)) {
                byName.set(name, {
                    name,
                    price: unit.tftUnit.price,
                    starLevel: Math.max(1, unit.starLevel),
                    source: 'bench',
                    benchLocation: unit.location,
                });
            }
        }

        return Array.from(byName.values());
    }

    /** 计算一整套棋子的组合分：单位价值 + 实际激活的羁绊档位 */
    private scoreBoardSet(units: BoardCandidate[], context: BoardScoringContext): number {
        let score = 0;
        const traitCounts = new Map<string, number>();
        const counted = new Set<ChampionKey>();

        for (const unit of units) {
            const value = this.getUnitBaseScore(unit.name, unit.price, unit.starLevel, context);
            // 临时同名补位不能激活第二份羁绊，也不应再次获得阵容核心加分。
            if (counted.has(unit.name)) {
                score += unit.price * 100 + Math.max(0, unit.starLevel - 1) * 160;
                continue;
            }
            counted.add(unit.name);
            score += value;
            for (const trait of this.getChampionTraits(unit.name)) {
                traitCounts.set(trait, (traitCounts.get(trait) || 0) + 1);
            }
        }

        const traitDataMap = this.getTraitDataForMode();
        for (const [trait, count] of traitCounts) {
            const levels = traitDataMap[trait]?.levels ?? [];
            let tierIndex = -1;
            for (let i = 0; i < levels.length; i++) {
                if (count >= levels[i]) tierIndex = i;
            }

            if (tierIndex >= 0) {
                score += 260 + tierIndex * 180;
            } else if (count >= 1) {
                score += Math.min(90, count * 20);
            }
        }

        return score;
    }

    /** 构建阵容评分上下文（核心棋子和当前等级棋子集合只算一次） */
    private getBoardScoringContext(targetChampions: Set<ChampionKey>): BoardScoringContext {
        return {
            targetChampions,
            coreChampionNames: new Set<ChampionKey>(
                this.getCoreChampions().map(champion => champion.name as ChampionKey)
            ),
            currentLevelChampionNames: new Set<ChampionKey>(
                (this.getStageConfigForLevel(gameStateManager.getLevel())?.champions ?? [])
                    .map(champion => champion.name as ChampionKey)
            ),
        };
    }

    /** 单个棋子的基础价值（不含羁绊，羁绊由 scoreBoardSet 统一计算） */
    private getUnitBaseScore(
        championName: ChampionKey,
        price: number,
        starLevel: number,
        context: BoardScoringContext,
    ): number {
        let score = 0;

        if (context.targetChampions.has(championName) && context.coreChampionNames.has(championName)) {
            score += 6000;
        } else if (context.targetChampions.has(championName) && context.currentLevelChampionNames.has(championName)) {
            score += 900;
        } else if (context.targetChampions.has(championName)) {
            score += 450;
        }

        if (this.cloudPlan?.highCostRoll && !context.targetChampions.has(championName) && price >= 4) {
            score += starLevel > 1 ? 400 : 0;
        }

        score += price * 100;
        score += Math.max(0, starLevel - 1) * 160;
        return score;
    }

    /**
     * 自动根据算法将备战席棋子上场到空位
     * @deprecated 已由 applyBestBoardComposition 的羁绊组合算法取代，保留仅作回退参考
     */
    private async autoPlaceUnitsToEmptySlots(targetChampions: Set<ChampionKey>, availableSlots: number): Promise<void> {
        // 获取备战席上的棋子
        const benchUnits = gameStateManager.getBenchUnits().filter((u): u is BenchUnit => u !== null);

        // 筛选并排序需要上场的棋子（严格不允许与场上同名）
        const unitsToPlace = benchUnits.length > 0
            ? this.selectUnitsToPlace(benchUnits, targetChampions, availableSlots)
            : [];

        if (unitsToPlace.length > 0) {
            logger.info(
                `[StrategyService] 开始摆放棋子，当前等级: ${gameStateManager.getLevel()}，` +
                `可上场数量: ${availableSlots}，待上场: ${unitsToPlace.length}`
            );

            let placedCount = 0;
            let placementFailed = false;

            // 依次摆放棋子
            for (const unit of unitsToPlace) {
                const championName = unit.tftUnit.displayName;
                const targetLocation = this.findBestPositionForUnit(unit);

                if (!targetLocation) {
                    logger.warn(`[StrategyService] 找不到合适的位置放置 ${championName}`);
                    continue;
                }

                logger.info(
                    `[StrategyService] 摆放棋子: ${championName} ` +
                    `(射程: ${getChampionRange(championName as any) ?? '未知'}) -> ${targetLocation}`
                );

                const placed = await tftOperator.moveBenchToBoard(unit.location, targetLocation, this.canActInPlanning);
                if (!placed) {
                    // 拖拽没有生效时不要乐观更新状态，否则后面的人口/空位都会算错
                    logger.warn(`[StrategyService] 上场未生效，停止本回合继续摆放: ${championName}`);
                    placementFailed = true;
                    break;
                }
                // 只有校验通过才同步 GameStateManager 状态
                gameStateManager.moveBenchToBoard(unit.location, targetLocation);
                placedCount++;
                await sleep(200);
            }

            logger.info(`[StrategyService] 棋子摆放完成，成功上场 ${placedCount}/${unitsToPlace.length} 个棋子`);

            // 上场失败通常说明人口已满或界面状态异常，不再继续购买补充
            if (placementFailed) return;
        }

        // ====== 备战席不够凑满空位时，尝试从商店购买能凑羁绊的棋子补充 ======
        const remainingSlots = gameStateManager.getAvailableBoardSlots();
        if (remainingSlots > 0 && gameStateManager.getEmptyBenchSlotCount() > 0) {
            await this.tryBuySynergyUnitsFromShop(targetChampions, remainingSlots);
        }
    }

    /**
     * 替换场上最弱的棋子
     * @param targetChampions 目标棋子集合
     * @description 用备战席价值更高的棋子替换场上价值最低的棋子
     *
     *              替换策略（保护目标阵容棋子，但优先回收装备）：
     *              1. 如果被换下的棋子身上有装备 → 卖掉（让装备回到装备栏）
     *              2. 备战席有空位且棋子无装备 → 把场上棋子移回备战席 → 新棋子上场
     *              3. 备战席没空位 → 卖掉场上棋子 → 新棋子上场
     */
    private async autoReplaceWeakestUnit(targetChampions: Set<ChampionKey>): Promise<void> {
        // 最多替换的轮次上限（防御性限制，避免死循环）
        const MAX_REPLACE_ROUNDS = 5;

        for (let round = 0; round < MAX_REPLACE_ROUNDS; round++) {
            // 每轮重新获取备战席数据（因为上一轮替换可能改变了备战席状态）
            const benchUnits = gameStateManager.getBenchUnits().filter((u): u is BenchUnit => u !== null);
            if (benchUnits.length === 0) return;

            // 找棋盘最差的棋子
            const worstBoard = this.findWorstBoardUnit(targetChampions);
            if (!worstBoard) return;

            // 严格去重：场上已有的同名棋子绝对不能被选上场
            // 由于要换下 worstBoard，它的名字可以从禁止名单里移除
            const avoidChampionNames = new Set<ChampionKey>(
                gameStateManager.getBoardUnitsWithLocation().map(u => u.tftUnit.displayName as ChampionKey)
            );
            avoidChampionNames.delete(worstBoard.unit.tftUnit.displayName as ChampionKey);

            // 找备战席最好的棋子（严格禁止同名，找不到就不替换）
            const bestBench = this.findBestBenchUnit(benchUnits, targetChampions, avoidChampionNames);
            if (!bestBench) return;

            // 备战席棋子价值不高于场上最差棋子，没有替换意义了，退出循环
            if (bestBench.score <= worstBoard.score) return;
 
            const worstName = worstBoard.unit.tftUnit.displayName;
            const bestName = bestBench.unit.tftUnit.displayName;

            // 检查被换下的棋子是否带有装备
            const hasEquips = worstBoard.unit.equips && worstBoard.unit.equips.length > 0;

            // 检查备战席是否有空位
            const emptyBenchSlot = gameStateManager.getFirstEmptyBenchSlotIndex();
            const hasEmptyBenchSlot = emptyBenchSlot !== -1;

            // 决策：如果棋子带装备，必须卖掉让装备回到装备栏
            // 否则装备会卡在备战席棋子身上，不利于后续对战
            if (hasEquips) {
                // 棋子带装备，卖掉回收装备
                const equipNames = worstBoard.unit.equips!.map(e => e.name).join(', ');
                logger.info(
                    `[StrategyService] 替换(卖出回收装备)[第${round + 1}轮]: ${worstName}(${worstBoard.score}分) ` +
                    `[装备: ${equipNames}] -> ${bestName}(${bestBench.score}分) 上场`
                );

                const sold = await tftOperator.sellUnit(worstBoard.location, this.canActInPlanning);
                if (!sold) {
                    logger.warn(`[StrategyService] 替换中止：${worstName} 没有确认卖出`);
                    return;
                }
                await sleep(500);
                // 卖掉带装备的棋子后，立即刷新装备栏状态
                // 因为装备已经回到装备栏了，需要同步更新 GameStateManager
                await this.updateEquipStateFromScreen();
                // 同步清空棋盘槽位状态
                gameStateManager.clearBoardLocation(worstBoard.location);
            } else if (hasEmptyBenchSlot) {
                // 方案 A：棋子无装备且备战席有空位，把场上棋子移回备战席（保护目标阵容棋子）
                logger.info(
                    `[StrategyService] 替换(保留)[第${round + 1}轮]: ${worstName}(${worstBoard.score}分) 移回备战席，` +
                    `${bestName}(${bestBench.score}分) 上场`
                );

                // 先把场上棋子移回备战席（参数是数字索引 0-8）
                const moved = await tftOperator.moveBoardToBench(worstBoard.location, emptyBenchSlot, this.canActInPlanning);
                if (!moved) {
                    logger.warn(`[StrategyService] 替换中止：${worstName} 没有确认移回备战席`);
                    return;
                }
                // 同步更新 GameStateManager 状态
                gameStateManager.moveBoardToBench(worstBoard.location, emptyBenchSlot);
                await sleep(100);
            } else {
                // 方案 B：备战席没空位，只能卖掉
                logger.info(
                    `[StrategyService] 替换(卖出)[第${round + 1}轮]: ${worstName}(${worstBoard.score}分) ` +
                    `-> ${bestName}(${bestBench.score}分)`
                );

                const sold = await tftOperator.sellUnit(worstBoard.location, this.canActInPlanning);
                if (!sold) {
                    logger.warn(`[StrategyService] 替换中止：${worstName} 没有确认卖出`);
                    return;
                }
                // 同步清空棋盘槽位状态
                gameStateManager.clearBoardLocation(worstBoard.location);
                await sleep(100);
            }

            // 根据新棋子的射程，找到最佳位置上场
            const targetLocation = this.findBestPositionForUnit(bestBench.unit);

            if (targetLocation) {
                const placed = await tftOperator.moveBenchToBoard(bestBench.unit.location, targetLocation, this.canActInPlanning);
                if (!placed) {
                    logger.warn(`[StrategyService] 替换中止：${bestName} 没有确认上场`);
                    return;
                }
                // 同步更新 GameStateManager 状态
                gameStateManager.moveBenchToBoard(bestBench.unit.location, targetLocation);
                await sleep(10);
            } else {
                logger.warn(`[StrategyService] 找不到合适位置放置 ${bestName}`);
            }

            logger.info(`[StrategyService] 替换第 ${round + 1} 轮完成`);
        }
    }

    /**
     * 找备战席中价值最高的棋子
     * @param avoidChampionNames 可选：避免选择“同名棋子”（例如场上已经有的棋子名）
     * @description 严格模式：如果 avoidChampionNames 中的棋子全被过滤了，返回 null（不再退化允许同名上场）
     */
    private findBestBenchUnit(
        benchUnits: BenchUnit[],
        targetChampions: Set<ChampionKey>,
        avoidChampionNames?: Set<ChampionKey>
    ): { unit: BenchUnit; score: number } | null {
        const isNormalUnit = (u: BenchUnit): boolean => {
            // 锻造器/特殊单位：不参与上场选择
            if (/锻造器|时空核心/.test(u.tftUnit.displayName)) return false;
            // 不可售卖的棋子（训练假人、魔像等）也排除：它们不应被选为"最佳备战席棋子"
            if (UNSELLABLE_BOARD_UNITS.has(u.tftUnit.displayName)) return false;
            return true;
        };

        const filtered = benchUnits.filter(isNormalUnit);
        if (filtered.length === 0) return null;

        // 严格过滤同名棋子，不再退化
        const candidates = avoidChampionNames
            ? filtered.filter(u => !avoidChampionNames.has(u.tftUnit.displayName as ChampionKey))
            : filtered;

        // 没有候选则返回 null（不允许同名棋子上场）
        if (candidates.length === 0) return null;

        let best: { unit: BenchUnit; score: number } | null = null;

        for (const unit of candidates) {
            const score = this.calculateUnitScore(unit.tftUnit, unit.starLevel, targetChampions);
            if (!best || score > best.score) {
                best = {unit, score};
            }
        }

        return best;
    }
    /**
     * 找棋盘上价值最低的棋子
     */
    private findWorstBoardUnit(
        targetChampions: Set<ChampionKey>
    ): { unit: BoardUnit; location: BoardLocation; score: number } | null {
        const boardUnits = gameStateManager.getBoardUnits();
        const boardLocationKeys = Object.keys(fightBoardSlotPoint) as BoardLocation[];

        let worst: { unit: BoardUnit; location: BoardLocation; score: number } | null = null;

        for (let i = 0; i < boardUnits.length; i++) {
            const unit = boardUnits[i];
            if (!unit) continue;

            // 不可售卖的棋子（训练假人、魔像等）不参与替换，跳过
            if (UNSELLABLE_BOARD_UNITS.has(unit.tftUnit.displayName)) continue;

            const score = this.calculateUnitScore(unit.tftUnit, unit.starLevel, targetChampions);
            if (!worst || score < worst.score) {
                worst = {unit, location: boardLocationKeys[i], score};
            }
        }

        return worst;
    }

    /**
     * 计算棋子价值分数
     * @description 评分规则（优先级从高到低）：
     *              1. 目标阵容中的核心棋子 → +6000
     *              2. 当前等级配置中的目标棋子 → +900
     *              3. 更高等级配置中的目标棋子（不在当前等级配置里） → +450
     *              4. 云端 fieldPriority 点名 → +3000
     *              5. 羁绊收益 → 0~2400（统计棋盘 + 备战席已拥有的棋子，成套高羁绊会顶掉杂鱼）
     *              6. 棋子费用 → 每费 +100
     *              7. 棋子星级 → 每星 +10（最低优先级）
     *
     *  为什么普通目标棋子的权重降低了？
     *  - 旧权重（当前等级目标 +3000）会让“阵容名字”压过一切：变阵后哪怕备战席已经有一整套
     *    高羁绊，只要不在新阵容的 level8 名单里，就永远上不了场，只能继续用低费打工仔。
     *  - 现在普通目标棋子只作为倾向，核心棋子仍然最高；真正成型的高羁绊可以凭分数顶掉杂鱼。
     *  - 集合层面的羁绊组合由 applyBestBoardComposition 统一计算，这里主要用于装备目标 /
     *    旧路径 / 单棋子排序。
     */
    private calculateUnitScore(unit: TFTUnit, starLevel: number, targetChampions: Set<ChampionKey>): number {
        const championName = unit.displayName as ChampionKey;
        const context = this.getBoardScoringContext(targetChampions);
        return this.getUnitBaseScore(championName, unit.price, starLevel, context) +
            this.calculateSynergyScore(championName);
    }

    /**
     * 获取棋子的羁绊列表（种族 + 职业）
     * @param championName 棋子名称
     * @returns 羁绊名称数组，找不到返回空数组
     *
     * @description 从当前游戏模式对应的棋子数据集中查找。
     *              TFTUnit 的 traits 字段合并了 origins 和 classes，直接使用即可。
     */
    private getChampionTraits(championName: string): string[] {
        const chessData = getChessDataByMode(this.gameMode);
        const unitData = chessData[championName as keyof typeof chessData];
        if (!unitData) return [];
        // traits 已经是 origins + classes 的合并
        return unitData.traits ?? [];
    }

    /**
     * 根据当前游戏模式获取羁绊激活阈值数据
     * @returns 羁绊名 → TraitData 的映射表
     *
     * 映射规则喵：
     * - CLOCKWORK_TRAILS（发条鸟）→ S4.5 羁绊数据（发条鸟用 S4.5 的羁绊规则）
     * - 其他模式 → 当前主赛季的羁绊数据（通过 SeasonRegistry 统一管理）
     *
     * 换赛季时本函数完全不需要修改，getCurrentTraitData() 会自动跟随
     */
    private getTraitDataForMode(): Record<string, import("../TFTProtocol").TraitData> {
        if (this.gameMode === TFTMode.CLOCKWORK_TRAILS) {
            return getTraitDataS4();
        }
        return getCurrentTraitData();
    }

    /**
     * 计算一个棋子的羁绊收益分
     * @param championName 候选棋子的名称
     * @returns 羁绊收益分（0-2400），分数越高表示越能凑成有效羁绊
     *
     * @description 评分逻辑（结合 trait.ts 中的 levels 激活阈值）：
     *
     *   1. 统计“棋盘 + 备战席”里已经拥有的棋子（同名只算一次，因为同名棋子不能同时上场）
     *   2. 获取候选棋子的羁绊列表；如果候选棋子还没拥有（例如商店里的），把它自己算作 +1
     *   3. 对每个羁绊，查找 levels 阈值：
     *      - 已达到第 N 档（levels[N] <= count） → 260 + N*180，档位越高分越高
     *      - 还没激活但有同羁绊棋子 → 最多 90 分，作为凑羁绊的进度分
     *
     *   与旧逻辑的区别：
     *   - 旧逻辑只看“当前场上”的羁绊计数，备战席成套的棋子各自看都只有 0-50 分，
     *     永远比不过阵容目标棋子的 3000 分，导致变阵后宁愿上杂鱼也不上备战席的高羁绊。
     *   - 新逻辑看“已经拥有”的棋子，备战席里能凑出的高羁绊会直接体现在每个棋子的分数上。
     *
     *   上限 2400，保证核心棋子（6000）仍然是最高优先级，但普通目标棋子（900）
     *   压不过已经成型的高羁绊。
     */
    private calculateSynergyScore(championName: ChampionKey): number {
        const traits = this.getChampionTraits(championName);
        if (traits.length === 0) return 0;

        // 统计已拥有棋子的羁绊计数（棋盘 + 备战席，同名只算一次）
        const ownedChampionNames = gameStateManager.getOwnedChampionNames();
        const traitCounts = this.getOwnedTraitCounts();

        // 商店里的棋子还没拥有：把它自己算作 +1，评估“买下后”的羁绊收益
        const selfBonus = ownedChampionNames.has(championName) ? 0 : 1;

        const traitDataMap = this.getTraitDataForMode();
        let synergyScore = 0;

        for (const trait of traits) {
            const count = (traitCounts.get(trait) || 0) + selfBonus;
            const traitData = traitDataMap[trait];

            if (!traitData || traitData.levels.length === 0) {
                // 没有找到羁绊数据时的兜底：至少有同羁绊伙伴就给一点分
                if (count >= 2) synergyScore += 120;
                continue;
            }

            const levels = traitData.levels;
            let tierIndex = -1;
            for (let i = 0; i < levels.length; i++) {
                if (count >= levels[i]) tierIndex = i;
            }

            if (tierIndex >= 0) {
                // 已激活对应档位：档位越高，分数越高
                synergyScore += 260 + tierIndex * 180;
            } else if (count >= 1) {
                // 还没激活，但已经有同羁绊棋子，给一点凑羁绊的进度分
                synergyScore += Math.min(90, count * 20);
            }
        }

        return Math.min(2400, synergyScore);
    }

    /** 统计棋盘 + 备战席的羁绊计数（同名棋子只算一次） */
    private getOwnedTraitCounts(): Map<string, number> {
        const traitCounts = new Map<string, number>();
        for (const ownedName of gameStateManager.getOwnedChampionNames()) {
            for (const trait of this.getChampionTraits(ownedName)) {
                traitCounts.set(trait, (traitCounts.get(trait) || 0) + 1);
            }
        }
        return traitCounts;
    }

    /**
     * 尝试从商店购买能凑羁绊的棋子来填补场上空位
     * @param targetChampions 目标棋子集合
     * @param slotsToFill 需要填补的空位数量
     *
     * @description 当备战席没有不重复的棋子可上场时，
     *              扫描商店中"能凑羁绊"的棋子，优先购买并上场。
     *              这比上重复棋子要好得多——至少能贡献羁绊加成。
     *
     * 购买条件：
     * 1. 棋子名不能和场上已有的重复
     * 2. 优先买能凑羁绊的（calculateSynergyScore > 0）
     * 3. 有足够金币
     * 4. 备战席有空位（用于暂存购买的棋子）
     */
    private async tryBuySynergyUnitsFromShop(targetChampions: Set<ChampionKey>, slotsToFill: number): Promise<void> {
        const shopUnits = gameStateManager.getShopUnits();
        const currentGold = gameStateManager.getGold();

        // 收集场上 + 已选定要上场的棋子名
        const boardChampionNames = new Set<ChampionKey>(
            gameStateManager.getBoardUnitsWithLocation().map(u => u.tftUnit.displayName as ChampionKey)
        );

        // 评估商店每个棋子的羁绊收益
        const candidates: { index: ShopSlotIndex; unit: TFTUnit; synergyScore: number }[] = [];

        for (let i = 0; i < shopUnits.length; i++) {
            const unit = shopUnits[i];
            if (!unit) continue;

            const name = unit.displayName as ChampionKey;

            // 跳过场上已有的同名棋子
            if (boardChampionNames.has(name)) continue;

            // 跳过买不起的
            if (unit.price > currentGold) continue;

            // 跳过已有3星的
            if (this.hasThreeStarCopy(name)) continue;

            // 计算羁绊收益
            const synergyScore = this.calculateSynergyScore(name);

            // 只购买能凑羁绊的棋子（synergyScore > 0），否则不值得花钱
            if (synergyScore > 0) {
                candidates.push({
                    index: i as ShopSlotIndex,
                    unit,
                    synergyScore,
                });
            }
        }

        if (candidates.length === 0) {
            // 没有凑羁绊的棋子时，也别让空人口一直空着：
            // 买任意一个不重复、买得起的棋子先填上（1 星卖出原价返还，不会亏经济）
            for (let i = 0; i < shopUnits.length; i++) {
                const unit = shopUnits[i];
                if (!unit) continue;
                const name = unit.displayName as ChampionKey;
                if (boardChampionNames.has(name)) continue;
                if (unit.price > currentGold) continue;
                if (this.hasThreeStarCopy(name)) continue;
                if (UNSELLABLE_BOARD_UNITS.has(name)) continue;
                candidates.push({ index: i as ShopSlotIndex, unit, synergyScore: 0 });
            }
            if (candidates.length === 0) {
                logger.debug("[StrategyService] 商店没有可补充的棋子，空人口暂时保持");
                return;
            }
            // 优先买高费，即时战力更强；1 星棋子卖出返还原价
            candidates.sort((a, b) => b.unit.price - a.unit.price);
            logger.info(`[StrategyService] 商店没有凑羁绊棋子，改为购买任意棋子填充人口`);
        } else {
            // 按羁绊收益分从高到低排序
            candidates.sort((a, b) => b.synergyScore - a.synergyScore);
        }

        let boughtCount = 0;
        let placedCount = 0;
        const boughtNames = new Set<ChampionKey>();

        for (const candidate of candidates) {
            if (boughtCount >= slotsToFill) break;
            if (gameStateManager.getEmptyBenchSlotCount() <= 0) break;
            if (gameStateManager.getGold() < candidate.unit.price) continue;

            const name = candidate.unit.displayName as ChampionKey;

            // 确保本次购买中也不重复
            if (boughtNames.has(name) || boardChampionNames.has(name)) continue;

            logger.info(
                `[StrategyService] 补充购买${candidate.synergyScore > 0 ? '(凑羁绊)' : '(填充人口)'}: ` +
                `${name} (￥${candidate.unit.price}` +
                `${candidate.synergyScore > 0
                    ? `, 羁绊分: ${candidate.synergyScore}, 羁绊: ${this.getChampionTraits(name).join('/')}`
                    : ''})`
            );

            const result = await this.buyAndUpdateState(candidate.index);
            if (result === SingleBuyResult.SUCCESS) {
                boughtCount++;
                boughtNames.add(name);
                boardChampionNames.add(name);

                // 购买后立刻上场
                const benchUnits = gameStateManager.getBenchUnits().filter((u): u is BenchUnit => u !== null);
                const justBought = benchUnits.find(u => u.tftUnit.displayName === name);
                if (justBought) {
                    const targetLocation = this.findBestPositionForUnit(justBought);
                    if (targetLocation) {
                        const placed = await tftOperator.moveBenchToBoard(justBought.location, targetLocation, this.canActInPlanning);
                        if (!placed) {
                            logger.warn(`[StrategyService] 补充上场未生效，停止继续补充: ${name}`);
                            break;
                        }
                        gameStateManager.moveBenchToBoard(justBought.location, targetLocation);
                        placedCount++;
                        await sleep(200);
                        logger.info(`[StrategyService] 补充上场: ${name} -> ${targetLocation}`);
                    }
                }
            }
        }

        if (boughtCount > 0) {
            logger.info(`[StrategyService] 补充购买完成，共购买 ${boughtCount} 个，成功上场 ${placedCount} 个棋子`);
        }
    }

    /**
     * 获取所有候选阵容的 level4 目标棋子（合并去重）
     * @returns 所有候选阵容 level4 棋子名称的集合
     * @description 用于前期策略，在阵容未锁定时，
     *              购买任何一个候选阵容中的棋子都是有价值的
     */
    private getCandidateTargetChampions(): Set<ChampionKey> {
        const targets = new Set<ChampionKey>();

        // 如果阵容已锁定，直接返回当前目标棋子
        if (this.isLineupLocked() && this.currentLineup) {
            return this.targetChampionNames;
        }

        // 遍历所有候选阵容，收集 level4 的棋子
        for (const lineup of this.candidateLineups) {
            const level4Config = lineup.stages.level4;
            if (level4Config) {
                for (const champion of level4Config.champions) {
                    targets.add(champion.name);
                }
            }
        }

        return targets;
    }


    /**
     * 处理 PVP 阶段 (玩家对战)
     * @description 正常运营阶段：拿牌、升级、调整站位
     *
     * @note 阵容匹配已移至 handleAugment()，在 2-1 首次海克斯选择时执行
     *       因为 2-1 是海克斯阶段（AUGMENT），不是 PVP 阶段
     */
    private async handlePVP(): Promise<void> {
        // 通用运营策略
        await this.executeCommonStrategy();
    }

    /**
     * 防挂机：随机移动小小英雄
     * @description 在战斗阶段（如前期 PVE、野怪回合）时调用，
     *              让小小英雄持续随机走动，避免被系统判定为挂机
     *
     * 循环逻辑：
     * - 使用 while 循环持续调用 selfWalkAround()（左右交替走位，更像真人）
     * - 每次走动后等待 3 秒再进行下一次
     * - 退出条件：战斗状态变化（非战斗→战斗 或 战斗→非战斗）或回合变化
     */
    private async antiAfk(queueMoves = false): Promise<void> {
        if (this.cloud) return;
        logger.info("[StrategyService] 开始防挂机循环走动...");

        // 记录进入时的阶段/回合，用于检测回合变化
        const entryStage = gameStageMonitor.stage;
        const entryRound = gameStageMonitor.round;
        const generation = this.gameGeneration;

        // 记录进入时的战斗状态，用于检测战斗状态变化
        const entryFightingState = this.isFighting();

        // 走动间隔（毫秒）
        const walkInterval = 3000;
        const walk = async () => {
            if (!this.isGameEnded && generation === this.gameGeneration &&
                gameStageMonitor.stage === entryStage && gameStageMonitor.round === entryRound &&
                this.isFighting() === entryFightingState) {
                await tftOperator.selfWalkAround();
            }
        };

        while (true) {
            // 退出条件 1：战斗状态发生变化（非战斗→战斗 或 战斗→非战斗）
            if (this.isFighting() !== entryFightingState) {
                logger.info("[StrategyService] 检测到战斗状态变化，退出防挂机循环");
                break;
            }

            // 退出条件 2：回合发生变化（说明进入了新回合）
            if (generation !== this.gameGeneration || this.isGameEnded ||
                gameStageMonitor.stage !== entryStage || gameStageMonitor.round !== entryRound) {
                logger.info("[StrategyService] 检测到回合变化，退出防挂机循环");
                break;
            }

            // 执行一次随机走动
            try {
                if (queueMoves) await this.queueInput(walk);
                else await walk();
            } catch (e: any) {
                logger.warn(`[StrategyService] 防挂机移动失败: ${e?.message ?? e}`);
            }

            // 等待 3 秒后再次走动
            await sleep(walkInterval);
        }
    }


    /**
     * 通用运营策略入口
     * @description 阵容锁定后的核心运营逻辑
     *
     * 优先处理主目标和即时战力，再在实时预算内搜牌；最后穿装、站位。
     *
     * 调用时机：2-1 首次 PVP 锁定阵容后，以及后续所有回合
     */
    private async executeCommonStrategy(): Promise<void> {
        if (!this.canActInPlanning()) return;
        if (this.cloud && this.selectionState === LineupSelectionState.PENDING) await this.matchAndLockLineup();
        logger.debug("[StrategyService] 执行通用运营策略");

        if (!this.canActInPlanning()) return;
        const risk = this.getSurvivalRisk();
        const urgent = risk.desperate;
        const limitedTime = urgent || !!this.cloud;
        const startingGold = gameStateManager.getKnownGold();
        const round = this.getCurrentStageText();
        if (urgent) logger.info(`[StrategyService] ${round} 紧急运营: ${risk.reason}，优先补位/升级/搜买，不留利息`);

        // 小小英雄归位（避免挡住商店）
        // 注意：通用策略过程中会发生很多鼠标操作（买牌/上场/卖棋/拖装备等），
        //      小小英雄可能在过程中被"顺带"移动导致遮挡识别区域。
        //      所以这里除了开头归位一次外，函数结束时也会兜底再归位一次。
        await tftOperator.selfResetPosition();

        try {
            if (gameStateManager.getKnownGold() === null && this.canActInPlanning()) {
                logger.info("[StrategyService] 金币未知，备战操作前重读 HUD");
                const gold = await tftOperator.getCoinCount(this.goldReference);
                if (gold !== null && this.canActInPlanning()) {
                    gameStateManager.updateGold(gold);
                    this.goldReference = gold;
                    logger.info(`[StrategyService] 已恢复金币 ${gold}，允许购买、升级和搜牌`);
                    if (this.cloudPlan && this.cloudHud?.gold === null) {
                        logger.info("[StrategyService] 云端计划生成时金币未知，本回合升级和搜牌使用本地规则");
                    }
                }
            }
            // 0. 备战阶段先捡法球：法球会掉落装备/金币，先捡起来才能在本回合分配装备。
            //    战斗阶段已经捡过一轮，这里主要补捡战斗结束后才浮上来的法球。
            try {
                const pickedAtStart = !urgent && this.canActInPlanning() && (!limitedTime || this.planningTimeLeft() > 18_000) &&
                    await this.pickUpLootOrbs({fast: true, maxOrbs: 2, budgetMs: 5000});
                if (pickedAtStart) {
                    logger.info("[StrategyService] 备战阶段捡到法球，刷新装备和金币后继续运营");
                    await this.updateEquipStateFromScreen();
                    const gold = await tftOperator.getCoinCount(gameStateManager.getKnownGold());
                    if (gold !== null && this.canActInPlanning()) gameStateManager.updateGold(gold);
                }
            } catch (e: any) {
                logger.warn(`[StrategyService] 备战阶段拾取法球失败: ${e?.message ?? e}`);
            }

            // 1. 处理"右键弹浮窗"特殊单位（锻造器选装备 + 时空核心卖经验，腾出备战席空间）
            if (!this.canActInPlanning() || this.unitPositionsDirty) return;
            if (!urgent && (!limitedTime || this.planningTimeLeft() > 12_000)) await this.handleItemForges();
            if (!this.canActInPlanning() || this.unitPositionsDirty) return;

            // 1.5 幸运装备宝箱：拖给核心开推荐装备武器库。
            //     放在运营前段，避免拖到备战末尾被战斗开始打断（武器库是模态界面）。
            if (!urgent && this.canActInPlanning() && (!limitedTime || this.planningTimeLeft() > 15_000)) {
                const bag = gameStateManager.getEquipments();
                if (bag.some(item => this.isLuckyItemChest(item.name))) {
                    await this.tryUseLuckyItemChest(bag);
                }
            }

            // 1. 获取已有棋子和目标棋子
            const ownedChampions = gameStateManager.getOwnedChampionNames();
            const targetChampions = this.targetChampionNames;

            logger.info(
                `[StrategyService] 通用策略 - 金币: ${gameStateManager.getKnownGold() ?? '未知'}，` +
                `备战席空位: ${gameStateManager.getEmptyBenchSlotCount()}，` +
                `已有棋子: ${Array.from(ownedChampions).join(', ') || '无'}`
            );

            const cloudPlan = this.economyPlan();
            const levelBeforeUpgrade = gameStateManager.getLevel();
            const levelFirst = cloudPlan?.primaryAction === 'level';
            // 升人口优先的回合先买经验，避免先买低优先级棋子耗尽升级预算。
            if (levelFirst) await this.executeLevelUpStrategy();
            const buyFloor = this.getCloudShopGoldFloor();
            if (gameStateManager.getAvailableBoardSlots() > 0) await this.optimizeBoard(this.targetChampionNames, false);
            // 云端没安排卖牌也保留操作所需空格；紧急回合只为实际需要腾一格。
            await this.cleanBench(urgent ? 1 : 2, this.canActInPlanning, urgent ? 1 : 2);
            if (!urgent) await this.executeCloudSellPriority();
            await this.autoBuyFromShop(this.targetChampionNames, '购买决策', buyFloor, urgent || cloudPlan?.primaryAction !== 'economy');
            if (!this.canActInPlanning() || this.unitPositionsDirty) return;
            await this.optimizeBoard(this.targetChampionNames, !urgent || this.planningTimeLeft() >= 9_500);
            if (this.cloudPlan && this.pendingPurchase && gameStateManager.getEmptyBenchSlotCount() > 0) {
                // 重新遍历顺序；旧的暂存牌不应抢走刚腾出的格子。
                await this.autoBuyFromShop(this.targetChampionNames, '腾位后购买', buyFloor, cloudPlan?.primaryAction !== 'economy');
                if (gameStateManager.getAvailableBoardSlots() > 0) await this.optimizeBoard(this.targetChampionNames, false);
            } else if (!this.cloudPlan) await this.retryPendingPurchase();

            if (!this.canActInPlanning() || this.unitPositionsDirty) return;
            if (!cloudPlan) {
                if (urgent) this.lossStreakRoll = null;
                else if (!this.cloud || this.planningTimeLeft() >= CLOUD_ROLL_START_MS) await this.planLossStreakRoll();
                if (this.planningTimeLeft() >= CLOUD_ROLL_START_MS) await this.executeLevelUpStrategy();
            }

            // 升级会立刻增加人口上限：重新评估目标棋子，并把备战席的棋子补上新空位。
            // 否则多出来的人口会一直空到下一回合，本回合买到的棋子也没地方站。
            const levelAfterUpgrade = gameStateManager.getLevel();
            if (!levelFirst && levelAfterUpgrade !== levelBeforeUpgrade) {
                this.updateTargetChampions(levelAfterUpgrade);
                logger.info(
                    `[StrategyService] 升级后人口变化: Lv.${levelBeforeUpgrade} -> Lv.${levelAfterUpgrade}，` +
                    `重新评估阵容并补位（人口上限 ${gameStateManager.getBoardCapacity()}，` +
                    `可上场 ${gameStateManager.getAvailableBoardSlots()}）`
                );
                await this.optimizeBoard(this.targetChampionNames, !urgent);
                if (!this.cloudPlan) await this.retryPendingPurchase();
            }

            // 低血优先把可验证的操作窗口给搜买，不能被锻造器弹层、装备重扫或云端“不搜”耗掉。
            await this.executeRollingLoop(this.targetChampionNames);
            if (!this.canActInPlanning() || this.unitPositionsDirty) return;
            if (urgent && gameStateManager.getAvailableBoardSlots() > 0) await this.optimizeBoard(this.targetChampionNames, false);
            if (urgent && this.planningTimeLeft() > 5_500) await this.handleItemForges();
            if (!this.canActInPlanning() || this.unitPositionsDirty) return;
            if (!urgent && this.planningTimeLeft() >= 5_500) await this.cleanBench(2, this.canActInPlanning, 2, true);

            // 7. 卖多余棋子 (凑利息/再次清理)
            if (!urgent && !this.cloudPlan && (!this.cloud || this.planningTimeLeft() >= CLOUD_SALE_START_MS)) await this.sellForInterest();

            // 余量不足时沿用已扫的装备栏，穿装优先于再次归位或微调站位。
            if (!limitedTime || this.planningTimeLeft() > 4_000) await this.updateEquipStateFromScreen();
            if (!limitedTime) await this.adjustPositions();

            // 9. 装备策略 (合成与穿戴)
            // 注意：装备拖拽属于"高风险操作"。
            // 激进策略（保前四向）：只要"不在战斗中"且"装备栏非空"，就执行（哪怕先给打工仔挂装备也行）。
            // executeEquipStrategy 内部会自动判断是否满足执行条件
            const capacityBeforeEquip = gameStateManager.getBoardCapacity();
            await this.executeEquipStrategy(urgent ? 2 : 10, !urgent && (!limitedTime || this.planningTimeLeft() > 8_000));

            // 金铲铲冠冕 / 自然之力会直接增加人口上限，和升级一样需要立刻补位
            const capacityAfterEquip = gameStateManager.getBoardCapacity();
            if (capacityAfterEquip > capacityBeforeEquip) {
                logger.info(
                    `[StrategyService] 装备增加了人口上限: ${capacityBeforeEquip} -> ${capacityAfterEquip}，重新评估并补位`
                );
                await this.optimizeBoard(targetChampions, !limitedTime);
            }
            if (limitedTime && this.planningTimeLeft() > 5_000) await this.adjustPositions();
        } finally {
            logger.info(`[StrategyService] ${round} 运营收尾: 金币 ${startingGold ?? '未知'} → ` +
                `${gameStateManager.getKnownGold() ?? '未知'}，剩余备战约 ${Math.max(0, this.planningTimeLeft())}ms，` +
                `阵面${this.unitPositionsDirty ? '待重扫' : '已同步'}`);
            // 兜底：通用策略结束后，再拾取一次法球，避免浪费剩余时间
            // 如果捡到了法球，可能获得了新装备，需要重新执行装备策略
            try {
                const pickedOrbs = this.canActInPlanning() && (!limitedTime || this.planningTimeLeft() > 7_000) &&
                    await this.pickUpLootOrbs({fast: true, maxOrbs: 2, budgetMs: 5000});

                // 如果捡到了法球，重新执行装备策略（法球可能掉落装备）
                // executeEquipStrategy 内部会自动判断是否满足执行条件
                if (pickedOrbs) {
                    logger.info("[StrategyService] 捡到法球，重新检查装备策略...");
                    // 先刷新装备栏状态
                    const newEquipments = await tftOperator.getEquipInfo();
                    gameStateManager.updateEquipments(newEquipments);

                    // 直接调用，内部会判断是否需要执行
                    await this.executeEquipStrategy();
                }
            } catch (e: any) {
                logger.warn(`[StrategyService] 通用策略结束兜底拾取法球失败: ${e?.message ?? e}`);
            }

            // 兜底：无论通用策略中间发生什么，都把小小英雄再归位一次，减少遮挡导致的识别失败。
            try {
                if (this.canActInPlanning()) await tftOperator.selfResetPosition();
            } catch (e: any) {
                logger.warn(`[StrategyService] 通用策略结束兜底归位失败: ${e?.message ?? e}`);
            }
        }
    }

    /**
     * 处理备战席中的"右键弹浮窗"特殊单位
     * @description 包含两类需要在常规运营前优先处理的特殊单位：
     *
     *              ① 锻造器（基础/成装/神器/辅助）
     *                 - 占用备战席位置但不能上场战斗
     *                 - 处理方式：右键打开 → 固定选中间的装备
     *                 - 收益：腾位置 + 拿装备
     *
     *              ② 【S17】时空核心（chess.ts 内部名 "未来战士核心"）
     *                 - S17 未来战士羁绊在备战席自动生成的道具单位
     *                 - 不可上场战斗，唯一可行的操作就是出售
     *                 - 处理方式：直接调用 sellUnit 卖掉
     *                 - 收益：腾位置 + 获得 2 经验值（注意是经验值不是金币）
     *
     *              策略：
     *              - 锻造器：固定选择中间的装备，免去复杂的装备识别和评估
     *              - 时空核心：无脑卖出（拿经验比留着占位置更划算）
     */
    private async handleItemForges(): Promise<void> {
        if (!this.canActInPlanning() || this.unitPositionsDirty) return;
        const snapshot = gameStateManager.getSnapshotSync();
        const canContinue = () => this.canActInPlanning() && gameStateManager.getSnapshotSync() === snapshot && this.planningTimeLeft() > 1_800;
        const forges = gameStateManager.findItemForges();
        const cores = gameStateManager.findTimebreakerCores();
        let confirmedForges = 0;
        for (const unit of [...forges, ...cores]) {
            if (!canContinue() || this.planningTimeLeft() < 4_500) break;
            const forge = forges.includes(unit);
            this.unitPositionsDirty = true;
            const confirmed = forge ? await tftOperator.openItemForge(unit, canContinue)
                : await tftOperator.sellUnit(unit.location, canContinue, {specialBenchUnit: true});
            if (!canContinue()) return;
            if (!confirmed) {
                logger.warn(`[StrategyService] 特殊棋未确认消耗: ${unit.tftUnit.displayName}@${unit.location}，保留占位`);
                gameStateManager.markSlotsStale([unit.location], "special-bench-unconfirmed");
                await this.refreshUnitPositionsAfterMutation('special-bench', canContinue, gameStateManager.getBenchOccupiedSlots());
                return;
            }
            gameStateManager.setBenchSlotEmpty(gameStateManager.getBenchLocationIndex(unit.location));
            this.unitPositionsDirty = false;
            if (forge) confirmedForges++;
            logger.info(`[StrategyService] 特殊棋确认消耗，释放 ${unit.location}: ${unit.tftUnit.displayName}`);
        }
        if (confirmedForges && canContinue()) await this.updateEquipStateFromScreen();
    }

    /**
     * 从屏幕重新识别并更新等级和经验状态
     * @returns 当前屏幕确认的等级和经验，经验未知时 totalXp 为 0
     */
    private async updateLevelStateFromScreen(): Promise<{level: number; currentXp: number; totalXp: number} | null> {
        if (!this.canActInPlanning()) return null;
        const previousLevel = gameStateManager.getLevel();
        const levelInfo = await tftOperator.getLevelInfo(this.lastConfirmedLevel);
        if (!levelInfo || !this.canActInPlanning()) return null;

        // 等级只会上升：读低说明 OCR 出错，保留旧等级和旧经验，避免人口上限被算小
        if (levelInfo.level < previousLevel) {
            logger.warn(
                `[StrategyService] 等级识别结果 ${levelInfo.level} 低于当前等级 ${previousLevel}，忽略本次识别`
            );
            return null;
        }

        if (levelInfo.totalXp > 0) this.lastConfirmedLevel = levelInfo;
        gameStateManager.updateLevelInfo(levelInfo);
        if (levelInfo.level === previousLevel) return levelInfo;

        // 升级后人口上限和可购买棋子池都变了：目标棋子按新等级重新评估。
        // 新的空位由 executeCommonStrategy 在升级策略之后统一补位。
        this.updateTargetChampions(levelInfo.level);
        logger.info(
            `[StrategyService] 升级后重新评估阵容: Lv.${previousLevel} -> Lv.${levelInfo.level}，` +
            `目标棋子 ${this.targetChampionNames.size} 个，人口上限 ${gameStateManager.getBoardCapacity()}`
        );
        return levelInfo;
    }

    /**
     * 定时投降：到了设置里指定的回合（最早 2-7）就投降
     * @returns 有没有投降。没点成功时返回 false，这一回合照常运营，下一回合再试
     */
    private async trySurrenderOnSchedule(stage: number, round: number): Promise<boolean> {
        const config = settingsStore.get('autoSurrender');
        if (!config?.enabled) return false;

        // 比设置的回合早、或者比游戏允许的最早回合早，都不投降
        const order = (s: number, r: number) => s * 100 + r;
        const target = Math.max(order(config.stage, config.round), order(EARLIEST_SURRENDER.stage, EARLIEST_SURRENDER.round));
        if (order(stage, round) < target) return false;

        logger.info(`[StrategyService] 已到 ${stage}-${round}，按设置（${config.stage}-${config.round} 起）投降`);
        // 先停掉后续阶段的操作，免得设置界面开着的时候去点棋盘
        this.isGameEnded = true;
        const surrendered = await tftOperator.surrender();
        if (!surrendered) {
            this.isGameEnded = false;
            logger.warn("[StrategyService] 投降没有成功，这一回合照常运营，下一回合再试");
        }
        return surrendered;
    }

    /**
     * 决定这一回合要不要因为连败 D 牌
     * @description 连败 >= 3 且金币超过 50 时，按概率选一种力度；同一回合只选一次。
     *              要在升级策略之前调用：卡利息买经验会先把超过 50 的金币花光
     */
    private async planLossStreakRoll(): Promise<void> {
        const stageRound = `${this.currentStage}-${this.currentRound}`;
        if (this.lossStreakRoll?.stageRound === stageRound) return;
        this.lossStreakRoll = null;

        const gold = gameStateManager.getGold();
        if (gold <= LOSS_STREAK_ROLL_MIN_GOLD) return;

        const streak = await tftOperator.getStreak();
        if (streak?.type !== 'loss' || streak.count < LOSS_STREAK_ROLL_MIN_COUNT) return;

        let remaining = Math.random();
        const plan = LOSS_STREAK_ROLL_PLANS.find(p => (remaining -= p.probability) < 0) ?? LOSS_STREAK_ROLL_PLANS[0];

        this.lossStreakRoll = { stageRound, floor: plan.floor, reason: `${streak.count} 连败止血（${plan.description}）` };
        logger.info(
            `[StrategyService] ${streak.count} 连败，金币 ${gold}：${plan.description}，最多 D 到剩 ${plan.floor} 金币，这回合不卡利息买经验`
        );
    }

    /**
     * 升级策略 (F键)
     * @description 决定是否购买经验值
     *              策略优先级：
     *              1. 关键回合抢人口 (2-1升4, 2-5升5, 3-2升6, 4-1升7, 5-1升8) - 无视利息强制升
     *              2. 没有容错时 - 不留 50 利息，只为“离升级很近”的等级补经验，其余金币留给搜牌
     *              3. 卡利息买经验 - 只要金币 > 50，就一直买经验直到剩余金币 < 50（连败要 D 牌的回合不买，钱留给 D 牌）
     */
    private async executeLevelUpStrategy(): Promise<void> {
        const logSkip = (reason: string) => logger.info(`[StrategyService] 跳过升级: ${reason}`);
        if (!this.canActInPlanning() || this.unitPositionsDirty) return logSkip("备战已结束、回合已变化或阵面待确认");
        const gold = gameStateManager.getKnownGold();
        if (gold === null) return logSkip("金币未确认，等待 HUD 重读");

        const risk = this.getSurvivalRisk();
        if (risk.desperate) logger.info(`[StrategyService] 容错评估: ${risk.reason}`);
        let observed = await this.updateLevelStateFromScreen();
        if (!this.canActInPlanning()) return logSkip("备战已结束或回合已变化");
        if (!observed) return logSkip(risk.desperate ? "等级无法校验，余量改用于搜牌" : "等级无法校验");
        if (observed.level >= 10) return logSkip("已达到最高等级");
        if (observed.totalXp <= 0) return logSkip("经验无法校验");

        const plan = this.economyPlan();
        if (plan?.primaryAction && plan.primaryAction !== 'level') {
            return logSkip('云端主要目标为 ' + plan.primaryAction);
        }
        const target = plan ? plan.targetLevel : this.getCriticalLevelTarget();
        if (plan && target !== observed.level + 1) return logSkip('目标不是当前已确认的下一级');
        if ((target !== null && target > observed.level) || (!plan && risk.desperate)) {
            const floor = risk.desperate ? 0 : plan?.levelGoldFloor ?? 0;
            const steps = 1;
            const goal = target !== null && target > observed.level ? target : observed.level + 1;
            for (let step = 0; step < steps && observed.level < goal && observed.level < 10; step++) {
                if (!this.canActInPlanning()) return logSkip("备战已结束或回合已变化");
                const availableGold = gameStateManager.getKnownGold();
                if (availableGold === null) return logSkip("金币未确认，等待 HUD 重读");
                const {level, currentXp, totalXp} = observed;
                const xpNeeded = totalXp - currentXp;
                if (risk.desperate && (target === null || target <= level) && xpNeeded > DESPERATE_LEVEL_XP) {
                    return logSkip(`距下一级仍差 ${xpNeeded} 经验，优先搜牌`);
                }
                const timeLeftMs = this.planningTimeLeft();
                const fielded = new Set(gameStateManager.getBoardUnitsWithLocation().map(unit => unit.tftUnit.displayName));
                const canFieldAnotherUnit = gameStateManager.getBoardUnitCount() === gameStateManager.getBoardCapacity() &&
                    this.buildBoardCandidatePool().some(unit => unit.source === 'bench' && !fielded.has(unit.name));
                const budget = assessLevelPurchase({xpNeeded, gold: availableGold, goldFloor: floor, timeLeftMs,
                    urgent: risk.desperate, canFieldAnotherUnit, equipReserveMs: this.actionableEquipCount() ? 2200 : 0});
                const detail = `Lv.${level} → Lv.${level + 1}，经验 ${currentXp}/${totalXp}，花费 ${budget.cost}，` +
                    `金币 ${availableGold}，升级留金 ${floor}，剩余约 ${Math.max(0, timeLeftMs)}ms，需约 ${budget.requiredMs}ms`;
                if (budget.reason) return logSkip(`${budget.reason}（${detail}）`);
                logger.info(`[StrategyService] 执行升级: ${detail}`);
                await this.buyExperienceCount(budget.clicks);
                observed = gameStateManager.getSnapshotSync();
                if (!observed || observed.level <= level || observed.totalXp <= 0) {
                    logger.info("[StrategyService] 停止继续升级: 新等级或经验尚未确认");
                    return;
                }
            }
            return;
        }

        if (plan) return logSkip(target === null ? "云端计划本回合不升级" : "已达到云端目标等级");
        if (this.lossStreakRoll) return logSkip("连败回合预留金币搜牌");
        const clicks = Math.min(Math.floor((gold - 50) / 4),
            Math.ceil((observed.totalXp - observed.currentXp) / 4),
            Math.floor((this.planningTimeLeft() - 3100) / EXPERIENCE_CLICK_MS));
        if (clicks <= 0) return logSkip(`金币 ${gold}，利息底线 50，或备战余量不足`);
        logger.info(`[StrategyService] 卡利息买经验: ${clicks} 次，花费 ${clicks * 4}`);
        await this.buyExperienceCount(clicks);
    }

    /**
     * 评估本回合的“容错”：还能承受几次失败而不被淘汰
     * @description 血量低、排名垫底，或按当前阶段伤害估算只能再输 1~2 局时，
     *              视为没有容错，本回合应当放弃利息、放手一搏。
     */
    private getSurvivalRisk(): SurvivalRisk {
        const {hp, rank} = gameStateManager.getPlayerStatus();
        if (hp === null) {
            return {desperate: false, reason: '血量未知，按常规运营', hp, rank, tolerance: null};
        }

        const recentDamage = this.recentRoundResults.slice(-3).map(result => result.hpDelta ?? 0);
        const damagePerLoss = Math.max(estimateDamagePerLoss(this.currentStage), ...recentDamage);
        const tolerance = Math.max(0, Math.floor((hp - 1) / damagePerLoss));
        const losingLow = this.currentStage >= 4 && hp <= 45 && tolerance <= 3 &&
            this.lastKnownStreak?.type === 'loss' && this.lastKnownStreak.count >= 3;
        const reasons: string[] = [];

        if (hp <= LAST_STAND_HP) {
            reasons.push(`血量 ${hp} 已到淘汰线`);
        }
        if (tolerance <= 1) {
            reasons.push(`按当前阶段伤害估算只能再输 ${Math.max(0, tolerance)} 局`);
        }
        if (this.currentStage >= 4 && hp <= DESPERATE_HP) {
            reasons.push(`后期血量 ${hp} 不高于 ${DESPERATE_HP}`);
        }
        if (this.currentStage >= 5 && tolerance <= 2) {
            reasons.push(`后期只能再输约 ${tolerance} 局`);
        }
        if (this.currentStage >= 4 && rank !== null && rank >= DESPERATE_RANK && hp <= 40) {
            reasons.push(`排名 ${rank} 且血量 ${hp} 偏低`);
        }

        if (losingLow) reasons.push(`连败 ${this.lastKnownStreak?.count} 场、血量 ${hp}，需要立即止血`);

        const desperate = losingLow || hp <= LAST_STAND_HP ||
            tolerance <= 1 ||
            (this.currentStage >= 4 && hp <= DESPERATE_HP) ||
            (this.currentStage >= 5 && tolerance <= 2) ||
            (this.currentStage >= 4 && rank !== null && rank >= DESPERATE_RANK && hp <= 40);

        if (desperate) reasons.push('本回合放手一搏');
        return {
            desperate,
            reason: reasons.length > 0 ? reasons.join('，') : `血量 ${hp}，仍有约 ${tolerance} 局容错`,
            hp,
            rank,
            tolerance,
        };
    }

    /** 连续按 F 购买经验 */
    private async buyExperienceCount(count: number): Promise<void> {
        const before = gameStateManager.getSnapshotSync();
        if (!before) return;
        const {level, currentXp, totalXp} = before;
        let bought = 0;
        for (let i = 0; i < count && this.canActInPlanning() && this.planningTimeLeft() >= 1200; i++) {
            await tftOperator.buyExperience();
            gameStateManager.deductGold(4);
            bought++;
            await sleep(100);
        }
        if (bought < count) logger.info(`[StrategyService] 停止购买经验: 备战时间或阶段变化，已操作 ${bought}/${count} 次`);
        if (bought === 0 || !this.canActInPlanning()) return;
        const expectUpgrade = currentXp + bought * 4 >= totalXp;
        for (let attempt = 0; attempt < 2 && this.canActInPlanning() && this.planningTimeLeft() >= 1400; attempt++) {
            await sleep(attempt === 0 ? 250 : 300);
            const observed = await this.updateLevelStateFromScreen();
            if (observed && (observed.level > level || (!expectUpgrade && observed.currentXp > currentXp))) break;
        }
        if (!this.canActInPlanning()) return;
        const gold = await tftOperator.getCoinCount(gameStateManager.getKnownGold());
        if (gold !== null && this.canActInPlanning()) gameStateManager.updateGold(gold);
    }

    /** OCR 暂未读取倒计时，用观测到换回合的时间保守估算行动预算。 */
    private planningTimeLeft(): number {
        const type = gameStageMonitor.currentStageType;
        const budgetMs = estimatedPlanningDurationMs(type) ?? 29_000;
        return this.roundStartedAt + budgetMs - Date.now();
    }

    private actionableEquipCount(): number {
        const board = gameStateManager.getBoardUnitsWithLocation();
        const matchRole = this.supportsItemRoleMatching();
        const wearable = gameStateManager.getEquipments().filter(item => this.isWearableEquipmentName(item.name) &&
            board.some(unit => this.canUnitTakeItem(unit, item.name) &&
                (!matchRole || this.isThiefGloves(item.name) || this.scoreItemForChampion(item.name, unit) > 0))).length;
        // 幸运装备宝箱也算一次"要留时间做的装备动作"
        return wearable + (this.hasUsableLuckyItemChest(gameStateManager.getEquipments()) ? 1 : 0);
    }

    private economyPlan(): CloudPlan | null {
        return this.cloudHud?.gold === null ? null : this.cloudPlan;
    }

    private getCloudShopGoldFloor(): number {
        if (this.canActInPlanning() && this.getSurvivalRisk().desperate) return 0;
        const plan = this.economyPlan();
        return plan ? cloudShopGoldFloor(plan, gameStateManager.getGold()) : 0;
    }

    /**
     * 获取当前回合的关键升级目标等级
     * @returns 目标等级，如果不是关键回合返回 null
     *
     * @description 标准运营节奏 (Standard Curve):
     * - 2-1: 升 4 级
     * - 2-5: 升 5 级
     * - 3-2: 升 6 级
     * - 4-1: 升 7 级
     * - 5-1: 升 8 级
     */
    private getCriticalLevelTarget(): number | null {
        const stage = this.currentStage;
        const round = this.currentRound;

        if (stage === 2 && round === 1) return 4;
        if (stage === 2 && round === 5) return 5;
        if (stage === 3 && round === 2) return 6;
        if (stage === 4 && round === 1) return 7;
        if (stage === 5 && round === 1) return 8;

        return null;
    }

    /**
     * D 牌循环流程
     * @description 负责协调 "判断 -> 刷新 -> 购买 -> 整理" 的完整 D 牌节奏
     */
    private async executeRollingLoop(targetChampions: Set<ChampionKey>): Promise<void> {
        let rollCount = 0;
        const plan = this.economyPlan();
        const desperate = this.getSurvivalRisk().desperate;
        const maxRolls = desperate ? 30 : plan?.maxRolls ?? (!this.cloud ? 30 : 3);
        if (desperate) logger.info(`[StrategyService] 紧急搜牌: 金币 ${gameStateManager.getKnownGold() ?? '未知'}，` +
            `忽略经济留金与云端回合搜牌次数（原 ${plan?.maxRolls ?? '无'}），仍校验时间和购买空间`);
        if (maxRolls === 0) {
            logger.info("[StrategyService] 跳过搜牌: 云端计划本回合不搜牌");
            return;
        }

        // 连续多少次刷新都没有买到任何棋子，就认为"继续 D 的收益很低"，主动停手。
        // 这个阈值的意义：避免在"目标牌不在概率池/牌库被卡"时，把金币和时间无意义地烧掉。
        // 注意：备战席满导致的无法购买不计入空转次数，会直接退出循环
        const maxConsecutiveNoBuyRolls = 10;
        let consecutiveNoBuyRolls = 0;

        // 关键回合拉人口会先花钱，花完不超过 50 就不再因为连败 D 牌
        if (gameStateManager.getGold() <= LOSS_STREAK_ROLL_MIN_GOLD) {
            this.lossStreakRoll = null;
        }

        while (rollCount < maxRolls) {
            if (!this.canActInPlanning()) {
                logger.info(`[StrategyService] 停止搜牌: 备战已结束或回合变化，已刷新 ${rollCount} 次`);
                return;
            }
            if (gameStateManager.getKnownGold() === null) {
                logger.info(`[StrategyService] 跳过搜牌: 金币未确认，已刷新 ${rollCount} 次`);
                return;
            }
            if (this.unitPositionsDirty) {
                logger.info(`[StrategyService] 停止搜牌: 阵面待重扫，已刷新 ${rollCount} 次`);
                return;
            }
            const canImproveBoard = gameStateManager.getAvailableBoardSlots() > 0;
            // 先做当前可执行的搜买；只为真实空人口和能穿的装备留时间。
            const timeNeeded = desperate
                ? Math.max(3_300, shopRollTimeNeeded(true, canImproveBoard, this.actionableEquipCount()))
                : Math.max(plan ? CLOUD_ROLL_START_MS : 0, shopRollTimeNeeded(false, canImproveBoard, this.actionableEquipCount()));
            const timeLeft = this.planningTimeLeft();
            if (timeLeft < timeNeeded) {
                logger.info(
                    `[StrategyService] 停止搜牌: 备战余量约 ${Math.max(0, timeLeft)}ms，` +
                    `下一轮搜买及收尾需约 ${timeNeeded}ms，已刷新 ${rollCount} 次，金币 ${gameStateManager.getGold()}`
                );
                return;
            }
            const goldFloor = this.getEffectiveRollGoldFloor();
            if (!this.cloudPlan) {
                await this.retryPendingPurchase(this.canActInPlanning, goldFloor);
            } else if (this.pendingPurchase && (gameStateManager.getEmptyBenchSlotCount() > 0 ||
                gameStateManager.canUpgradeAfterBuy(this.pendingPurchase.champion))) {
                // 腾出的空间仍按本回合优先级分配，不让旧商店锁定的棋子插队。
                const result = await this.autoBuyFromShop(targetChampions, '刷新前补买', goldFloor, false);
                if (result === BuyResult.BOUGHT && gameStateManager.getAvailableBoardSlots() > 0) {
                    await this.optimizeBoard(targetChampions, false);
                }
            }
            // 暂存重试可能已经消耗 OCR、点击和确认时间；刷新前必须重新核算，
            // 不能沿用进入循环时的余量，否则最后一轮搜买会撞上战斗开始。
            const afterPendingTime = this.planningTimeLeft();
            if (afterPendingTime < timeNeeded) {
                logger.info(`[StrategyService] 停止搜牌: 暂存购买后仅剩约 ${Math.max(0, afterPendingTime)}ms，` +
                    `不足以完成下一轮搜买及收尾`);
                return;
            }
            if (this.unitPositionsDirty) return;
            if ((plan || desperate) && gameStateManager.getEmptyBenchSlotCount() <= 0 && !this.hasAffordableRollMerge(goldFloor)) {
                if (this.planningTimeLeft() >= timeNeeded + 1_800) await this.cleanBench(1, this.canActInPlanning, 1);
                if (gameStateManager.getEmptyBenchSlotCount() <= 0 || this.planningTimeLeft() < timeNeeded) {
                    logger.info(`[StrategyService] 停止搜牌: 无法在余量内安全腾位，金币 ${gameStateManager.getKnownGold() ?? '未知'}，已刷新 ${rollCount} 次`);
                    return;
                }
            }
            let abandonPending = false;
            if (this.pendingPurchase) {
                const pending = this.pendingPurchase;
                const nextShopUsable = gameStateManager.getEmptyBenchSlotCount() > 0 || this.hasAffordableRollMerge(goldFloor);
                const abandoned = plan?.sellPriority?.some(intent => intent.champion === pending.champion) ||
                    this.hasReachedStarTarget(pending.champion as ChampionKey);
                const card = gameStateManager.getShopUnits()[pending.slot];
                const buyableNow = card?.displayName === pending.champion &&
                    (gameStateManager.getEmptyBenchSlotCount() > 0 || gameStateManager.canUpgradeAfterBuy(pending.champion)) &&
                    (gameStateManager.getKnownGold() ?? -1) >= pending.price + goldFloor;
                if (!nextShopUsable || (!abandoned && (!desperate || buyableNow))) {
                    logger.info('[StrategyService] 暂存购买等待备战席空位，暂停刷新商店');
                    return;
                }
                abandonPending = true;
            }

            // 1. 判断是否需要/可以 D 牌
            const rolled = await this.executeRollStrategy(timeNeeded, abandonPending);
            if (!rolled) break;

            rollCount++;
            if (!this.canActInPlanning()) return;

            // 2. 刷新后，尝试购买
            const buyResult = await this.autoBuyFromShop(targetChampions, "D牌后购买", goldFloor);

            // 3. 根据购买结果决定下一步
            switch (buyResult) {
                case BuyResult.BOUGHT:
                    // 买到了棋子，重置空转计数，尝试优化棋盘
                    consecutiveNoBuyRolls = 0;
                    await this.optimizeBoard(targetChampions, !desperate || this.planningTimeLeft() >= 7_000);
                    continue;

                case BuyResult.BENCH_FULL:
                    if ((plan || desperate) && (!this.pendingPurchase || desperate) && this.hasAffordableRollMerge(goldFloor) &&
                        ++consecutiveNoBuyRolls < maxConsecutiveNoBuyRolls) continue;
                    logger.info(
                        `[StrategyService] 停止搜牌: 备战席已满，无法继续购买，已刷新 ${rollCount} 次，金币 ${gameStateManager.getKnownGold() ?? '未知'}`
                    );
                    return;

                case BuyResult.NOTHING_TO_BUY:
                    // 商店没有想买的棋子，累积空转次数
                    consecutiveNoBuyRolls++;
                    if (consecutiveNoBuyRolls >= maxConsecutiveNoBuyRolls) {
                        logger.info(
                            `[StrategyService] D牌提前停止：连续 ${consecutiveNoBuyRolls} 次刷新未购买任何棋子`
                        );
                        return;
                    }
                    break;
            }
        }

        if (rollCount > 0) {
            logger.info(`[StrategyService] D牌结束：共刷新 ${rollCount} 次`);
        }
    }

    private hasAffordableRollMerge(goldFloor: number): boolean {
        const gold = gameStateManager.getKnownGold();
        if (gold === null) return false;
        const owned = gameStateManager.getOwnedChampionNames();
        const candidates = new Map([...gameStateManager.getBoardUnitsWithLocation(),
            ...gameStateManager.getBenchUnitsWithIndex().map(({unit}) => unit)].map(({tftUnit}) => [tftUnit.displayName, tftUnit]));
        return [...candidates.values()].some(unit => gold >= goldFloor + SHOP_ROLL_COST + unit.price &&
            gameStateManager.canUpgradeAfterBuy(unit.displayName) &&
            this.analyzePurchaseDecision([unit], owned, this.targetChampionNames).length > 0);
    }

    /**
     * D 牌 (刷新商店) 策略
     * @description **只负责 D 牌本身**：判断是否该刷新、执行刷新、并更新商店快照。
     *              本方法不做任何买牌/卖牌/上棋逻辑。
     *
     * @returns 本次是否执行了 D 牌（刷新商店）。
     */
    private async executeRollStrategy(requiredMs = CLOUD_ROLL_START_MS, abandonPending = false): Promise<boolean> {
        if (!this.canActInPlanning() || this.unitPositionsDirty || this.planningTimeLeft() < requiredMs) return false;
        // 有暂存购买时不能刷新，否则商店里的目标棋子会被刷掉
        if (this.pendingPurchase && !abandonPending) return false;
        const gold = gameStateManager.getKnownGold();
        if (gold === null) {
            logger.info("[StrategyService] 跳过搜牌: 金币未确认");
            return false;
        }
        const plan = this.economyPlan();
        const desperate = this.getSurvivalRisk().desperate;
        if (plan || desperate) {
            const floor = desperate ? 0 : plan?.rollGoldFloor;
            if (floor == null || (!desperate && !plan?.maxRolls)) return false;
            if (gold < floor + SHOP_ROLL_COST + MIN_ROLL_PURCHASE_GOLD) {
                logger.info(`[StrategyService] 停止搜牌: 金币 ${gold}，不足以刷新、买牌并保留 ${floor} 金`);
                return false;
            }
            if (abandonPending && this.pendingPurchase) {
                await this.releasePendingPurchase(this.canActInPlanning, '本回合继续搜牌');
                if (this.pendingPurchase || !this.canActInPlanning() || this.planningTimeLeft() < requiredMs ||
                    (gameStateManager.getKnownGold() ?? 0) < floor + SHOP_ROLL_COST + MIN_ROLL_PURCHASE_GOLD) return false;
            }
            return await this.refreshShopAndVerify();
        }
        // =========================
        // "节点搜"策略（面向保前四）
        // =========================
        // 核心思想：
        // - 非关键节点：尽量不 D，靠自然商店+上人口吃经济
        // - 关键节点：集中花钱把"质量"抬上去（更稳定保血、保前四）
        //
        // 注意：这里的 threshold 表示"本回合最多 D 到剩多少金币为止"。
        // 例如 threshold=30 表示：金币 >= 32 才会继续 D 一次，保证 D 完还能剩 >=30。

        const stage = this.currentStage;
        const round = this.currentRound;

        let shouldRollThisRound = false;
        let threshold = 50;
        let reason = "";

        // 容错评估：没有容错时不再等关键节点，也不留利息，金币直接压到 0
        const risk = this.getSurvivalRisk();

        if (risk.desperate) {
            shouldRollThisRound = true;
            threshold = 0;
            reason = `没有容错，放手一搏（${risk.reason}）`;
        // 关键节点（可按需要继续加）：3-2 / 4-1 / 5-1
        } else if (stage === 3 && round === 2) {
            shouldRollThisRound = true;
            threshold = 30;
            reason = "3-2 节点搜（上 6 后补 2★稳血）";
        } else if (stage === 4 && round === 1) {
            shouldRollThisRound = true;
            threshold = 20;
            reason = "4-1 节点搜（上 7 后提升质量）";
        } else if (stage === 5 && round === 1) {
            shouldRollThisRound = true;
            threshold = 10;
            reason = "5-1 节点搜（上 8 后补强阵容）";
        } else if (stage >= 6) {
            // 决赛圈（通常只剩 4 人左右）：
            // 这时"利息"的边际收益很低，而"强度"决定你能不能苟到更高名次。
            // 所以允许把钱打干（仍然受 executeRollingLoop 的 maxRolls / 空转阈值保护）。
            shouldRollThisRound = true;
            threshold = 0;
            reason = "决赛圈（强度优先，允许打干）";
        }

        if (!shouldRollThisRound && !this.lossStreakRoll) {
            logger.info("[StrategyService] 跳过搜牌: 当前回合未触发本地搜牌策略");
            return false;
        }

        // 检查是否有大量对子：对子多时，D 一次"命中升星"的收益更高，可以更激进一点
        const ownedChampions = gameStateManager.getOwnedChampionNames();
        let pairCount = 0;
        for (const name of ownedChampions) {
            if (gameStateManager.getOneStarChampionCount(name) >= 2) {
                pairCount++;
            }
        }

        if (shouldRollThisRound && pairCount >= 2) {
            threshold = Math.max(0, threshold - 10);
            reason += ` + 对子(${pairCount})`;
        }

        // 连败止血：不是关键节点就按连败的力度来，是关键节点就取两者中更激进的
        if (this.lossStreakRoll) {
            threshold = shouldRollThisRound ? Math.min(threshold, this.lossStreakRoll.floor) : this.lossStreakRoll.floor;
            reason = reason ? `${reason} + ${this.lossStreakRoll.reason}` : this.lossStreakRoll.reason;
        }

        const currentGold = gameStateManager.getGold();

        // 保证 D 完还 >= threshold；即 currentGold >= threshold + 2 才能执行一次刷新
        if (currentGold < 2 || currentGold < threshold + 2) {
            logger.info(`[StrategyService] 停止搜牌: 金币 ${currentGold}，刷新需要 2，搜牌留金 ${threshold}`);
            return false;
        }

        logger.info(`[StrategyService] D牌: 当前金币 ${currentGold}，底线 ${threshold}，原因: ${reason}，执行刷新...`);

        return await this.refreshShopAndVerify();
    }

    private getEffectiveRollGoldFloor(): number {
        return this.getSurvivalRisk().desperate ? 0 : this.economyPlan()?.rollGoldFloor ?? 0;
    }

    private async refreshShopAndVerify(): Promise<boolean> {
        const gold = gameStateManager.getKnownGold();
        const before = gameStateManager.getShopUnits().map(unit => unit?.displayName);
        await tftOperator.refreshShop();
        await this.updateShopStateFromScreen();
        if (!this.canActInPlanning()) return false;
        const after = gameStateManager.getShopUnits();
        const actual = gameStateManager.getKnownGold();
        // 免费刷新也能通过变更后的可识别卡牌确认；不能用整个商店消失来证明刷新。
        const changed = after.some((unit, i) => unit && unit.displayName !== before[i]);
        if (after.some(Boolean) && (changed || (actual !== null && gold !== null && actual < gold))) return true;
        logger.warn(`[StrategyService] 刷新未确认，停止搜牌: 金币 ${gold ?? '未知'} → ${actual ?? '未知'}`);
        tftOperator.captureDiagnostic('roll-unconfirmed');
        return false;
    }

    private getBuyReason(unit: TFTUnit, targetChampions: Set<ChampionKey>): string {
        const name = unit.displayName as ChampionKey;
        if (this.cloudPlan?.buyPriority.includes(name)) return `云端买牌优先 #${this.cloudPlan.buyPriority.indexOf(name) + 1}`;
        if (gameStateManager.canUpgradeAfterBuy(name)) return '买入后预计立即合星';
        if (this.currentLineup ? this.getTargetChampions().some(champion => champion.name === name) : targetChampions.has(name)) return '当前目标阵容';
        if (gameStateManager.getBoardUnitsWithLocation().some(champion => champion.tftUnit.displayName === name)) return '场上棋子的升星材料';
        return '可补人口或提升场上组合';
    }

    /** 本地非紧急运营：只用已核实的闲置一星牌凑利息。 */
    private async sellForInterest(): Promise<void> {
        if (!this.currentLineup || !this.canActInPlanning() || this.unitPositionsDirty || this.getSurvivalRisk().desperate) return;
        const gold = gameStateManager.getKnownGold();
        if (gold === null || gold >= 50 || gold % 10 < 8) return;
        const goal = Math.floor(gold / 10 + 1) * 10;
        const protections = this.getBenchProtections();
        const candidates = this.getBenchSaleCandidates(protections).filter(({unit}) => unit.starLevel === 1);
        if (candidates.reduce((sum, {unit}) => sum + unit.tftUnit.price, 0) < goal - gold) return;
        for (const {index, unit} of candidates.slice(0, 2)) {
            const current = gameStateManager.getKnownGold();
            if (current === null || current >= goal || !this.canActInPlanning() || this.unitPositionsDirty) break;
            if (this.benchKeepReason(unit, protections) || !await this.sellVerifiedBenchUnit(index, unit, this.canActInPlanning)) continue;
            logger.info(`[StrategyService] 卖出闲置棋子凑利息: ${unit.tftUnit.displayName}，金币 ${current} → ${gameStateManager.getKnownGold() ?? '未知'}`);
        }
    }

    /**
     * 调整站位
     * @description 优先按阵容配置里的推荐位置摆；没有配置时按前排/后排分区，
     *              后排核心默认站角落（C1/C2/C6/C7），避免所有人挤在中间。
     *              一次只调整一个棋子，避免连续拖拽把备战时间吃满。
     */
    private async adjustPositions(): Promise<void> {
        if (!this.canActInPlanning() || this.unitPositionsDirty) return;
        const boardUnits = gameStateManager.getBoardUnitsWithLocation();
        if (boardUnits.length === 0) return;

        logger.debug("[StrategyService] 检查站位...");

        const emptyLocations = gameStateManager.getEmptyBoardLocations();
        const isAvailable = (location: BoardLocation, current: BoardLocation): boolean =>
            location === current || emptyLocations.includes(location);

        const cloudOrder = new Map(this.cloudPlan?.positioning.map(({champion}, index) => [champion, index]));
        if (cloudOrder.size > 0) boardUnits.sort((a, b) =>
            (cloudOrder.get(a.tftUnit.displayName) ?? Infinity) - (cloudOrder.get(b.tftUnit.displayName) ?? Infinity));
        for (const unit of boardUnits) {
            const name = unit.tftUnit.displayName;
            const range = getChampionRange(name as ChampionKey) ?? 1;
            const isMelee = range <= 2;
            const currentRow = parseInt(unit.location.split('_')[0].replace('R', ''));
            const isCore = this.isCoreChampion(name);

            const recommended = this.getLineupRecommendedPosition(name);
            const recommendedRow = recommended ? parseInt(recommended.split('_')[0].replace('R', '')) : null;

            // AI 接管：云端可以覆盖近战/远程判断，指定这个棋子站前排还是后排；
            // 没有云端指定时，阵容推荐位置的半场优先于射程判断。
            const cloudRole = this.cloudPlan?.positioning.find(item => item.champion === name)?.role;
            const preferFront = cloudRole
                ? cloudRole === 'frontline'
                : recommendedRow !== null ? recommendedRow <= 2 : isMelee;

            const recommendedFitsHalf = recommended !== null && recommendedRow !== null &&
                (preferFront ? recommendedRow <= 2 : recommendedRow > 2);

            let needsMove = false;
            let targetLoc: BoardLocation | undefined;

            // 1) 核心有阵容推荐位置，且当前不在该位置：优先挪过去
            if (isCore && recommended && recommendedFitsHalf &&
                isAvailable(recommended, unit.location) && unit.location !== recommended) {
                needsMove = true;
                targetLoc = recommended;
            }

            // 2) 前后排站错了：必须挪
            if (!needsMove) {
                if (preferFront && currentRow > 2) needsMove = true;
                if (!preferFront && currentRow <= 2) needsMove = true;
            }

            // 3) 后排核心没有推荐位置时，默认站角落，不要全挤中间
            if (!needsMove && !preferFront && isCore && !recommended) {
                const cornerColumns = ['C1', 'C2', 'C6', 'C7'];
                const alreadyInCorner = cornerColumns.some(column => unit.location.endsWith(column));
                const cornerEmpty = emptyLocations.some(location => {
                    const row = parseInt(location.split('_')[0].replace('R', ''));
                    return row > 2 && cornerColumns.some(column => location.endsWith(column));
                });
                if (!alreadyInCorner && cornerEmpty) needsMove = true;
            }

            if (!needsMove) continue;

            const target = targetLoc ?? this.findBestPositionForUnit(unit);
            if (!target || target === unit.location) continue;
            if (gameStateManager.getSlotMeta(unit.location) && !gameStateManager.isSlotVerified(unit.location)) {
                logger.debug(`[StrategyService] 调整站位跳过未验证棋子: ${name}@${unit.location}`);
                return;
            }

            logger.info(
                `[StrategyService] 调整站位${cloudRole ? '(云端指定)' : ''}: ` +
                `${name} (${unit.location} -> ${target})`
            );
            const moved = await tftOperator.moveBoardToBoard(unit.location, target, this.canActInPlanning);
            if (!moved) {
                logger.warn(`[StrategyService] 调整站位未生效: ${name} (${unit.location} -> ${target})`);
                return;
            }
            // 同步更新 GameStateManager 状态
            gameStateManager.moveBoardToBoard(unit.location, target);
            await sleep(500);
            return; // 一次只调整一个
        }
    }

    /**
     * 装备策略 (合成与穿戴)
     * @description
     * 1. 内部自动判断是否满足执行条件（战斗中/装备栏空等情况会跳过）
     * 2. 循环执行，直到没有可执行的操作（防止因索引变化导致错误）
     * 3. 优先给核心英雄分配最佳装备
     * 4. 如果核心英雄不在场，给"打工仔"（非目标阵容棋子）分配装备，保住血量
     * 5. 考虑装备合成逻辑
     *
     * @returns 是否执行了装备策略（用于日志/调试）
     */
    private async executeEquipStrategy(maxOperations = 10, allowRework = true): Promise<boolean> {
        if (this.unitPositionsDirty) return false;
        if (!this.canActInPlanning()) return false;
        // 先判断是否满足执行条件
        const gate = this.getEquipStrategyGateDecision();
        if (!gate.should) {
            logger.debug(`[StrategyService] 跳过装备策略：${gate.reason}`);
            return false;
        }

        logger.info(`[StrategyService] 执行装备策略：${gate.reason}`);

        // 同一回合最多拆 1 次；一个回合内可能多次调用装备策略（捡到法球后重跑），额度不重复重置。
        // 拆卸 + 放回涉及多次拖拽/右键，额度太大容易把整个备战时间吃满。
        const roundKey = this.getCurrentStageText();
        if (this.equipmentTransferRound !== roundKey) {
            this.equipmentTransferRound = roundKey;
            this.equipmentTransferAttempts.clear();
            this.equipmentTransferCount = 0;
        }

        let operationCount = 0;

        while (operationCount < maxOperations && this.canActInPlanning() &&
            (!this.cloudPlan || this.planningTimeLeft() >= 2_200)) {
            const rawEquipments = gameStateManager.getEquipments();
            if (rawEquipments.length === 0) break;

            // 跳过"特殊道具"（拆卸器/重铸器等），这些不是给棋子"穿戴"的装备。
            // 幸运装备宝箱要单独处理；只剩箱子时也要进入循环把它用掉。
            const equipments = rawEquipments.filter(e => this.isWearableEquipmentName(e.name));
            const hasLuckyChest = this.hasUsableLuckyItemChest(rawEquipments);
            if (equipments.length === 0 && !hasLuckyChest &&
                !this.findRemoverInBag() && !this.hasReforgeCandidate()) {
                break;
            }

            let actionTaken = false;

            // 0) 幸运装备宝箱：越早用越好（武器库装备是按核心定制的），
            //    拖到目标棋子身上 → 点武器库里的推荐装备。
            if (hasLuckyChest) {
                actionTaken = await this.tryUseLuckyItemChest(rawEquipments);
            }

            // 0.1) 云端指定的装备分配：优先按计划执行，哪怕不是阵容核心装
            if (!actionTaken && (this.cloudPlan?.equipFor.length ?? 0) > 0) {
                actionTaken = await this.executeCloudEquipPlan(equipments);
            }

            const coreChampions = this.getCoreChampions();

            // 0.5) 装备穿错了棋子、背包里又有拆卸器：拆下来转移给真正需要的人
            if (!actionTaken && allowRework) {
                actionTaken = await this.tryTransferEquipment(coreChampions);
            }

            // 1) 再尝试"核心装合成/成装直上"（优先级最高；已经执行过其它装备动作就跳过）
            if (!actionTaken) {
                // 建立装备背包的快照（用于模拟合成可行性；真实消耗由 GameStateManager.removeEquipment 维护）
                const bagSnapshot = new Map<string, number>();
                for (const equip of equipments) {
                    bagSnapshot.set(equip.name, (bagSnapshot.get(equip.name) || 0) + 1);
                }

                for (const config of coreChampions) {
                    const desiredItems: string[] = [];
                    if (config.items) {
                        desiredItems.push(...config.items);
                    }
                    if (desiredItems.length === 0) continue;

                    for (const itemName of desiredItems) {
                        // 目标单位的选择需要"按装备动态决定"：
                        // - 核心在场：一定返回核心
                        // - 核心不在场：返回更合适的打工仔（会参考装备的前排/后排倾向）
                        const targetWrapper = this.findUnitForEquipment(config.name, itemName);
                        if (!targetWrapper) continue;

                        // 装备已满 / 已有同名装备 / 窃贼手套目标有装备 → 跳过
                        if (!this.canUnitTakeItem(targetWrapper.unit, itemName)) continue;

                        // A) 背包有成装 → 直接给
                        if ((bagSnapshot.get(itemName) || 0) > 0) {
                            logger.info(
                                `[StrategyService] 发现成装 ${itemName}，给 ${targetWrapper.isCore ? '核心' : '打工'}: ${targetWrapper.unit.tftUnit.displayName}`
                            );
                            const equipped = await this.equipItemToUnit(itemName, targetWrapper.unit.location);
                            if (!equipped) continue;
                            actionTaken = true;
                            break;
                        }

                        // B) 能合成核心装 → 合成并给
                        const synthesis = this.checkSynthesis(itemName, bagSnapshot);
                        if (synthesis) {
                            logger.info(
                                `[StrategyService] 合成 ${itemName} (${synthesis.component1} + ${synthesis.component2}) ` +
                                `给 ${targetWrapper.isCore ? '核心' : '打工'}: ${targetWrapper.unit.tftUnit.displayName}`
                            );
                            const synthesized = await this.synthesizeAndEquip(
                                synthesis.component1,
                                synthesis.component2,
                                targetWrapper.unit.location,
                                itemName  // 传入合成后的装备名称
                            );
                            if (!synthesized) continue;
                            actionTaken = true;
                            break;
                        }
                    }

                    if (actionTaken) break;
                }
            }

            // 2) 重铸垃圾成装：把阵容不需要的成装集中到一个空装棋子身上随机重铸
            //    放在核心装之后、随便挂装备之前，避免把垃圾成装当普通装备穿掉。
            if (!actionTaken && allowRework) {
                actionTaken = await this.tryReforgeJunkItems();
            }

            // 3) 如果没有核心装可做：把背包里的装备尽快"合理地"挂出去（保前四：即时战力）
            if (!actionTaken && equipments.length > 0) {
                // 3.1 优先选择一个"基础散件"（formula 为空）；没有散件就随便取一个可穿戴装备
                const component = equipments.find(e => {
                    const data = getCurrentEquipData()[e.name as EquipKey];
                    return data && (data.formula ?? "") === "";
                });

                const itemToEquip = component?.name ?? equipments[0].name;

                // 3.2 根据"散件构成"推断它更适合前排/后排，并按倾向找一个更合适的穿戴目标
                const targetLocation = this.findBestEquipmentTargetLocation(itemToEquip, coreChampions);

                if (targetLocation) {
                    const kind = this.supportsItemRoleMatching()
                        ? [...this.getItemAffinities(itemToEquip)].join('/')
                        : this.getEquipmentRolePreference(itemToEquip);
                    logger.info(`[StrategyService] 装备上场(${kind || 'any'}): ${itemToEquip} -> ${targetLocation}`);
                    const equipped = await this.equipItemToUnit(itemToEquip, targetLocation);
                    if (equipped) actionTaken = true;
                }
            }

            if (!actionTaken) {
                break;
            }

            operationCount++;
            await sleep(100);
        }

        return true;  // 成功执行了装备策略
    }

    /** 拆卸类道具：可以把棋子身上的装备拆回装备栏，用于重新分配 */
    private static readonly REMOVER_ITEM_NAMES = new Set([
        '装备拆卸器', '金质装备拆卸器', '金制拆卸器', '金制装备拆卸器',
    ]);

    /** 本回合已经尝试过的拆卸转移（source|item），避免反复拆同一个棋子 */
    private equipmentTransferAttempts = new Set<string>();

    /** 本回合最多用几次拆卸器，防止把装备栏拆爆 */
    private equipmentTransferCount = 0;

    /** 拆卸记录所属的回合（同一回合内被多次调用执行装备策略时不再重置额度） */
    private equipmentTransferRound = '';
    private readonly equipRetryAfter = new Map<string, number>();

    private isRemoverItemName(name: string): boolean {
        return StrategyService.REMOVER_ITEM_NAMES.has(name);
    }

    /** 装备栏里第一个拆卸器 */
    private findRemoverInBag(): IdentifiedEquip | null {
        return gameStateManager.getEquipments().find(equip => this.isRemoverItemName(equip.name)) ?? null;
    }

    /** 是否重铸器类道具 */
    private isReforgerItemName(name: string): boolean {
        return REFORGER_ITEM_NAMES.has(name);
    }

    /** 装备栏里第一个重铸器 */
    private findReforgerInBag(): IdentifiedEquip | null {
        return gameStateManager.getEquipments().find(equip => this.isReforgerItemName(equip.name)) ?? null;
    }

    /**
     * 当前阵容需要的装备名（核心的推荐装 + 当前人口阶段棋子的推荐装）
     * @description 不在这个集合里的成装视为"阵容不需要的垃圾成装"
     */
    private getDesiredItemNames(): Set<string> {
        const desired = new Set<string>();
        if (!this.currentLineup) return desired;

        const active = this.getStageConfigForLevel(gameStateManager.getLevel());
        const activeNames = new Set((active?.champions ?? []).map(config => config.name));
        const configs: ChampionConfig[] = [
            ...(active?.champions ?? []),
            ...(this.currentLineup.finalComp?.champions ?? []),
            ...(this.currentLineup.stages.level8?.champions ?? []),
            ...(this.currentLineup.stages.level9?.champions ?? []),
            ...(this.currentLineup.stages.level10?.champions ?? []),
            ...(this.currentLineup.stages.level7?.champions ?? []),
            ...(this.currentLineup.stages.level6?.champions ?? []),
            ...(this.currentLineup.stages.level5?.champions ?? []),
            ...(this.currentLineup.stages.level4?.champions ?? []),
        ];

        for (const config of configs) {
            // 只统计核心和当前人口阶段真正会用的棋子，避免把打工仔的旧装备算进来
            if (!config.isCore && !activeNames.has(config.name)) continue;
            for (const item of config.items ?? []) desired.add(item);
        }
        return desired;
    }

    /**
     * 是否是值得重铸的"垃圾成装"
     * @description 只重铸成装（散件留着合成），并跳过纹章/冠冕/光明/神器/窃贼手套等特殊装备；
     *              阵容需要的装备、当前棋子已经穿着的装备不会进入这个判断。
     */
    private isReforgeableJunk(itemName: string): boolean {
        // 阵容还没锁定时不知道什么装备有用，不要乱重铸
        if (!this.currentLineup) return false;
        const desired = this.getDesiredItemNames();
        if (desired.size === 0) return false;

        const data = getCurrentEquipData()[itemName as EquipKey];
        if (!data || !data.formula) return false;
        if (!this.isWearableEquipmentName(itemName)) return false;
        if (this.isThiefGloves(itemName)) return false;
        if (REFORGE_PROTECTED_KEYWORDS.some(keyword => itemName.includes(keyword))) return false;
        return !desired.has(itemName);
    }

    /**
     * 找一个 0 装备的棋子当"垃圾桶"，用来先把背包里的垃圾成装穿上去再重铸
     * @description 优先非核心、低费、低星，尽量不占用主 C 的装备格。
     */
    private findReforgeCollector(): BoardUnit | null {
        const units = gameStateManager.getBoardUnitsWithLocation().filter(unit => unit.equips.length === 0);
        if (units.length === 0) return null;

        const score = (unit: BoardUnit): number =>
            (this.isCoreChampion(unit.tftUnit.displayName) ? 1000 : 0) +
            unit.tftUnit.price * 10 + unit.starLevel;
        return [...units].sort((a, b) => score(a) - score(b))[0];
    }

    /**
     * 找场上已经"全身都是垃圾成装"的棋子
     * @description 这种棋子可以直接重铸，不需要再从背包里搬装备。
     */
    private findJunkOnlyBoardUnit(): BoardUnit | null {
        const units = gameStateManager.getBoardUnitsWithLocation()
            .filter(unit => unit.equips.length > 0)
            .filter(unit => unit.equips.every(equip => this.isReforgeableJunk(equip.name)));
        if (units.length === 0) return null;

        // 装备越多收益越大；同数量优先非核心
        return [...units].sort((a, b) =>
            b.equips.length - a.equips.length ||
            Number(this.isCoreChampion(a.tftUnit.displayName)) - Number(this.isCoreChampion(b.tftUnit.displayName))
        )[0];
    }

    /** 当前是否存在可执行的重铸（有重铸器 + 背包或场上存在垃圾成装） */
    private hasReforgeCandidate(): boolean {
        if (!this.findReforgerInBag()) return false;
        if (gameStateManager.getEquipments().some(equip => this.isReforgeableJunk(equip.name))) return true;
        return this.findJunkOnlyBoardUnit() !== null;
    }

    /**
     * 把阵容不需要的成装集中到一个空装棋子身上，再用重铸器随机重铸回装备栏
     * @description 每回合最多执行一次；核心装和可合成装优先，垃圾成装最后处理。
     */
    private async tryReforgeJunkItems(): Promise<boolean> {
        if (!this.canActInPlanning()) return false;
        const reforger = this.findReforgerInBag();
        if (!reforger) return false;

        const roundKey = this.getCurrentStageText();
        if (this.reforgeRound !== roundKey) {
            this.reforgeRound = roundKey;
            this.reforgeCount = 0;
        }
        if (this.reforgeCount >= MAX_REFORGE_PER_ROUND) return false;

        // 1) 场上已经有"全身垃圾成装"的棋子：直接重铸
        const junkUnit = this.findJunkOnlyBoardUnit();
        if (junkUnit) {
            return this.useReforgerOnUnit(
                junkUnit.location,
                junkUnit.equips.map(equip => equip.name),
                reforger.name,
            );
        }

        // 2) 背包里有垃圾成装：找一个 0 装备棋子当垃圾桶，先穿上去再重铸
        const bagJunk = gameStateManager.getEquipments()
            .filter(equip => this.isReforgeableJunk(equip.name))
            .map(equip => equip.name);
        if (bagJunk.length === 0) return false;

        const collector = this.findReforgeCollector();
        if (!collector) {
            logger.debug("[StrategyService] 有垃圾成装，但场上没有 0 装备棋子可用来重铸，跳过");
            return false;
        }

        const toEquip = bagJunk.slice(0, 3);
        for (const itemName of toEquip) {
            const current = gameStateManager.getBoardUnitsWithLocation()
                .find(unit => unit.location === collector.location);
            if (!current || !this.canUnitTakeItem(current, itemName)) break;
            const equipped = await this.equipItemToUnit(itemName, collector.location);
            if (!equipped) {
                logger.warn(`[StrategyService] 重铸前穿戴垃圾装备失败: ${itemName} -> ${collector.location}`);
                return false;
            }
        }

        const equippedUnit = gameStateManager.getBoardUnitsWithLocation()
            .find(unit => unit.location === collector.location);
        if (!equippedUnit || equippedUnit.equips.length === 0) return false;

        return this.useReforgerOnUnit(
            collector.location,
            equippedUnit.equips.map(equip => equip.name),
            reforger.name,
        );
    }

    /**
     * 对指定棋子使用重铸器，并同步装备栏/棋子状态
     * @param location 目标棋子
     * @param itemNames 预期被重铸的装备（仅用于日志）
     * @param reforgerName 重铸器在装备栏里的名称
     */
    private async useReforgerOnUnit(
        location: BoardLocation,
        itemNames: string[],
        reforgerName: string,
    ): Promise<boolean> {
        if (!this.canActInPlanning()) return false;
        const beforeCount = gameStateManager.getEquipments().filter(equip => equip.name === reforgerName).length;
        const index = gameStateManager.findEquipmentSlotIndex(reforgerName);
        if (index < 0 || beforeCount <= 0) return false;

        logger.info(`[StrategyService] 重铸垃圾装备: ${itemNames.join('、') || '无'} @ ${location}`);
        await tftOperator.equipToBoardUnit(index, location);
        await sleep(900);

        let afterEquips = await tftOperator.getEquipInfo();
        // 装备栏读完为空时可能是识别失败，稍等再读一次
        if (afterEquips.length === 0) {
            await sleep(500);
            afterEquips = await tftOperator.getEquipInfo();
        }

        const afterCount = afterEquips.filter(equip => equip.name === reforgerName).length;
        if (afterEquips.length > 0 && afterCount >= beforeCount) {
            logger.warn(`[StrategyService] 重铸器没有生效，跳过 (${reforgerName} 仍有 ${afterCount} 个)`);
            return false;
        }

        // 装备栏有结果就同步；完全读不到时先按空处理，下一次 refreshGameState 会重新识别
        gameStateManager.updateEquipments(afterEquips);

        // 重铸后目标棋子应该变成 0 件装备，用详情面板确认结果
        try {
            const unit = await tftOperator.getBoardUnitAt(location);
            if (unit) {
                gameStateManager.updateBoardUnitEquips(location, unit.equips);
                logger.info(
                    `[StrategyService] 重铸完成: ${itemNames.join('、')} -> ` +
                    `${unit.equips.map(equip => equip.name).join('、') || '已回到装备栏'}`
                );
            }
        } catch (error) {
            logger.debug(`[StrategyService] 重铸后同步棋子装备失败: ${error instanceof Error ? error.message : error}`);
        }

        this.reforgeCount++;
        return true;
    }

    /**
     * 按云端计划给装备
     * @description 只处理装备栏里已有、或穿在别人身上且能用拆卸器转移的装备；
     *              目标必须还在场上、装备未满且没有同名装备。
     */
    private async executeCloudEquipPlan(equipments: IdentifiedEquip[]): Promise<boolean> {
        const pairs = this.cloudPlan?.equipFor ?? [];
        if (pairs.length === 0) return false;

        const board = gameStateManager.getBoardUnitsWithLocation();
        for (const pair of pairs) {
            const target = board.find(unit =>
                unit.tftUnit.displayName === pair.champion &&
                this.canUnitTakeItem(unit, pair.item) &&
                this.scoreItemForChampion(pair.item, unit) > 0);
            if (!target) {
                const candidate = board.find(unit =>
                    unit.tftUnit.displayName === pair.champion && this.canUnitTakeItem(unit, pair.item));
                if (candidate) {
                    logger.debug(`[AI接管] 跳过定位不匹配的云端装备: ${pair.item} -> ${pair.champion}`);
                }
                continue;
            }
            // 目标身份不确认时不给装备，避免把装备穿到历史推断的棋子上。
            if (gameStateManager.getSlotMeta(target.location) && !gameStateManager.isSlotVerified(target.location)) {
                logger.debug(`[AI接管] 跳过未验证的装备目标: ${pair.item} -> ${pair.champion}@${target.location}`);
                continue;
            }

            if (equipments.some(equip => equip.name === pair.item)) {
                logger.info(`[AI接管] 按云端计划给装备: ${pair.item} -> ${pair.champion}`);
                if (await this.equipItemToUnit(pair.item, target.location)) return true;
                continue;
            }

            // 装备不在背包：如果穿在别的棋子上，尝试用拆卸器转移
            if (await this.tryTransferItemWithRemover(pair.item, target.location, board)) return true;
        }
        return false;
    }

    /**
     * 使用幸运装备宝箱（普通/光明版）
     * @description
     * 1. 选一个还有装备格的核心棋子（没有核心时用场上价值最高的棋子）
     * 2. 把箱子从装备栏拖到该棋子身上，游戏会弹出"推荐装备武器库"
     * 3. 点武器库里的卡牌（四选一）完成选择
     * 4. 确认箱子从装备栏消失，再用详情面板同步目标棋子的实际装备
     *
     * 武器库卡牌和锻造器选择界面使用同一套四选一布局，所以复用 forgeCardSlot。
     * 卡片里的具体装备暂时不做识别：四件都是该棋子的推荐装，点中间偏左一张即可。
     *
     * @returns 是否确认用掉了至少一个宝箱
     */
    private async tryUseLuckyItemChest(equipments: IdentifiedEquip[]): Promise<boolean> {
        if (!this.canActInPlanning()) return false;
        const chest = this.findLuckyItemChest(equipments);
        if (!chest) return false;

        const target = this.findLuckyChestTarget();
        if (!target) {
            logger.debug("[StrategyService] 有幸运装备宝箱，但场上没有还能带装备的棋子，先留着");
            return false;
        }

        const beforeCount = equipments.filter(equip => equip.name === chest.name).length;
        const index = gameStateManager.findEquipmentSlotIndex(chest.name);
        if (index < 0 || beforeCount <= 0) return false;

        logger.info(
            `[StrategyService] 使用${chest.name} -> ${target.tftUnit.displayName}(${target.location})，` +
            `打开推荐装备武器库`
        );
        const submitted = await tftOperator.equipToBoardUnit(index, target.location);
        if (!submitted) {
            logger.warn(`[StrategyService] ${chest.name} 拖拽未完整提交，本次跳过`);
            return false;
        }

        // 等武器库弹出（拖到棋子身上后约 0.5~1 秒）
        await sleep(800);
        if (!this.canActInPlanning()) return false;

        // 四选一：点第 2 张卡（x=559, y=670）。四件都是按该棋子推荐装定制的，
        // 先选一张保证箱子不会浪费；后续可以接入装备图标识别再做最优选择。
        const pick = forgeCardSlot.SLOT_2;
        logger.info(`[StrategyService] 武器库四选一：点击 (${pick.x}, ${pick.y})`);
        await mouseController.clickAt(pick, MouseButtonType.LEFT);
        await sleep(700);

        // 以装备栏里的宝箱数量是否减少确认已经用掉
        let afterEquips = await tftOperator.getEquipInfo();
        if (afterEquips.length === 0) {
            await sleep(400);
            afterEquips = await tftOperator.getEquipInfo();
        }
        const afterCount = afterEquips.filter(equip => equip.name === chest.name).length;
        if (afterEquips.length > 0) gameStateManager.updateEquipments(afterEquips);

        if (afterEquips.length > 0 && afterCount >= beforeCount) {
            logger.warn(`[StrategyService] ${chest.name} 没有用掉（仍有 ${afterCount} 个），可能武器库没打开`);
            return false;
        }

        // 读出目标棋子实际多出来的装备，避免后续判断还以为它有空格
        try {
            const unit = await tftOperator.getBoardUnitAt(target.location);
            if (unit) gameStateManager.updateBoardUnitEquips(target.location, unit.equips);
        } catch (error) {
            logger.debug(
                `[StrategyService] 宝箱选择后同步棋子装备失败: ${error instanceof Error ? error.message : error}`
            );
        }

        logger.info(`[StrategyService] ${chest.name} 已使用，装备栏剩余 ${afterEquips.length} 件`);
        return true;
    }

    /**
     * 用拆卸器把穿错位置的装备转移给真正需要它的棋子
     * @description 优先满足云端 equipFor，其次满足阵容核心的推荐装备。
     *              只从非核心棋子身上拆，避免拆掉自己主 C 的装备。
     */
    private async tryTransferEquipment(coreChampions: ChampionConfig[]): Promise<boolean> {
        if (!this.findRemoverInBag()) return false;

        const board = gameStateManager.getBoardUnitsWithLocation();
        // 不从任何阵容目标棋子身上拆装备：优先找打工仔/杂鱼
        const protectedNames = new Set<string>(coreChampions.map(config => config.name));
        for (const name of this.targetChampionNames) protectedNames.add(name);

        // a) 云端指定了装备目标
        for (const pair of this.cloudPlan?.equipFor ?? []) {
            const target = board.find(unit =>
                unit.tftUnit.displayName === pair.champion &&
                this.canUnitTakeItem(unit, pair.item) &&
                this.scoreItemForChampion(pair.item, unit) > 0);
            if (!target) continue;
            if (await this.tryTransferItemWithRemover(pair.item, target.location, board, protectedNames)) return true;
        }

        // b) 阵容核心的推荐装备穿在打工仔身上
        for (const config of coreChampions) {
            if (!config.items || config.items.length === 0) continue;
            const target = board.find(unit => unit.tftUnit.displayName === config.name && unit.equips.length < 3);
            if (!target) continue;
            for (const itemName of config.items) {
                if (!this.canUnitTakeItem(target, itemName)) continue;
                if (await this.tryTransferItemWithRemover(itemName, target.location, board, protectedNames)) return true;
            }
        }

        return false;
    }

    /** 在棋盘上找到穿着某件装备、且可以被拆卸的非核心单位 */
    private findEquipmentHolder(itemName: string, targetLocation: BoardLocation, board: BoardUnit[], protectedNames: Set<string>): BoardUnit | null {
        return board.find(unit =>
            unit.location !== targetLocation &&
            unit.equips.some(equip => equip.name === itemName) &&
            !protectedNames.has(unit.tftUnit.displayName)) ?? null;
    }

    /**
     * 用拆卸器把一件装备从持有者身上拆下来，再穿给目标
     * @description 拆卸器会拆下持有者的全部装备。为了不浪费：
     *              1. 先确认目标能穿下这件装备；
     *              2. 拆下后把目标装备给新棋子；
     *              3. 其余装备立即穿回原棋子（它现在空出来了）。
     *              如果给新棋子这一步失败，也会把装备全部放回原棋子。
     * @returns 是否完成了转移
     */
    private async tryTransferItemWithRemover(
        itemName: string,
        targetLocation: BoardLocation,
        board: BoardUnit[],
        protectedNames: Set<string> = new Set(),
    ): Promise<boolean> {
        const remover = this.findRemoverInBag();
        if (!remover) return false;

        if (!this.canActInPlanning()) return false;
        const target = board.find(unit => unit.location === targetLocation);
        const source = this.findEquipmentHolder(itemName, targetLocation, board, protectedNames);
        if (!source || !target || !this.canUnitTakeItem(target, itemName)) return false;
        if (source.equips.some(equip => this.isThiefGloves(equip.name))) return false;
        if (gameStateManager.getEquipments().length + source.equips.length > 10 ||
            this.planningTimeLeft() < 4000 + source.equips.length * 2300) return false;
        if (this.equipmentTransferCount >= 1) return false;

        // 同一个棋子的同一件装备本回合只尝试一次，失败就留给下一回合
        const attemptKey = `${source.location}|${itemName}`;
        if (this.equipmentTransferAttempts.has(attemptKey)) return false;
        this.equipmentTransferAttempts.add(attemptKey);

        // 记录拆卸前的装备清单，拆卸后按这份清单把除目标外的装备还回去
        const sourceItems = source.equips.map(equip => equip.name);
        if (!sourceItems.includes(itemName)) return false;

        this.equipmentTransferCount++;
        logger.info(
            `[AI接管] 用 ${remover.name} 从 ${source.tftUnit.displayName}(${source.location}) ` +
            `拆下 ${sourceItems.join('、')}，把 ${itemName} 转移给 ${targetLocation}`
        );
        const returned = await this.useRemoverOnUnit(source);
        if (returned.length === 0) return false;
        // 有缺件时先恢复当前已找到的装备，等下一次扫描再分配剩余装备。
        if (returned.length !== sourceItems.length) {
            await this.restoreItemsToSource(returned, source.location);
            return false;
        }

        // 目标装备优先给新棋子
        if (!await this.equipItemToUnit(itemName, targetLocation)) {
            logger.warn(`[AI接管] ${itemName} 没能穿给 ${targetLocation}，把装备全部放回原棋子`);
            await this.restoreItemsToSource(sourceItems, source.location);
            return false;
        }

        // 其余装备立刻穿回原棋子，避免拆下来堆在装备栏里浪费
        const restItems = [...returned];
        restItems.splice(restItems.indexOf(itemName), 1);
        if (restItems.length > 0) {
            logger.info(
                `[AI接管] 把拆下来的其余装备放回 ${source.tftUnit.displayName}: ${restItems.join('、')}`
            );
            await this.restoreItemsToSource(restItems, source.location);
        }
        return true;
    }

    /** 把拆下来的装备尽量穿回原棋子（失败时留在装备栏，后续装备策略会继续分配） */
    private async restoreItemsToSource(itemNames: string[], sourceLocation: BoardLocation): Promise<void> {
        for (const name of itemNames) {
            // 连续放回多件装备时不逐件右键读详情，减少 UI 遮挡和耗时
            if (!await this.equipItemToUnit(name, sourceLocation, {syncDetail: false})) {
                logger.warn(`[AI接管] ${name} 没能放回 ${sourceLocation}，留在装备栏等待后续分配`);
            }
        }
    }

    /**
     * 对棋盘单位使用拆卸器，把装备拆回装备栏
     * @description 用装备栏数量和目标棋子详情双重确认，没有拆下任何装备时返回 false
     */
    private async useRemoverOnUnit(unit: BoardUnit): Promise<string[]> {
        const remover = this.findRemoverInBag();
        if (!remover || !this.canActInPlanning()) return [];
        const equipIndex = gameStateManager.findEquipmentSlotIndex(remover.name);
        if (equipIndex === -1) return [];

        const beforeItems = unit.equips.map(equip => equip.name);
        const bagCounts = () => {
            const counts = new Map<string, number>();
            for (const {name} of gameStateManager.getEquipments()) counts.set(name, (counts.get(name) ?? 0) + 1);
            return counts;
        };
        const beforeBag = bagCounts();
        await tftOperator.equipToBoardUnit(equipIndex, unit.location);

        let returned: string[] = [];
        for (const settleMs of [900, 350, 350, 500]) {
            await sleep(settleMs);
            if (!this.canActInPlanning()) return [];
            await this.updateEquipStateFromScreen();
            const after = bagCounts();
            returned = beforeItems.filter(name => {
                const count = after.get(name) ?? 0;
                if (count <= (beforeBag.get(name) ?? 0)) return false;
                after.set(name, count - 1);
                return true;
            });
            if (returned.length === beforeItems.length) {
                gameStateManager.updateBoardUnitEquips(unit.location, []);
                logger.info(`[AI接管] 拆卸确认，${unit.tftUnit.displayName} 的 ${returned.length} 件装备已回到装备栏`);
                return returned;
            }
        }

        if (this.canActInPlanning()) await this.syncBoardUnitEquips(unit.location);
        logger.warn("[AI接管] 拆卸后装备栏仅确认 " + returned.length + "/" + beforeItems.length + " 件，恢复已找到的装备");
        return returned;
    }

    /**
     * 寻找适合穿戴装备的单位
     * @param coreChampionName 核心英雄名字
     * @returns { unit: BoardUnit, isCore: boolean } | null
     * @description
     * 1. 优先找场上的 Core Champion
     * 2. 如果没找到，找场上的 "打工仔" (非 Target Champion)
     * 3. 打工仔选择标准：2星优先 > 费用高优先
     */
    private findUnitForEquipment(coreChampionName: string, itemName?: string): { unit: BoardUnit, isCore: boolean } | null {
        const boardUnits = gameStateManager.getBoardUnitsWithLocation();

        // 1. 找 Core（核心在场时，优先给核心；不做"前排/后排"限制，避免与阵容配置冲突）
        //    窃贼手套例外：只能给 0 装备棋子，核心身上已有装备时自动去找打工仔
        const coreUnits = boardUnits
            .filter(u => u.tftUnit.displayName === coreChampionName &&
                (!itemName || !this.isThiefGloves(itemName) || u.equips.length === 0))
            .sort((a, b) => b.starLevel - a.starLevel); // 优先高星

        if (coreUnits.length > 0) {
            return { unit: coreUnits[0], isCore: true };
        }

        // 2. 找打工仔 (Item Holder)
        // 定义：只要不是 targetChampionNames 里的，就是纯粹的打工仔
        let holderUnits = boardUnits.filter(u => !this.targetChampionNames.has(u.tftUnit.displayName as ChampionKey));

        if (holderUnits.length > 0 && itemName) {
            if (this.isThiefGloves(itemName)) {
                // 窃贼手套只能给 0 装备棋子
                holderUnits = holderUnits.filter(u => u.equips.length === 0);
            } else if (this.supportsItemRoleMatching()) {
                // S19：只选定位匹配的打工仔（法术装给法系、物理装给物理、肉装给前排）
                const matched = holderUnits.filter(u => this.scoreItemForChampion(itemName, u) > 0);
                if (matched.length === 0) {
                    logger.debug(
                        `[StrategyService] 核心 ${coreChampionName} 不在场，且没有能带 ${itemName} 的打工仔，先捏着`
                    );
                    return null;
                }
                holderUnits = matched;
            } else {
                // 旧赛季：根据装备倾向做一次过滤：
                // - 坦装/抗性散件 → 更偏向给近战前排
                // - 输出/回蓝散件 → 更偏向给远程后排
                const role = this.getEquipmentRolePreference(itemName);
                if (role !== 'any') {
                    const matched = holderUnits.filter(u => this.doesUnitMatchEquipRole(u, role));
                    if (matched.length > 0) {
                        holderUnits = matched;
                    }
                }
            }
        }

        if (holderUnits.length > 0) {
            holderUnits.sort((a, b) => {
                // S19：定位匹配优先，同分再按星级/价格
                if (itemName && this.supportsItemRoleMatching()) {
                    const scoreA = this.scoreItemForChampion(itemName, a);
                    const scoreB = this.scoreItemForChampion(itemName, b);
                    if (scoreA !== scoreB) return scoreB - scoreA;
                }
                if (a.starLevel !== b.starLevel) return b.starLevel - a.starLevel;
                return b.tftUnit.price - a.tftUnit.price;
            });
            return { unit: holderUnits[0], isCore: false };
        }

        return null;
    }

    /**
     * 检查是否可以合成指定装备
     * @param targetItemName 目标装备名称
     * @param bag 装备背包快照
     * @returns 如果可以合成，返回两个散件的名称；否则返回 null
     */
    private checkSynthesis(targetItemName: string, bag: Map<string, number>): { component1: string, component2: string } | null {
        const targetEquip = getCurrentEquipData()[targetItemName as EquipKey];
        if (!targetEquip || !targetEquip.formula) return null;

        // 解析配方 ID
        const [id1, id2] = targetEquip.formula.split(',');
        if (!id1 || !id2) return null;

        // 将 ID 转换为名称 (需要遍历所有装备数据查找，性能稍低但数据量小没问题)
        // 优化：可以预先建立 ID -> Name 的映射，但这里为了简单直接查找
        const name1 = this.findEquipNameById(id1);
        const name2 = this.findEquipNameById(id2);

        if (!name1 || !name2) return null;

        // 检查背包数量
        const count1 = bag.get(name1) || 0;
        const count2 = bag.get(name2) || 0;

        if (name1 === name2) {
            // 如果是同一种散件合成（如蓝霸符=眼泪+眼泪），需要至少 2 个
            if (count1 >= 2) return { component1: name1, component2: name2 };
        } else {
            // 不同散件
            if (count1 >= 1 && count2 >= 1) return { component1: name1, component2: name2 };
        }

        return null;
    }

    /**
     * 根据 ID 查找装备名称
     */
    private findEquipNameById(id: string): string | undefined {
        const equipData = getCurrentEquipData();
        for (const key in equipData) {
            const k = key as keyof typeof equipData;
            if (equipData[k].equipId === id) {
                return equipData[k].name;
            }
        }
        return undefined;
    }

    /**
     * 将装备给棋子（成装直接给）
     */
    private async equipItemToUnit(
        itemName: string,
        unitLocation: BoardLocation,
        options: {syncDetail?: boolean} = {},
    ): Promise<boolean> {
        if (!this.canActInPlanning()) return false;
        const target = gameStateManager.getBoardUnitsWithLocation().find(unit => unit.location === unitLocation);
        if (!target || target.equips.length >= 3 || target.equips.some(equip => this.isThiefGloves(equip.name)) ||
            (this.isThiefGloves(itemName) && target.equips.length > 0)) return false;
        const retryKey = [unitLocation, target.tftUnit.displayName, itemName,
            ...target.equips.map(equip => equip.name).sort()].join("|");
        if ((this.equipRetryAfter.get(retryKey) ?? 0) > Date.now()) return false;
        const equipped = await this.equipItemWithVerify(itemName, unitLocation);
        if (!equipped) {
            if (this.canActInPlanning()) this.equipRetryAfter.set(retryKey, Date.now() + 90_000);
            logger.warn(`[StrategyService] 穿戴失败，状态保持原样: ${itemName} -> ${unitLocation}`);
            return false;
        }

        this.equipRetryAfter.delete(retryKey);
        // 大部分穿戴以装备栏数量减少为准；只有需要精确回收/重启装备时才右键读详情。
        // 拆卸器转移后的“放回原棋子”会连续穿多件，跳过详情面板可以少点几次右键、少遮挡画面。
        if (options.syncDetail === false) {
            const unit = gameStateManager.getBoardUnitsWithLocation().find(item => item.location === unitLocation);
            // 装备栏重读为空时 equipItemWithVerify 已经用详情面板同步过，这里避免重复添加
            if (!unit?.equips.some(equip => equip.name === itemName)) {
                gameStateManager.addEquipToUnit(unitLocation, itemName);
            }
            return true;
        }

        // 以详情面板读到的实际装备为准；读不出来时退回手动记录
        const synced = await this.syncBoardUnitEquips(unitLocation);
        if (!synced) {
            gameStateManager.addEquipToUnit(unitLocation, itemName);
        }
        return true;
    }

    /**
     * 执行一次穿戴并用装备栏数量校验
     * @description 装备栏里的数量减少才算真的穿上；失败会重新找索引再试一次
     */
    private async equipItemWithVerify(itemName: string, unitLocation: BoardLocation): Promise<boolean> {
        const countInBag = () => gameStateManager.getEquipments().filter(e => e.name === itemName).length;
        const before = countInBag();
        if (before <= 0) {
            logger.error(`[StrategyService] 背包中找不到装备 ${itemName}`);
            return false;
        }

        const dragOnce = async (retry = false): Promise<boolean> => {
            const index = gameStateManager.findEquipmentSlotIndex(itemName);
            if (index === -1 || !this.canActInPlanning()) return false;
            logger.info(`[StrategyService] 穿戴: ${itemName}(slot${index}) -> ${unitLocation}${retry ? '（重试）' : ''}`);
            const submitted = await tftOperator.equipToBoardUnit(index, unitLocation, retry);
            if (!submitted) logger.warn(`[StrategyService] 穿戴拖拽未完整提交: ${itemName} -> ${unitLocation}`);
            await sleep(700);
            if (!this.canActInPlanning()) return false;
            const afterEquips = await tftOperator.getEquipInfo();

            // 背包重读为空时，可能是最后一件装备穿上了，也可能是识别失败；
            // 用目标棋子的详情面板确认，避免把背包状态错误清空。
            if (afterEquips.length === 0 && before > 0) {
                const unit = await tftOperator.getBoardUnitAt(unitLocation).catch(() => null);
                if (!unit) return false;
                const prior = gameStateManager.getBoardUnitsWithLocation().find(board => board.location === unitLocation);
                if (!prior || prior.tftUnit.displayName !== unit.tftUnit.displayName) return false;
                const countOfItem = (board: BoardUnit) => board.equips.filter(equip => equip.name === itemName).length;
                const changed = countOfItem(unit) > countOfItem(prior) || (
                    getCurrentEquipData()[itemName as EquipKey]?.formula === "" &&
                    unit.equips.some(equip => !prior.equips.some(previous => previous.name === equip.name))
                );
                if (!changed) return false;
                gameStateManager.updateEquipments([]);
                gameStateManager.updateBoardUnitEquips(unitLocation, unit.equips);
                return true;
            }

            gameStateManager.updateEquipments(afterEquips);
            return afterEquips.filter(e => e.name === itemName).length < before;
        };

        if (await dragOnce()) return true;

        if (!this.canActInPlanning() || this.planningTimeLeft() < 2100) return false;
        logger.warn(`[StrategyService] 穿戴未确认，重试一次: ${itemName} -> ${unitLocation}`);
        if (await dragOnce(true)) return true;

        logger.warn(`[StrategyService] 穿戴失败：装备栏里仍然有 ${itemName}`);
        return false;
    }

    /** 重新读取棋盘单位详情，把实际装备同步到 GameStateManager */
    private async syncBoardUnitEquips(location: BoardLocation): Promise<boolean> {
        if (!this.canActInPlanning()) return false;
        try {
            const unit = await tftOperator.getBoardUnitAt(location);
            if (!unit) return false;
            gameStateManager.updateBoardUnitEquips(location, unit.equips);
            return true;
        } catch (error) {
            logger.warn(`[StrategyService] 读取 ${location} 装备详情失败: ${error instanceof Error ? error.message : error}`);
            return false;
        }
    }

    /**
     * 合成并穿戴（将两个散件依次给棋子）
     * @param comp1 第一个散件名称
     * @param comp2 第二个散件名称
     * @param unitLocation 目标棋子位置
     * @param resultItemName 合成后的装备名称（用于兜底同步状态）
     */
    private async synthesizeAndEquip(
        comp1: string,
        comp2: string,
        unitLocation: BoardLocation,
        resultItemName: string
    ): Promise<boolean> {
        const first = await this.equipItemWithVerify(comp1, unitLocation);
        if (!first) {
            logger.warn(`[StrategyService] 合成失败：第一个散件 ${comp1} 没有确认装上`);
            return false;
        }

        const second = await this.equipItemWithVerify(comp2, unitLocation);
        if (!second) {
            logger.warn(`[StrategyService] 合成失败：第二个散件 ${comp2} 没有确认装上（棋子身上保留 ${comp1}）`);
            await this.syncBoardUnitEquips(unitLocation);
            return false;
        }

        // 两个散件都消耗了：以详情面板的合成结果为准
        const synced = await this.syncBoardUnitEquips(unitLocation);
        if (!synced) {
            gameStateManager.removeEquipFromUnit(unitLocation, comp1);
            gameStateManager.removeEquipFromUnit(unitLocation, comp2);
            gameStateManager.addEquipToUnit(unitLocation, resultItemName);
        }
        return true;
    }

    /**
     * 处理 选秀阶段
     * @description
     * 选秀阶段会循环右键点击选秀位置（sharedDraftPoint），每隔 3 秒点一次，
     * 直到 GameStageMonitor 检测到进入下一个回合（stageText 变化）时自动退出。
     *
     */
    private async handleCarousel(): Promise<void> {
        logger.info("[StrategyService] 选秀阶段：开始循环点击选秀位置...");

        // 记录进入选秀时的阶段文本，用于判断是否进入下一回合
        const entryStageText = gameStageMonitor.stageText;

        // 点击间隔（毫秒）
        const clickInterval = 2000;

        while (true) {
            // 检查是否已经进入下一个回合（stageText 变化说明选秀结束）
            if (this.isGameEnded || gameStageMonitor.stageText !== entryStageText) {
                logger.info("[StrategyService] 选秀阶段结束，进入下一回合");
                break;
            }
            // 右键点击选秀位置（小小英雄会自动走向最近的棋子）
            await mouseController.clickAt(sharedDraftPoint, MouseButtonType.RIGHT);
            logger.debug(`[StrategyService] 选秀点击: (${sharedDraftPoint.x}, ${sharedDraftPoint.y})`);
            // 等待 3 秒后再次点击
            await sleep(clickInterval);
        }
    }

    /**
     * 处理 海克斯选择阶段 (2-1, 3-2, 4-2)
     * @description 进入海克斯阶段后：
     *              1. 等待 1.5 秒（让海克斯选项完全加载）
     *              2. 随机点击一个海克斯槽位（SLOT_1 / SLOT_2 / SLOT_3）
     *              3. 等待 0.5 秒（让选择动画完成）
     *              4. 刷新游戏状态
     *              5. 执行通用运营策略（因为海克斯选完后就是正常 PVP 准备阶段）
     */
    private async handleAugment(): Promise<void> {
        logger.info("[StrategyService] 海克斯阶段：等待海克斯选项加载...");

        // 1. 等待，让海克斯选项完全显示出来
        await sleep(800);
        if (!this.canActInPlanning()) return;

        if (this.cloud) {
            // 云端模式用“选择一个”标题确认选择界面；慢一点加载时多等几秒
            let visible = false;
            for (let attempt = 0; attempt < 8 && this.canActInPlanning(); attempt++) {
                if (await tftOperator.isS19ChoiceVisible()) {
                    visible = true;
                    break;
                }
                await sleep(500);
            }
            if (!visible) {
                logger.warn("[StrategyService] 海克斯选择界面未出现，跳过本回合选择");
                return;
            }
        }

        // 2. 识别三个候选名称和各自的剩余刷新次数
        let options = await tftOperator.getAugmentOptions();
        logger.info(
            `[StrategyService] 海克斯候选: ` +
            options.map(option => `${option.slot}=${option.name || '未识别'}(刷新 ${option.refreshCount})`).join('，')
        );

        let selectedSlot: number | null = null;
        let source = '';

        // 最多决策次数 = 1 次选择 + 全部刷新次数，最多 8 次，避免异常循环
        const refreshBudget = options.reduce((sum, option) => sum + Math.max(0, option.refreshCount), 0);
        const maxSteps = Math.min(8, 1 + refreshBudget);

        for (let step = 0; step < maxSteps && selectedSlot === null; step++) {
            // 3.1 云端 AI 决定：选择或刷新
            if (this.cloud?.chooseAugment) {
                try {
                    const observation = await this.buildAugmentObservation(options);
                    if (observation) {
                        const decision = await this.cloud.chooseAugment(options, observation);
                        if (decision?.action === 'refresh') {
                            const target = options.find(option => option.slot === decision.slot);
                            if (target && target.refreshCount > 0) {
                                logger.info(`[StrategyService] 海克斯刷新(云端): 槽位 ${decision.slot}，${decision.reason}`);
                                const before = {...target};
                                await tftOperator.refreshAugmentSlot(decision.slot);
                                options = await tftOperator.getAugmentOptions();
                                const after = options.find(option => option.slot === decision.slot);
                                if (!after || (after.name === before.name && after.refreshCount === before.refreshCount)) {
                                    logger.warn("[StrategyService] 海克斯刷新未生效，停止刷新");
                                    break;
                                }
                                continue;
                            }
                            logger.warn("[StrategyService] 云端要求刷新，但该槽位没有剩余次数");
                        } else if (decision?.action === 'choose' && options.some(option => option.slot === decision.slot)) {
                            selectedSlot = decision.slot;
                            source = `云端：${decision.reason}`;
                            break;
                        }
                    }
                } catch (error) {
                    logger.warn(
                        `[StrategyService] 海克斯云端决策失败，回退本地: ` +
                        `${error instanceof Error ? error.message : error}`
                    );
                }
            }

            // 3.2 本地命中阵容推荐就直接选
            const localMatch = this.findBestAugmentMatch(options);
            if (localMatch) {
                selectedSlot = localMatch.slot;
                source = `本地阵容推荐（相似度 ${localMatch.score.toFixed(2)}）`;
                break;
            }

            // 3.3 没有命中：刷新最差且还有次数的槽位
            const refreshSlot = this.pickAugmentRefreshLocally(options);
            if (refreshSlot !== null) {
                logger.info(`[StrategyService] 海克斯没有命中阵容推荐，刷新槽位 ${refreshSlot}`);
                const before = options.find(option => option.slot === refreshSlot);
                await tftOperator.refreshAugmentSlot(refreshSlot);
                options = await tftOperator.getAugmentOptions();
                const after = options.find(option => option.slot === refreshSlot);
                if (!before || !after || (after.name === before.name && after.refreshCount === before.refreshCount)) {
                    logger.warn("[StrategyService] 海克斯刷新未生效，停止刷新");
                    break;
                }
                continue;
            }

            // 没有可刷新次数，交给最终兜底
            break;
        }

        // 4. 最终兜底：本地推荐优先，否则云端点中间/原版随机
        if (selectedSlot === null) {
            const localMatch = this.findBestAugmentMatch(options);
            if (localMatch) {
                selectedSlot = localMatch.slot;
                source = '本地阵容推荐（兜底）';
            } else {
                const slotKeys = Object.keys(hexSlot) as (keyof typeof hexSlot)[];
                const randomIndex = this.cloud ? 1 : Math.floor(Math.random() * slotKeys.length);
                selectedSlot = Number(slotKeys[randomIndex].slice(-1));
                source = this.cloud ? '云端不可用，默认中间' : '随机';
            }
        }

        if (!this.canActInPlanning()) return;
        const selectedKey = `SLOT_${selectedSlot}` as keyof typeof hexSlot;
        const selectedPoint = hexSlot[selectedKey];
        if (!selectedPoint) {
            logger.warn(`[StrategyService] 海克斯槽位 ${selectedKey} 不存在，放弃选择`);
            return;
        }
        const selectedName = options.find(option => option.slot === selectedSlot)?.name;

        logger.info(
            `[StrategyService] 海克斯选择: ${selectedKey}` +
            `${selectedName ? ` (${selectedName})` : ''}，来源: ${source}`
        );

        // 左键点击选择海克斯
        await mouseController.clickAt(selectedPoint, MouseButtonType.LEFT);

        // 3. 等待 0.5 秒，让选择动画完成
        await sleep(500);
        if (this.cloud && this.canActInPlanning() && await tftOperator.isS19ChoiceVisible()) {
            if (!this.canActInPlanning()) return;
            logger.warn("[StrategyService] 海克斯选择似乎未生效，重试点击一次");
            await mouseController.clickAt(selectedPoint, MouseButtonType.LEFT);
            await sleep(500);
            if (this.cloud && await tftOperator.isS19ChoiceVisible()) return;
        }

        // 记录本局已选海克斯，后续观察会带给云端，避免后续决策与已选海克斯冲突
        this.rememberSelectedAugment(selectedSlot, selectedName);

        // 4. 刷新游戏状态（海克斯选完后，商店/备战席/棋盘可能有变化）
        await this.refreshGameState(this.canActInPlanning);
        if (!this.canActInPlanning()) return;
        if (this.cloud) await this.planCloudTurn();

        // 5. 执行通用运营策略（海克斯选完后就是正常 PVP 准备阶段）
        await this.executeCommonStrategy();
    }

    /**
     * 记录本局已经选择的海克斯
     * @description 同一回合的刷新/重试只保留最后一条；后续每回合观察都会带上，
     *              防止云端在阵容、经济和装备上推荐与已选海克斯冲突的路线。
     */
    private rememberSelectedAugment(slot: number, name?: string): void {
        const round = this.getCurrentStageText();
        const entry = {round, name: name?.trim() || '未识别', slot};
        const existing = this.selectedAugments.find(item => item.round === round);
        if (existing) Object.assign(existing, entry);
        else this.selectedAugments.push(entry);
        if (this.selectedAugments.length > 12) this.selectedAugments.shift();
        logger.info(`[StrategyService] 记录已选海克斯: ${round} ${entry.name} (SLOT_${slot})`);
    }

    /**
     * 构造海克斯选择阶段的云端观察
     * @description 海克斯面板会挡住商店/棋盘，使用上一回合的快照 + 三个候选名称
     */
    private async buildAugmentObservation(options: {slot: number; name: string; refreshCount: number}[]): Promise<CloudObservation | null> {
        const snapshot = gameStateManager.getSnapshotSync();
        if (!snapshot) return null;

        const playerStatus = gameStateManager.getPlayerStatus();

        return {
            round: this.getCurrentStageText(),
            phase: 'augment',
            stateVersion: gameStateManager.getStateVersion(),
            stateHealth: this.cloudStateHealth(),
            timeLeftMs: Math.max(0, Math.round(this.planningTimeLeft())), timeLeftSource: 'estimated',
            gold: this.cloudHud?.gold ?? snapshot.gold,
            level: this.cloudHud?.level ?? snapshot.level,
            xp: this.cloudHud?.xp ?? null,
            playerHp: playerStatus.hp,
            playerRank: playerStatus.rank,
            streak: this.lastKnownStreak,
            recentResults: this.recentRoundResults,
            board: snapshot.boardUnits.flatMap(unit => unit ? [this.toCloudUnit(unit.tftUnit, unit.starLevel, unit.equips,
                {position: unit.location}, this.cloudVerification(unit.location))] : []),
            bench: snapshot.benchUnits.flatMap(unit => unit ? [this.toCloudUnit(unit.tftUnit, unit.starLevel, unit.equips,
                {benchSlot: this.benchSlotNumber(unit.location)}, this.cloudVerification(unit.location))] : []),
            shop: [],
            items: snapshot.equipments.map(item => item.name),
            lineups: this.toCloudLineups(),
            currentLineupId: this.currentLineup?.id ?? null,
            boardTraits: this.describeBoardTraits(),
            benchTraits: this.describeBenchTraits(),
            ownedTraits: this.describeOwnedTraits(),
            selectedAugments: [...this.selectedAugments],
            occupancy: this.describeOccupancy(snapshot),
            augmentOptions: options,
        };
    }

    /**
     * 找到与阵容海克斯推荐最匹配的候选
     * @description 用字符重合度匹配；OCR 有少量错字也能命中。相似度低于 0.5 不算命中
     */
    private findBestAugmentMatch(
        options: {slot: number; name: string; refreshCount: number}[],
    ): {slot: number; score: number; priority: number} | null {
        const recommendations = this.getCurrentAugmentRecommendations();
        if (!recommendations?.length) return null;

        let best: {slot: number; score: number; priority: number} | null = null;
        for (const option of options) {
            if (!option.name) continue;
            const optionChars = new Set([...option.name]);
            for (const recommendation of recommendations) {
                const recommendationChars = new Set([...recommendation.name]);
                let common = 0;
                for (const char of optionChars) {
                    if (recommendationChars.has(char)) common++;
                }
                const score = common / Math.max(optionChars.size, recommendationChars.size, 1);
                if (score < 0.5) continue;
                if (!best || recommendation.priority < best.priority ||
                    (recommendation.priority === best.priority && score > best.score)) {
                    best = {slot: option.slot, score, priority: recommendation.priority};
                }
            }
        }

        if (best) {
            logger.info(
                `[StrategyService] 本地海克斯推荐命中: 槽位 ${best.slot} ` +
                `(相似度 ${best.score.toFixed(2)}，优先级 ${best.priority})`
            );
        }
        return best;
    }

    /** 计算一个候选名和所有推荐名之间的最高相似度 */
    private augmentBestScore(name: string, recommendations: AugmentRecommendation[]): number {
        if (!name) return 0;
        const optionChars = new Set([...name]);
        let best = 0;
        for (const recommendation of recommendations) {
            const recommendationChars = new Set([...recommendation.name]);
            let common = 0;
            for (const char of optionChars) {
                if (recommendationChars.has(char)) common++;
            }
            best = Math.max(best, common / Math.max(optionChars.size, recommendationChars.size, 1));
        }
        return best;
    }

    /**
     * 本地没有命中推荐时，选一个最差且还有刷新次数的槽位刷新
     * @returns 要刷新的槽位；没有推荐或没有剩余次数时返回 null
     */
    private pickAugmentRefreshLocally(
        options: {slot: number; name: string; refreshCount: number}[],
    ): number | null {
        const recommendations = this.getCurrentAugmentRecommendations();
        if (!recommendations?.length) return null;

        const candidates = options.filter(option => option.refreshCount > 0);
        if (candidates.length === 0) return null;

        let worst: {slot: number; score: number} | null = null;
        for (const option of candidates) {
            const score = this.augmentBestScore(option.name, recommendations);
            if (!worst || score < worst.score) worst = {slot: option.slot, score};
        }
        return worst?.slot ?? null;
    }

    /** 当前阶段对应的阵容海克斯推荐：2-x 第一个、3-x 第二个、4-x 第三个 */
    private getCurrentAugmentRecommendations(): AugmentRecommendation[] | undefined {
        const augments = this.currentLineup?.augments;
        if (!augments) return undefined;
        if (this.currentStage <= 2) return augments.first;
        if (this.currentStage === 3) return augments.second;
        return augments.third;
    }

    // ============================================================
    // ⭐ S17 星神赛季新增阶段处理器
    // ============================================================

    /**
     * 统一处理 S17 星神赛季的 3 种事件回合
     * @param stageType 当前阶段类型，必须是以下三种之一：
     *                  - GameStageType.STAR_GOD_CHOOSE : 星神选择 (2-4, 3-4, 4-4)，从 2 个槽位中 2 选 1
     *                  - GameStageType.GRAND_BLESSING  : 大恩赐 (4-7)，直接点击右下角按钮
     *                  - GameStageType.MINOR_BLESSING  : 小恩赐 (5-4, 6-4, 7-4)，从 4 个装备中 4 选 1
     *
     * @description
     * 三种阶段的外壳流程完全一致：
     *   1. sleep(800) 等待界面/选项完全显示
     *   2. 根据 stageType 决定"点哪里"（唯一差别点）
     *   3. sleep(500) 等待选择动画完成
     *   4. refreshGameState() 刷新游戏状态
     *   5. executeCommonStrategy() 选完后进入正常 PVP 准备阶段
     *
     * 目前的"点哪里"占位策略：
     *   - STAR_GOD_CHOOSE: 从 starGodSlot 中随机 2 选 1
     *   - GRAND_BLESSING : 直接点击 grandBlessingPoint (790, 670)
     *   - MINOR_BLESSING : 从 minorBlessingSlot 中随机 4 选 1
     *
     * 后续优化方向（待指导）：
     *   - OCR 识别选项内容，按阵容/已选历史等做有策略的选择
     *   - 大恩赐点击按钮后若有二级选项界面，需补充识别与选择逻辑
     */
    private async handleStarGodChoose(stageType: GameStageType): Promise<void> {
        logger.info(`[StrategyService] S17 事件回合 [${stageType}]：等待选项加载...`);

        // 1. 等待界面/选项完全显示
        await sleep(800);

        // 2. 根据阶段类型决定点击目标（唯一的业务差异点）
        //    注意：switch 的 case 里直接调用 clickAt + 打日志，
        //    而不是先把目标点存进一个变量再统一点击——
        //    因为大恩赐是单点坐标，星神/小恩赐是从一组槽位中随机挑，
        //    两种结构不同，直接分开更清晰。
        switch (stageType) {
            case GameStageType.STAR_GOD_CHOOSE: {
                // 星神选择：从 starGodSlot 中随机 2 选 1
                const slotKeys = Object.keys(starGodSlot) as (keyof typeof starGodSlot)[];
                const selectedKey = slotKeys[Math.floor(Math.random() * slotKeys.length)];
                const selectedPoint = starGodSlot[selectedKey];
                logger.info(
                    `[StrategyService] 星神选择（随机）：选中 ${selectedKey} @ (${selectedPoint.x}, ${selectedPoint.y})`
                );
                await mouseController.clickAt(selectedPoint, MouseButtonType.LEFT);
                break;
            }
            case GameStageType.GRAND_BLESSING: {
                // 大恩赐：直接点击右下角按钮（无候选槽位）
                //    grandBlessingPoint = { x: 790, y: 670 }
                logger.info(
                    `[StrategyService] 大恩赐：点击右下角按钮 @ (${grandBlessingPoint.x}, ${grandBlessingPoint.y})`
                );
                await mouseController.clickAt(grandBlessingPoint, MouseButtonType.LEFT);
                break;
            }
            case GameStageType.MINOR_BLESSING: {
                // 小恩赐：从 minorBlessingSlot 中随机 4 选 1
                const slotKeys = Object.keys(minorBlessingSlot) as (keyof typeof minorBlessingSlot)[];
                const selectedKey = slotKeys[Math.floor(Math.random() * slotKeys.length)];
                const selectedPoint = minorBlessingSlot[selectedKey];
                logger.info(
                    `[StrategyService] 小恩赐（随机）：选中 ${selectedKey} @ (${selectedPoint.x}, ${selectedPoint.y})`
                );
                await mouseController.clickAt(selectedPoint, MouseButtonType.LEFT);
                break;
            }
            default:
                // 防御式编程：理论上不会进入这里，因为 onStageChange 的 switch
                // 只会把上述 3 种类型分发进来；但万一以后有人误调用，打个 warn 留痕
                logger.warn(`[StrategyService] handleStarGodChoose 收到非预期阶段类型: ${stageType}，跳过点击`);
                return;
        }

        // 3. 等待选择动画完成
        await sleep(500);

        // 4. 刷新游戏状态（选项消失后，商店/棋盘等可重新识别）
        await this.refreshGameState(this.canActInPlanning);

        // 5. 选完后进入正常备战阶段，可以正常运营
        await this.executeCommonStrategy();
    }

    /** 点击一次，确认游戏接受购买后再更新金币、商店和阵面。 */
    private async buyAndUpdateState(
        shopSlotIndex: ShopSlotIndex,
        canContinue = this.canActInPlanning,
        goldFloor = 0,
    ): Promise<SingleBuyResult> {
        if (!canContinue() || this.unitPositionsDirty) return SingleBuyResult.UNCONFIRMED;
        const unit = gameStateManager.getShopUnits()[shopSlotIndex];
        if (!unit) return SingleBuyResult.FAILED;
        const championName = unit.displayName as ChampionKey;
        const price = unit.price;
        const currentGold = gameStateManager.getKnownGold();
        if (currentGold === null || currentGold < price + goldFloor) return SingleBuyResult.NOT_ENOUGH_GOLD;

        // 满席前先按画面校验；占位但未知身份的槽位也不能覆盖。
        let benchBefore = await this.readBenchOccupancy();
        if (!canContinue() || !benchBefore) return SingleBuyResult.UNCONFIRMED;
        const expectedBench = gameStateManager.getBenchOccupiedSlots();
        if (expectedBench.size !== benchBefore.size || [...benchBefore].some(location => !expectedBench.has(location))) {
            logger.warn(`[StrategyService] 买前发现备战席占位变化，暂缓购买: ${championName}@${shopSlotIndex + 1}`);
            this.unitPositionsDirty = true;
            await this.refreshUnitPositionsAfterMutation('buy-precheck', canContinue, expectedBench);
            return SingleBuyResult.UNCONFIRMED;
        }
        const canUpgrade = gameStateManager.canUpgradeAfterBuy(championName);
        if (benchBefore.size >= 9 && !canUpgrade) {
            if (this.canActInPlanning() && (this.currentLineup || this.cloudPlan)) {
                const protectedNames = this.getBenchProtections();
                protectedNames.add(championName);
                if (await this.sellSingleTrashUnit(protectedNames, canContinue)) benchBefore = await this.readBenchOccupancy();
            }
            if (!canContinue() || !benchBefore || this.unitPositionsDirty) return SingleBuyResult.UNCONFIRMED;
            if (benchBefore.size >= 9) {
                if (this.canActInPlanning() && this.planningTimeLeft() >= 2_000 && this.isImportantPurchase(championName) && !this.pendingPurchase) {
                    await tftOperator.setShopLock(true);
                    // 记录已经提交的锁定，即便此时切入战斗，也能在新回合解锁。
                    if (!this.isGameEnded && gameStateManager.hasSnapshot()) this.pendingPurchase = {slot: shopSlotIndex, champion: championName, price, roundsHeld: 0};
                    logger.info(`[StrategyService] 备战席已满，暂存购买 ${championName}，锁定商店等待腾位`);
                }
                return SingleBuyResult.BENCH_FULL;
            }
        }
        const shopEmpty = await tftOperator.isShopSlotEmpty(shopSlotIndex).catch(() => null);
        if (shopEmpty === null) {
            logger.warn(`[StrategyService] 购买未执行: ${championName}@${shopSlotIndex + 1}，商店画面无法确认`);
            tftOperator.captureDiagnostic(`buy-precheck-${shopSlotIndex + 1}`);
            return SingleBuyResult.UNCONFIRMED;
        }
        if (!canContinue() || (this.canActInPlanning() && this.planningTimeLeft() < 2_000)) return SingleBuyResult.FAILED;
        if (shopEmpty) {
            logger.warn(`[StrategyService] 购买未执行: ${championName}@${shopSlotIndex + 1}，商店槽位已空`);
            gameStateManager.setShopSlotEmpty(shopSlotIndex);
            return SingleBuyResult.FAILED;
        }
        const goldBefore = gameStateManager.getKnownGold();
        if (goldBefore === null || goldBefore < price + goldFloor) return SingleBuyResult.NOT_ENOUGH_GOLD;
        const generation = this.gameGeneration;
        logger.debug(`[StrategyService] 尝试购买 ${championName}@${shopSlotIndex + 1} (￥${price})${canUpgrade ? ' [预计合星]' : ''}`);

        // 先标记为待确认；如果点击后回合切换或截图抛错，不继承买前的阵面位置。
        this.unitPositionsDirty = true;
        const result = await (async () => {
            try {
                await tftOperator.buyAtSlot(shopSlotIndex + 1);
                return await this.confirmPurchase(shopSlotIndex, price, goldBefore, benchBefore, canUpgrade, canContinue);
            } catch (error) {
                return {status: 'unconfirmed' as const, reason: String(error)};
            }
        })();
        if (generation !== this.gameGeneration || this.isGameEnded) return SingleBuyResult.UNCONFIRMED;
        if (result.status !== 'confirmed') {
            logger.warn(`[StrategyService] 购买${result.status === 'rejected' ? '失败' : '未确认'}: ` +
                `${championName}@${shopSlotIndex + 1}（${result.reason}）`);
            tftOperator.captureDiagnostic(`buy-${result.status}-${shopSlotIndex + 1}`);
            if (result.status === 'rejected') {
                this.unitPositionsDirty = false;
                return SingleBuyResult.FAILED;
            }
            gameStateManager.updateGold(null);
            gameStateManager.markModelStale(`buy-unconfirmed-${shopSlotIndex + 1}`);
            return SingleBuyResult.UNCONFIRMED;
        }

        // 成功有窗口证据，不以“多出一张备战牌”为必需条件（买后可能立即合星）。
        gameStateManager.updateGold(result.gold ?? goldBefore - price);
        this.goldReference = gameStateManager.getKnownGold();
        gameStateManager.setShopSlotEmpty(shopSlotIndex);
        logger.info(`[StrategyService] 购买成功: ${championName}@${shopSlotIndex + 1} (￥${price})，` +
            `${result.reason}，金币 ${goldBefore} → ${this.goldReference}`);
        if (result.newSlot && !gameStateManager.getBenchOccupiedSlots().has(result.newSlot)) {
            const index = gameStateManager.getBenchLocationIndex(result.newSlot);
            gameStateManager.setBenchSlotUnit(index, {location: result.newSlot, tftUnit: unit, starLevel: 1, equips: []});
            gameStateManager.updateBenchOccupiedSlots([...benchBefore, result.newSlot]);
            this.unitPositionsDirty = false;
        } else {
            // 合星可能消耗整个槽位、移动场上棋子、甚至连锁升三星。绝不按购买前坐标模拟。
            logger.info(`[StrategyService] ${championName} ${canUpgrade ? '预计合星' : '落点变化'}，重新识别棋盘和备战席`);
            await sleep(300);
            await this.refreshUnitPositionsAfterMutation(`buy-${shopSlotIndex + 1}`, canContinue, result.bench ?? benchBefore);
        }
        return SingleBuyResult.SUCCESS;
    }

    /** 联合商店/备战席/金币复核；一次 OCR 波动、弹层或空槽都不是成功证据。 */
    private async confirmPurchase(
        slot: ShopSlotIndex, price: number, goldBefore: number, benchBefore: ReadonlySet<BenchLocation>,
        expectMerge: boolean, canContinue: () => boolean,
    ): Promise<{status: 'confirmed'; gold: number | null; newSlot?: BenchLocation; bench?: ReadonlySet<BenchLocation>; reason: string} |
                {status: 'rejected' | 'unconfirmed'; reason: string}> {
        let unchanged = 0;
        let reason = '回合/战斗状态已变化';
        for (let poll = 0; poll < 3 && canContinue(); poll++) {
            await sleep(poll === 0 ? 180 : 120);
            if (!canContinue()) break;
            const [shopEmpty, bench] = await Promise.all([
                tftOperator.isShopSlotEmpty(slot).catch(() => null), this.readBenchOccupancy(),
            ]);
            if (!canContinue()) return {status: 'unconfirmed', reason: '回合/战斗状态已变化'};
            const added = bench ? [...bench].filter(location => !benchBefore.has(location)) : [];
            const removed = bench ? [...benchBefore].filter(location => !bench.has(location)) : [];
            const newSlot = added.length === 1 && removed.length === 0 ? added[0] : undefined;
            if (shopEmpty === true && newSlot && !expectMerge) {
                return {status: 'confirmed', newSlot, gold: null, reason: `商店空槽 + 备战席新增 ${newSlot}`};
            }
            const gold = await tftOperator.getCoinCount(goldBefore);
            if (!canContinue()) return {status: 'unconfirmed', reason: '回合/战斗状态已变化'};
            if (shopEmpty === true && gold === goldBefore - price) {
                return {status: 'confirmed', gold, bench: bench ?? undefined,
                    newSlot: expectMerge ? undefined : newSlot, reason: '商店空槽 + 金币扣款'};
            }
            const same = shopEmpty === false && gold === goldBefore && bench && added.length === 0 && removed.length === 0;
            unchanged = same ? unchanged + 1 : 0;
            reason = `商店=${shopEmpty === null ? '?' : shopEmpty ? '空' : '有牌'}，金币=${gold ?? '?'}，` +
                `备战席变化=${bench ? `+${added.length}/-${removed.length}` : '?'}`;
        }
        return unchanged >= 2 && canContinue()
            ? {status: 'rejected', reason: '商店、金币、备战席均未变化'}
            : {status: 'unconfirmed', reason};
    }

    private async readBenchOccupancy(): Promise<Set<BenchLocation> | null> {
        try {
            const occupied = await tftOperator.getBenchOccupiedSlots();
            // 无血条的锻造器不应被下一次扫描当成空槽。
            const bench = gameStateManager.getBenchUnits();
            for (const location of gameStateManager.getBenchOccupiedSlots()) {
                const unit = bench[gameStateManager.getBenchLocationIndex(location)];
                if (!unit || (unit.starLevel === -1 && !isNormalCloudChampion(unit.tftUnit.displayName))) occupied.add(location);
            }
            return occupied;
        } catch (error) {
            logger.warn(`[StrategyService] 未能读取备战席占位: ${String(error)}`);
            return null;
        }
    }

    /** 同一备战窗口内重新采集位置+身份；战斗中或窗口太短时留到下个备战回合。 */
    private async refreshUnitPositionsAfterMutation(
        reason: string, canContinue: () => boolean, knownBench?: ReadonlySet<BenchLocation>,
    ): Promise<boolean> {
        const snapshot = gameStateManager.getSnapshotSync();
        const keepReading = () => canContinue() && this.canActInPlanning() && this.planningTimeLeft() > 1_400 &&
            gameStateManager.getSnapshotSync() === snapshot;
        if (!snapshot || !keepReading() || this.planningTimeLeft() < 3_500) {
            logger.info(`[StrategyService] ${reason} 暂缓重扫：不在备战或余量不足，本回合不再使用旧坐标`);
            gameStateManager.markModelStale(`${reason}:rescan-deferred`);
            return false;
        }
        try {
            const benchUnits = await tftOperator.getBenchInfo(keepReading, knownBench);
            const boardUnits = keepReading() ? await tftOperator.getFightBoardInfo(keepReading) : [];
            if (!keepReading() || benchUnits.length !== 9 || boardUnits.length !== 28) {
                logger.info(`[StrategyService] ${reason} 重扫未完成：回合或时间预算已变化，不覆盖阵面快照`);
                gameStateManager.markModelStale(`${reason}:rescan-incomplete`);
                return false;
            }
            gameStateManager.replaceUnitPositions({benchUnits, boardUnits,
                benchOccupiedSlots: [...tftOperator.getLastBenchOccupiedSlots()],
                boardOccupiedSlots: [...tftOperator.getLastBoardOccupiedSlots()]});
            this.unitPositionsDirty = false;
            logger.info(`[StrategyService] 阵面已重扫 (${reason})：棋盘 ${boardUnits.filter(Boolean).length}/${gameStateManager.getBoardUnitCount()}，` +
                `备战席 ${benchUnits.filter(Boolean).length}/${gameStateManager.getBenchOccupiedSlots().size}；` +
                [...boardUnits, ...benchUnits].flatMap(unit => unit ? [`${unit.tftUnit.displayName}${unit.starLevel}★@${unit.location}`] : []).join('、'));
            return true;
        } catch (error) {
            logger.warn(`[StrategyService] 阵面重扫失败 (${reason}): ${String(error)}`);
            tftOperator.captureDiagnostic(`rescan-${reason}`);
            gameStateManager.markModelStale(`${reason}:rescan-failed`);
            return false;
        }
    }

    // ============================================================
    // 🎯 棋子摆放策略 (Unit Placement Strategy)
    // ============================================================

    /**
     * 选择需要上场的棋子（严格不允许同名棋子上场）
     * @param benchUnits 备战席上的棋子列表
     * @param targetChampions 目标棋子集合
     * @param maxCount 最多可以上场的数量
     * @returns 需要上场的棋子列表（已排序、已去重）
     *
     * @description 选择逻辑：
     *              1. 过滤掉场上已有的同名棋子（严格禁止重复）
     *              2. 如果有重复名的棋子，只保留战斗力最强的那个
     *              3. 按评分从高到低排序（目标>羁绊>费用>星级）
     *              4. 严格保证上场的棋子之间也不重名
     */
    private selectUnitsToPlace(benchUnits: BenchUnit[], targetChampions: Set<ChampionKey>, maxCount: number): BenchUnit[] {
        if (benchUnits.length === 0 || maxCount <= 0) {
            return [];
        }

        // 收集场上已有的棋子名称（严格禁止重复）
        const boardChampionNames = new Set<ChampionKey>(
            gameStateManager.getBoardUnitsWithLocation().map(u => u.tftUnit.displayName as ChampionKey)
        );

        // 过滤掉特殊单位（锻造器、不可售卖棋子等）
        const filtered = benchUnits.filter(u => {
            if (/锻造器|时空核心/.test(u.tftUnit.displayName)) return false;
            // 不可售卖的棋子（训练假人、魔像等）不参与上场选择
            if (UNSELLABLE_BOARD_UNITS.has(u.tftUnit.displayName)) return false;
            return true;
        });

        if (filtered.length === 0) {
            return [];
        }

        // 严格过滤：排除场上已有的同名棋子（不再允许同名上场）
        const candidates = filtered.filter(u => !boardChampionNames.has(u.tftUnit.displayName as ChampionKey));

        if (candidates.length === 0) {
            logger.debug("[StrategyService] 备战席全是场上已有的同名棋子，不上场（避免重复）");
            return [];
        }

        // 复用 calculateUnitScore 计算分数，按分数从高到低排序
        const sortedUnits = [...candidates].sort((a, b) => {
            const aScore = this.calculateUnitScore(a.tftUnit, a.starLevel, targetChampions);
            const bScore = this.calculateUnitScore(b.tftUnit, b.starLevel, targetChampions);
            return bScore - aScore;
        });

        // 严格去重：同名棋子只保留分数最高的那一个
        const result: BenchUnit[] = [];
        const pickedChampionNames = new Set<ChampionKey>();

        for (const u of sortedUnits) {
            const name = u.tftUnit.displayName as ChampionKey;
            // 已经选了同名的，跳过
            if (pickedChampionNames.has(name)) continue;
            pickedChampionNames.add(name);
            result.push(u);
            if (result.length >= maxCount) break;
        }

        // 不再有“兆底”逻辑：宁可空位也不上重复棋子
        return result;
    }
    /**
     * 读取阵容配置里给某个棋子预设的站位
     * @description 阵容 JSON 的每个棋子可以带 position（如 R4_C1 / R4_C7）。
     *              当前人口阶段的配置优先，其次成型阵容和 level8，最后回退到其它阶段。
     */
    private getLineupRecommendedPosition(championName: string): BoardLocation | undefined {
        if (!this.currentLineup) return undefined;

        const configs: ChampionConfig[] = [];
        const active = this.getStageConfigForLevel(gameStateManager.getLevel());
        if (active) configs.push(...active.champions);

        const stages: Array<StageConfig | undefined> = [
            this.currentLineup.finalComp,
            this.currentLineup.stages.level8,
            this.currentLineup.stages.level9,
            this.currentLineup.stages.level10,
            this.currentLineup.stages.level7,
            this.currentLineup.stages.level6,
            this.currentLineup.stages.level5,
            this.currentLineup.stages.level4,
        ];
        for (const stage of stages) {
            if (stage) configs.push(...stage.champions);
        }

        const found = configs.find(config => config.name === championName && config.position);
        if (!found?.position) return undefined;
        const position = found.position as BoardLocation;
        return position in fightBoardSlotPoint ? position : undefined;
    }

    /** 这个棋子是否是当前阵容的核心（含成型阵容/高人口阶段） */
    private isCoreChampion(championName: string): boolean {
        if (!this.currentLineup) return false;
        const configs: ChampionConfig[] = [
            ...(this.getStageConfigForLevel(gameStateManager.getLevel())?.champions ?? []),
            ...(this.currentLineup.finalComp?.champions ?? []),
            ...(this.currentLineup.stages.level8?.champions ?? []),
            ...(this.currentLineup.stages.level9?.champions ?? []),
            ...(this.currentLineup.stages.level10?.champions ?? []),
        ];
        return configs.some(config => config.name === championName && config.isCore);
    }

    /**
     * 为棋子找到最佳摆放位置
     * @param unit 棋子对象 (需要包含 tftUnit 信息)
     * @returns 最佳位置的 BoardLocation，如果找不到返回 undefined
     *
     * @description 摆放逻辑：
     *              1. 阵容配置里有 position → 优先按配置摆（推荐位置在正确半场时）
     *              2. 射程 1-2（近战）：优先放前排 (R1, R2)
     *              3. 射程 3+（远程）：优先放后排 (R3, R4)
     *              4. 后排核心没有推荐位置时，优先站角落，避免全挤中间
     *              5. 如果优先区域没有空位，则放到任意空位
     */
    private findBestPositionForUnit(unit: { tftUnit: TFTUnit }): BoardLocation | undefined {
        const championName = unit.tftUnit.displayName;
        const range = getChampionRange(championName as ChampionKey) ?? 1;

        // 判断是近战还是远程
        const isMelee = range <= 2;
        const isCore = this.isCoreChampion(championName);

        // 阵容推荐位置优先；云端可以覆盖前排/后排判断
        const recommended = this.getLineupRecommendedPosition(championName);
        const recommendedRow = recommended ? parseInt(recommended.split('_')[0].replace('R', '')) : null;
        const cloudRole = this.cloudPlan?.positioning.find(item => item.champion === championName)?.role;
        const preferFront = cloudRole
            ? cloudRole === 'frontline'
            : recommendedRow !== null ? recommendedRow <= 2 : isMelee;

        const emptyLocations = gameStateManager.getEmptyBoardLocations();
        if (recommended) {
            const row = parseInt(recommended.split('_')[0].replace('R', ''));
            const fitsHalf = preferFront ? row <= 2 : row > 2;
            if (fitsHalf && emptyLocations.includes(recommended)) {
                logger.debug(`[StrategyService] ${championName} 使用阵容推荐站位 ${recommended}`);
                return recommended;
            }
        }

        // 获取前后排空位
        const frontRowEmpty = emptyLocations.filter(loc => loc.startsWith('R1_') || loc.startsWith('R2_'));
        const backRowEmpty = emptyLocations.filter(loc => loc.startsWith('R3_') || loc.startsWith('R4_'));

        logger.debug(
            `[StrategyService] ${championName} 射程: ${range}，` +
            `${preferFront ? '前排' : '后排'}倾向` +
            `${cloudRole ? '（云端指定）' : ''}，` +
            `前排空位: ${frontRowEmpty.length}，后排空位: ${backRowEmpty.length}`
        );

        // 根据近战/远程（或云端偏好）决定优先和备选区域
        const [primary, secondary] = preferFront
            ? [frontRowEmpty, backRowEmpty]   // 前排优先
            : [backRowEmpty, frontRowEmpty];  // 后排优先

        // 优先区域有空位就放，否则放备选区域，都没有则返回 undefined
        const candidates = primary.length > 0 ? primary : secondary;
        if (candidates.length === 0) return undefined;

        // 后排核心优先角落（C1/C7 → C2/C6），其它棋子仍然从中间向两边站
        return this.selectPositionFromCenter(candidates, !preferFront && isCore);
    }

    /**
     * 从空位列表中选择最佳位置。这里传入的时候就已经区分了前排和后排。
     * @param emptyLocations 空位列表（如 ["R1_C1", "R1_C3", "R2_C4"]）
     * @param preferCorner 后排核心是否优先角落
     * @returns 最佳位置
     *
     * @description 行优先 + 列优先级的选择策略：
     *              1. 行优先级：R1 > R2 > R3 > R4（前排棋子先站前面）
     *              2. 普通棋子：C4 > C3 > C5 > C2 > C6 > C1 > C7（从中间向两边）
     *              3. 后排核心：C1 > C7 > C2 > C6 > C3 > C5 > C4（先角落，避免被集火）
     */
    private selectPositionFromCenter(emptyLocations: BoardLocation[], preferCorner = false): BoardLocation | undefined {
        if (emptyLocations.length === 0) return undefined;

        // 行优先级（前排到后排，注意这里后排是第四排优先于第三排，因为后排手长）
        const rowPriority = ['R1', 'R2', 'R4', 'R3'];
        // 列优先级：后排核心先角落，其它棋子从中间向两边
        const columnPriority = preferCorner
            ? ['C1', 'C7', 'C2', 'C6', 'C3', 'C5', 'C4']
            : ['C4', 'C3', 'C5', 'C2', 'C6', 'C1', 'C7'];

        // 先按行优先级，再按列优先级
        for (const row of rowPriority) {
            // 筛选出当前行的空位
            const rowLocations = emptyLocations.filter(loc => loc.startsWith(row));
            if (rowLocations.length === 0) continue;

            // 在当前行内按列优先级选择
            for (const col of columnPriority) {
                const found = rowLocations.find(loc => loc.endsWith(col));
                if (found) return found;
            }
        }

        return emptyLocations[0];
    }

    /**
     * 这个棋子是否值得暂存等待备战席空位
     * @description 阵容目标、已有棋子的对子/升星、云端买牌优先都值得等；普通打工仔不值得
     */
    private isImportantPurchase(name: ChampionKey): boolean {
        if (this.cloudPlan) return this.cloudPlan.buyPriority.includes(name) ||
            this.getTargetChampions().some(unit => unit.name === name && (unit.isCore || unit.starTarget === 3));
        return this.getTargetChampions().some(unit => unit.name === name) ||
            gameStateManager.getBoardUnitsWithLocation().some(unit => unit.tftUnit.displayName === name);
    }

    private async releasePendingPurchase(canContinue: () => boolean, reason: string): Promise<void> {
        const pending = this.pendingPurchase;
        if (!pending || !canContinue()) return;
        await tftOperator.setShopLock(false);
        if (this.pendingPurchase === pending) this.pendingPurchase = null;
        logger.info(`[StrategyService] 结束暂存购买 ${pending.champion}: ${reason}`);
    }

    /**
     * 重试暂存的购买
     * @description 商店里的目标还在、且备战席已经腾出位置（或能升星）时，把它买下来。
     *              如果商店已经刷新/槽位变了，就放弃这次暂存。
     */
    private async retryPendingPurchase(canContinue = this.canActInPlanning, goldFloor = this.getCloudShopGoldFloor()): Promise<void> {
        if (!canContinue()) return;
        const pending = this.pendingPurchase;
        if (!pending) return;

        const current = gameStateManager.getShopUnits()[pending.slot];
        if (!current || current.displayName !== pending.champion || this.hasReachedStarTarget(pending.champion as ChampionKey) ||
            !this.isImportantPurchase(pending.champion as ChampionKey)) {
            await this.releasePendingPurchase(canContinue, '商店已变化、已达星级目标或不再需要');
            return;
        }

        if (gameStateManager.getEmptyBenchSlotCount() <= 0 &&
            !gameStateManager.canUpgradeAfterBuy(pending.champion as ChampionKey)) {
            return; // 还没腾出位置
        }

        const gold = gameStateManager.getKnownGold();
        if (gold === null || gold < current.price + goldFloor) return;
        const result = await this.buyAndUpdateState(pending.slot, canContinue, goldFloor);
        if (result === SingleBuyResult.SUCCESS || result === SingleBuyResult.FAILED) {
            await this.releasePendingPurchase(canContinue, result === SingleBuyResult.SUCCESS ? '已买入' : '未确认买入');
        }
    }

    /**
     * 自动购买商店中的目标棋子
     * @param targetChampions 目标棋子集合
     * @param logPrefix 日志前缀
     * @returns BuyResult 购买结果
     *          - BOUGHT: 成功购买了至少一个棋子
     *          - NOTHING_TO_BUY: 商店没有想买的棋子
     *          - BENCH_FULL: 备战席已满，无法继续购买
     */
    private async autoBuyFromShop(
        targetChampions: Set<ChampionKey>,
        logPrefix: string = "自动购买",
        goldFloor = 0,
        allowWorkers: boolean = true,
        canContinue = this.canActInPlanning,
    ): Promise<BuyResult> {
        if (!canContinue() || this.unitPositionsDirty) return BuyResult.NOTHING_TO_BUY;
        if (gameStateManager.getKnownGold() === null) {
            logger.debug(`[StrategyService] 跳过${logPrefix}: 金币未确认`);
            return BuyResult.NOTHING_TO_BUY;
        }
        if (!this.cloudPlan) {
            await this.retryPendingPurchase(canContinue, goldFloor);
            if (this.pendingPurchase) return BuyResult.BENCH_FULL;
        }

        const shopUnits = gameStateManager.getShopUnits();
        const ownedChampions = gameStateManager.getOwnedChampionNames();

        const buyIndices = this.analyzePurchaseDecision(shopUnits, ownedChampions, targetChampions, allowWorkers);
        const pending = this.pendingPurchase;
        if (this.cloudPlan && pending && (shopUnits[pending.slot]?.displayName !== pending.champion ||
            !buyIndices.includes(pending.slot) || !this.isImportantPurchase(pending.champion as ChampionKey))) {
            await this.releasePendingPurchase(canContinue, '商店已变化或本回合不再需要');
        }

        // 商店没有想买的棋子
        if (buyIndices.length === 0) {
            return BuyResult.NOTHING_TO_BUY;
        }

        let hasBought = false;
        let benchFull = false;

        while (buyIndices.length > 0) {
            if (!canContinue() || this.unitPositionsDirty || (this.canActInPlanning() && this.planningTimeLeft() < 2_000)) break;
            const gold = gameStateManager.getKnownGold();
            if (gold === null) break;
            const currentShop = gameStateManager.getShopUnits();
            // 只有满席时，能立即合星的牌才可先于买不下的高优先级牌。合星后从队首恢复原顺序。
            const mergeIndex = this.cloudPlan && gameStateManager.getEmptyBenchSlotCount() === 0
                ? buyIndices.findIndex(slot => {
                    const card = currentShop[slot];
                    return card && gold >= card.price + goldFloor && !this.hasThreeStarCopy(card.displayName) &&
                        gameStateManager.canUpgradeAfterBuy(card.displayName);
                }) : -1;
            const [index] = buyIndices.splice(Math.max(0, mergeIndex), 1);
            const unit = currentShop[index];
            if (!unit || gold < unit.price + goldFloor) continue;

            const championName = unit.displayName as ChampionKey;
            if (this.hasThreeStarCopy(championName)) continue;
            // 满席没有安全腾位时仍试后续能直接合星的牌，不能被暂存或低优先级目标挡住。
            if (benchFull && gameStateManager.getEmptyBenchSlotCount() === 0 && !gameStateManager.canUpgradeAfterBuy(championName)) continue;
            const isTarget = targetChampions.has(championName);
            if (this.hasReachedStarTarget(championName)) continue;
            if (!this.analyzePurchaseDecision(currentShop.map((entry, slot) => slot === index ? entry : null),
                gameStateManager.getOwnedChampionNames(), targetChampions, allowWorkers).includes(index)) continue;

            logger.info(
                `[StrategyService] ${logPrefix}: ${championName} (￥${unit.price})，` +
                `原因: ${this.getBuyReason(unit, targetChampions)}`
            );

            // 尝试购买
            const result = await this.buyAndUpdateState(index, canContinue, goldFloor);

            if (result === SingleBuyResult.SUCCESS) {
                hasBought = true;
                if (this.pendingPurchase?.slot === index && this.pendingPurchase.champion === championName) {
                    await this.releasePendingPurchase(canContinue, '已按本回合优先级买入');
                }
                if (!this.unitPositionsDirty && this.canActInPlanning() && gameStateManager.getAvailableBoardSlots() > 0) {
                    await this.optimizeBoard(targetChampions, false);
                }
            } else if (result === SingleBuyResult.BENCH_FULL) {
                // 没有空位时，只有后续可以合星的牌仍值得尝试。
                benchFull = true;
                if (isTarget) {
                    logger.warn(`[StrategyService] 备战席已满，无法购买目标棋子 ${championName}`);
                }
                if (!this.cloudPlan) break;
            } else if (result === SingleBuyResult.UNCONFIRMED) {
                break; // 不盲点后续商店槽位，也不把尚不明确的结果写为失败
            } else if (isTarget && result === SingleBuyResult.FAILED) {
                logger.debug(`[StrategyService] 目标棋子 ${championName} 未买入`);
            }
        }

        // 只要曾成功买牌，调用方先重新评估上场与可用位置。
        if (benchFull && !hasBought) {
            return BuyResult.BENCH_FULL;
        }
        return hasBought ? BuyResult.BOUGHT : BuyResult.NOTHING_TO_BUY;
    }

    /**
     * 从屏幕重新识别并更新商店和金币状态
     * @description D 牌后调用，重新识别商店棋子和金币并更新到 GameStateManager
     *              不假设刷新扣多少钱，因为某些海克斯强化会让刷新免费或打折
     */
    private async updateShopStateFromScreen(): Promise<void> {
        const generation = this.gameGeneration;
        const round = this.getCurrentStageText();
        const reference = gameStateManager.getKnownGold() ?? this.goldReference;
        const [newShopUnits, newGold] = await Promise.all([
            tftOperator.getShopInfo(),
            tftOperator.getCoinCount(reference),
        ]);
        if (generation !== this.gameGeneration || this.isGameEnded || round !== gameStageMonitor.stageText) return;

        gameStateManager.updateShopUnits(newShopUnits);
        gameStateManager.updateGold(newGold);
        this.goldReference = newGold ?? reference;
    }

    /**
     * 从屏幕重新识别并更新装备栏状态
     */
    private async updateEquipStateFromScreen(): Promise<void> {
        const equipments = await tftOperator.getEquipInfo();
        gameStateManager.updateEquipments(equipments);
    }

    /**
     * 重置策略服务状态
     * @description 在游戏结束或停止时调用，清理所有状态
     *              会同时取消订阅事件并重置 GameStateManager
     */
    public reset(): void {
        // 取消订阅事件
        this.unsubscribe();
        this.gameGeneration++;
        this.roundStartedAt = 0;

        this.currentLineup = null;
        this.candidateLineups = [];
        this.availableLineups = [];
        this.selectionState = LineupSelectionState.NOT_INITIALIZED;
        this.targetChampionNames.clear();

        // 重置阶段/回合追踪
        this.currentStage = 0;
        this.currentRound = 0;

        // 重置游戏模式为默认值
        this.gameMode = TFTMode.NORMAL;
        this.lossStreakRoll = null;
        this.cloud = null;
        this.cloudPlan = null;
        this.cloudHud = null;
        this.lastConfirmedLevel = null;
        this.goldReference = null;
        this.unitPositionsDirty = false;
        this.stuckLoot = [];
        this.lastConfirmedHealth = null;
        this.cloudLineupChangedAt = '';
        this.allowCloudSurrender = false;
        this.pendingPurchase = null;
        this.equipmentTransferAttempts.clear();
        this.equipRetryAfter.clear();
        this.equipmentTransferCount = 0;
        this.equipmentTransferRound = '';
        this.lastRoundSnapshot = null;
        this.recentRoundResults = [];
        this.lastRoundResultRound = '';
        this.lastKnownStreak = null;
        this.selectedAugments = [];
        this.reforgeCount = 0;
        this.reforgeRound = '';

        // 同时重置 GameStateManager
        gameStateManager.reset();

        logger.info("[StrategyService] 策略服务已重置");
    }
}

// 导出单例实例，方便其他文件直接使用
export const strategyService = StrategyService.getInstance();
