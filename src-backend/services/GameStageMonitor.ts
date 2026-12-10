/**
 * 游戏阶段监视器
 * @module GameStageMonitor
 * @description 负责后台轮询游戏阶段，检测变化后发出事件
 *              采用观察者模式，将"阶段检测"与"策略执行"解耦
 * 
 * 检测逻辑（只检测两个区域）：
 * 1. 游戏阶段文本区域（如 "2-1"）：文本变化 → 进入新回合 → 触发 stageChange
 * 2. "战斗环节"文字区域：检测到文字 → 进入战斗状态 → 触发 fightingStart
 * 
 * 事件类型：
 * - stageChange: 阶段/回合变化时触发（如 1-1 → 1-2 或 1-4 → 2-1）
 * - fightingStart: 战斗阶段开始时触发（检测到"战斗环节"文字）
 * 
 * 注意：不需要单独检测战斗结束，因为进入新回合时会自动重置战斗状态
 * 
 * 使用方式：
 * ```typescript
 * const monitor = GameStageMonitor.getInstance();
 * monitor.on('stageChange', (event) => { ... });
 * monitor.start();
 * ```
 */

import { EventEmitter } from 'events';
import { tftOperator } from '../TftOperator';
import { GameStageType, GameStageResult, TFTMode } from '../TFTProtocol';
import { combatPhaseTextRegion } from '../TFTProtocolS18';
import { logger } from '../utils/Logger';
import { settingsStore } from '../utils/SettingsStore';
import { ocrService, OcrWorkerType, screenCapture, normalizeStageText, reconstructMissingStagePart, parseStageStringToEnum } from '../tft';
import { inGameApi, InGameApiEndpoints } from '../lcu/InGameApi';


// ============================================================================
// 类型定义
// ============================================================================

/**
 * 阶段变化事件数据
 * @description 当检测到新回合或新阶段时，携带的事件数据
 */
export interface GameStageEvent {
    /** 阶段文本，如 "2-1" */
    stageText: string;
    /** 阶段类型枚举 */
    type: GameStageType;
    /** 大阶段号（如 "2-1" 中的 2） */
    stage: number;
    /** 回合号（如 "2-1" 中的 1） */
    round: number;
    /** 是否进入了新的大阶段（如从 1 阶段进入 2 阶段） */
    isNewStage: boolean;
}

/**
 * 事件类型映射
 * @description 定义 GameStageMonitor 支持的所有事件及其数据类型
 */
export interface GameStageEvents {
    /** 阶段/回合变化事件 */
    stageChange: [GameStageEvent];
    /** 战斗阶段开始事件（检测到"战斗环节"文字） */
    fightingStart: [];
    /** 发条鸟模式：InGame API 检测到玩家死亡 (isDead=true) */
    clockworkDead: [];
}

// ============================================================================
// GameStageMonitor 类
// ============================================================================

/**
 * 游戏阶段监视器（单例）
 * @description 后台轮询游戏阶段，检测变化后发出事件
 *              订阅者（如 StrategyService）监听事件并执行相应策略
 */
export class GameStageMonitor extends EventEmitter {
    private static instance: GameStageMonitor;

    /** 轮询间隔（毫秒）：2 秒一次，避免高频检测 */
    private pollInterval: number = 2000;

    /** 轮询定时器 ID */
    private pollTimer: NodeJS.Timeout | null = null;
    private guardedPoll: Promise<void> | null = null;
    private pollGeneration = 0;
    public stageSeenAt = 0;

    /** 是否正在运行 */
    public isRunning: boolean = false;

    /** 当前阶段文本（如 "2-1"） */
    public stageText: string = '';

    /** 当前大阶段号（如 "2-1" 中的 2） */
    public stage: number = 0;

    /** 当前回合号（如 "2-1" 中的 1） */
    public round: number = 0;

    /** 当前是否处于战斗阶段 */
    public isFighting: boolean = false;

    /** 当前阶段类型（如 PVE、PVP、CAROUSEL 等） */
    public currentStageType: GameStageType = GameStageType.UNKNOWN;

