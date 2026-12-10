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
} from "../TFTProtocolS18";
// 使用统一的赛季管理接口：业务代码不再直接依赖具体赛季常量
import {
    getCurrentEquipData,
    getCurrentTraitData,
    getChessDataByMode,
    getTraitDataS4,
    getChampionRange,
    CURRENT_SEASON,
} from "../TFTInfo/SeasonRegistry";
import {gameStateManager} from "./GameStateManager";
import {gameStageMonitor, GameStageEvent} from "./GameStageMonitor";
import {settingsStore} from "../utils/SettingsStore";
import {lineupLoader} from "../lineup";
import {LineupConfig, StageConfig, ChampionConfig, AugmentRecommendation} from "../lineup/LineupTypes";
// 羁绊/装备/棋子数据都通过上面 SeasonRegistry 的 getXxx 函数获取，
// 这里不再直接 import 具体赛季常量（避免赛季硬编码扩散）
import {UNSELLABLE_BOARD_UNITS} from "../TFTInfo/chess";
import {mouseController, MouseButtonType, BenchUnit, BenchLocation, BoardUnit, BoardLocation, LootOrb} from "../tft";
import {sleep} from "../utils/HelperTools";
import type {CloudAugmentChoice, CloudObservation, CloudPlan, CloudUnit} from '../ai/cloud-types';
import {takeoverState} from '../ai/takeover-state';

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
    /** 其他失败原因 */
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
            void this.onStageChange(event).catch(error => this.logHandlerError('stageChange', error));
        };
        this.onFightingStartHandler = () => {
            void this.onFightingStart().catch(error => this.logHandlerError('fightingStart', error));
        };
    }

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
        this.isGameEnded = true;
        logger.info("[StrategyService] 游戏已标记为结束，后续阶段事件将被忽略");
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

        // 每个回合重新获取云端计划；没有新计划时按本地规则执行（避免沿用上一回合的升级/搜牌参数）
        if (this.cloud) this.cloudPlan = null;

        // 暂存购买依靠商店锁定跨回合保留；超过 2 回合仍买不到就放弃，避免一直不刷新商店
        if (this.pendingPurchase) {
            this.pendingPurchase.roundsHeld++;
            if (this.pendingPurchase.roundsHeld > 2) {
                logger.info(`[StrategyService] 暂存购买 ${this.pendingPurchase.champion} 超过 2 回合，放弃并解锁商店`);
                tftOperator.resetShopLockState();
                this.pendingPurchase = null;
            }
        }

        // 更新当前阶段/回合
        this.currentStage = stage;
        this.currentRound = round;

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
            await this.refreshGameState();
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

        // 根据阶段类型分发到对应的战斗阶段处理器
        switch (currentStageType) {
            case GameStageType.EARLY_PVE:
            case GameStageType.PVE:
                // 所有 PVE 战斗阶段共用同一个处理器（打野怪、捡战利品）
                await this.handlePVEFighting();
                break;
            case GameStageType.PVP:
            case GameStageType.AUGMENT:
                // 海克斯阶段选完强化后就是普通 PVP 战斗，共用同一个处理器
                await this.handlePVPFighting();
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
                .find(unit => unit.tftUnit.displayName === cloudTarget &&
                    unit.equips.length < 3 && !unit.equips.some(equip => equip.name === itemName));
            if (target) {
                logger.info(`[AI接管] ${itemName} 按云端计划优先给 ${cloudTarget}`);
                return target.location;
            }
            logger.debug(`[AI接管] 云端指定的装备目标 ${cloudTarget} 不在场上/装备已满/已有同名装备，改用本地选择`);
        }

        const role = this.getEquipmentRolePreference(itemName);

        // 1) 优先走"核心/打工仔"逻辑（但会额外做一层前排/后排匹配）
        for (const config of coreChampions) {
            const wrapper = this.findUnitForEquipment(config.name, itemName);
            if (!wrapper) continue;
            if (wrapper.unit.equips.length >= 3) continue;

            if (this.doesUnitMatchEquipRole(wrapper.unit, role)) {
                return wrapper.unit.location;
            }
        }

        // 2) 退化：在全棋盘上按"装备倾向"挑一个最值钱（最强）的单位
        const boardUnits = gameStateManager.getBoardUnitsWithLocation().filter(u => u.equips.length < 3);
        if (boardUnits.length === 0) return null;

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

        // 过滤掉"特殊道具"（拆卸器/重铸器等），只对可穿戴装备执行策略。
        const equipments = rawEquipments.filter(e => this.isWearableEquipmentName(e.name));
        const skipped = rawEquipments.filter(e => !this.isWearableEquipmentName(e.name));

        if (equipments.length === 0) {
            const skippedHint = skipped.length > 0
                ? `（已跳过特殊道具: ${skipped.map(s => s.name).join(', ')}）`
                : "";
            // 只有拆卸器/重铸器时，仍然可能通过拆卸器把装备转移到正确的棋子身上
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
    private getStageConfigForLevel(level: number): StageConfig | undefined {
        if (!this.currentLineup) return undefined;

        // 人口等级范围：4-10（配置文件中定义的等级）
        const validLevels = [4, 5, 6, 7, 8, 9, 10] as const;

        // 1. 先尝试精确匹配
        const exactKey = `level${level}` as keyof typeof this.currentLineup.stages;
        if (this.currentLineup.stages[exactKey]) {
            return this.currentLineup.stages[exactKey];
        }

        // 2. 向下查找（从当前等级往下找最近的配置）
        for (let checkLevel = level - 1; checkLevel >= 4; checkLevel--) {
            const stageKey = `level${checkLevel}` as keyof typeof this.currentLineup.stages;
            const config = this.currentLineup.stages[stageKey];
            if (config) {
                return config;
            }
        }

        // 3. 向上查找（适用于 1-3 级的情况，找 level4 或更高）
        for (const checkLevel of validLevels) {
            if (checkLevel <= level) continue; // 跳过已经检查过的等级

            const stageKey = `level${checkLevel}` as keyof typeof this.currentLineup.stages;
            const config = this.currentLineup.stages[stageKey];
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
    private applyCloudLineup(lineupId: string | null): void {
        if (!lineupId || this.currentLineup?.id === lineupId) return;
        const target = this.availableLineups.find(lineup => lineup.id === lineupId);
        if (!target) {
            logger.debug(`[AI接管] 云端选择的阵容 ${lineupId} 不在候选列表中，保持当前阵容`);
            return;
        }

        const previous = this.currentLineup?.name ?? '未定';
        this.currentLineup = target;
        this.selectionState = LineupSelectionState.LOCKED;
        this.candidateLineups = [];
        this.updateTargetChampions(gameStateManager.getLevel());
        logger.info(`[AI接管] 变阵: ${previous} -> ${target.name} (${target.id})`);
    }

    /** 把本地棋子转成云端观察单位（带星级与已穿戴装备） */
    private toCloudUnit(unit: TFTUnit, stars?: number, equips?: {name: string}[]): CloudUnit {
        const items = equips?.map(equip => equip.name) ?? [];
        return {
            name: unit.displayName, cost: unit.price, traits: unit.traits,
            ...(stars && stars > 0 ? {stars} : {}),
            ...(items.length > 0 ? {items} : {}),
        };
    }

    /** 发给云端观察的候选阵容（全部可选阵容，而不是只有当前阵容） */
    private toCloudLineups(): CloudObservation['lineups'] {
        const lineups = this.availableLineups.length > 0 ? this.availableLineups : (this.cloud?.lineups ?? []);
        return lineups.map(lineup => ({
            id: lineup.id, name: lineup.name,
            core: lineup.stages.level8.champions.filter(unit => unit.isCore).map(unit => unit.name),
            champions: lineup.stages.level8.champions.map(unit => unit.name),
        }));
    }

    private async planCloudTurn(): Promise<void> {
        if (!this.cloud) return;
        this.cloud.assertTurn();
        const snapshot = gameStateManager.getSnapshotSync();
        if (!snapshot || !this.cloudHud) return;

        const playerStatus = gameStateManager.getPlayerStatus();
        const observation: CloudObservation = {
            round: this.getCurrentStageText(), phase: 'planning', ...this.cloudHud,
            playerHp: playerStatus.hp,
            playerRank: playerStatus.rank,
            streak: await tftOperator.getStreak(),
            board: snapshot.boardUnits.flatMap(unit => unit ? [this.toCloudUnit(unit.tftUnit, unit.starLevel, unit.equips)] : []),
            bench: snapshot.benchUnits.flatMap(unit => unit ? [this.toCloudUnit(unit.tftUnit, unit.starLevel, unit.equips)] : []),
            shop: snapshot.shopUnits.flatMap(unit => unit ? [this.toCloudUnit(unit)] : []),
            items: snapshot.equipments.map(item => item.name),
            lineups: this.toCloudLineups(),
            currentLineupId: this.currentLineup?.id ?? null,
        };
        this.cloud.assertTurn();
        // 详细日志（设置里的“详细”模式）里保留 AI 的思考输入，简略模式只看操作结果
        logger.debug(`[AI接管] ${observation.round} 观察: ${JSON.stringify(observation)}`);
        const plan = await this.cloud.advise(observation);
        this.cloud.assertTurn();
        this.cloudPlan = plan;

        // 云端可以在任意回合变阵；没有指定时保持当前阵容
        if (plan?.lineupId) this.applyCloudLineup(plan.lineupId);

        if (plan) {
            const level = plan.targetLevel === null ? '不主动升级' : `升到 ${plan.targetLevel} 级`;
            const roll = plan.rollGoldFloor === null || plan.maxRolls === 0 ? '不搜牌' : `最多搜 ${plan.maxRolls} 次`;
            logger.debug(
                `[AI接管] ${observation.round} 云端计划: ${plan.reason}（${level}，${roll}` +
                `${plan.highCostRoll ? '，梭哈高费' : ''}）` +
                `；买牌优先: ${plan.buyPriority.join('、') || '无'}` +
                `；站位: ${plan.positioning.map(item => `${item.champion}=${item.role}`).join('、') || '无'}` +
                `；装备: ${plan.equipFor.map(item => `${item.item}→${item.champion}`).join('、') || '无'}`
            );
        } else {
            logger.debug(`[AI接管] ${observation.round} 云端未返回可用计划，本回合按本地规则执行`);
        }
        if (!this.currentLineup) {
            if (plan?.lineupId) this.applyCloudLineup(plan.lineupId);
            else await this.matchAndLockLineup();
        }

        // 推送到首页面板：当前回合计划 + 最近几回合历史
        takeoverState.publish(
            {phase: 'running', round: observation.round, lineup: this.currentLineup?.name, plan},
            {round: observation.round, plan, message: plan ? plan.reason : '本回合使用本地规则', at: Date.now()},
        );
    }

    /**
     * 刷新游戏状态快照
     * @description 调用 TftOperator 采集所有游戏数据，更新到 GameStateManager
     *              这是 StrategyService 作为"大脑"协调数据采集的核心方法
     *
     * 注意：getBenchInfo 和 getFightBoardInfo 需要操作鼠标（右键点击棋子），
     *       所以这两个必须串行执行，不能并行！
     */
    public async refreshGameState(): Promise<void> {
        logger.info("[StrategyService] 开始采集游戏状态...");

        // 记录采集前的等级，用于检测等级变化
        const previousLevel = gameStateManager.getLevel();

        // 1. 先并行执行不需要鼠标操作的识别任务
        //    - getShopInfo: 只需要截图 + OCR，不操作鼠标
        //    - getEquipInfo: 只需要截图 + 模板匹配，不操作鼠标
        //    - getLevelInfo: 只需要截图 + OCR，不操作鼠标
        //    - getCoinCount: 只需要截图 + OCR，不操作鼠标
        const [shopUnits, equipments, initialLevelInfo, gold] = await Promise.all([
            tftOperator.getShopInfo(),
            tftOperator.getEquipInfo(),
            tftOperator.getLevelInfo(),
            tftOperator.getCoinCount(),
        ]) as [
            (TFTUnit | null)[],
            IdentifiedEquip[],
                { level: number; currentXp: number; totalXp: number } | null,
                number | null
        ];
        // 等级 OCR 偶尔会失败/读错；失败时补读一次，避免人口上限停留在旧等级导致有位置不补人
        let levelInfo = initialLevelInfo;
        for (let attempt = 0; !levelInfo && attempt < 2; attempt++) {
            await sleep(250);
            levelInfo = await tftOperator.getLevelInfo();
        }

        // 2. 串行执行需要鼠标操作的识别任务
        //    - getBenchInfo: 需要右键点击每个槽位
        //    - getFightBoardInfo: 需要右键点击每个槽位
        //    这两个不能并行，否则鼠标会乱跑！
        const benchUnits = await tftOperator.getBenchInfo();
        const boardUnits = await tftOperator.getFightBoardInfo();
        // 占位信息包含识别失败的棋子，人口/空位判断以它为准
        const benchOccupiedSlots = [...tftOperator.getLastBenchOccupiedSlots()];
        const boardOccupiedSlots = [...tftOperator.getLastBoardOccupiedSlots()];

        // 读取自己的血量和排名（右侧玩家列表）；识别失败时保留上一次的值
        try {
            const playerStatus = await tftOperator.getPlayerStatus();
            if (playerStatus.hp !== null || playerStatus.rank !== null) {
                gameStateManager.updatePlayerStatus(playerStatus.hp, playerStatus.rank);
            }
        } catch (error) {
            logger.debug(`[StrategyService] 玩家血量/排名识别失败: ${error instanceof Error ? error.message : error}`);
        }

        // 等级只会上升：OCR 偶尔会读低（例如把 8 读成 6），这里不允许回退，
        // 否则人口上限会算小，出现“明明还能上人却不补”的情况。
        const previousSnapshot = gameStateManager.getSnapshotSync();
        const useLevelInfo = levelInfo !== null && levelInfo.level >= previousLevel;
        const newLevel = Math.max(previousLevel, levelInfo?.level ?? previousLevel);
        if (this.cloud) this.cloudHud = {
            gold,
            level: useLevelInfo && levelInfo ? levelInfo.level : previousLevel,
            xp: useLevelInfo && levelInfo ? {current: levelInfo.currentXp, total: levelInfo.totalXp}
                : previousSnapshot ? {current: previousSnapshot.currentXp, total: previousSnapshot.totalXp} : null,
        };

        // 3. 更新到 GameStateManager
        gameStateManager.updateSnapshot({
            benchUnits,
            boardUnits,
            benchOccupiedSlots,
            boardOccupiedSlots,
            shopUnits,
            equipments,
            level: newLevel,
            currentXp: useLevelInfo && levelInfo ? levelInfo.currentXp : previousSnapshot?.currentXp ?? 0,
            totalXp: useLevelInfo && levelInfo ? levelInfo.totalXp : previousSnapshot?.totalXp ?? 0,
            gold: gold ?? 0,
        });

        // 4. 如果等级变化，更新目标棋子列表
        if (newLevel !== previousLevel) {
            logger.info(`[StrategyService] 等级变化: ${previousLevel} → ${newLevel}`);
            this.updateTargetChampions(newLevel);
        }

        logger.info("[StrategyService] 游戏状态采集完成");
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
    private async handlePVEFighting(): Promise<void> {
        logger.info("[StrategyService] PVE 战斗阶段：开始循环拾取战利品...");

        // 扫描间隔（毫秒）：每次拾取完成后等待一段时间再重新扫描
        // 设置较短的间隔，确保及时发现新掉落的战利品球
        const scanInterval = 2000;

        // 使用 while 循环持续扫描，直到战斗结束
        // 这样可以确保：
        // 1. 上一次 pickUpLootOrbs() 完成后才开始下一次
        // 2. 战斗结束时自动退出，不会残留定时器
        while (this.isFighting()) {
            this.cloud?.assertTurn();
            // 执行一轮战利品拾取
            await this.pickUpLootOrbs();

            // 如果战斗已结束，直接退出（避免多余的等待）
            if (!this.isFighting()) {
                break;
            }

            // 等待一段时间后再次扫描
            // 这个间隔可以根据实际情况调整：
            // - 太短：频繁截图，CPU 占用高
            // - 太长：响应太慢
            await sleep(scanInterval);
        }

        logger.info("[StrategyService] PVE 战斗阶段结束，停止拾取循环");
    }

    /**
     * 处理 PVP 战斗阶段 (玩家对战)
     * @description PVP 回合的战斗阶段：
     *              - 玩家对战通常不会掉落战利品球，但某些海克斯可能会
     *              - 执行一次战利品球搜索（以防万一）
     *              - 让小小英雄随机走动（防挂机）
     */
    private async handlePVPFighting(): Promise<void> {
        logger.info("[StrategyService] PVP 战斗阶段：观战中...");

        // 1. 执行一次战利品球搜索（某些海克斯可能会在 PVP 阶段掉落战利品）
        await this.pickUpLootOrbs({fast: true, budgetMs: 3500});

        // 2. 防挂机：持续随机走动
        // 说明：我们复用 antiAfk()，它内部会循环调用 `tftOperator.selfWalkAround()`，
        //      并在"战斗状态变化/回合变化"时自动退出循环，避免一直阻塞。
        await this.antiAfk();
    }

    /**
     * 拾取战利品球
     * @description 检测并拾取场上的战利品球
     *              战利品球有三种类型：普通(银色)、蓝色、金色
     *
     * 拾取策略：
     * 1. 检测场上所有战利品球的位置
     * 2. 按 X 坐标从左到右排序（小小英雄默认在左下角，从左往右是最短路径）
     * 3. 依次移动小小英雄到战利品球位置拾取
     * 4. 每次点击后重新截图确认法球是否真的消失；还在就改点球心重试
     * 5. 一轮结束后重新扫描，把仍然留在场上的法球再捡一遍（重拾机制）
     *
     * 中断策略：
     * - 记录调用时的战斗状态（isFighting）
     * - 每次拾取前检查状态是否变化
     * - 状态变化时立即停止（无论是战斗→非战斗，还是非战斗→战斗）
     *
     * @returns 是否确认拾取了至少一个法球（用于判断是否需要重新执行装备策略）
     */
    private async pickUpLootOrbs(options: {fast?: boolean; maxOrbs?: number; budgetMs?: number} = {}): Promise<boolean> {
        const fast = options.fast === true;
        const startedAt = Date.now();
        // 备战阶段只给几秒钟预算，避免捡球把整个运营时间吃掉
        const budgetMs = options.budgetMs ?? (fast ? 4000 : Number.POSITIVE_INFINITY);
        const maxPasses = fast ? 1 : 2;
        const maxOrbs = options.maxOrbs ?? (fast ? 3 : Number.POSITIVE_INFINITY);

        // 记录调用时的战斗状态，用于检测状态变化
        const initialFightingState = this.isFighting();

        logger.info(`[StrategyService] 开始检测战利品球... (当前战斗状态: ${initialFightingState})`);

        // 1. 检测场上的战利品球
        let lootOrbs = await tftOperator.getLootOrbs();

        if (lootOrbs.length === 0) {
            logger.info("[StrategyService] 未检测到战利品球");
            return false;
        }

        logger.info(`[StrategyService] 检测到 ${lootOrbs.length} 个战利品球`);

        // 先把小小英雄归位到默认点，后面才能按“玩家位置 -> 法球”的方向延长点击
        await tftOperator.selfResetPosition();
        await sleep(fast ? 250 : 600);
        let playerPosition = {...littleLegendDefaultPoint};

        let pickedCount = 0;  // 记录“确认被捡起”的数量

        // 最多两轮：第一轮按从左到右的顺序捡；第二轮对仍然检测得到的球重试。
        // PVE 战斗由上层循环反复调用本方法，规划阶段的兜底调用也能在第二轮补捡。
        outer:
        for (let pass = 0; pass < maxPasses && lootOrbs.length > 0; pass++) {
            if (pass > 0) {
                logger.info(`[StrategyService] 第 ${pass + 1} 轮拾取：重新扫描场上剩余的法球...`);
            }

            // 按 X 坐标从左到右排序（最短路径：小小英雄默认在左下角）
            const sortedOrbs = [...lootOrbs].sort((a, b) => a.x - b.x).slice(0, maxOrbs);

            for (const orb of sortedOrbs) {
                if (Date.now() - startedAt > budgetMs) {
                    logger.info(`[StrategyService] 法球拾取超过 ${budgetMs}ms 预算，停止本回合拾取`);
                    break outer;
                }

                // 检查战斗状态是否发生变化
                // 无论是 战斗→非战斗 还是 非战斗→战斗，状态变了就停止拾取
                const currentFightingState = this.isFighting();
                if (currentFightingState !== initialFightingState) {
                    logger.info(
                        `[StrategyService] 战斗状态变化 (${initialFightingState} → ${currentFightingState})，停止拾取`
                    );
                    await tftOperator.selfResetPosition();
                    return pickedCount > 0;
                }

                const result = await this.tryPickUpLootOrb(orb, playerPosition, fast);
                playerPosition = result.position;
                if (result.picked) pickedCount++;
            }

            // 一轮结束后重新识别：确认哪些球还在（也可能是战斗中新掉落的）
            lootOrbs = await tftOperator.getLootOrbs();
            if (lootOrbs.length > 0 && !fast) {
                logger.info(`[StrategyService] 仍有 ${lootOrbs.length} 个法球没有被捡起，准备重试`);
            }
        }

        logger.info(`[StrategyService] 战利品拾取完成，确认拾取 ${pickedCount} 个`);
        await tftOperator.selfResetPosition();

        return pickedCount > 0;
    }

    /**
     * 尝试拾取一个法球，并用重新截图确认是否真的被捡起
     * @description 第一次按“玩家 -> 法球”的延长线点击（避开棋子/地形遮挡）；
     *              如果法球还在，第二次直接点球心重试。
     * @returns picked: 是否确认拾取；position: 最后一次点击的位置，作为下一个法球的路径起点
     */
    private async tryPickUpLootOrb(
        orb: LootOrb,
        playerPosition: {x: number; y: number},
        fast = false,
    ): Promise<{picked: boolean; position: {x: number; y: number}}> {
        const extendPoint = this.getLootOrbExtendedPoint(orb, playerPosition, 45);
        const directPoint = this.clampToLootRegion({x: orb.x, y: orb.y});
        // 备战阶段用短等待、只试一次，避免长时间占用鼠标和截图
        const attempts = fast
            ? [{point: extendPoint, waitMs: 1200, label: "延长线"}]
            : [
                {point: extendPoint, waitMs: 2600, label: "延长线"},
                {point: directPoint, waitMs: 2000, label: "球心"},
            ];

        let lastPosition = playerPosition;
        for (let i = 0; i < attempts.length; i++) {
            const attempt = attempts[i];
            logger.info(
                `[StrategyService] 拾取 ${orb.type} 法球${i > 0 ? '（重试）' : ''}: ` +
                `位置 (${orb.x}, ${orb.y}) -> ${attempt.label} (${attempt.point.x}, ${attempt.point.y})`
            );

            await mouseController.clickAt(attempt.point, MouseButtonType.RIGHT);
            lastPosition = attempt.point;

            // 等待小小英雄走过去并确认球是否消失
            if (await this.waitForLootOrbGone(orb, attempt.waitMs)) {
                logger.info(`[StrategyService] ${orb.type} 法球已确认拾取`);
                return {picked: true, position: lastPosition};
            }

            logger.info(
                `[StrategyService] ${orb.type} 法球仍在 (${orb.x}, ${orb.y})，` +
                `${i + 1 < attempts.length ? '改为直接点球心重试' : '本轮放弃，等待下次扫描'}`
            );
        }

        return {picked: false, position: lastPosition};
    }

    /**
     * 轮询确认法球是否已经消失
     * @param timeoutMs 最长等待时间；小小英雄走到法球需要一点时间，发现消失就提前返回
     */
    private async waitForLootOrbGone(orb: LootOrb, timeoutMs: number): Promise<boolean> {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            await sleep(600);
            const remaining = await tftOperator.getLootOrbs();
            if (!this.findNearbyLootOrb(remaining, orb)) return true;
        }
        return false;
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

    /** 从“玩家位置 -> 法球”方向延长一段，避免直接点球心时被棋子/地形挡住 */
    private getLootOrbExtendedPoint(
        orb: LootOrb,
        playerPosition: {x: number; y: number},
        extend: number,
    ): {x: number; y: number} {
        const dx = orb.x - playerPosition.x;
        const dy = orb.y - playerPosition.y;
        const distance = Math.hypot(dx, dy);
        const targetX = orb.x + (distance > 1 ? dx / distance : 1) * extend;
        const targetY = orb.y + (distance > 1 ? dy / distance : 0) * extend;
        return this.clampToLootRegion({x: targetX, y: targetY});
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
            `[StrategyService] 前期策略 - 金币: ${gameStateManager.getGold()}，` +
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

    /**
     * 尝试卖出一个无用棋子单位（用于腾位置）
     * @param targetChampions 目标棋子集合
     * @returns 是否成功卖出
     */
    private async sellSingleTrashUnit(targetChampions: Set<ChampionKey>): Promise<boolean> {
        const benchUnits = gameStateManager.getBenchUnitsWithIndex();

        // 筛选可卖棋子：非目标棋子可卖
        // 注意：非目标棋子即使是对子也可以卖（已不在目标阵容中，三连无意义）
        //       只有目标棋子的对子才需要保护
        const candidates = benchUnits.filter(({unit}) => {
            const name = unit.tftUnit.displayName as ChampionKey;
            // 不可售卖的棋子（训练假人、魔像等）排除
            if (UNSELLABLE_BOARD_UNITS.has(name)) return false;
            // 目标棋子不卖
            if (targetChampions.has(name)) return false;
            // 梭哈高费时，4/5 费棋子是转阵容的资本，不随便卖
            if (this.cloudPlan?.highCostRoll && unit.tftUnit.price >= 4) return false;
            return true;
        });

        if (candidates.length === 0) return false;

        // 按价格从低到高排序，优先卖便宜的
        candidates.sort((a, b) => a.unit.tftUnit.price - b.unit.tftUnit.price);

        const target = candidates[0];
        logger.info(`[StrategyService] 腾位置卖出: ${target.unit.tftUnit.displayName}`);

        const sold = await tftOperator.sellUnit(`SLOT_${target.index + 1}`);
        if (!sold) {
            logger.warn(`[StrategyService] 腾位置卖出未生效: ${target.unit.tftUnit.displayName}`);
            return false;
        }
        gameStateManager.setBenchSlotEmpty(target.index);
        gameStateManager.updateGold(gameStateManager.getGold() + target.unit.tftUnit.price);
        await sleep(100);

        return true;
    }

    /**
     * 批量分析商店购买决策
     * @param shopUnits 商店棋子列表
     * @param ownedChampions 已拥有的棋子名称集合
     * @param targetChampions 目标阵容棋子集合
     * @returns 建议购买的商店槽位索引数组（已按优先级排序）
     *
     * @description 购买优先级：
     *              1. 目标阵容内的棋子 → 无条件购买（不管有没有空位）
     *              2. 已拥有的棋子 → 无条件购买（可以升星）
     *              3. 非目标棋子 → 只有场上有空位时才买，优先买高费的（当打工仔）
     */
    private analyzePurchaseDecision(
        shopUnits: (TFTUnit | null)[],
        ownedChampions: Set<ChampionKey>,
        targetChampions: Set<ChampionKey>
    ): ShopSlotIndex[] {
        // 分类：目标棋子、已有棋子、打工棋子
        const targetIndices: ShopSlotIndex[] = [];      // 目标阵容棋子（必买）
        const ownedIndices: ShopSlotIndex[] = [];       // 已有棋子（必买，可升星）
        const highCostIndices: ShopSlotIndex[] = [];    // 梭哈高费：任意 4/5 费棋子
        const workerCandidates: { index: ShopSlotIndex; price: number }[] = [];  // 打工候选
        // AI 接管：云端指定的本回合优先购买棋子，和阵容目标一样必买
        const cloudPriority = new Set(this.cloudPlan?.buyPriority ?? []);
        // AI 接管：转九五/梭哈高费时，任何 4/5 费棋子都值得先拿在手里
        const highCostRoll = this.cloudPlan?.highCostRoll === true;

        for (let i = 0; i < shopUnits.length; i++) {
            const unit = shopUnits[i];
            if (!unit) continue;

            const name = unit.displayName as ChampionKey;
            const slotIndex = i as ShopSlotIndex;  // 安全断言：i 的范围是 0-4

            // 如果已经有 3 星了，就不买了
            if (this.hasThreeStarCopy(name)) {
                continue;
            }

            if (targetChampions.has(name) || cloudPriority.has(name)) {
                // 目标阵容棋子 / 云端优先购买：必买
                targetIndices.push(slotIndex);
            } else if (highCostRoll && unit.price >= 4) {
                // 梭哈高费：非目标的高费牌也先拿下，作为转阵容的资本
                highCostIndices.push(slotIndex);
            } else if (ownedChampions.has(name)) {
                // 已有棋子：必买（可升星）
                ownedIndices.push(slotIndex);
            } else {
                // 非目标棋子：候选打工仔
                workerCandidates.push({index: slotIndex, price: unit.price});
            }
        }

        // 打工棋子按费用从高到低排序（高费战斗力强）
        workerCandidates.sort((a, b) => b.price - a.price);

        // 计算可以买多少个打工仔（只有场上有空位才买）
        // 注意：这里用 BoardSlots 来限制打工仔数量是合理的，因为打工仔最终是要上场的
        const availableSlots = gameStateManager.getAvailableBoardSlots();
        const workersToBuy = workerCandidates
            .slice(0, Math.max(0, availableSlots))  // 最多买到填满空位
            .map(w => w.index);

        // 合并结果：目标棋子 > 云端优先/梭哈高费 > 已有棋子 > 打工棋子
        const result = [...targetIndices, ...highCostIndices, ...ownedIndices, ...workersToBuy];

        logger.debug(
            `[StrategyService] 购买分析 - 目标棋子: ${targetIndices.length}个，` +
            `梭哈高费: ${highCostIndices.length}个，` +
            `已有棋子: ${ownedIndices.length}个，打工棋子: ${workersToBuy.length}个`
        );

        return result;
    }

    /**
     * 优化棋盘阵容（通用方法，适用于所有阶段）
     * @param targetChampions 目标棋子集合（用于评估棋子价值）
     * @description
     * - 有空位：自动上场备战席的目标棋子
     * - 满员：用备战席的强力棋子替换场上的弱棋子
     */
    private async optimizeBoard(targetChampions: Set<ChampionKey>): Promise<void> {
        // ====== 步骤 0：先清理场上的同名重复棋子 ======
        // 如果场上有同名棋子（例如两个 2★ 安妮），保留战斗力最强的，把弱的移回备战席或卖掉
        await this.removeDuplicatesFromBoard(targetChampions);

        const availableSlots = gameStateManager.getAvailableBoardSlots();
        const occupiedCount = gameStateManager.getBoardUnitCount();
        const recognizedCount = gameStateManager.getBoardUnits().filter(Boolean).length;
        logger.info(
            `[StrategyService] 棋盘人口: ${occupiedCount}/${gameStateManager.getBoardCapacity()}，` +
            `已识别身份 ${recognizedCount}，可上场 ${availableSlots}`
        );

        if (availableSlots > 0) {
            // 有空位，上场备战席棋子
            await this.autoPlaceUnitsToEmptySlots(targetChampions, availableSlots);
        } else {
            // 满员，执行替换逻辑
            await this.autoReplaceWeakestUnit(targetChampions);
        }
    }

    /**
     * 自动根据算法将备战席棋子上场到空位
     * @param targetChampions 目标棋子集合
     * @param availableSlots 可用空位数量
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

                const placed = await tftOperator.moveBenchToBoard(unit.location, targetLocation);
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

                const sold = await tftOperator.sellUnit(worstBoard.location);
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
                const moved = await tftOperator.moveBoardToBench(worstBoard.location, emptyBenchSlot);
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

                const sold = await tftOperator.sellUnit(worstBoard.location);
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
                const placed = await tftOperator.moveBenchToBoard(bestBench.unit.location, targetLocation);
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
            if (u.starLevel === -1) return false;
            if (u.tftUnit.displayName.includes('锻造器')) return false;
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
     *              1. 目标阵容中的核心棋子 → +10000
     *              2. 当前等级配置中的目标棋子 → +3000（优先摆放本等级的最优组合）
     *              3. 更高等级配置中的目标棋子（不在当前等级配置里） → +1000
     *              4. 能凑羁绊的棋子 → +500（上场后能让羁绊达到/接近激活门槛）
     *              5. 棋子费用 → 每费 +100（高费棋子战斗力更强）
     *              6. 棋子星级 → 每星 +10（最低优先级）
     *
     *  为什么区分"当前等级"和"更高等级"的目标棋子？
     *  - 每个等级的阶段配置（level4、level7、level10 等）定义了该等级下的最优棋子组合
     *  - 当人口位有限时，应该优先放置当前等级配置中的棋子（它们组成的羁绊最强）
     *  - 更高等级的棋子只有在当前等级的棋子不够用时才需要上场补位
     *  - 例如：8 级时，level8 配置有 8 个棋子，应该优先上这 8 个；
     *         如果备战席有 level10 才需要的基兰，分数低于 level8 的璐璐
     */
    private calculateUnitScore(unit: TFTUnit, starLevel: number, targetChampions: Set<ChampionKey>): number {
        let score = 0;
        const championName = unit.displayName as ChampionKey;

        // 获取核心棋子名称集合
        const coreChampionNames = new Set<ChampionKey>(
            this.getCoreChampions().map(c => c.name as ChampionKey)
        );

        // 获取"当前等级配置"中的棋子名称集合
        // getStageConfigForLevel 会返回当前等级（精确/向下/向上查找）对应的阶段配置
        const currentLevelChampionNames = new Set<ChampionKey>(
            (this.getStageConfigForLevel(gameStateManager.getLevel())?.champions ?? [])
                .map(c => c.name as ChampionKey)
        );

        // 优先级 1: 目标阵容中的核心棋子（不管在不在当前等级配置中，核心永远最高）
        if (targetChampions.has(championName) && coreChampionNames.has(championName)) {
            score += 10000;
        }
        // 优先级 2: 当前等级配置中的目标棋子（本等级最优组合，优先上场）
        else if (targetChampions.has(championName) && currentLevelChampionNames.has(championName)) {
            score += 3000;
        }
        // 优先级 3: 更高等级的目标棋子（不在本等级配置中，但在 targetChampionNames 里）
        //           这些棋子是未来升级后才需要的，当前等级优先级较低
        else if (targetChampions.has(championName)) {
            score += 1000;
        }
        // 优先级 4: 能凑羁绊的棋子（上场后能增加羁绊计数）
        else {
            const synergyBonus = this.calculateSynergyScore(championName);
            score += synergyBonus;
        }

        // 梭哈高费：非目标的 4/5 费棋子也值得上场，5 费可以顶掉部分普通目标棋子
        if (this.cloudPlan?.highCostRoll && !targetChampions.has(championName) && unit.price >= 4) {
            score += unit.price >= 5 ? 3500 : 1500;
        }

        // 优先级 5: 棋子费用（高费棋子战斗力更强）
        score += unit.price * 100;

        // 优先级 6: 棋子星级（最低优先级）
        score += starLevel * 10;

        return score;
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
     * 计算一个棋子上场后能带来的羁绊收益分
     * @param championName 候选上场的棋子名称
     * @returns 羁绊收益分（0-500），分数越高表示越能凑成有效羁绊
     *
     * @description 评分逻辑（结合 trait.ts 中的 levels 激活阈值）：
     *
     *   1. 获取当前场上所有棋子的羁绊计数（traitCounts）
     *   2. 获取候选棋子的羁绊列表
     *   3. 对每个羁绊，查找 levels 阈值数据：
     *      - 如果 levels[0] === 1（自激活羁绊，如铸星龙王），棋子自己上场就能激活 → 250 分
     *      - 如果 currentCount + 1 恰好达到某个 level 阈值 → 250 分（触发激活！）
     *      - 如果 currentCount + 1 距离最近的 level 阈值只差 1 → 150 分（临门一脚）
     *      - 如果 currentCount >= 1 但离阈值还远 → 50 分（在凑羁绊路上，不算白搭）
     *      - 如果 currentCount === 0 且 levels[0] > 2 → 0 分（孤立且很难凑，没意义）
     *      - 如果 currentCount === 0 且 levels[0] === 2 → 30 分（离激活只差1个，给一点鼓励分）
     *
     *   上限 500（避免非目标棋子分数超过目标棋子的 1000）
     */
    private calculateSynergyScore(championName: ChampionKey): number {
        const traits = this.getChampionTraits(championName);
        if (traits.length === 0) return 0;

        // 统计场上棋子的羁绊计数
        const boardUnits = gameStateManager.getBoardUnitsWithLocation();
        const traitCounts = new Map<string, number>();

        for (const unit of boardUnits) {
            const unitTraits = this.getChampionTraits(unit.tftUnit.displayName);
            for (const trait of unitTraits) {
                traitCounts.set(trait, (traitCounts.get(trait) || 0) + 1);
            }
        }

        // 获取羁绊激活阈值数据
        const traitDataMap = this.getTraitDataForMode();

        let synergyScore = 0;

        for (const trait of traits) {
            const currentCount = traitCounts.get(trait) || 0;
            const afterCount = currentCount + 1; // 该棋子上场后的计数

            // 查找该羁绊的 levels 激活阈值
            const traitData = traitDataMap[trait];
            if (!traitData) {
                // 没有找到羁绊数据（理论上不应该发生），用简单逻辑兜底
                if (currentCount >= 1) synergyScore += 50;
                continue;
            }

            const levels = traitData.levels;
            const minLevel = levels[0]; // 最低激活阈值

            // 情况 1：自激活羁绊（levels[0] === 1），如铸星龙王、山隐之焰
            // 这个棋子自己上场就能满足羁绊，无需场上有其他同羁绊棋子
            if (minLevel === 1 && afterCount >= 1) {
                synergyScore += 250;
                continue;
            }

            // 情况 2：检查上场后是否能恰好达到某个激活阈值
            if (levels.includes(afterCount)) {
                // 上场后正好激活！高分
                synergyScore += 250;
                continue;
            }

            // 情况 3：检查离最近的激活阈值有多远
            // 找到第一个 >= afterCount 的阈值
            const nextLevel = levels.find(l => l >= afterCount);
            if (nextLevel !== undefined) {
                const gap = nextLevel - afterCount; // 还差多少个棋子才能激活

                if (gap === 1) {
                    // 只差 1 个就能激活 → 临门一脚，较高分
                    synergyScore += 150;
                } else if (gap === 2) {
                    // 差 2 个，有一定价值
                    synergyScore += 80;
                } else if (currentCount >= 1) {
                    // 已经有同羁绊棋子在场上，说明在凑的路上
                    synergyScore += 50;
                } else if (minLevel === 2) {
                    // 场上 0 个但最低阈值只要 2，上场后就差 1 个了
                    synergyScore += 30;
                }
                // 其他情况（场上0个且阈值很高）→ 不加分
            }
        }

        // 上限 500（避免非目标棋子分数超过目标棋子的 1000）
        return Math.min(500, synergyScore);
    }

    /**
     * 清理场上的同名重复棋子
     * @param targetChampions 目标棋子集合
     * @description 遍历场上棋子，如果有同名的，保留战斗力最强的，
     *              其余的移回备战席或卖掉。
     *
     * 例如：场上有两个 2★ 安妮，保留分数高的那个，另一个移回备战席
     */
    private async removeDuplicatesFromBoard(targetChampions: Set<ChampionKey>): Promise<void> {
        const boardUnits = gameStateManager.getBoardUnitsWithLocation();
        if (boardUnits.length <= 1) return;

        // 按棋子名称分组
        const nameGroups = new Map<string, typeof boardUnits>();
        for (const unit of boardUnits) {
            const name = unit.tftUnit.displayName;
            if (!nameGroups.has(name)) {
                nameGroups.set(name, []);
            }
            nameGroups.get(name)!.push(unit);
        }

        // 找出有重复的组
        for (const [name, units] of nameGroups) {
            if (units.length <= 1) continue;

            // 不可售卖的棋子（训练假人、魔像等）跳过去重，卖不掉也移不掉
            if (UNSELLABLE_BOARD_UNITS.has(name)) continue;

            logger.info(`[StrategyService] 发现场上重复棋子: ${name} x${units.length}，开始清理...`);

            // 按分数排序，保留最强的
            const sorted = [...units].sort((a, b) => {
                const aScore = this.calculateUnitScore(a.tftUnit, a.starLevel, targetChampions);
                const bScore = this.calculateUnitScore(b.tftUnit, b.starLevel, targetChampions);
                return bScore - aScore;
            });

            // 从第二个开始，都是需要移除的
            for (let i = 1; i < sorted.length; i++) {
                const duplicate = sorted[i];
                const hasEquips = duplicate.equips && duplicate.equips.length > 0;
                const emptyBenchSlot = gameStateManager.getFirstEmptyBenchSlotIndex();

                if (hasEquips) {
                    // 带装备的卖掉，回收装备
                    logger.info(
                        `[StrategyService] 去重(卖出回收装备): ${name} (${duplicate.location}) ` +
                        `[装备: ${duplicate.equips!.map(e => e.name).join(', ')}]`
                    );
                    const sold = await tftOperator.sellUnit(duplicate.location);
                    if (!sold) {
                        logger.warn(`[StrategyService] 去重中止：${name} 没有确认卖出`);
                        continue;
                    }
                    await sleep(500);
                    await this.updateEquipStateFromScreen();
                    gameStateManager.clearBoardLocation(duplicate.location);
                } else if (emptyBenchSlot !== -1) {
                    // 无装备且备战席有空位，移回备战席
                    logger.info(`[StrategyService] 去重(移回备战席): ${name} (${duplicate.location})`);
                    const moved = await tftOperator.moveBoardToBench(duplicate.location, emptyBenchSlot);
                    if (!moved) {
                        logger.warn(`[StrategyService] 去重中止：${name} 没有确认移回备战席`);
                        continue;
                    }
                    gameStateManager.moveBoardToBench(duplicate.location, emptyBenchSlot);
                    await sleep(100);
                } else {
                    // 无装备但备战席满了，只能卖掉
                    logger.info(`[StrategyService] 去重(卖出): ${name} (${duplicate.location})`);
                    const sold = await tftOperator.sellUnit(duplicate.location);
                    if (!sold) {
                        logger.warn(`[StrategyService] 去重中止：${name} 没有确认卖出`);
                        continue;
                    }
                    gameStateManager.clearBoardLocation(duplicate.location);
                    gameStateManager.updateGold(gameStateManager.getGold() + duplicate.tftUnit.price);
                    await sleep(100);
                }
            }
        }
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
                        const placed = await tftOperator.moveBenchToBoard(justBought.location, targetLocation);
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
    private async antiAfk(): Promise<void> {
        if (this.cloud) return;
        logger.info("[StrategyService] 开始防挂机循环走动...");

        // 记录进入时的阶段/回合，用于检测回合变化
        const entryStage = this.currentStage;
        const entryRound = this.currentRound;

        // 记录进入时的战斗状态，用于检测战斗状态变化
        const entryFightingState = this.isFighting();

        // 走动间隔（毫秒）
        const walkInterval = 3000;

        while (true) {
            // 退出条件 1：战斗状态发生变化（非战斗→战斗 或 战斗→非战斗）
            if (this.isFighting() !== entryFightingState) {
                logger.info("[StrategyService] 检测到战斗状态变化，退出防挂机循环");
                break;
            }

            // 退出条件 2：回合发生变化（说明进入了新回合）
            if (this.currentStage !== entryStage || this.currentRound !== entryRound) {
                logger.info("[StrategyService] 检测到回合变化，退出防挂机循环");
                break;
            }

            // 执行一次随机走动
            try {
                await tftOperator.selfWalkAround();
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
     * 执行顺序：
     * 1. 先购买当前商店的目标棋子（每回合商店会自动刷新，不要浪费）
     * 2. 优化棋盘（上棋子 + 替换弱棋子）
     * 3. TODO: 根据策略决定是否 D 牌、升级等
     *
     * 调用时机：2-1 首次 PVP 锁定阵容后，以及后续所有回合
     */
    private async executeCommonStrategy(): Promise<void> {
        if (this.cloud && this.selectionState === LineupSelectionState.PENDING) await this.matchAndLockLineup();
        logger.debug("[StrategyService] 执行通用运营策略");

        // 小小英雄归位（避免挡住商店）
        // 注意：通用策略过程中会发生很多鼠标操作（买牌/上场/卖棋/拖装备等），
        //      小小英雄可能在过程中被"顺带"移动导致遮挡识别区域。
        //      所以这里除了开头归位一次外，函数结束时也会兜底再归位一次。
        await tftOperator.selfResetPosition();

        try {
            // 0. 备战阶段先捡法球：法球会掉落装备/金币，先捡起来才能在本回合分配装备。
            //    战斗阶段已经捡过一轮，这里主要补捡战斗结束后才浮上来的法球。
            try {
                const pickedAtStart = await this.pickUpLootOrbs({fast: true, maxOrbs: 3, budgetMs: 4000});
                if (pickedAtStart) {
                    logger.info("[StrategyService] 备战阶段捡到法球，刷新装备和金币后继续运营");
                    await this.updateEquipStateFromScreen();
                    const gold = await tftOperator.getCoinCount();
                    if (gold !== null) gameStateManager.updateGold(gold);
                }
            } catch (e: any) {
                logger.warn(`[StrategyService] 备战阶段拾取法球失败: ${e?.message ?? e}`);
            }

            // 1. 处理"右键弹浮窗"特殊单位（锻造器选装备 + 时空核心卖经验，腾出备战席空间）
            await this.handleItemForges();

            // 1. 获取已有棋子和目标棋子
            const ownedChampions = gameStateManager.getOwnedChampionNames();
            const targetChampions = this.targetChampionNames;

            logger.info(
                `[StrategyService] 通用策略 - 金币: ${gameStateManager.getGold()}，` +
                `备战席空位: ${gameStateManager.getEmptyBenchSlotCount()}，` +
                `已有棋子: ${Array.from(ownedChampions).join(', ') || '无'}`
            );

            // 2. 分析商店并购买
            await this.autoBuyFromShop(targetChampions, "购买决策");

            // 3. 优化棋盘（上棋子 + 替换弱棋子）
            await this.optimizeBoard(targetChampions);
            // 上场可能腾出了备战席，重试暂存购买
            await this.retryPendingPurchase();

            // 4. 升级策略 (先决定是否升级，因为升级会消耗大量金币，影响后续 D 牌)
            const levelBeforeUpgrade = gameStateManager.getLevel();
            await this.planLossStreakRoll();
            await this.executeLevelUpStrategy();

            // 升级会立刻增加人口上限：重新评估目标棋子，并把备战席的棋子补上新空位。
            // 否则多出来的人口会一直空到下一回合，本回合买到的棋子也没地方站。
            const levelAfterUpgrade = gameStateManager.getLevel();
            if (levelAfterUpgrade !== levelBeforeUpgrade) {
                this.updateTargetChampions(levelAfterUpgrade);
                logger.info(
                    `[StrategyService] 升级后人口变化: Lv.${levelBeforeUpgrade} -> Lv.${levelAfterUpgrade}，` +
                    `重新评估阵容并补位（人口上限 ${gameStateManager.getBoardCapacity()}，` +
                    `可上场 ${gameStateManager.getAvailableBoardSlots()}）`
                );
                await this.optimizeBoard(targetChampions);
                await this.retryPendingPurchase();
            }

            // 5. D 牌前清理：为了防止 D 牌时爆仓，先清理掉无用的杂鱼
            //    (腾出空间比凑利息更重要，否则 D 到了好牌买不下来)
            await this.trySellTrashUnits();
            // 清理杂鱼可能腾出了备战席，重试暂存购买
            await this.retryPendingPurchase();

            // 6. D 牌策略，包含D牌，买牌和上牌
            await this.executeRollingLoop(targetChampions);

            // 7. 卖多余棋子 (凑利息/再次清理)
            await this.sellExcessUnits();

            // 刷新游戏状态，确保 D 牌后的棋盘和备战席状态是最新的
            // (因为 D 牌过程中可能有买卖和上场操作，但 GameStateManager 只是部分模拟更新)
            // 暂时先注释掉，看看会不会影响实际效果。
            // await this.refreshGameState();

            // 但调用一下operator的刷新装备栏是有必要的。并把新的数据更新到manager中。
            // 因为我们在卖棋子的过程中，可能棋子本身是带装备的。卖掉后，装备就变多了。
            await this.updateEquipStateFromScreen();

            // 8. 调整站位 (近战前排/远程后排)
            await this.adjustPositions();

            // 9. 装备策略 (合成与穿戴)
            // 注意：装备拖拽属于"高风险操作"。
            // 激进策略（保前四向）：只要"不在战斗中"且"装备栏非空"，就执行（哪怕先给打工仔挂装备也行）。
            // executeEquipStrategy 内部会自动判断是否满足执行条件
            const capacityBeforeEquip = gameStateManager.getBoardCapacity();
            await this.executeEquipStrategy();

            // 金铲铲冠冕 / 自然之力会直接增加人口上限，和升级一样需要立刻补位
            const capacityAfterEquip = gameStateManager.getBoardCapacity();
            if (capacityAfterEquip > capacityBeforeEquip) {
                logger.info(
                    `[StrategyService] 装备增加了人口上限: ${capacityBeforeEquip} -> ${capacityAfterEquip}，重新评估并补位`
                );
                await this.optimizeBoard(targetChampions);
            }
        } finally {
            // 兜底：通用策略结束后，再拾取一次法球，避免浪费剩余时间
            // 如果捡到了法球，可能获得了新装备，需要重新执行装备策略
            try {
                logger.info("[StrategyService] 通用策略结束，兜底拾取法球...");
                const pickedOrbs = await this.pickUpLootOrbs({fast: true, maxOrbs: 3, budgetMs: 3500});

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
                await tftOperator.selfResetPosition();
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
        // 查找备战席中的所有锻造器
        const forges = gameStateManager.findItemForges();
        // 查找备战席中的所有"未来战士核心"（备战席内显示名为"时空核心"）
        // 它和锻造器一样属于"右键弹浮窗"的特殊单位，统一在这里处理
        const timebreakerCores = gameStateManager.findTimebreakerCores();

        if (forges.length === 0 && timebreakerCores.length === 0) {
            // logger.debug("[StrategyService] 备战席没有锻造器或时空核心");
            return;
        }

        // === Part 1: 处理锻造器（开 forge 选装备） ===
        if (forges.length > 0) {
            logger.info(`[StrategyService] 发现 ${forges.length} 个锻造器: ${forges.map(f => f.tftUnit.displayName).join(', ')}`);

            // 依次处理每个锻造器
            for (const forge of forges) {
                logger.info(`[StrategyService] 处理锻造器: ${forge.tftUnit.displayName} (${forge.location})`);

                // 打开锻造器并选择装备
                await tftOperator.openItemForge(forge);

                // 等待一下，确保选择完成
                await sleep(200);
            }

            // 处理完锻造器后，刷新装备栏状态（因为获得了新装备）
            await this.updateEquipStateFromScreen();

            logger.info(`[StrategyService] 锻造器处理完成，已获得 ${forges.length} 件装备`);
        }

        // === Part 2: 处理时空核心（直接卖出换 2 经验） ===
        // 注意：时空核心的"出售返还"机制和普通棋子不一样：
        //   - 普通棋子：卖出 → 返还 = 棋子价格的金币
        //   - 时空核心：卖出 → 返还 = 2 经验值（金币不变）
        // 所以这里只更新备战席状态，不调用 updateGold
        if (timebreakerCores.length > 0) {
            logger.info(`[StrategyService] 发现 ${timebreakerCores.length} 个时空核心，准备卖出换经验`);

            for (const core of timebreakerCores) {
                logger.info(`[StrategyService] 卖出时空核心: ${core.location} (出售返还经验值)`);

                // 1) 真正执行卖出（拖到商店中间位置）
                await tftOperator.sellUnit(core.location);

                // 2) 同步更新本地状态：清空备战席对应槽位
                //    location 形如 "SLOT_1" ~ "SLOT_9"，要解析出索引（0-based）
                //    例：SLOT_3 → "3" → 3 → -1 → index = 2
                const slotIndex = parseInt(core.location.slice(-1)) - 1;
                gameStateManager.setBenchSlotEmpty(slotIndex);

                // 3) ⚠️ 不调用 updateGold：时空核心出售不返还金币而是经验值
                //    经验值会在下一次 updateLevelStateFromScreen() 时从屏幕重新读取，
                //    无需在这里手动同步（避免出现"经验涨了等级表却没刷新"的脏数据）

                // 4) 给游戏一点反应时间，避免连续卖多个时空核心动作粘连
                await sleep(150);
            }

            logger.info(`[StrategyService] 时空核心售出成功。`);
        }
    }

    /**
     * 从屏幕重新识别并更新等级和经验状态
     * @returns 等级是否发生变化（升级后人口上限变化，需要重新评估目标棋子和棋盘）
     */
    private async updateLevelStateFromScreen(): Promise<boolean> {
        const previousLevel = gameStateManager.getLevel();
        let levelInfo = await tftOperator.getLevelInfo();
        // 升级动画期间 OCR 可能读不到，补读两次
        for (let attempt = 0; !levelInfo && attempt < 2; attempt++) {
            await sleep(250);
            levelInfo = await tftOperator.getLevelInfo();
        }
        if (!levelInfo) return false;

        // 等级只会上升：读低说明 OCR 出错，保留旧等级和旧经验，避免人口上限被算小
        if (levelInfo.level < previousLevel) {
            logger.warn(
                `[StrategyService] 等级识别结果 ${levelInfo.level} 低于当前等级 ${previousLevel}，忽略本次识别`
            );
            return false;
        }

        gameStateManager.updateLevelInfo(levelInfo);
        if (levelInfo.level === previousLevel) return false;

        // 升级后人口上限和可购买棋子池都变了：目标棋子按新等级重新评估。
        // 新的空位由 executeCommonStrategy 在升级策略之后统一补位。
        this.updateTargetChampions(levelInfo.level);
        logger.info(
            `[StrategyService] 升级后重新评估阵容: Lv.${previousLevel} -> Lv.${levelInfo.level}，` +
            `目标棋子 ${this.targetChampionNames.size} 个，人口上限 ${gameStateManager.getBoardCapacity()}`
        );
        return true;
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
        // 安全保护：在真正开始按 F 买经验之前，先从屏幕刷新一次等级/经验。
        // 原因：经验值可能在"回合开始自然 +2XP"等情况下变化，
        //       如果只依赖 GameStateManager 的缓存，可能会出现买多/买少。
        // 这一步也会在检测到升级时同步重新评估目标棋子。
        await this.updateLevelStateFromScreen();

        const snapshot = gameStateManager.getSnapshotSync();
        if (!snapshot) return;

        const {level, currentXp, totalXp, gold} = snapshot;

        // 已达最大等级 (10 为上限)
        if (level >= 10 || totalXp <= 0) return;

        // 容错评估：没有容错时不再留 50 利息
        const risk = this.getSurvivalRisk();
        if (risk.desperate) {
            logger.info(`[StrategyService] 容错评估: ${risk.reason}`);
        }

        // 1. 关键回合判定 (Standard Curve) - 无视利息，强制升到目标等级
        if (this.cloudPlan) {
            const cloudLevel = this.cloudHud?.level;
            const cloudGold = this.cloudHud?.gold;
            if (cloudLevel === undefined || cloudLevel === null || cloudGold === undefined || cloudGold === null) return;

            // 云端可以指定更高的等级（转九五/梭哈），本地按留金底线逐级买经验
            const targetLevel = this.cloudPlan.targetLevel;
            if (targetLevel !== null && targetLevel > level) {
                // 没有容错/梭哈高费时不再遵守云端的升级留金，先把人口拉起来
                const floor = risk.desperate || this.cloudPlan.highCostRoll ? 0 : this.cloudPlan.levelGoldFloor;
                let currentLevel = level;
                let xpCurrent = currentXp;
                let xpTotal = totalXp;
                let goldLeft = gold;

                // 一次最多连升 5 级，防止识别异常导致死循环
                for (let step = 0; step < 5 && currentLevel < targetLevel && currentLevel < 10; step++) {
                    const buyCount = Math.ceil((xpTotal - xpCurrent) / 4);
                    if (buyCount < 1 || buyCount * 4 + floor > goldLeft) break;

                    await this.buyExperienceCount(buyCount);
                    goldLeft -= buyCount * 4;
                    gameStateManager.deductGold(buyCount * 4);
                    await this.finishLevelPurchase();

                    let updated = gameStateManager.getSnapshotSync();
                    // 升级动画可能还没结束，OCR 仍读到旧等级；稍等后再读一次
                    if (updated && updated.level === currentLevel) {
                        await sleep(600);
                        await this.updateLevelStateFromScreen();
                        updated = gameStateManager.getSnapshotSync();
                    }
                    if (!updated || updated.level === currentLevel) break;
                    currentLevel = updated.level;
                    xpCurrent = updated.currentXp;
                    xpTotal = updated.totalXp;
                }
                return;
            }

            // 云端没有安排升级：只有明确没有容错、且离升级很近时，本地才补一级
            if (!risk.desperate) return;
            await this.tryDesperateLevelUp(level, currentXp, totalXp, gold);
            return;
        }
        if (this.cloud && (!this.cloudHud || this.cloudHud.level === null || this.cloudHud.gold === null)) return;
        const criticalLevel = this.getCriticalLevelTarget();
        if (criticalLevel !== null && level < criticalLevel) {
            const xpNeeded = totalXp - currentXp;
            const buyCount = Math.ceil(xpNeeded / 4);
            const cost = buyCount * 4;

            if (gold >= cost) {
                logger.info(
                    `[StrategyService] 关键回合升级: ${this.currentStage}-${this.currentRound} ` +
                    `拉 ${criticalLevel} (Lv.${level} -> Lv.${level + 1}, 花费 ${cost})`
                );

                await this.buyExperienceCount(buyCount);
                gameStateManager.deductGold(cost);
                await this.finishLevelPurchase();
            } else {
                logger.warn(
                    `[StrategyService] 关键回合升级失败: 金币不足 (需要 ${cost}, 当前 ${gold})`
                );
            }
            return;
        }

        // 连败要 D 牌的回合，超过 50 的金币留给 D 牌
        if (this.lossStreakRoll) return;

        // 2. 没有容错：不再为了 50 利息留钱，能补级就补级，剩余金币全部留给搜牌
        if (risk.desperate) {
            await this.tryDesperateLevelUp(level, currentXp, totalXp, gold);
            return;
        }

        // 3. 卡利息买经验 - 只要金币 > 50，就一直买经验直到剩余金币 < 50
        // 计算可以买多少次经验（保持 50 利息）
        const maxBuys = Math.floor((gold - 50) / 4);

        if (maxBuys > 0) {
            // 但不能超过升级所需的次数（避免浪费）
            const xpNeeded = totalXp - currentXp;
            const buysToLevelUp = Math.ceil(xpNeeded / 4);
            const actualBuys = Math.min(maxBuys, buysToLevelUp);

            if (actualBuys > 0) {
                const willLevelUp = actualBuys >= buysToLevelUp;
                const cost = actualBuys * 4;

                logger.info(
                    `[StrategyService] 卡利息买经验: 购买 ${actualBuys} 次 (花费 ${cost}, 剩余 ${gold - cost})` +
                    (willLevelUp ? ` -> 升级到 Lv.${level + 1}` : ` -> 经验 +${actualBuys * 4}`)
                );

                await this.buyExperienceCount(actualBuys);
                gameStateManager.deductGold(cost);
                await this.finishLevelPurchase();
            }
        }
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

        const damagePerLoss = estimateDamagePerLoss(this.currentStage);
        const tolerance = Math.floor(hp / damagePerLoss);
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

        const desperate = hp <= LAST_STAND_HP ||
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

    /**
     * 没有容错时的补级
     * @description 只为“离升级很近”的等级花经验钱；距离下一级太远时，
     *              钱留给搜牌更划算（升级本身不会立刻提升场上战力）。
     * @returns 是否执行了升级
     */
    private async tryDesperateLevelUp(level: number, currentXp: number, totalXp: number, gold: number): Promise<boolean> {
        const xpNeeded = totalXp - currentXp;
        if (xpNeeded <= 0 || xpNeeded > DESPERATE_LEVEL_XP) return false;

        const buyCount = Math.ceil(xpNeeded / 4);
        const cost = buyCount * 4;
        if (gold < cost) return false;

        logger.info(
            `[StrategyService] 没有容错，补级: Lv.${level} -> Lv.${level + 1} ` +
            `(${xpNeeded} XP, 花费 ${cost}, 剩余 ${gold - cost} 留给搜牌)`
        );
        await this.buyExperienceCount(buyCount);
        gameStateManager.deductGold(cost);
        await this.finishLevelPurchase();
        return true;
    }

    /** 连续按 F 购买经验 */
    private async buyExperienceCount(count: number): Promise<void> {
        for (let i = 0; i < count; i++) {
            await tftOperator.buyExperience();
            await sleep(100);
        }
    }

    /** 买完经验后的收尾：等升级动画结束，再从屏幕刷新等级并重新评估目标棋子 */
    private async finishLevelPurchase(): Promise<void> {
        const before = gameStateManager.getLevel();
        // 升级动画大约需要几百毫秒；OCR 有时会读到旧等级，多补读几次
        for (let attempt = 0; attempt < 3; attempt++) {
            await sleep(attempt === 0 ? 250 : 400);
            const changed = await this.updateLevelStateFromScreen();
            if (changed || gameStateManager.getLevel() > before) return;
        }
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
        const plannedRolls = this.cloudPlan?.maxRolls ?? (this.cloud ? 3 : 30);
        // 没有容错时，云端给的搜牌次数也拉满；真正停手由金币底线和空转保护决定
        const desperate = this.getSurvivalRisk().desperate;
        const highCostRoll = this.cloudPlan?.highCostRoll === true;
        const maxRolls = desperate
            ? Math.max(plannedRolls, 30)
            : highCostRoll ? Math.max(plannedRolls, 8) : plannedRolls;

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
            // 商店里还有暂存的目标棋子时，先等备战席空位；不要刷新，否则目标就没了
            await this.retryPendingPurchase();
            if (this.pendingPurchase) {
                logger.info("[StrategyService] 暂存购买等待备战席空位，暂停刷新商店");
                return;
            }

            // 1. 判断是否需要/可以 D 牌
            const rolled = await this.executeRollStrategy();
            if (!rolled) break;

            rollCount++;

            // 2. 刷新后，尝试购买
            const buyResult = await this.autoBuyFromShop(targetChampions, "D牌后购买", this.getEffectiveRollGoldFloor());

            // 3. 根据购买结果决定下一步
            switch (buyResult) {
                case BuyResult.BOUGHT:
                    // 买到了棋子，重置空转计数，尝试优化棋盘
                    consecutiveNoBuyRolls = 0;
                    await this.optimizeBoard(targetChampions);
                    continue;

                case BuyResult.BENCH_FULL:
                    // 备战席满了，再 D 也没用，直接退出
                    logger.info(
                        `[StrategyService] D牌停止：备战席已满，无法继续购买`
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

    /**
     * D 牌 (刷新商店) 策略
     * @description **只负责 D 牌本身**：判断是否该刷新、执行刷新、并更新商店快照。
     *              本方法不做任何买牌/卖牌/上棋逻辑。
     *
     * @returns 本次是否执行了 D 牌（刷新商店）。
     */
    private async executeRollStrategy(): Promise<boolean> {
        // 有暂存购买时不能刷新，否则商店里的目标棋子会被刷掉
        if (this.pendingPurchase) return false;
        if (this.cloud && (!this.cloudHud || this.cloudHud.gold === null)) return false;
        if (this.cloudPlan) {
            const risk = this.getSurvivalRisk();
            // 没有容错/梭哈高费时不再听云端的“留金”建议，把搜牌底线压到 0
            const allIn = risk.desperate || this.cloudPlan.highCostRoll;
            const floor = allIn ? 0 : this.cloudPlan.rollGoldFloor;
            if (floor === null || gameStateManager.getGold() < floor + 2) return false;
            if (allIn) {
                logger.info(
                    `[StrategyService] ${this.cloudPlan.highCostRoll ? '梭哈高费' : '没有容错'}，搜牌不留金` +
                    `${risk.desperate ? `: ${risk.reason}` : ''}`
                );
            }
            await tftOperator.refreshShop();
            await this.updateShopStateFromScreen();
            return true;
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
            return false;
        }

        logger.info(`[StrategyService] D牌: 当前金币 ${currentGold}，底线 ${threshold}，原因: ${reason}，执行刷新...`);

        // 执行刷新
        await tftOperator.refreshShop();

        // 刷新后重新识别商店和金币（不假设扣多少钱，因为某些海克斯会让刷新免费）
        await this.updateShopStateFromScreen();

        return true;
    }

    /** 本回合搜牌时真正生效的留金底线（没有容错/梭哈高费时压到 0，不再卡利息） */
    private getEffectiveRollGoldFloor(): number {
        if (this.getSurvivalRisk().desperate || this.cloudPlan?.highCostRoll) return 0;
        return this.cloudPlan?.rollGoldFloor ?? 0;
    }

    /**
     * 获取购买原因（用于日志输出）
     */
    private getBuyReason(
        unit: TFTUnit,
        ownedChampions: Set<ChampionKey>,
        targetChampions: Set<ChampionKey>
    ): string {
        const name = unit.displayName as ChampionKey;
        if (targetChampions.has(name)) {
            return '目标阵容棋子';
        }
        if (ownedChampions.has(name)) {
            return '已有棋子，可升星';
        }
        if (this.cloudPlan?.highCostRoll && unit.price >= 4) {
            return `梭哈高费 (${unit.price}费)`;
        }
        return `打工仔 (${unit.price}费)`;
    }

    /**
     * 卖多余棋子策略
     * @description
     * 1. 凑利息：如果当前金币接近 10/20/30/40/50，尝试卖怪凑单
     * 2. 清理打工仔：卖掉非目标且非对子的棋子
     */
    private async sellExcessUnits(): Promise<void> {
        const currentGold = gameStateManager.getGold();
        const benchUnits = gameStateManager.getBenchUnitsWithIndex();

        // 没有容错时不要再为了利息卖棋子：场上和备战席的棋子都是最后一搏的资本。
        // 只有备战席实在太挤时才清理杂鱼，给搜牌腾位置。
        if (this.getSurvivalRisk().desperate) {
            logger.debug("[StrategyService] 没有容错，跳过凑利息卖棋");
            if (benchUnits.length > 6) {
                logger.info(`[StrategyService] 备战席拥挤 (${benchUnits.length}/9), 清理杂鱼...`);
                await this.trySellTrashUnits();
            }
            return;
        }

        // 1. 计算离下一个利息点还差多少钱
        // 利息点：10, 20, 30, 40, 50 (50以上不需要凑)
        if (currentGold >= 50) return;

        const nextInterest = Math.floor(currentGold / 10 + 1) * 10;
        const diff = nextInterest - currentGold;

        // 如果差额在 2 金币以内 (比如 18, 19, 28, 29...)，尝试凑利息
        if (diff > 0 && diff <= 2) {
            logger.info(`[StrategyService] 尝试凑利息: 当前 ${currentGold}, 目标 ${nextInterest}, 需 ${diff} 金币`);
            await this.trySellForGold(diff);
        }

        // 2. 如果备战席快满了 (>6个)，清理一波杂鱼
        if (benchUnits.length > 6) {
            logger.info(`[StrategyService] 备战席拥挤 (${benchUnits.length}/9), 清理杂鱼...`);
            await this.trySellTrashUnits();
        }
    }

    /**
     * 尝试卖出棋子以获取指定金币
     * @param amountNeeded 需要的金币数量
     */
    private async trySellForGold(amountNeeded: number): Promise<void> {
        let currentAmount = 0;
        const unitsToSell: { index: number; unit: BenchUnit }[] = [];

        // 获取所有备战席棋子
        const benchUnits = gameStateManager.getBenchUnitsWithIndex();

        // 筛选可卖棋子：非目标阵容的棋子可卖，目标棋子绝不卖
        const candidates = benchUnits.filter(({unit}) => {
            const name = unit.tftUnit.displayName as ChampionKey;
            // 不可售卖的棋子（训练假人、魔像等）排除
            if (UNSELLABLE_BOARD_UNITS.has(name)) return false;
            // 如果是目标棋子，绝对不卖（还需要）
            if (this.targetChampionNames.has(name)) return false;
            // 梭哈高费时保留 4/5 费棋子
            if (this.cloudPlan?.highCostRoll && unit.tftUnit.price >= 4) return false;
            // 非目标棋子 → 可以卖（即使是对子也行，因为已不在目标阵容中了）
            return true;
        });

        // 排序优先级：
        // 1. 星级低优先 (先卖 1 星，再卖 2 星)
        // 2. 价格低优先 (同星级先卖便宜的)
        candidates.sort((a, b) => {
            if (a.unit.starLevel !== b.unit.starLevel) {
                return a.unit.starLevel - b.unit.starLevel;
            }
            return a.unit.tftUnit.price - b.unit.tftUnit.price;
        });

        for (const candidate of candidates) {
            if (currentAmount >= amountNeeded) break;

            unitsToSell.push(candidate);
            currentAmount += candidate.unit.tftUnit.price;
        }

        if (currentAmount >= amountNeeded) {
            for (const {index, unit} of unitsToSell) {
                logger.info(`[StrategyService] 卖出凑利息: ${unit.tftUnit.displayName} (${unit.starLevel}星, +${unit.tftUnit.price})`);
                const sold = await tftOperator.sellUnit(`SLOT_${index + 1}`);
                if (!sold) {
                    logger.warn(`[StrategyService] 卖出凑利息未生效: ${unit.tftUnit.displayName}`);
                    continue;
                }
                gameStateManager.setBenchSlotEmpty(index);
                gameStateManager.updateGold(gameStateManager.getGold() + unit.tftUnit.price);
                await sleep(200);
            }
        }
    }

    /**
     * 清理备战席的杂鱼
     * @description 卖掉备战席中不需要的棋子：
     *              - 目标棋子 → 保留（除非场上已有更高星的同名棋子）
     *              - 目标棋子的对子 → 保留（还能三连升星）
     *              - 非目标棋子 → 直接卖掉（即使是对子也卖，因为已不在目标阵容中）
     *
     *              随着等级提升，targetChampionNames 会缩小（低等级打工仔被剔除），
     *              因此之前的打工棋子会变成"杂鱼"被清理掉。
     */
    private async trySellTrashUnits(): Promise<void> {
        const benchUnits = gameStateManager.getBenchUnitsWithIndex();

        for (const {index, unit} of benchUnits) {
            const name = unit.tftUnit.displayName as ChampionKey;

            // 不可售卖的棋子（训练假人、魔像等）直接跳过，卖了也没用
            if (UNSELLABLE_BOARD_UNITS.has(name)) continue;

            // 目标棋子的判断
            if (this.targetChampionNames.has(name)) {
                continue;
            }

            // 梭哈高费时保留 4/5 费棋子，作为转阵容的资本
            if (this.cloudPlan?.highCostRoll && unit.tftUnit.price >= 4) {
                continue;
            }

            // 非目标棋子 → 直接卖掉（不管是不是对子，因为已不在目标阵容中了）
            // 例如：4 级时提莫是目标打工仔，到了 7 级提莫已不在目标里，
            // 即使备战席有 2 个 1★ 提莫，三连成 2★ 也没什么用，应该卖掉腾位置
            logger.info(`[StrategyService] 清理杂鱼: ${name} (非目标棋子)`);
            const sold = await tftOperator.sellUnit(`SLOT_${index + 1}`);
            if (!sold) {
                logger.warn(`[StrategyService] 清理杂鱼未生效: ${name}`);
                continue;
            }
            gameStateManager.setBenchSlotEmpty(index);
            gameStateManager.updateGold(gameStateManager.getGold() + unit.tftUnit.price);
            await sleep(100);
        }
    }

    /**
     * 调整站位
     * @description 遍历场上棋子，检查是否在最佳区域（前排/后排）
     *              如果不在，尝试移动到最佳区域
     */
    private async adjustPositions(): Promise<void> {
        const boardUnits = gameStateManager.getBoardUnitsWithLocation();
        if (boardUnits.length === 0) return;

        logger.debug("[StrategyService] 检查站位...");

        for (const unit of boardUnits) {
            const name = unit.tftUnit.displayName;
            const range = getChampionRange(name as ChampionKey) ?? 1;
            const isMelee = range <= 2;
            const currentRow = parseInt(unit.location.split('_')[0].replace('R', ''));

            // 判断是否位置不佳
            // 近战(1-2) 应该在 R1, R2
            // 远程(3+) 应该在 R3, R4
            let needsMove = false;
            if (isMelee && currentRow > 2) needsMove = true;
            if (!isMelee && currentRow <= 2) needsMove = true;

            if (needsMove) {
                // 寻找最佳位置
                // 直接传入 unit (BoardUnit)，因为它包含 tftUnit 属性，满足 findBestPositionForUnit 的要求
                const targetLoc = this.findBestPositionForUnit(unit);

                if (targetLoc) {
                    logger.info(`[StrategyService] 调整站位: ${name} (${unit.location} -> ${targetLoc})`);
                    const moved = await tftOperator.moveBoardToBoard(unit.location, targetLoc);
                    if (!moved) {
                        logger.warn(`[StrategyService] 调整站位未生效: ${name} (${unit.location} -> ${targetLoc})`);
                        return;
                    }
                    // 同步更新 GameStateManager 状态
                    gameStateManager.moveBoardToBoard(unit.location, targetLoc);
                    await sleep(500);
                    return; // 一次只调整一个
                }
            }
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
    private async executeEquipStrategy(): Promise<boolean> {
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

        const maxOperations = 10; // 防止死循环
        let operationCount = 0;

        while (operationCount < maxOperations) {
            const rawEquipments = gameStateManager.getEquipments();
            if (rawEquipments.length === 0) break;

            // 跳过"特殊道具"（拆卸器/重铸器等），这些不是给棋子"穿戴"的装备。
            // 但装备栏只剩拆卸器时仍要进入循环，尝试把穿错位置的装备转移给正确的棋子。
            const equipments = rawEquipments.filter(e => this.isWearableEquipmentName(e.name));
            if (equipments.length === 0 && !this.findRemoverInBag()) {
                break;
            }

            let actionTaken = false;

            // 0) 云端指定的装备分配：优先按计划执行，哪怕不是阵容核心装
            if ((this.cloudPlan?.equipFor.length ?? 0) > 0) {
                actionTaken = await this.executeCloudEquipPlan(equipments);
            }

            const coreChampions = this.getCoreChampions();

            // 0.5) 装备穿错了棋子、背包里又有拆卸器：拆下来转移给真正需要的人
            if (!actionTaken) {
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

                        // 装备已满 (3件) 跳过
                        if (targetWrapper.unit.equips.length >= 3) continue;

                        const alreadyHas = targetWrapper.unit.equips.some(e => e.name === itemName);
                        if (alreadyHas) continue;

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

            // 2) 如果没有核心装可做：把背包里的装备尽快"合理地"挂出去（保前四：即时战力）
            if (!actionTaken && equipments.length > 0) {
                // 2.1 优先选择一个"基础散件"（formula 为空）；没有散件就随便取一个可穿戴装备
                const component = equipments.find(e => {
                    const data = getCurrentEquipData()[e.name as EquipKey];
                    return data && (data.formula ?? "") === "";
                });

                const itemToEquip = component?.name ?? equipments[0].name;

                // 2.2 根据"散件构成"推断它更适合前排/后排，并按倾向找一个更合适的穿戴目标
                const targetLocation = this.findBestEquipmentTargetLocation(itemToEquip, coreChampions);

                if (targetLocation) {
                    const role = this.getEquipmentRolePreference(itemToEquip);
                    logger.info(`[StrategyService] 装备上场(${role}): ${itemToEquip} -> ${targetLocation}`);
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

    private isRemoverItemName(name: string): boolean {
        return StrategyService.REMOVER_ITEM_NAMES.has(name);
    }

    /** 装备栏里第一个拆卸器 */
    private findRemoverInBag(): IdentifiedEquip | null {
        return gameStateManager.getEquipments().find(equip => this.isRemoverItemName(equip.name)) ?? null;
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
                unit.equips.length < 3 &&
                !unit.equips.some(equip => equip.name === pair.item));
            if (!target) continue;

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
                unit.equips.length < 3 &&
                !unit.equips.some(equip => equip.name === pair.item));
            if (!target) continue;
            if (await this.tryTransferItemWithRemover(pair.item, target.location, board, protectedNames)) return true;
        }

        // b) 阵容核心的推荐装备穿在打工仔身上
        for (const config of coreChampions) {
            if (!config.items || config.items.length === 0) continue;
            const target = board.find(unit => unit.tftUnit.displayName === config.name && unit.equips.length < 3);
            if (!target) continue;
            for (const itemName of config.items) {
                if (target.equips.some(equip => equip.name === itemName)) continue;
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

        const source = this.findEquipmentHolder(itemName, targetLocation, board, protectedNames);
        if (!source) return false;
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
        if (!await this.useRemoverOnUnit(source)) return false;

        // 目标装备优先给新棋子
        if (!await this.equipItemToUnit(itemName, targetLocation)) {
            logger.warn(`[AI接管] ${itemName} 没能穿给 ${targetLocation}，把装备全部放回原棋子`);
            await this.restoreItemsToSource(sourceItems, source.location);
            return false;
        }

        // 其余装备立刻穿回原棋子，避免拆下来堆在装备栏里浪费
        const restItems = sourceItems.filter(name => name !== itemName);
        if (restItems.length > 0) {
            logger.info(
                `[AI接管] 把拆下来的其余装备放回 ${source.tftUnit.displayName}: ${restItems.join('、')}`
            );
            await this.restoreItemsToSource(restItems, source.location);
        }
        return true;
    }

    /** 把拆下来的装备尽量穿回原棋子（失败时留在装备栏，后续装备策略会继续分配） */
    private async restoreItemsToSource(itemNames: string | string[], sourceLocation: BoardLocation): Promise<void> {
        for (const name of Array.isArray(itemNames) ? itemNames : [itemNames]) {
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
    private async useRemoverOnUnit(unit: BoardUnit): Promise<boolean> {
        const remover = this.findRemoverInBag();
        if (!remover) return false;
        const equipIndex = gameStateManager.findEquipmentIndex(remover.name);
        if (equipIndex === -1) return false;

        const beforeItems = unit.equips.map(equip => equip.name);
        const beforeBagCounts = new Map<string, number>();
        for (const name of beforeItems) {
            beforeBagCounts.set(name, gameStateManager.getEquipments().filter(equip => equip.name === name).length);
        }

        await tftOperator.equipToBoardUnit(equipIndex, unit.location);
        await sleep(900);

        // 拆卸后装备栏会增加（或金质拆卸器保留），统一从屏幕重读
        await this.updateEquipStateFromScreen();

        // 双重确认：详情面板少了装备，或者装备栏里出现了原棋子身上的装备。
        // 详情面板偶尔会识别失败，不能因为读不到棋子就把已经拆下来的装备丢在装备栏里。
        const bagGained = beforeItems.some(name =>
            gameStateManager.getEquipments().filter(equip => equip.name === name).length >
            (beforeBagCounts.get(name) ?? 0)
        );
        const updated = await tftOperator.getBoardUnitAt(unit.location).catch(() => null);
        if (!updated) {
            if (bagGained) {
                logger.warn(
                    `[AI接管] ${unit.tftUnit.displayName} 的详情面板没读出来，但装备栏已增加，按拆卸成功处理`
                );
                gameStateManager.updateBoardUnitEquips(unit.location, []);
                return true;
            }
            return false;
        }
        gameStateManager.updateBoardUnitEquips(unit.location, updated.equips);

        if (updated.equips.length >= beforeItems.length) {
            if (bagGained) {
                logger.warn(
                    `[AI接管] ${unit.tftUnit.displayName} 详情仍显示 ${updated.equips.length} 件装备，` +
                    `但装备栏已增加，按拆卸成功处理`
                );
                return true;
            }
            logger.warn(
                `[AI接管] 拆卸器没有生效: ${unit.tftUnit.displayName} 仍有 ${updated.equips.length} 件装备`
            );
            return false;
        }
        logger.info(
            `[AI接管] 拆卸完成: ${unit.tftUnit.displayName} ${beforeItems.length} -> ${updated.equips.length} 件装备`
        );
        return true;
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
        const coreUnits = boardUnits
            .filter(u => u.tftUnit.displayName === coreChampionName)
            .sort((a, b) => b.starLevel - a.starLevel); // 优先高星

        if (coreUnits.length > 0) {
            return { unit: coreUnits[0], isCore: true };
        }

        // 2. 找打工仔 (Item Holder)
        // 定义：只要不是 targetChampionNames 里的，就是纯粹的打工仔
        let holderUnits = boardUnits.filter(u => !this.targetChampionNames.has(u.tftUnit.displayName as ChampionKey));

        if (holderUnits.length > 0 && itemName) {
            // 根据装备倾向做一次过滤：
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

        if (holderUnits.length > 0) {
            // 排序：优先给强的打工仔 (星级高 > 价格高)
            holderUnits.sort((a, b) => {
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
        const equipped = await this.equipItemWithVerify(itemName, unitLocation);
        if (!equipped) {
            logger.warn(`[StrategyService] 穿戴失败，状态保持原样: ${itemName} -> ${unitLocation}`);
            return false;
        }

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

        const dragOnce = async (): Promise<boolean> => {
            const index = gameStateManager.findEquipmentIndex(itemName);
            if (index === -1) return true; // 已经不在背包里，视为已消耗
            logger.info(`[StrategyService] 穿戴: ${itemName}(slot${index}) -> ${unitLocation}`);
            await tftOperator.equipToBoardUnit(index, unitLocation);
            await sleep(700);
            const afterEquips = await tftOperator.getEquipInfo();

            // 背包重读为空时，可能是最后一件装备穿上了，也可能是识别失败；
            // 用目标棋子的详情面板确认，避免把背包状态错误清空。
            if (afterEquips.length === 0 && before > 0) {
                const unit = await tftOperator.getBoardUnitAt(unitLocation).catch(() => null);
                if (!unit) return false;
                gameStateManager.updateEquipments([]);
                gameStateManager.updateBoardUnitEquips(unitLocation, unit.equips);
                return unit.equips.some(e => e.name === itemName) || unit.equips.length > 0;
            }

            gameStateManager.updateEquipments(afterEquips);
            return afterEquips.filter(e => e.name === itemName).length < before;
        };

        if (await dragOnce()) return true;

        logger.warn(`[StrategyService] 穿戴未确认，重试一次: ${itemName} -> ${unitLocation}`);
        if (await dragOnce()) return true;

        logger.warn(`[StrategyService] 穿戴失败：装备栏里仍然有 ${itemName}`);
        return false;
    }

    /** 重新读取棋盘单位详情，把实际装备同步到 GameStateManager */
    private async syncBoardUnitEquips(location: BoardLocation): Promise<boolean> {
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
            if (gameStageMonitor.stageText !== entryStageText) {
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

        if (this.cloud) {
            // 云端模式用“选择一个”标题确认选择界面；慢一点加载时多等几秒
            let visible = false;
            for (let attempt = 0; attempt < 8; attempt++) {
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
        if (this.cloud && await tftOperator.isS19ChoiceVisible()) {
            logger.warn("[StrategyService] 海克斯选择似乎未生效，重试点击一次");
            await mouseController.clickAt(selectedPoint, MouseButtonType.LEFT);
            await sleep(500);
            if (this.cloud && await tftOperator.isS19ChoiceVisible()) return;
        }

        // 4. 刷新游戏状态（海克斯选完后，商店/备战席/棋盘可能有变化）
        await this.refreshGameState();
        if (this.cloud) await this.planCloudTurn();

        // 5. 执行通用运营策略（海克斯选完后就是正常 PVP 准备阶段）
        await this.executeCommonStrategy();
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
            gold: this.cloudHud?.gold ?? snapshot.gold,
            level: this.cloudHud?.level ?? snapshot.level,
            xp: this.cloudHud?.xp ?? null,
            playerHp: playerStatus.hp,
            playerRank: playerStatus.rank,
            streak: await tftOperator.getStreak(),
            board: snapshot.boardUnits.flatMap(unit => unit ? [this.toCloudUnit(unit.tftUnit, unit.starLevel, unit.equips)] : []),
            bench: snapshot.benchUnits.flatMap(unit => unit ? [this.toCloudUnit(unit.tftUnit, unit.starLevel, unit.equips)] : []),
            shop: [],
            items: snapshot.equipments.map(item => item.name),
            lineups: this.toCloudLineups(),
            currentLineupId: this.currentLineup?.id ?? null,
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
        await this.refreshGameState();

        // 5. 选完后进入正常备战阶段，可以正常运营
        await this.executeCommonStrategy();
    }

    /**
     * 购买棋子并更新游戏状态
     * @param shopSlotIndex 商店槽位索引 (0-4)
     * @returns SingleBuyResult 购买结果
     *
     * @description 这是一个核心方法，负责：
     *              1. 检查购买条件（金币、备战席空位、是否能升星）
     *              2. 执行购买操作
     *              3. 更新 GameStateManager 中的状态（金币、备战席、商店）
     *
     * TFT 合成规则：
     * - 3 个 1★ 同名棋子 → 自动合成 1 个 2★
     * - 合成时，场上的棋子优先变为高星，备战席的棋子被消耗
     * - 如果都在备战席，靠左（索引小）的棋子变为高星，其他被消耗
     *
     * 购买后状态变化：
     * - 情况 A：备战席有空位，不能升星
     *   → 新棋子放入最左边的空位
     * - 情况 B：能升星（已有 2 个 1★）
     *   - B1：场上 1 个 + 备战席 1 个 → 场上棋子升 2★，备战席棋子消失
     *   - B2：备战席 2 个 → 靠左的升 2★，另一个消失
     * - 情况 C：备战席满且不能升星
     *   → 尝试卖棋子腾位置，如果无法腾位置则返回 BENCH_FULL
     */
    private async buyAndUpdateState(
        shopSlotIndex: ShopSlotIndex
    ): Promise<SingleBuyResult> {
        // 1. 获取商店棋子信息
        const shopUnits = gameStateManager.getShopUnits();
        const unit = shopUnits[shopSlotIndex];

        if (!unit) {
            logger.error(`[StrategyService] 商店槽位 ${shopSlotIndex} 为空，无法购买`);
            return SingleBuyResult.FAILED;
        }

        const championName = unit.displayName;
        const price = unit.price;

        // 2. 检查金币是否足够
        const currentGold = gameStateManager.getGold();
        if (currentGold < price) {
            logger.error(
                `[StrategyService] 金币不足，无法购买 ${championName}` +
                `（需要 ${price}，当前 ${currentGold}）`
            );
            return SingleBuyResult.NOT_ENOUGH_GOLD;
        }

        // 3. 检查备战席空位和升星情况
        const emptyBenchSlots = gameStateManager.getEmptyBenchSlotCount();
        const canUpgrade = gameStateManager.canUpgradeAfterBuy(championName);

        // 4. 判断是否可以购买
        if (emptyBenchSlots <= 0 && !canUpgrade) {
            logger.warn(
                `[StrategyService] 备战席已满且买了不能升星，先尝试卖杂鱼腾位置: ${championName}`
            );

            // 卖一个非目标棋子腾位置；保护当前阵容目标和正在买的这个棋子
            const protectedNames = new Set<ChampionKey>(this.targetChampionNames);
            protectedNames.add(championName as ChampionKey);
            for (const name of this.cloudPlan?.buyPriority ?? []) protectedNames.add(name as ChampionKey);
            const sold = await this.sellSingleTrashUnit(protectedNames);

            if (!sold || gameStateManager.getEmptyBenchSlotCount() <= 0) {
                if (this.isImportantPurchase(championName as ChampionKey, price)) {
                    // 没有安全的棋子可卖：把商店里的目标暂存下来，等后面腾出位置再买。
                    // 这里不点游戏里的锁定按钮（客户端点位未适配），而是“不主动刷新商店”，
                    // 本回合内商店会一直保留；下一回合自动刷新时作废。
                    if (!this.pendingPurchase) {
                        this.pendingPurchase = {slot: shopSlotIndex, champion: championName, price, roundsHeld: 0};
                        // 锁定商店，防止下一回合自动刷新把目标刷掉
                        await tftOperator.setShopLock(true);
                        logger.info(
                            `[StrategyService] 备战席已满，暂存购买 ${championName}，` +
                            `锁定商店等待腾出位置`
                        );
                    }
                }
                return SingleBuyResult.BENCH_FULL;
            }

            logger.info(`[StrategyService] 已卖出杂鱼腾出备战席，继续购买 ${championName}`);
        }

        // 5. 执行购买操作（调用 TftOperator）
        //    商店槽位是 1-5，所以要 +1
        logger.info(
            `[StrategyService] 购买 ${championName} (￥${price})` +
            (canUpgrade ? ' [可升星]' : '')
        );
        await tftOperator.buyAtSlot(shopSlotIndex + 1);

        // 6. 购买成功，更新 GameStateManager 状态
        // 6.1 扣减金币
        gameStateManager.deductGold(price);

        // 6.2 清空商店槽位
        gameStateManager.setShopSlotEmpty(shopSlotIndex);

        // 6.3 更新备战席/棋盘状态
        if (canUpgrade) {
            // 能升星：找到参与合成的 2 个 1★ 棋子
            this.handleUpgradeAfterBuy(championName);
        } else {
            // 不能升星：新棋子放入备战席最左边的空位
            const emptySlotIndex = gameStateManager.getFirstEmptyBenchSlotIndex();

            if (emptySlotIndex === -1) {
                // 理论上不应该发生，因为前面已经检查过
                logger.error(`[StrategyService] 备战席没有空位，但购买已执行`);
            } else {
                // 构造新的 BenchUnit 对象
                // 商店买的棋子都是 1 星，且没有装备
                const newBenchUnit: BenchUnit = {
                    location: `SLOT_${emptySlotIndex + 1}` as BenchLocation,  // 索引 0 对应 SLOT_1
                    tftUnit: unit,  // 商店棋子信息
                    starLevel: 1,   // 商店买的都是 1 星
                    equips: [],     // 刚买的棋子没有装备
                };

                gameStateManager.setBenchSlotUnit(emptySlotIndex, newBenchUnit);

                logger.debug(
                    `[StrategyService] ${championName} 放入备战席槽位 ${emptySlotIndex} (SLOT_${emptySlotIndex + 1})`
                );
            }
        }

        return SingleBuyResult.SUCCESS;
    }

    /**
     * 处理购买后的升星逻辑
     * @param championName 购买的棋子名称
     * @description 当购买的棋子能触发升星时，更新 GameStateManager 中的状态：
     *              - 找到参与合成的 2 个 1★ 棋子位置
     *              - 决定哪个棋子升级、哪个棋子消失
     *              - 更新对应槽位的状态
     *
     * TFT 合成优先级：
     * 1. 如果场上有 1★，场上的棋子升级，备战席的消失
     * 2. 如果都在备战席，索引小（靠左）的升级，另一个消失
     */
    private handleUpgradeAfterBuy(championName: string): void {
        // 获取所有 1★ 棋子的位置
        const positions = gameStateManager.findOneStarChampionPositions(championName);

        if (positions.length < 2) {
            // 理论上不应该发生，因为 canUpgradeAfterBuy 已经检查过
            logger.warn(
                `[StrategyService] 升星异常：${championName} 只找到 ${positions.length} 个 1★`
            );
            return;
        }

        // 取前 2 个位置（已按优先级排序：场上优先，然后按索引从小到大）
        const [first, second] = positions;

        logger.info(
            `[StrategyService] ${championName} 升星：` +
            `${first.location}[${first.index}] 升为 2★，` +
            `${second.location}[${second.index}] 消失`
        );

        // 第一个位置的棋子升级为 2★
        if (first.location === 'board') {
            gameStateManager.updateBoardSlotStarLevel(first.index, 2);
        } else {
            gameStateManager.updateBenchSlotStarLevel(first.index, 2);
        }

        // 第二个位置的棋子消失
        if (second.location === 'bench') {
            gameStateManager.setBenchSlotEmpty(second.index);
        }
        // 注意：如果第二个在棋盘上，理论上不会发生（因为场上棋子优先升级）
        // 但如果真的发生了，我们不处理棋盘槽位清空（棋盘上的棋子不会因合成消失）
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
            if (u.starLevel === -1) return false;
            if (u.tftUnit.displayName.includes('锻造器')) return false;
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
     * 为棋子找到最佳摆放位置
     * @param unit 棋子对象 (需要包含 tftUnit 信息)
     * @returns 最佳位置的 BoardLocation，如果找不到返回 undefined
     *
     * @description 摆放逻辑：
     *              - 射程 1-2（近战）：优先放前排 (R1, R2)
     *              - 射程 3+（远程）：优先放后排 (R3, R4)
     *              - 如果优先区域没有空位，则放到任意空位
     */
    private findBestPositionForUnit(unit: { tftUnit: TFTUnit }): BoardLocation | undefined {
        const championName = unit.tftUnit.displayName;
        const range = getChampionRange(championName as ChampionKey) ?? 1;

        // 判断是近战还是远程
        const isMelee = range <= 2;

        // AI 接管：云端可以指定这个棋子站前排还是后排；只影响从备战席新上场的棋子
        const cloudRole = this.cloudPlan?.positioning.find(item => item.champion === championName)?.role;
        const preferFront = cloudRole ? cloudRole === 'frontline' : isMelee;

        // 获取前后排空位
        const frontRowEmpty = gameStateManager.getFrontRowEmptyLocations();
        const backRowEmpty = gameStateManager.getBackRowEmptyLocations();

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
        return candidates.length > 0 ? this.selectPositionFromCenter(candidates) : undefined;
    }

    /**
     * 从空位列表中选择最佳位置。这里传入的时候就已经区分了前排和后排。
     * @param emptyLocations 空位列表（如 ["R1_C1", "R1_C3", "R2_C4"]）
     * @returns 最佳位置
     *
     * @description 行优先 + 列居中的选择策略：
     *              1. 行优先级：R1 > R2 > R3 > R4（前排棋子先站前面）
     *              2. 同行内列优先级：C4 > C3 > C5 > C2 > C6 > C1 > C7（从中间向两边）
     *              这样可以让阵型紧凑，近战棋子不用绕路
     */
    private selectPositionFromCenter(emptyLocations: BoardLocation[]): BoardLocation | undefined {
        if (emptyLocations.length === 0) return undefined;

        // 行优先级（前排到后排，注意这里后排是第四排优先于第三排，因为后排手长）
        const rowPriority = ['R1', 'R2', 'R4', 'R3'];
        // 列优先级（从中间到两边）
        const columnPriority = ['C4', 'C3', 'C5', 'C2', 'C6', 'C1', 'C7'];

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
    private isImportantPurchase(name: ChampionKey, price: number): boolean {
        if (this.targetChampionNames.has(name)) return true;
        if (gameStateManager.getOwnedChampionNames().has(name)) return true;
        if (this.cloudPlan?.highCostRoll && price >= 4) return true;
        return this.cloudPlan?.buyPriority.includes(name) ?? false;
    }

    /**
     * 重试暂存的购买
     * @description 商店里的目标还在、且备战席已经腾出位置（或能升星）时，把它买下来。
     *              如果商店已经刷新/槽位变了，就放弃这次暂存。
     */
    private async retryPendingPurchase(): Promise<void> {
        const pending = this.pendingPurchase;
        if (!pending) return;

        const current = gameStateManager.getShopUnits()[pending.slot];
        if (!current || current.displayName !== pending.champion) {
            logger.info(`[StrategyService] 商店已变化，放弃暂存购买: ${pending.champion}`);
            this.pendingPurchase = null;
            tftOperator.resetShopLockState();
            return;
        }

        if (gameStateManager.getEmptyBenchSlotCount() <= 0 &&
            !gameStateManager.canUpgradeAfterBuy(pending.champion as ChampionKey)) {
            return; // 还没腾出位置
        }

        const result = await this.buyAndUpdateState(pending.slot);
        if (result === SingleBuyResult.SUCCESS) {
            logger.info(`[StrategyService] 暂存购买成功: ${pending.champion}`);
            this.pendingPurchase = null;
            tftOperator.resetShopLockState();
        } else if (result !== SingleBuyResult.BENCH_FULL) {
            this.pendingPurchase = null;
            tftOperator.resetShopLockState();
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
    ): Promise<BuyResult> {
        // 先尝试上一轮因为备战席满而暂存的目标棋子
        await this.retryPendingPurchase();
        if (this.pendingPurchase) {
            // 还有一个优先目标在等备战席空位，先不要买其他棋子
            return BuyResult.BENCH_FULL;
        }

        const shopUnits = gameStateManager.getShopUnits();
        const ownedChampions = gameStateManager.getOwnedChampionNames();

        const buyIndices = this.analyzePurchaseDecision(shopUnits, ownedChampions, targetChampions);

        // 商店没有想买的棋子
        if (buyIndices.length === 0) {
            return BuyResult.NOTHING_TO_BUY;
        }

        let hasBought = false;
        let benchFull = false;

        for (const index of buyIndices) {
            const unit = shopUnits[index];
            if (!unit || (goldFloor > 0 && gameStateManager.getGold() < unit.price + goldFloor)) continue;

            const championName = unit.displayName as ChampionKey;
            const isTarget = targetChampions.has(championName);

            logger.info(
                `[StrategyService] ${logPrefix}: ${championName} (￥${unit.price})，` +
                `原因: ${this.getBuyReason(unit, ownedChampions, targetChampions)}`
            );

            // 尝试购买
            const result = await this.buyAndUpdateState(index);

            if (result === SingleBuyResult.SUCCESS) {
                hasBought = true;
                ownedChampions.add(championName);
            } else if (result === SingleBuyResult.BENCH_FULL) {
                // 备战席满了，后续的棋子也买不下
                benchFull = true;
                if (isTarget) {
                    logger.warn(`[StrategyService] 备战席已满，无法购买目标棋子 ${championName}`);
                }
                break; // 不再尝试购买后续棋子
            } else if (isTarget) {
                // 其他原因导致目标棋子购买失败
                logger.warn(`[StrategyService] 目标棋子 ${championName} 购买失败`);
            }
        }

        // 返回结果优先级：BENCH_FULL > BOUGHT > NOTHING_TO_BUY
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
        // 并行识别商店和金币（两者都只需要截图+OCR，不冲突）
        const [newShopUnits, newGold]: [(TFTUnit | null)[], number | null] = await Promise.all([
            tftOperator.getShopInfo(),
            tftOperator.getCoinCount()
        ]);

        // 更新商店
        gameStateManager.updateShopUnits(newShopUnits);

        // 更新金币（如果识别成功）
        if (newGold !== null || this.cloud) {
            gameStateManager.updateGold(newGold ?? 0);
        }
        if (this.cloud && this.cloudHud) this.cloudHud.gold = newGold;
    }

    /**
     * 从屏幕重新识别并更新装备栏状态
     */
    private async updateEquipStateFromScreen(): Promise<void> {
        const equipments = await tftOperator.getEquipInfo();
        gameStateManager.updateEquipments(equipments);
    }

    /**
     * 从屏幕重新识别并更新备战席状态
     * @description 卖棋子后调用，重新识别备战席棋子并更新到 GameStateManager
     */
    private async updateBenchStateFromScreen(): Promise<void> {
        const benchUnits = await tftOperator.getBenchInfo();
        gameStateManager.updateBenchUnits(benchUnits);
    }

    /**
     * 重置策略服务状态
     * @description 在游戏结束或停止时调用，清理所有状态
     *              会同时取消订阅事件并重置 GameStateManager
     */
    public reset(): void {
        // 取消订阅事件
        this.unsubscribe();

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
        this.allowCloudSurrender = false;
        this.pendingPurchase = null;
        this.equipmentTransferAttempts.clear();
        this.equipmentTransferCount = 0;
        this.equipmentTransferRound = '';

        // 同时重置 GameStateManager
        gameStateManager.reset();

        logger.info("[StrategyService] 策略服务已重置");
    }
}

// 导出单例实例，方便其他文件直接使用
export const strategyService = StrategyService.getInstance();