    /**
     * 阶段单调校验：倒退或一次跳两个大阶段的识别结果先不采信，
     * 连续多次读到同一个结果才认为是真实阶段（例如前一次被误读吓高后需要恢复）。
     */
    private pendingStageText = '';
    private pendingStageCount = 0;

    /** 发条鸟模式：isDead 轮询定时器 */
    private deadPollTimer: NodeJS.Timeout | null = null;

    /** 发条鸟模式：isDead 轮询间隔 (ms) */
    private static readonly DEAD_POLL_INTERVAL_MS = 1000;

    private constructor() {
        super();
        // 设置最大监听器数量，避免内存泄漏警告
        this.setMaxListeners(20);
    }

    /**
     * 获取单例实例
     */
    public static getInstance(): GameStageMonitor {
        if (!GameStageMonitor.instance) {
            GameStageMonitor.instance = new GameStageMonitor();
        }
        return GameStageMonitor.instance;
    }

    // ============================================================================
    // 公共接口
    // ============================================================================

    /**
     * 启动阶段轮询
     * @param interval 轮询间隔（毫秒），默认 2000ms（2 秒）
     * @description 开始后台轮询，检测阶段变化并发出事件
     */
    public start(interval: number = 2000, captureAllowed?: () => Promise<boolean>): void {
        if (this.isRunning) {
            logger.warn('[GameStageMonitor] 已经在运行中，忽略重复启动');
            return;
        }

        this.pollInterval = interval;
        this.isRunning = true;

        logger.info(`[GameStageMonitor] 启动阶段轮询，间隔: ${interval}ms`);

        // 立即执行一次检测（同样占用 guardedPoll，避免和第一次轮询叠加）
        this.guardedPoll = this.checkStage()
            .catch(() => undefined)
            .finally(() => { this.guardedPoll = null; });

        // 启动定时轮询
        const generation = ++this.pollGeneration;
        const tick = () => {
            // 不论有没有 captureAllowed，都不允许上一轮阶段识别还没结束就叠加下一轮；
            // 阶段 OCR 失败重试可能超过 1 秒，叠加会加重 OCR 负担并放大误判。
            if (this.guardedPoll) return;
            const isCurrent = () => this.pollGeneration === generation;
            if (!captureAllowed) {
                this.guardedPoll = this.checkStage(isCurrent)
                    .catch(() => undefined)
                    .finally(() => { this.guardedPoll = null; });
                return;
            }
            this.guardedPoll = captureAllowed().then(async allowed => {
                if (allowed && isCurrent()) await this.checkStage(isCurrent, captureAllowed);
            }).catch(() => undefined).finally(() => { this.guardedPoll = null; });
        };
        this.pollTimer = setInterval(tick, this.pollInterval);
        if (captureAllowed) tick();
    }

    /**
     * 停止阶段轮询
     * @description 停止后台轮询，清理定时器
     */
    public stop(): void {
        if (!this.isRunning) {
            logger.debug('[GameStageMonitor] 未在运行，忽略停止请求');
            return;
        }

        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }

        // 同时停止发条鸟 isDead 轮询
        this.stopClockworkDeadPoll();

        this.isRunning = false;
        this.pollGeneration++;
        logger.info('[GameStageMonitor] 阶段轮询已停止');
    }

    /**
     * 重置状态
     * @description 清除所有缓存的阶段信息，通常在游戏结束时调用
     */
    public reset(): void {
        this.stageText = '';
        this.stage = 0;
        this.round = 0;
        this.isFighting = false;
        this.stageSeenAt = 0;
        this.currentStageType = GameStageType.UNKNOWN;
        this.pendingStageText = '';
        this.pendingStageCount = 0;
        logger.info('[GameStageMonitor] 状态已重置');
    }

    // ============================================================================
    // 发条鸟模式：isDead 轮询
    // ============================================================================

    /**
     * 启动发条鸟模式的 isDead 轮询
     * @description 每秒通过 InGame API 检测玩家是否死亡。
     *              检测到 isDead=true 时发出 'clockworkDead' 事件，
     *              由 GameRunningState 监听后执行点击退出按钮操作。
     *              
     *              相比模板匹配"现在退出"按钮来判断死亡：
     *              - 不依赖屏幕截图和图像识别，更稳定可靠
     *              - 不受分辨率、画质、UI 缩放等影响
     *              - 响应更快（1秒内检测到死亡）
     */
    public startClockworkDeadPoll(): void {
        if (this.deadPollTimer) {
            logger.warn('[GameStageMonitor] isDead 轮询已在运行中，忽略重复启动');
            return;
        }

        logger.info(`[GameStageMonitor] 发条鸟模式：启动 isDead 轮询 (${GameStageMonitor.DEAD_POLL_INTERVAL_MS}ms)`);

        this.deadPollTimer = setInterval(() => {
            this.checkClockworkDead();
        }, GameStageMonitor.DEAD_POLL_INTERVAL_MS);
    }

    /**
     * 停止发条鸟模式的 isDead 轮询
     */
    public stopClockworkDeadPoll(): void {
        if (this.deadPollTimer) {
            clearInterval(this.deadPollTimer);
            this.deadPollTimer = null;
            logger.info('[GameStageMonitor] 发条鸟模式：isDead 轮询已停止');
        }
    }

    /**
     * 轮询 InGame API 检测发条鸟模式下玩家是否死亡
     * @description 请求 /liveclientdata/allgamedata，
     *              从 allPlayers 中找到非 Bot 玩家，检查 isDead 字段。
     *              isDead=true 时每次都发出 'clockworkDead' 事件（不做去重），
     *              因为刚死亡时退出按钮可能还没出现，需要反复点击直到游戏真正退出。
     *              请求失败时静默忽略（游戏可能已关闭，会有 GAMEFLOW_PHASE 兜底）。
     */
    private async checkClockworkDead(): Promise<void> {
        try {
            const response = await inGameApi.get(InGameApiEndpoints.ALL_GAME_DATA);
            const allPlayers = response.data?.allPlayers || [];
            
            // 找到当前玩家（非 Bot 的第一个玩家，发条鸟模式只有一个真人）
            const me = allPlayers.find((p: any) => !p.isBot);
            
            if (me && me.isDead === true) {
                logger.info('[GameStageMonitor] 发条鸟模式：InGame API 检测到玩家已死亡 (isDead=true)，发出 clockworkDead 事件');
                this.emit('clockworkDead');
            }
        } catch (_error) {
            // InGame API 请求失败是正常的（游戏可能已经关闭）
            // 不做任何处理，等待 GAMEFLOW_PHASE 事件通知游戏结束
        }
    }

    // ============================================================================
    // 私有方法
    // ============================================================================

    /**
     * 检测阶段变化
     * @description 轮询的核心方法，检测两个区域：
     *              1. 阶段文本区域 → 检测是否进入新回合
     *              2. "战斗环节"文字区域 → 检测是否进入战斗状态
     */
    public async drainGuardedPoll(): Promise<void> {
        await this.guardedPoll;
    }

    private async checkStage(isCurrent = () => true, captureAllowed?: () => Promise<boolean>): Promise<void> {
        try {
            // 1. 获取当前游戏阶段
            const stageResult: GameStageResult = await tftOperator.getGameStage();
            if (!isCurrent() || (captureAllowed && !await captureAllowed()) || !isCurrent()) return;

            // OCR 可能把 "2-3" 读成 "23"，统一拆解后再比较/派发事件
            let stageText = normalizeStageText(stageResult.stageText);
            let type = stageResult.type;

            // 只剩一位数字时，结合当前阶段做缺位重建（TFT 后端已尝试过，这里再兜一层）。
            // 发条鸟是 x-10 制，规则不同，不做缺位推断。
            const clockworkMode = settingsStore.get('tftMode') === TFTMode.CLOCKWORK_TRAILS;
            if (!clockworkMode && !/^\d+-\d+$/.test(stageText)) {
                const repaired = reconstructMissingStagePart(
                    stageText,
                    this.stage > 0 ? { stage: this.stage, round: this.round } : null,
                );
                if (repaired) {
                    logger.info(
                        `[GameStageMonitor] 阶段缺位重建: "${stageResult.stageText}" -> ${repaired}`
                    );
                    stageText = repaired;
                    type = parseStageStringToEnum(repaired);
                }
            }

            // 2. 如果无法识别，跳过本次检测
            if (type === GameStageType.UNKNOWN || !stageText) {
                return;
            }
            if (captureAllowed && !/^[1-9]-[1-9]$/.test(stageText)) return;
            this.stageSeenAt = Date.now();

            // 3. 检测阶段文本是否变化（进入新回合）
            if (stageText !== this.stageText) {
                // 解析阶段文本
                const parsed = this.parseStageText(stageText);

                if (parsed) {
                    const { stage, round } = parsed;

                    // 3.1 阶段单调校验：不允许倒退，也不允许一次跳两个大阶段；
                    //     进入下一阶段时要求回合为 1（或当前已经在阶段末尾），
                    //     否则可能是把大阶段数字读错了。单次不采信，连续 3 次才接受。
                    if (this.stage > 0) {
                        const previousOrder = this.stage * 100 + this.round;
                        const nextOrder = stage * 100 + round;
                        const backward = nextOrder < previousOrder;
                        const stageJump = stage - this.stage;
                        const tooFarForward = stageJump > 1;
                        const earlyJump = stageJump === 1 && round !== 1 && this.round < 6;
                        if (backward || tooFarForward || earlyJump) {
                            if (stageText === this.pendingStageText) {
                                this.pendingStageCount++;
                            } else {
                                this.pendingStageText = stageText;
                                this.pendingStageCount = 1;
                            }
                            if (this.pendingStageCount < 3) {
                                logger.warn(
                                    `[GameStageMonitor] 忽略疑似误识别的阶段: ${stageText} ` +
                                    `(当前 ${this.stageText}，${backward ? '倒退' : '跳阶段'})`
                                );
                                return;
                            }
                            logger.warn(
                                `[GameStageMonitor] 连续 ${this.pendingStageCount} 次读到 ${stageText}，接受为真实阶段`
                            );
                        }
                        this.pendingStageText = '';
                        this.pendingStageCount = 0;
                    }

                    let fighting = false;
                    if (captureAllowed) {
                        const nativePhase = await tftOperator.getNativePhase();
                        fighting = nativePhase !== null ? nativePhase === 'combat' : await this.detectCombatPhaseText();
                    }
                    if (!isCurrent() || (captureAllowed && !await captureAllowed()) || !isCurrent()) return;

                    // 判断是否进入新的大阶段
                    const isNewStage = stage !== this.stage;

                    // 构建事件数据
                    const event: GameStageEvent = {
                        stageText,
                        type,
                        stage,
                        round,
                        isNewStage,
                    };

                    // 更新缓存
                    this.stageText = stageText;
                    this.stage = stage;
                    this.round = round;
                    this.currentStageType = type;  // 更新当前阶段类型
                    // 只有被单调校验接受的阶段才写回 TftOperator 缓存，供缺位重建使用
                    tftOperator.acceptStage(stageText);

                    // 新回合开始时，重置战斗状态（默认是准备阶段）
                    this.isFighting = fighting;

                    // 发出事件
                    logger.info(
                        `[GameStageMonitor] 阶段变化: ${stageText} ` +
                        `(${isNewStage ? '新阶段' : '新回合'}, 类型: ${type})`
                    );
                    this.emit('stageChange', event);
                    if (captureAllowed && fighting) this.emit('fightingStart');
                }
            } else {
                // 读到和当前一致的阶段，说明状态正常，清空“疑似误读”的连续计数
                this.pendingStageText = '';
                this.pendingStageCount = 0;
            }

            // 4. 检测战斗阶段（检测"战斗环节"文字）
            await this.checkFightingPhase(isCurrent, captureAllowed);

        } catch (error) {
            logger.error(`[GameStageMonitor] 阶段检测异常: ${error}`);
        }
    }

    /**
     * 解析阶段文本
     * @param stageText 阶段文本（如 "2-1"）
     * @returns 解析结果，包含 stage 和 round，解析失败返回 null
     */
    private parseStageText(stageText: string): { stage: number; round: number } | null {
        // 匹配 "数字-数字" 格式；"23" 这类丢失连字符的 OCR 结果先拆成 "2-3"
        const match = normalizeStageText(stageText).match(/^(\d+)-(\d+)$/);
        if (!match) {
            // 特殊模式（如 clockwork）暂不处理
            logger.debug(`[GameStageMonitor] 无法解析阶段文本: "${stageText}"`);
            return null;
        }

        let stage = parseInt(match[1], 10);
        const round = parseInt(match[2], 10);

        // 修正 OCR 误识别：41-1 → 1-1, 11-1 → 1-1
        // TFT 最多只有 7 个大阶段，超过说明是误识别，取最后一位
        if (stage > 7 && match[1].length > 1) {
            const fixedStage = parseInt(match[1].slice(-1), 10);
            logger.info(`[GameStageMonitor] 修正阶段误识别: "${stageText}" → "${fixedStage}-${round}"`);
            stage = fixedStage;
        }

        // 范围兜底：大阶段 1-7；常规回合 1-7，发条鸟有 x-10
        if (stage < 1 || stage > 7 || round < 1 || round > 10) {
            logger.warn(`[GameStageMonitor] 阶段超出范围，忽略: "${stageText}"`);
            return null;
        }

        return { stage, round };
    }

    /**
     * 检测战斗阶段
     * @description 检测"战斗环节"文字区域，如果检测到文字则进入战斗状态
     *              只检测"进入战斗"，不检测"战斗结束"（新回合开始时自动重置）
     * 
     * TODO: 实现战斗阶段检测逻辑
     * - 使用 combatPhaseTextRegion 区域进行 OCR 识别
     * - 检测到"战斗环节"文字 → 设置 _isFighting = true，发出 fightingStart 事件
     */
    private async checkFightingPhase(isCurrent: () => boolean, captureAllowed?: () => Promise<boolean>): Promise<void> {
        // 如果已经是战斗状态，不需要重复检测
        if (this.isFighting) {
            return;
        }

        // 如果截图模块还没初始化（尚未定位到游戏窗口），先不检测
        if (!screenCapture.isInitialized()) {
            return;
        }

        try {
            const nativePhase = await tftOperator.getNativePhase();
            const isFightingNow = nativePhase === null ? await this.detectCombatPhaseText() : nativePhase === 'combat';

            if (isFightingNow && isCurrent() && (!captureAllowed || await captureAllowed()) && isCurrent()) {
                this.isFighting = true;
                logger.info('[GameStageMonitor] 检测到"战斗环节"，进入战斗状态');
                this.emit('fightingStart');
            }
        } catch (e: any) {
            // 这里用 debug，避免 OCR 失败时刷屏；需要排查时再开 debug
            logger.debug(`[GameStageMonitor] 战斗阶段检测失败: ${e?.message ?? e}`);
        }
    }


    /**
     * 检测"战斗环节"文字
     * @description 通过 OCR 识别 `combatPhaseTextRegion` 区域的文字。
     * 
     * 实现要点：
     * - 该区域是固定 UI 文本（短语），因此 OCR 白名单可以收紧，提升准确率
     * - 只要识别结果包含“战斗”就判定为进入战斗（允许 OCR 少字/漏字）
     */
    private async detectCombatPhaseText(): Promise<boolean> {
        // 截取“战斗环节”文字区域（游戏相对坐标 -> 屏幕绝对坐标）
        const pngBuffer = await screenCapture.captureGameRegionAsPng(combatPhaseTextRegion, true);

        // 使用专用 Worker，避免 CHESS/LEVEL 的白名单限制导致识别不了“战斗环节”
        const text = await ocrService.recognize(pngBuffer, OcrWorkerType.COMBAT_PHASE);
        const cleanText = text.replace(/\s/g, "");

        // logger.debug(`[GameStageMonitor] 战斗文字 OCR: "${cleanText}"`);

        // 只要包含“战斗”就算命中（更鲁棒）
        return cleanText.includes("战斗");
    }

}

// ============================================================================
// 导出
// ============================================================================

/** GameStageMonitor 单例实例 */
export const gameStageMonitor = GameStageMonitor.getInstance();
