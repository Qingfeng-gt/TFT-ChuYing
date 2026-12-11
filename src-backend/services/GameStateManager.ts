/**
 * 游戏状态管理器
 * @module GameStateManager
 * @description 单例模式，负责管理和缓存当前游戏的所有状态数据
 *              包括备战席、棋盘、商店、装备、等级、金币等信息
 * 
 * 设计理念：
 * - 纯粹的"记忆"角色：只负责存储和查询，不负责数据采集
 * - 数据采集由 StrategyService 调用 TftOperator 完成，然后通过 updateSnapshot() 更新
 * - 这样实现了职责分离：Operator(眼睛) -> Service(大脑) -> Manager(记忆)
 * - 支持游戏结束后重置，准备下一局
 */

import type { BenchUnit, BoardUnit, IdentifiedEquip, BoardLocation, BenchLocation } from "../TftOperator";
import { logger } from "../utils/Logger";
import { TFTUnit, GameStageType, fightBoardSlotPoint, ChampionKey, TFTEquip } from "../TFTProtocol";
// 通过统一的赛季管理接口拿当前赛季的装备字典，
// 用于在 addEquipToUnit 里根据装备中文名补全完整的 TFTEquip 对象
import { getCurrentEquipData } from "../TFTInfo/SeasonRegistry";

// ============================================================================
// 类型定义
// ============================================================================

/**
 * 游戏状态快照
 * @description 缓存当前阶段扫描到的游戏数据
 */
export interface GameStateSnapshot {
    /** 备战席棋子 (9 个槽位) */
    benchUnits: (BenchUnit | null)[];
    /**
     * 备战席实际占位槽位（包含识别失败的棋子）
     * @description 购买/腾位置判断以这个为准
     */
    benchOccupiedSlots?: BenchLocation[];
    /** 棋盘棋子 (28 个槽位: 4行 x 7列) */
    boardUnits: (BoardUnit | null)[];
    /**
     * 棋盘实际占位槽位（包含识别失败的棋子）
     * @description 人口判断以这个为准；boardUnits 里识别失败的槽位是 null，不能用来算人口
     */
    boardOccupiedSlots?: BoardLocation[];
    /** 商店棋子 (5 个槽位) */
    shopUnits: (TFTUnit | null)[];
    /** 装备栏装备 */
    equipments: IdentifiedEquip[];
    /** 当前等级 */
    level: number;
    /** 当前经验值 */
    currentXp: number;
    /** 升级所需经验值 */
    totalXp: number;
    /** 当前金币，HUD 未能确认时为 null */
    gold: number | null;
    /** 快照时间戳 */
    timestamp: number;
}

/**
 * 槽位状态来源
 * @description observed=本帧识别；action=我方操作确认；inferred=上一帧身份延续
 */
export type SlotSource = "observed" | "action" | "inferred";

/** 单个槽位的来源、可信度和新鲜度 */
export interface SlotMeta {
    /** 数据来源 */
    source: SlotSource;
    /** 0-1；动作确认为 1，详情识别约 0.9，历史延续会降权 */
    confidence: number;
    /** 最近一次写入时间 */
    updatedAt: number;
    /** 是否在最近一次全量观测中识别到身份 */
    observedInLastScan: boolean;
    /** 身份是上一帧延续、本帧没有重新识别 */
    stale: boolean;
    /** 写入时的状态版本 */
    version: number;
}

/** 棋盘 / 备战席的状态健康度 */
export interface SlotHealth {
    /** 已确认身份（本帧识别或我方动作） */
    identified: number;
    /** 身份来自历史延续、本帧未重新识别 */
    stale: number;
    /** 有棋子但身份未知 */
    unidentified: number;
    /** 真正空位 */
    empty: number;
}

/** 状态模型健康度，用于判断 AI 是否能信任当前阵面 */
export interface StateHealth {
    version: number;
    lastObservedAt: number | null;
    board: SlotHealth;
    bench: SlotHealth;
    /** 最近一次观测中身份冲突的次数 */
    conflicts: number;
    /** 没有 stale 槽位、没有未解决冲突时为 true */
    reliable: boolean;
}

/** 观测融合选项 */
export interface ObserveOptions {
    /** 观测时间，默认 Date.now() */
    observedAt?: number;
    /** 观测置信度，默认 0.9 */
    confidence?: number;
    /** 来源，默认 observed */
    source?: SlotSource;
    /**
     * 权威观测：直接采用本帧身份，跳过"连续两帧确认"和动作保护期。
     * 只用于完整重放/新局初始化等明确知道旧状态已失效的场景；
     * 运行时逐帧观测不要打开。
     */
    authoritative?: boolean;
}

/**
 * 游戏进程状态
 * @description 追踪当前游戏的进程信息
 */
export interface GameProgress {
    /** 当前游戏阶段 (如 "2-1", "3-5") */
    currentStage: string;
    /** 当前阶段类型 */
    currentStageType: GameStageType;
    /** 是否已经过了第一个 PVP 阶段 */
    hasFirstPvpOccurred: boolean;
    /** 游戏是否正在进行中 */
    isGameRunning: boolean;
    /** 游戏开始时间戳 */
    gameStartTime: number;
}

// ============================================================================
// GameStateManager 类
// ============================================================================

/**
 * 游戏状态管理器 (单例)
 * @description 集中管理本局游戏的所有状态数据，纯存储角色
 * 
 * 使用方式：
 * ```typescript
 * const manager = GameStateManager.getInstance();
 * 
 * // 由 StrategyService 采集数据后更新快照
 * manager.updateSnapshot({
 *     benchUnits,
 *     boardUnits,
 *     shopUnits,
 *     equipments,
 *     level: 4,
 *     currentXp: 2,
 *     totalXp: 6,
 *     gold: 50,
 * });
 * 
 * // 获取状态数据
 * const snapshot = manager.getSnapshotSync();
 * const level = manager.getLevel();
 * const benchUnits = manager.getBenchUnits();
 * 
 * // 游戏结束时重置
 * manager.reset();
 * ```
 */
export class GameStateManager {
    private static instance: GameStateManager;

    /** 直接增加人口上限的装备 */
    private static readonly TEAM_SIZE_ITEMS = new Set([
        '金铲铲冠冕',      // Force of Nature / 自然之力
        '金锅铲冠冕',      // Tactician's Ring
        '金锅锅冠冕',      // Tactician's Scepter
        '自然之力',
        '群英冠冕',        // Crown of Champions（旧赛季）
    ]);

    /** 操作完成后的一小段时间内，扫描结果可能还没反映动作，暂不覆盖动作确认的身份 */
    private static readonly ACTION_SETTLE_MS = 1_200;

    /** 低于这个置信度的槽位不参与破坏性操作 */
    private static readonly TRUST_CONFIDENCE = 0.6;

    // ========== 游戏状态快照 ==========

    /** 当前阶段的游戏状态快照 */
    private snapshot: GameStateSnapshot | null = null;

    // ========== 权威状态模型（模拟棋盘）元数据 ==========

    /** 状态版本：任何会影响计划的模型变化都会递增 */
    private stateVersion = 0;

    /** 最近一次全量观测时间 */
    private lastObservedAt: number | null = null;

    /** 最近一次观测中的身份冲突数 */
    private lastConflictCount = 0;

    /** 棋盘槽位的来源 / 可信度 / 新鲜度 */
    private boardMeta = new Map<BoardLocation, SlotMeta>();

    /** 备战席槽位的来源 / 可信度 / 新鲜度 */
    private benchMeta = new Map<BenchLocation, SlotMeta>();

    /** 连续两帧都读到的新身份才替换旧身份，避免单帧误识别改掉模型 */
    private identityCandidates = new Map<string, string>();

    // ========== 游戏进程状态 ==========

    /** 游戏进程信息 */
    private progress: GameProgress = {
        currentStage: "",
        currentStageType: GameStageType.UNKNOWN,
        hasFirstPvpOccurred: false,
        isGameRunning: false,
        gameStartTime: 0,
    };

    // ========== 等级相关（独立追踪，因为可能频繁变化）==========

    /** 当前人口等级 */
    private currentLevel: number = 1;

    /** 玩家自己的血量（右侧玩家列表读取），null 表示未知 */
    private selfHp: number | null = null;

    /** 玩家当前排名（右侧玩家列表按血量排序，行号即名次），null 表示未知 */
    private selfRank: number | null = null;

    private constructor() { }

    /**
     * 获取单例实例
     */
    public static getInstance(): GameStateManager {
        if (!GameStateManager.instance) {
            GameStateManager.instance = new GameStateManager();
        }
        return GameStateManager.instance;
    }

    // ============================================================================
    // 快照管理
    // ============================================================================

    /**
     * 更新游戏状态快照
     * @deprecated 使用 observe()。保留此方法是为了兼容旧调用点；
     *             它现在会把新观测融合进权威状态模型，而不是整份覆盖。
     * @param data 快照数据（不含 timestamp，会自动添加）
     */
    public updateSnapshot(data: Omit<GameStateSnapshot, 'timestamp'>): void {
        // 旧接口代表"整份重放"，直接采用本帧身份；运行时观测请用 observe()。
        this.observe(data, {authoritative: true});
    }

    /**
     * 融合一次新的观测（模拟棋盘的唯一"观测写入口"）
     * @description
     * - 已识别棋子：以本帧观测为准，星级单调不降；
     * - 有棋子但本帧没认出身份：保留上一帧身份并标 stale，而不是把棋子丢掉；
     * - 我方动作刚完成时，短暂保留动作确认的身份，避免扫描早于 UI 刷新；
     * - 身份与本帧观测冲突时显式计数，供 AI 和执行层判断是否还能信任。
     */
    public observe(data: Omit<GameStateSnapshot, 'timestamp'>, options: ObserveOptions = {}): void {
        const observedAt = options.observedAt ?? Date.now();
        const confidence = Math.max(0, Math.min(1, options.confidence ?? 0.9));
        const previous = this.snapshot;
        const authoritative = options.authoritative === true;
        const {snapshot, conflicts} = this.reconcileSnapshot(previous, data, observedAt, confidence, authoritative);
        this.snapshot = snapshot;
        this.lastObservedAt = observedAt;
        this.lastConflictCount = conflicts;
        this.bumpVersion();

        if (snapshot.level !== this.currentLevel) {
            logger.info(`[GameStateManager] 人口变化: ${this.currentLevel} -> ${snapshot.level}`);
            this.currentLevel = snapshot.level;
        }

        const benchCount = snapshot.benchUnits.filter(u => u !== null).length;
        const benchOccupied = this.countOccupiedSlots(snapshot.benchUnits, snapshot.benchOccupiedSlots ?? []);
        const boardCount = snapshot.boardUnits.filter(u => u !== null).length;
        const occupiedCount = this.getBoardUnitCount();
        const shopCount = snapshot.shopUnits.filter(u => u !== null).length;
        const health = this.getStateHealth();

        logger.info(
            `[GameStateManager] 快照融合完成: ` +
            `备战席 ${benchOccupied}/9 (识别 ${benchCount}), 棋盘 ${occupiedCount}/28 (识别 ${boardCount}), 商店 ${shopCount}/5, ` +
            `装备 ${snapshot.equipments.length} 件, 等级 Lv.${snapshot.level}, 金币 ${snapshot.gold ?? '未知'}, ` +
            `状态 v${health.version} (stale ${health.board.stale + health.bench.stale}, 冲突 ${conflicts})`
        );
        if (occupiedCount > boardCount) {
            logger.warn(`[GameStateManager] 棋盘有 ${occupiedCount - boardCount} 个棋子未识别出身份；人口按占位 ${occupiedCount} 计算`);
        }
        if (benchOccupied > benchCount) {
            logger.warn(`[GameStateManager] 备战席有 ${benchOccupied - benchCount} 个棋子未识别出身份；空位按占位 ${benchOccupied} 计算`);
        }
        if (conflicts > 0) {
            logger.warn(`[GameStateManager] 本帧有 ${conflicts} 个槽位身份与上一帧不一致；动作保护期内保留旧身份，否则采用本帧识别`);
        }
    }

    /**
     * 把新观测融合到上一份快照里
     * @returns 新快照和冲突数；不修改 this.snapshot，由调用方提交
     */
    private reconcileSnapshot(
        previous: GameStateSnapshot | null,
        data: Omit<GameStateSnapshot, 'timestamp'>,
        observedAt: number,
        confidence: number,
        authoritative: boolean,
    ): {snapshot: GameStateSnapshot; conflicts: number} {
        const boardLocations = Object.keys(fightBoardSlotPoint) as BoardLocation[];
        const benchLocations = Array.from({length: 9}, (_, index) => `SLOT_${index + 1}` as BenchLocation);
        // 扫描失败时宁可保留旧阵面，也不要把整盘棋子清空。
        const boardValid = data.boardUnits.length === boardLocations.length;
        const benchValid = data.benchUnits.length === benchLocations.length;
        if (!boardValid) logger.warn(`[GameStateManager] 棋盘观测长度异常 (${data.boardUnits.length}/28)，保留旧棋盘`);
        if (!benchValid) logger.warn(`[GameStateManager] 备战席观测长度异常 (${data.benchUnits.length}/9)，保留旧备战席`);

        const previousBoard = previous?.boardUnits ?? [];
        const previousBench = previous?.benchUnits ?? [];
        const observedBoardOccupied = new Set<BoardLocation>([
            ...(boardValid ? data.boardOccupiedSlots ?? [] : []),
            ...data.boardUnits.flatMap(unit => unit ? [unit.location] : []),
        ]);
        const observedBenchOccupied = new Set<BenchLocation>([
            ...(benchValid ? data.benchOccupiedSlots ?? [] : []),
            ...data.benchUnits.flatMap(unit => unit ? [unit.location] : []),
        ]);

        const boardUnits: (BoardUnit | null)[] = [];
        const benchUnits: (BenchUnit | null)[] = [];
        const boardMeta = new Map<BoardLocation, SlotMeta>();
        const benchMeta = new Map<BenchLocation, SlotMeta>();
        let conflicts = 0;

        for (let index = 0; index < boardLocations.length; index++) {
            const location = boardLocations[index];
            if (!boardValid) {
                boardUnits.push(previousBoard[index] ?? null);
                const old = this.boardMeta.get(location);
                if (old) boardMeta.set(location, this.staleMeta(old, observedAt));
                continue;
            }
            const result = this.reconcileSlot(
                data.boardUnits[index] ?? null, previousBoard[index] ?? null, this.boardMeta.get(location),
                observedBoardOccupied.has(location), observedAt, confidence, authoritative,
            );
            boardUnits.push(result.unit);
            boardMeta.set(location, result.meta);
            if (result.conflict) conflicts++;
        }
        for (let index = 0; index < benchLocations.length; index++) {
            const location = benchLocations[index];
            if (!benchValid) {
                benchUnits.push(previousBench[index] ?? null);
                const old = this.benchMeta.get(location);
                if (old) benchMeta.set(location, this.staleMeta(old, observedAt));
                continue;
            }
            const result = this.reconcileSlot(
                data.benchUnits[index] ?? null, previousBench[index] ?? null, this.benchMeta.get(location),
                observedBenchOccupied.has(location), observedAt, confidence, authoritative,
            );
            benchUnits.push(result.unit);
            benchMeta.set(location, result.meta);
            if (result.conflict) conflicts++;
        }

        this.boardMeta = boardMeta;
        this.benchMeta = benchMeta;

        const boardOccupiedSlots = boardLocations.filter((location, index) =>
            boardUnits[index] !== null || observedBoardOccupied.has(location));
        const benchOccupiedSlots = benchLocations.filter((location, index) =>
            benchUnits[index] !== null || observedBenchOccupied.has(location));

        return {
            snapshot: {
                ...data,
                boardUnits,
                benchUnits,
                boardOccupiedSlots,
                benchOccupiedSlots,
                timestamp: observedAt,
            },
            conflicts,
        };
    }

    /**
     * 单个槽位的观测融合
     * @description
     * - 同名同槽：采用本帧身份，星级单调不降；
     * - 不同名：动作刚完成时先保留旧身份（扫描可能早于 UI）；否则同一新身份连续两帧才替换；
     * - 有占位但没识别：保留旧身份并标 stale；
     * - 识别为空：接受清空，除非动作刚完成且可能还没刷新。
     */
    private reconcileSlot<T extends { location: string; tftUnit: TFTUnit; starLevel: -1 | 1 | 2 | 3 | 4; equips: TFTEquip[] }>(
        observed: T | null,
        previous: T | null,
        previousMeta: SlotMeta | undefined,
        occupied: boolean,
        observedAt: number,
        confidence: number,
        authoritative: boolean,
    ): { unit: T | null; meta: SlotMeta; conflict: boolean } {
        const fresh = (stale = false, value = confidence, observedInLastScan = true): SlotMeta => ({
            source: stale ? "inferred" : "observed",
            confidence: value,
            updatedAt: observedAt,
            observedInLastScan,
            stale,
            version: this.stateVersion + 1,
        });

        if (observed) {
            const location = observed.location;
            if (previous && previous.tftUnit.displayName === observed.tftUnit.displayName) {
                this.identityCandidates.delete(location);
                const starLevel = observed.starLevel === -1
                    ? previous.starLevel
                    : Math.max(previous.starLevel, observed.starLevel) as -1 | 1 | 2 | 3 | 4;
                return {unit: {...observed, starLevel}, meta: fresh(), conflict: false};
            }
            if (previous) {
                if (authoritative) {
                    this.identityCandidates.delete(location);
                    return {unit: observed, meta: fresh(), conflict: false};
                }
                const settling = previousMeta?.source === "action" &&
                    observedAt - previousMeta.updatedAt < GameStateManager.ACTION_SETTLE_MS;
                if (settling) {
                    // 动作刚完成：扫描可能读到了旧棋或换位中间态，先保留动作身份。
                    this.identityCandidates.set(location, observed.tftUnit.displayName);
                    return {unit: previous, meta: fresh(true, Math.min(confidence, 0.5), false), conflict: true};
                }
                // 非动作变化：同一新身份连续观测两次才替换，单帧误识别只标记 stale。
                const candidate = this.identityCandidates.get(location);
                if (candidate === observed.tftUnit.displayName) {
                    this.identityCandidates.delete(location);
                    return {unit: observed, meta: fresh(), conflict: false};
                }
                this.identityCandidates.set(location, observed.tftUnit.displayName);
                return {unit: previous, meta: fresh(true, Math.min(confidence, 0.5), false), conflict: true};
            }
            this.identityCandidates.delete(location);
            return {unit: observed, meta: fresh(), conflict: false};
        }

        if (occupied) {
            if (previous) {
                this.identityCandidates.delete(previous.location);
                // 关键：有棋子但没认出身份时保留旧身份，交给 stale 标记表达不确定性。
                return {
                    unit: previous,
                    meta: fresh(true, Math.min(previousMeta?.confidence ?? confidence, 0.6), false),
                    conflict: false,
                };
            }
            return {unit: null, meta: fresh(false, 0.3, false), conflict: false};
        }

        if (previous && !authoritative && previousMeta?.source === "action" &&
            observedAt - previousMeta.updatedAt < GameStateManager.ACTION_SETTLE_MS) {
            return {
                unit: previous,
                meta: fresh(true, Math.min(previousMeta.confidence, 0.5), false),
                conflict: true,
            };
        }
        if (previous) this.identityCandidates.delete(previous.location);
        return {unit: null, meta: fresh(false, confidence, true), conflict: false};
    }

    /** 保留旧身份但降权为待验证（扫描失败时使用） */
    private staleMeta(meta: SlotMeta, observedAt: number): SlotMeta {
        return {
            ...meta,
            confidence: Math.min(meta.confidence, 0.5),
            updatedAt: observedAt,
            observedInLastScan: false,
            stale: true,
            version: this.stateVersion + 1,
        };
    }

    /** 统计已识别、stale、未识别和空槽位 */
    private describeSlotHealth<T extends { location: string }>(
        units: (T | null)[],
        locations: string[],
        meta: Map<string, SlotMeta>,
        occupiedSlots: readonly string[],
    ): SlotHealth {
        const byLocation = new Map<string, T>();
        for (const unit of units) if (unit) byLocation.set(unit.location, unit);
        const occupied = new Set<string>([...occupiedSlots, ...byLocation.keys()]);
        const health: SlotHealth = {identified: 0, stale: 0, unidentified: 0, empty: 0};
        for (const location of locations) {
            const unit = byLocation.get(location);
            const slot = meta.get(location);
            if (!occupied.has(location)) {
                health.empty++;
                continue;
            }
            if (slot?.stale) health.stale++;
            const identified = !!unit && (!slot || (!slot.stale && (slot.source === "action" || slot.observedInLastScan)));
            if (identified) health.identified++;
            else health.unidentified++;
        }
        return health;
    }

    private countOccupiedSlots(units: ({location: string} | null)[], occupiedSlots: readonly string[]): number {
        return new Set<string>([
            ...occupiedSlots,
            ...units.flatMap(unit => unit ? [unit.location] : []),
        ]).size;
    }

    // ============================================================================
    // 状态模型查询 / 版本 / 健康度
    // ============================================================================

    /** 获取当前状态版本；每次观测或动作确认都会递增 */
    public getStateVersion(): number {
        return this.stateVersion;
    }

    /** 获取状态健康度；云端和本地执行层据此判断能否信任当前阵面 */
    public getStateHealth(): StateHealth {
        const boardLocations = Object.keys(fightBoardSlotPoint);
        const benchLocations = Array.from({length: 9}, (_, index) => `SLOT_${index + 1}`);
        const board = this.describeSlotHealth(
            this.getBoardUnits(), boardLocations, this.boardMeta as unknown as Map<string, SlotMeta>,
            this.snapshot?.boardOccupiedSlots ?? [],
        );
        const bench = this.describeSlotHealth(
            this.getBenchUnits(), benchLocations, this.benchMeta as unknown as Map<string, SlotMeta>,
            this.snapshot?.benchOccupiedSlots ?? [],
        );
        return {
            version: this.stateVersion,
            lastObservedAt: this.lastObservedAt,
            board,
            bench,
            conflicts: this.lastConflictCount,
            reliable: this.snapshot !== null && board.stale === 0 && bench.stale === 0 && this.lastConflictCount === 0,
        };
    }

    /** 获取槽位元数据 */
    public getSlotMeta(location: BoardLocation | BenchLocation): SlotMeta | null {
        return (this.isBoardLocation(location) ? this.boardMeta.get(location) : this.benchMeta.get(location)) ?? null;
    }

    /** 槽位身份是否来自历史延续、本帧没重新识别 */
    public isSlotStale(location: BoardLocation | BenchLocation): boolean {
        return this.getSlotMeta(location)?.stale === true;
    }

    /** 槽位是否可以用于破坏性 / 依赖身份的操作 */
    public isSlotVerified(location: BoardLocation | BenchLocation): boolean {
        if (!this.getUnitAtLocation(location)) return false;
        const meta = this.getSlotMeta(location);
        if (!meta) return false;
        return !meta.stale && meta.confidence >= GameStateManager.TRUST_CONFIDENCE &&
            (meta.source === "action" || meta.observedInLastScan);
    }

    /** 本帧是否真正识别到这个槽位的身份（动作确认也算已知） */
    public isSlotObservedIdentified(location: BoardLocation | BenchLocation): boolean {
        const meta = this.getSlotMeta(location);
        return !!meta && !meta.stale && (meta.source === "action" || meta.observedInLastScan);
    }

    /** 把整个阵面标记为待验证；未确认操作或延迟重扫时使用 */
    public markModelStale(reason: string): void {
        const now = Date.now();
        for (const meta of [...this.boardMeta.values(), ...this.benchMeta.values()]) {
            meta.stale = true;
            meta.confidence = Math.min(meta.confidence, 0.5);
            meta.updatedAt = now;
        }
        this.bumpVersion();
        logger.warn(`[GameStateManager] 阵面状态标记为待验证 (${reason})，后续操作需重新扫描`);
    }

    /** 把指定槽位标记为待验证 */
    public markSlotsStale(locations: Iterable<BoardLocation | BenchLocation>, reason: string): void {
        const now = Date.now();
        let count = 0;
        for (const location of locations) {
            const meta = this.getSlotMeta(location);
            if (!meta) continue;
            meta.stale = true;
            meta.confidence = Math.min(meta.confidence, 0.5);
            meta.updatedAt = now;
            count++;
        }
        if (count > 0) {
            this.bumpVersion();
            logger.warn(`[GameStateManager] ${count} 个槽位标记为待验证 (${reason})`);
        }
    }

    private isBoardLocation(location: BoardLocation | BenchLocation): location is BoardLocation {
        return location in fightBoardSlotPoint;
    }

    private getUnitAtLocation(location: BoardLocation | BenchLocation): BoardUnit | BenchUnit | null {
        if (this.isBoardLocation(location)) {
            const index = this.getBoardLocationIndex(location);
            return index >= 0 ? this.snapshot?.boardUnits[index] ?? null : null;
        }
        const index = this.getBenchLocationIndex(location);
        return index >= 0 ? this.snapshot?.benchUnits[index] ?? null : null;
    }

    private bumpVersion(): void {
        this.stateVersion++;
    }

    /** 动作确认后写入槽位元数据 */
    private markSlotAction(location: BoardLocation | BenchLocation): void {
        this.writeSlotMeta(location, {
            source: "action", confidence: 1, updatedAt: Date.now(),
            observedInLastScan: false, stale: false, version: this.stateVersion + 1,
        });
    }

    /** 详情面板等单槽位识别后写入元数据 */
    private markSlotObserved(location: BoardLocation | BenchLocation, confidence = 0.9): void {
        this.writeSlotMeta(location, {
            source: "observed", confidence, updatedAt: Date.now(),
            observedInLastScan: true, stale: false, version: this.stateVersion + 1,
        });
    }

    private clearSlotMeta(location: BoardLocation | BenchLocation): void {
        if (this.isBoardLocation(location)) this.boardMeta.delete(location);
        else this.benchMeta.delete(location);
    }

    private writeSlotMeta(location: BoardLocation | BenchLocation, meta: SlotMeta): void {
        if (this.isBoardLocation(location)) this.boardMeta.set(location, meta);
        else this.benchMeta.set(location, meta);
    }

    /**
     * 刷新游戏状态快照 (已废弃，保留向后兼容)
     * @deprecated 请使用 StrategyService.refreshGameState() 代替
     *             GameStateManager 不再直接调用 TftOperator
     * @returns 当前快照，如果不存在则返回空快照
     */
    public async refreshSnapshot(): Promise<GameStateSnapshot> {
        logger.warn("[GameStateManager] refreshSnapshot() 已废弃，请使用 StrategyService.refreshGameState()");

        // 如果已有快照，直接返回
        if (this.snapshot) {
            return this.snapshot;
        }

        // 返回空快照（向后兼容）
        return {
            benchUnits: [],
            boardUnits: [],
            shopUnits: [],
            equipments: [],
            level: this.currentLevel,
            currentXp: 0,
            totalXp: 0,
            gold: null,
            timestamp: Date.now(),
        };
    }

    /**
     * 获取当前快照（同步版本）
     * @returns 快照或 null（如果尚未更新）
     */
    public getSnapshotSync(): GameStateSnapshot | null {
        return this.snapshot;
    }

    /**
     * 获取当前快照 (已废弃，保留向后兼容)
     * @deprecated 请使用 getSnapshotSync() 代替
     *             异步版本不再自动刷新，直接返回当前快照
     * @returns 游戏状态快照
     */
    public async getSnapshot(): Promise<GameStateSnapshot> {
        logger.warn("[GameStateManager] getSnapshot() 已废弃，请使用 getSnapshotSync()");
        if (!this.snapshot) {
            return this.refreshSnapshot();
        }
        return this.snapshot;
    }

    /**
     * 检查快照是否存在
     */
    public hasSnapshot(): boolean {
        return this.snapshot !== null;
    }

    /**
     * 清除当前快照
     * @description 在阶段切换时调用，强制下次获取时重新扫描
     */
    public clearSnapshot(): void {
        this.snapshot = null;
        this.boardMeta.clear();
        this.benchMeta.clear();
        this.identityCandidates.clear();
        this.lastObservedAt = null;
        this.lastConflictCount = 0;
        this.bumpVersion();
        logger.debug("[GameStateManager] 快照已清除");
    }

    // ============================================================================
    // 便捷 Getter（直接从快照读取）
    // ============================================================================

    /**
     * 获取备战席棋子
     * @returns 备战席棋子数组，如果快照不存在返回空数组
     */
    public getBenchUnits(): (BenchUnit | null)[] {
        return this.snapshot?.benchUnits ?? [];
    }

    /**
     * 获取棋盘棋子
     * @returns 棋盘棋子数组，如果快照不存在返回空数组
     */
    public getBoardUnits(): (BoardUnit | null)[] {
        return this.snapshot?.boardUnits ?? [];
    }

    /**
     * 获取商店棋子
     * @returns 商店棋子数组，如果快照不存在返回空数组
     */
    public getShopUnits(): (TFTUnit | null)[] {
        return this.snapshot?.shopUnits ?? [];
    }

    /**
     * 获取装备栏装备
     * @returns 装备数组，如果快照不存在返回空数组
     */
    public getEquipments(): IdentifiedEquip[] {
        return this.snapshot?.equipments ?? [];
    }

    /**
     * 获取当前等级
     * @returns 当前人口等级
     */
    public getLevel(): number {
        return this.currentLevel;
    }

    /** 更新玩家血量和排名 */
    public updatePlayerStatus(hp: number | null, rank: number | null): void {
        if (hp !== this.selfHp || rank !== this.selfRank) {
            logger.info(`[GameStateManager] 玩家状态更新: HP ${hp ?? '未知'}, 排名 ${rank ?? '未知'}`);
            this.bumpVersion();
        }
        this.selfHp = hp;
        this.selfRank = rank;
    }

    /** 获取玩家血量和排名 */
    public getPlayerStatus(): {hp: number | null; rank: number | null} {
        return {hp: this.selfHp, rank: this.selfRank};
    }

    /**
     * 获取当前金币
     * @returns 可用于预算比较的金币数量，未知时按 0 可花计算
     */
    public getGold(): number {
        return this.snapshot?.gold ?? 0;
    }

    public getKnownGold(): number | null {
        return this.snapshot?.gold ?? null;
    }

    /**
     * 获取备战席空位数量
     * @returns 空位数量 (0-9)
     * @description 备战席共 9 个槽位，遍历统计 null（空槽）的数量
     *              TftOperator 扫描备战席时，空槽位会返回 null
     */
    public getEmptyBenchSlotCount(): number {
        const benchUnits = this.getBenchUnits();
        const occupied = this.snapshot?.benchOccupiedSlots;
        if (!occupied) return benchUnits.filter(unit => unit === null).length;
        const occupiedSet = new Set(occupied);
        return benchUnits.filter((unit, index) =>
            unit === null && !occupiedSet.has(`SLOT_${index + 1}` as BenchLocation)
        ).length;
    }

    /**
     * 获取当前经验值信息
     * @returns 经验值对象 { current, total }
     */
    public getXpInfo(): { current: number; total: number } {
        return {
            current: this.snapshot?.currentXp ?? 0,
            total: this.snapshot?.totalXp ?? 0,
        };
    }

    /**
     * 获取所有已拥有的棋子名称（备战席 + 棋盘）
     * @returns 棋子名称集合
     */
    public getOwnedChampionNames(): Set<ChampionKey> {
        const names = new Set<ChampionKey>();

        // 备战席
        for (const unit of this.getBenchUnits()) {
            if (unit?.tftUnit) {
                names.add(unit.tftUnit.displayName as ChampionKey);
            }
        }

        // 棋盘
        for (const unit of this.getBoardUnits()) {
            if (unit?.tftUnit) {
                names.add(unit.tftUnit.displayName as ChampionKey);
            }
        }

        return names;
    }

    /**
     * 获取所有可见棋子名称（备战席 + 棋盘 + 商店）
     * @returns 棋子名称集合
     */
    public getAllVisibleChampionNames(): Set<ChampionKey> {
        const names = this.getOwnedChampionNames();

        // 商店
        for (const unit of this.getShopUnits()) {
            if (unit) {
                names.add(unit.displayName as ChampionKey);
            }
        }

        return names;
    }

    /**
     * 获取指定棋子的 1 星数量（备战席 + 棋盘）
     * @param championName 棋子名称
     * @returns 1 星棋子的数量
     * @description 用于判断购买后是否能升星
     *              TFT 合成规则：3 个 1 星 → 1 个 2 星，3 个 2 星 → 1 个 3 星
     *              所以如果已有 2 个 1 星，再买 1 个就能升 2 星
     */
    public getOneStarChampionCount(championName: string): number {
        let count = 0;

        // 统计备战席
        for (const unit of this.getBenchUnits()) {
            if (unit?.tftUnit?.displayName === championName && unit.starLevel === 1) {
                count++;
            }
        }

        // 统计棋盘
        for (const unit of this.getBoardUnits()) {
            if (unit?.tftUnit?.displayName === championName && unit.starLevel === 1) {
                count++;
            }
        }

        return count;
    }

    /**
     * 判断购买指定棋子后是否能升星
     * @param championName 棋子名称
     * @returns 是否能升星（true = 买了能升星，不占额外格子）
     * @description 如果已有 2 个 1 星同名棋子，买第 3 个会自动合成 2 星
     *              这种情况下即使备战席满了也可以购买
     */
    public canUpgradeAfterBuy(championName: string): boolean {
        const oneStarCount = this.getOneStarChampionCount(championName);
        // 已有 2 个 1 星，买第 3 个会升 2 星
        return oneStarCount >= 2;
    }

    /**
     * 查找指定棋子的 1 星位置信息
     * @param championName 棋子名称
     * @returns 所有 1 星棋子的位置数组，包含位置类型（bench/board）和索引
     * @description 用于购买后更新状态时，确定哪些棋子会参与合成
     *              TFT 合成规则：优先合成场上的棋子，备战席按从左到右顺序
     */
    public findOneStarChampionPositions(championName: string): Array<{
        location: 'bench' | 'board';
        index: number;
    }> {
        const positions: Array<{ location: 'bench' | 'board'; index: number }> = [];

        // 先找棋盘上的（场上棋子优先参与合成）
        const boardUnits = this.getBoardUnits();
        for (let i = 0; i < boardUnits.length; i++) {
            const unit = boardUnits[i];
            if (unit?.tftUnit?.displayName === championName && unit.starLevel === 1) {
                positions.push({ location: 'board', index: i });
            }
        }

        // 再找备战席的（从左到右，索引小的先参与合成）
        const benchUnits = this.getBenchUnits();
        for (let i = 0; i < benchUnits.length; i++) {
            const unit = benchUnits[i];
            if (unit?.tftUnit?.displayName === championName && unit.starLevel === 1) {
                positions.push({ location: 'bench', index: i });
            }
        }

        return positions;
    }

    /**
     * 获取备战席第一个空位的索引
     * @returns 空位索引 (0-8)，如果没有空位返回 -1
     * @description 购买棋子后，新棋子会放到备战席最左边的空位
     */
    public getFirstEmptyBenchSlotIndex(): number {
        const benchUnits = this.getBenchUnits();
        const occupied = this.snapshot?.benchOccupiedSlots;
        const occupiedSet = occupied ? new Set(occupied) : null;
        for (let i = 0; i < benchUnits.length; i++) {
            const location = `SLOT_${i + 1}` as BenchLocation;
            if (benchUnits[i] === null && (!occupiedSet || !occupiedSet.has(location))) {
                return i;
            }
        }
        return -1; // 没有空位
    }

    /**
     * 更新备战席指定槽位为空
     * @param index 槽位索引 (0-8)
     * @description 当棋子被合成消耗时，需要将对应槽位标记为空
     *              直接修改快照中的 benchUnits 数组
     */
    public setBenchSlotEmpty(index: number): void {
        if (!this.snapshot) {
            logger.warn("[GameStateManager] 快照不存在，无法更新备战席");
            return;
        }

        if (index < 0 || index >= this.snapshot.benchUnits.length) {
            logger.warn(`[GameStateManager] 无效的备战席索引: ${index}`);
            return;
        }

        const oldUnit = this.snapshot.benchUnits[index];
        this.snapshot.benchUnits[index] = null;
        const location = `SLOT_${index + 1}` as BenchLocation;
        this.setBenchOccupied(location, false);
        this.clearSlotMeta(location);
        this.bumpVersion();

        logger.debug(
            `[GameStateManager] 备战席槽位 ${index} 已清空` +
            (oldUnit?.tftUnit ? ` (原: ${oldUnit.tftUnit.displayName})` : '')
        );
    }

    /**
     * 设置备战席指定槽位的棋子
     * @param index 槽位索引 (0-8)
     * @param unit 要放置的棋子
     * @description 购买棋子后，将新棋子放入备战席指定槽位
     */
    public setBenchSlotUnit(index: number, unit: BenchUnit): void {
        if (!this.snapshot) {
            logger.warn("[GameStateManager] 快照不存在，无法设置棋子");
            return;
        }

        if (index < 0 || index >= this.snapshot.benchUnits.length) {
            logger.warn(`[GameStateManager] 无效的备战席索引: ${index}`);
            return;
        }

        this.snapshot.benchUnits[index] = unit;
        this.setBenchOccupied(unit.location, true);
        this.markSlotAction(unit.location);
        this.bumpVersion();

        logger.debug(
            `[GameStateManager] 备战席槽位 ${index} 已放置: ` +
            `${unit.tftUnit.displayName} ${unit.starLevel}★`
        );
    }

    /**
     * 更新备战席指定槽位的棋子星级
     * @param index 槽位索引 (0-8)
     * @param newStarLevel 新的星级
     * @description 当棋子升星时，更新对应槽位的星级
     */
    public updateBenchSlotStarLevel(index: number, newStarLevel: -1 | 1 | 2 | 3 | 4): void {
        if (!this.snapshot) {
            logger.warn("[GameStateManager] 快照不存在，无法更新星级");
            return;
        }

        const unit = this.snapshot.benchUnits[index];
        if (!unit) {
            logger.warn(`[GameStateManager] 备战席槽位 ${index} 为空，无法更新星级`);
            return;
        }

        const oldStarLevel = unit.starLevel;
        unit.starLevel = newStarLevel;
        this.markSlotAction(unit.location);
        this.bumpVersion();

        logger.debug(
            `[GameStateManager] 备战席槽位 ${index} 星级更新: ` +
            `${unit.tftUnit?.displayName} ${oldStarLevel}★ → ${newStarLevel}★`
        );
    }

    /**
     * 更新棋盘指定槽位的棋子星级
     * @param index 槽位索引 (0-27)
     * @param newStarLevel 新的星级
     * @description 当场上棋子升星时，更新对应槽位的星级
     */
    public updateBoardSlotStarLevel(index: number, newStarLevel: -1 | 1 | 2 | 3 | 4): void {
        if (!this.snapshot) {
            logger.warn("[GameStateManager] 快照不存在，无法更新星级");
            return;
        }

        const unit = this.snapshot.boardUnits[index];
        if (!unit) {
            logger.warn(`[GameStateManager] 棋盘槽位 ${index} 为空，无法更新星级`);
            return;
        }

        const oldStarLevel = unit.starLevel;
        unit.starLevel = newStarLevel;
        this.markSlotAction(unit.location);
        this.bumpVersion();

        logger.debug(
            `[GameStateManager] 棋盘槽位 ${index} 星级更新: ` +
            `${unit.tftUnit?.displayName} ${oldStarLevel}★ → ${newStarLevel}★`
        );
    }

    /**
     * 设置棋盘指定槽位的棋子
     * @param index 槽位索引 (0-27)
     * @param unit 要放置的棋子
     * @description 当棋子从备战席移动到棋盘时，更新棋盘状态
     */
    public setBoardSlotUnit(index: number, unit: BoardUnit): void {
        if (!this.snapshot) {
            logger.warn("[GameStateManager] 快照不存在，无法设置棋盘棋子");
            return;
        }

        if (index < 0 || index >= this.snapshot.boardUnits.length) {
            logger.warn(`[GameStateManager] 无效的棋盘索引: ${index}`);
            return;
        }

        this.snapshot.boardUnits[index] = unit;
        this.setBoardOccupied(unit.location, true);
        this.markSlotAction(unit.location);
        this.bumpVersion();

        logger.debug(
            `[GameStateManager] 棋盘槽位 ${index} 已放置: ` +
            `${unit.tftUnit.displayName} ${unit.starLevel}★`
        );
    }

    /**
     * 清空棋盘指定槽位
     * @param index 槽位索引 (0-27)
     * @description 当棋子被卖出或移回备战席时，清空对应棋盘槽位
     */
    public setBoardSlotEmpty(index: number): void {
        if (!this.snapshot) {
            logger.warn("[GameStateManager] 快照不存在，无法清空棋盘槽位");
            return;
        }

        if (index < 0 || index >= this.snapshot.boardUnits.length) {
            logger.warn(`[GameStateManager] 无效的棋盘索引: ${index}`);
            return;
        }

        const oldUnit = this.snapshot.boardUnits[index];
        this.snapshot.boardUnits[index] = null;
        const location = (Object.keys(fightBoardSlotPoint) as BoardLocation[])[index];
        if (location) {
            this.setBoardOccupied(location, false);
            this.clearSlotMeta(location);
        }
        this.bumpVersion();

        logger.debug(
            `[GameStateManager] 棋盘槽位 ${index} 已清空` +
            (oldUnit?.tftUnit ? ` (原: ${oldUnit.tftUnit.displayName})` : '')
        );
    }

    /**
     * 维护棋盘占位集合（包含识别失败的棋子）
     * @description 成功移动/上场/下场后同步更新；没有占位快照时什么都不做
     */
    private setBoardOccupied(location: BoardLocation, occupied: boolean): void {
        const slots = this.snapshot?.boardOccupiedSlots;
        if (!slots) return;
        const next = new Set(slots);
        if (occupied) next.add(location);
        else next.delete(location);
        this.snapshot!.boardOccupiedSlots = [...next];
    }

    /** 维护备战席占位集合（包含识别失败的棋子） */
    private setBenchOccupied(location: BenchLocation, occupied: boolean): void {
        const slots = this.snapshot?.benchOccupiedSlots;
        if (!slots) return;
        const next = new Set(slots);
        if (occupied) next.add(location);
        else next.delete(location);
        this.snapshot!.benchOccupiedSlots = [...next];
    }

    /**
     * 用画面重新扫描到的备战席占位覆盖本地记录
     * @description 只更新"哪些格子有东西"，不重新识别每个棋子。
     *              购买失败（备战席实际已满）时用它修正本地对空位的误判，
     *              避免连续点击商店却一直买不下来。
     */
    public updateBenchOccupiedSlots(slots: BenchLocation[]): void {
        if (!this.snapshot) return;
        const next = new Set(slots);
        for (const location of [...this.benchMeta.keys()]) {
            if (!next.has(location)) this.benchMeta.delete(location);
        }
        this.snapshot.benchOccupiedSlots = [...slots];
        this.bumpVersion();
        logger.debug(`[GameStateManager] 备战席占位更新: ${slots.join(', ') || '无'}`);
    }

    /**
     * 用详情面板读到的装备列表覆盖棋盘单位
     * @description 穿戴/合成后以游戏实际详情为准，避免手动增删导致状态错误
     */
    public updateBoardUnitEquips(boardLocation: BoardLocation, equips: TFTEquip[]): void {
        if (!this.snapshot) return;
        const index = this.getBoardLocationIndex(boardLocation);
        if (index === -1) return;
        const unit = this.snapshot.boardUnits[index];
        if (!unit) return;
        unit.equips = equips;
        this.markSlotObserved(boardLocation);
        this.bumpVersion();
        logger.debug(
            `[GameStateManager] 棋盘 ${boardLocation} 装备同步: ` +
            `${equips.map(e => e.name).join('、') || '无'}`
        );
    }

    /**
     * 从棋盘单位身上移除一件装备（状态兜底用）
     */
    public removeEquipFromUnit(boardLocation: BoardLocation, equipName: string): void {
        if (!this.snapshot) return;
        const index = this.getBoardLocationIndex(boardLocation);
        if (index === -1) return;
        const unit = this.snapshot.boardUnits[index];
        if (!unit) return;
        const before = unit.equips.length;
        unit.equips = unit.equips.filter(equip => equip.name !== equipName);
        if (unit.equips.length !== before) {
            this.markSlotAction(boardLocation);
            this.bumpVersion();
            logger.debug(`[GameStateManager] 棋盘 ${boardLocation} 移除装备: ${equipName}`);
        }
    }

    /**
     * 给棋盘上的棋子添加装备
     * @param boardLocation 棋盘位置（如 "R1_C1"）
     * @param equipName 装备名称
     * @description 当装备穿戴到棋子身上时，同步更新棋子的装备列表
     */
    public addEquipToUnit(boardLocation: BoardLocation, equipName: string): void {
        if (!this.snapshot) {
            logger.warn("[GameStateManager] 快照不存在，无法添加装备");
            return;
        }

        const index = this.getBoardLocationIndex(boardLocation);
        if (index === -1) {
            logger.warn(`[GameStateManager] 无效的棋盘位置: ${boardLocation}`);
            return;
        }

        const unit = this.snapshot.boardUnits[index];
        if (!unit) {
            logger.warn(`[GameStateManager] 棋盘位置 ${boardLocation} 没有棋子，无法添加装备`);
            return;
        }

        // 检查装备是否已满（最多 3 件）
        if (unit.equips.length >= 3) {
            logger.warn(`[GameStateManager] 棋子 ${unit.tftUnit.displayName} 装备已满，无法添加 ${equipName}`);
            return;
        }

        // 添加装备到棋子身上
        // 注意：unit.equips 的元素类型是完整的 TFTEquip（包含 englishName / equipId / formula），
        //       所以不能只 push { name }。这里从当前赛季的装备字典里查一条完整记录再 push。
        //       若字典里没这个装备名（理论上不会发生，除非 equip.ts 漏收录），
        //       就构造一个"最小合法"的 TFTEquip 占位，保证运行时不崩；
        //       但会打 warn 日志提示修数据。
        const equipDict = getCurrentEquipData() as Record<string, TFTEquip>;
        const fullEquip: TFTEquip = equipDict[equipName] ?? {
            name: equipName,
            englishName: "",
            equipId: "",
            formula: "",
        };
        if (!equipDict[equipName]) {
            logger.warn(
                `[GameStateManager] 装备字典中找不到 "${equipName}"，` +
                `已使用占位对象，请检查 equip.ts 是否收录该装备`
            );
        }
        unit.equips.push(fullEquip);
        this.markSlotAction(boardLocation);
        this.bumpVersion();

        logger.debug(
            `[GameStateManager] 棋子 ${unit.tftUnit.displayName} 装备添加: ${equipName} ` +
            `(当前装备数: ${unit.equips.length})`
        );
    }

    /**
     * 更新商店棋子列表
     * @param shopUnits 新的商店棋子数组
     * @description 刷新商店后，用新识别的商店数据更新快照
     *              只更新 shopUnits 字段，不影响其他数据
     */
    public updateShopUnits(shopUnits: (TFTUnit | null)[]): void {
        if (!this.snapshot) {
            logger.warn("[GameStateManager] 快照不存在，无法更新商店");
            return;
        }

        this.snapshot.shopUnits = shopUnits;
        this.bumpVersion();

        const shopCount = shopUnits.filter(u => u !== null).length;
        logger.debug(`[GameStateManager] 商店已更新: ${shopCount}/5 个棋子`);
    }

    /**
     * 更新商店指定槽位为空（已购买）
     * @param index 槽位索引 (0-4)
     * @description 购买棋子后，将商店对应槽位标记为空
     */
    public setShopSlotEmpty(index: number): void {
        if (!this.snapshot) {
            logger.warn("[GameStateManager] 快照不存在，无法更新商店");
            return;
        }

        if (index < 0 || index >= this.snapshot.shopUnits.length) {
            logger.warn(`[GameStateManager] 无效的商店索引: ${index}`);
            return;
        }

        const oldUnit = this.snapshot.shopUnits[index];
        this.snapshot.shopUnits[index] = null;
        this.bumpVersion();

        logger.debug(
            `[GameStateManager] 商店槽位 ${index} 已清空` +
            (oldUnit ? ` (原: ${oldUnit.displayName})` : '')
        );
    }

    /**
     * 移除指定索引的装备（模拟消耗）
     * @param index 装备栏索引 (0-9)
     * @description 当使用装备后，后续装备会自动前移
     *              此方法用于在不重新截图的情况下更新内存状态，确保连续操作的索引正确
     */
    public removeEquipment(index: number): void {
        if (!this.snapshot) return;

        if (index < 0 || index >= this.snapshot.equipments.length) {
            logger.warn(`[GameStateManager] 尝试移除无效的装备索引: ${index}`);
            return;
        }

        const removed = this.snapshot.equipments.splice(index, 1);
        this.bumpVersion();
        logger.debug(
            `[GameStateManager] 移除装备: ${removed[0]?.name} (索引 ${index})，` +
            `剩余 ${this.snapshot.equipments.length} 件 (后续装备已自动前移)`
        );
        
        // 更新后续装备的 slot 字段（虽然主要逻辑依靠数组索引，但保持数据一致性更好）
        for (let i = index; i < this.snapshot.equipments.length; i++) {
            this.snapshot.equipments[i].slot = `SLOT_${i + 1}`;
        }
    }

    /**
     * 更新装备列表
     * @param equipments 新的装备数组
     * @description 从屏幕识别装备后更新，用于 D 牌/卖牌后刷新装备栏
     */
    public updateEquipments(equipments: IdentifiedEquip[]): void {
        if (!this.snapshot) {
            logger.warn("[GameStateManager] 快照不存在，无法更新装备");
            return;
        }

        this.snapshot.equipments = equipments;
        this.bumpVersion();
        logger.debug(`[GameStateManager] 装备已更新: ${equipments.length} 件`);
    }

    /**
     * 更新备战席棋子列表
     * @param benchUnits 新的备战席棋子数组
     * @description 从屏幕重新识别备战席后更新，用于卖棋子后刷新备战席状态
     *              会完整替换原有的备战席数据
     */
    public updateBenchUnits(benchUnits: (BenchUnit | null)[]): void {
        if (!this.snapshot) {
            logger.warn("[GameStateManager] 快照不存在，无法更新备战席");
            return;
        }

        this.snapshot.benchUnits = benchUnits;
        for (let index = 0; index < benchUnits.length; index++) {
            const unit = benchUnits[index];
            const location = `SLOT_${index + 1}` as BenchLocation;
            if (unit) this.markSlotObserved(unit.location);
            else this.benchMeta.delete(location);
        }
        this.bumpVersion();

        // 统计非空槽位数量
        const occupiedCount = benchUnits.filter(u => u !== null).length;
        logger.debug(`[GameStateManager] 备战席已更新: ${occupiedCount}/9 个槽位有棋子`);
    }

    /**
     * 更新等级信息
     * @param levelInfo 等级信息对象 { level, currentXp, totalXp }
     * @description 单独更新等级和经验，无需传入完整快照
     */
    public updateLevelInfo(levelInfo: { level: number; currentXp: number; totalXp: number }): void {
        if (!this.snapshot) {
            logger.warn("[GameStateManager] 快照不存在，无法更新等级信息");
            return;
        }

        // 更新人口等级（独立追踪）
        if (levelInfo.level !== this.currentLevel) {
            logger.info(`[GameStateManager] 人口变化: ${this.currentLevel} -> ${levelInfo.level}`);
            this.currentLevel = levelInfo.level;
        }
        
        // 更新快照中的数据
        this.snapshot.level = levelInfo.level;
        this.snapshot.currentXp = levelInfo.currentXp;
        this.snapshot.totalXp = levelInfo.totalXp;
        this.bumpVersion();

        logger.debug(
            `[GameStateManager] 等级信息更新: Lv.${levelInfo.level} (${levelInfo.currentXp}/${levelInfo.totalXp})`
        );
    }

    /**
     * 扣减金币
     * @param amount 扣减数量
     * @description 购买棋子后更新金币数量
     */
    public deductGold(amount: number): void {
        if (!this.snapshot) {
            logger.warn("[GameStateManager] 快照不存在，无法扣减金币");
            return;
        }

        const oldGold = this.snapshot.gold;
        if (oldGold === null) return;
        this.snapshot.gold = Math.max(0, oldGold - amount);
        this.bumpVersion();

        logger.debug(`[GameStateManager] 金币扣减: ${oldGold} - ${amount} = ${this.snapshot.gold}`);
    }

    /**
     * 更新金币数量
     * @param gold 新的金币数量
     * @description 从屏幕识别金币后更新，比 deductGold 更准确
     *              因为某些海克斯强化会让刷新免费或打折
     */
    public creditGold(amount: number): void {
        const gold = this.getKnownGold();
        if (gold !== null) this.updateGold(gold + amount);
    }

    public updateGold(gold: number | null): void {
        if (!this.snapshot) {
            logger.warn("[GameStateManager] 快照不存在，无法更新金币");
            return;
        }

        const oldGold = this.snapshot.gold;
        this.snapshot.gold = gold;
        if (oldGold !== gold) this.bumpVersion();

        if (oldGold !== gold) {
            logger.debug(`[GameStateManager] 金币更新: ${oldGold ?? '未知'} → ${gold ?? '未知'}`);
        }
    }

    // ============================================================================
    // 游戏进程管理
    // ============================================================================

    /**
     * 获取游戏进程信息
     */
    public getProgress(): GameProgress {
        return { ...this.progress };
    }

    /**
     * 更新当前阶段
     * @param stage 阶段字符串 (如 "2-1")
     * @param stageType 阶段类型
     */
    public updateStage(stage: string, stageType: GameStageType): void {
        this.progress.currentStage = stage;
        this.progress.currentStageType = stageType;

        // 检测第一个 PVP 阶段
        if (stageType === GameStageType.PVP && !this.progress.hasFirstPvpOccurred) {
            this.progress.hasFirstPvpOccurred = true;
            logger.info("[GameStateManager] 检测到第一个 PVP 阶段");
        }
    }

    /**
     * 标记游戏开始
     */
    public startGame(): void {
        this.progress.isGameRunning = true;
        this.progress.gameStartTime = Date.now();
        logger.info("[GameStateManager] 游戏开始");
    }

    /**
     * 标记游戏结束
     */
    public endGame(): void {
        this.progress.isGameRunning = false;
        logger.info("[GameStateManager] 游戏结束");
    }

    /**
     * 检查游戏是否正在进行
     */
    public isGameRunning(): boolean {
        return this.progress.isGameRunning;
    }

    /**
     * 检查是否已经过了第一个 PVP 阶段
     */
    public hasFirstPvpOccurred(): boolean {
        return this.progress.hasFirstPvpOccurred;
    }

    // ============================================================================
    // 棋盘状态查询
    // ============================================================================

    /**
     * 获取当前棋盘上的棋子数量
     * @returns 棋盘上非空槽位的数量
     * @description 用于判断是否需要上更多棋子
     *              棋盘最大容量 = 玩家等级
     */
    public getBoardUnitCount(): number {
        const occupied = this.getBoardOccupiedSlots() ?? new Set<BoardLocation>();
        // 取并集而不是两者较大值：同一帧可能既有身份未知的占位，也有血条漏检的已知单位。
        for (const unit of this.getBoardUnits()) if (unit) occupied.add(unit.location);
        return occupied.size;
    }

    /** 备战席占位包括未识别身份的棋子；已知无血条的道具也不能当空位。 */
    public getBenchOccupiedSlots(): Set<BenchLocation> {
        return new Set([
            ...this.snapshot?.benchOccupiedSlots ?? [],
            ...this.getBenchUnits().flatMap(unit => unit ? [unit.location] : []),
        ]);
    }

    /**
     * 提交一次阵面重扫结果
     * @description 走观测融合，而不是整份覆盖：未识别槽位会保留旧身份并标 stale，
     *              避免买牌/合星后的重扫把已知棋子清空。
     */
    public replaceUnitPositions(data: Pick<GameStateSnapshot, 'benchUnits' | 'boardUnits' | 'benchOccupiedSlots' | 'boardOccupiedSlots'>): void {
        if (!this.snapshot) return;
        this.observe({...this.snapshot, ...data});
    }

    /** 获取棋盘实际占位槽位；没有占位快照时返回 null */
    public getBoardOccupiedSlots(): Set<BoardLocation> | null {
        const occupied = this.snapshot?.boardOccupiedSlots;
        return occupied ? new Set(occupied) : null;
    }

    /**
     * 获取棋盘空位数量
     * @returns 棋盘上空槽位的数量
     * @description 棋盘共 28 个槽位 (4行 x 7列)
     *              但实际可用数量受等级限制
     */
    public getEmptyBoardSlotCount(): number {
        return this.getEmptyBoardLocations().length;
    }

    /**
     * 获取可以再上场的棋子数量
     * @returns 当前等级 + 人口道具下还能上场多少棋子
     * @description 计算公式: 人口上限 - 当前棋盘占位数
     *              人口上限默认等于等级；金铲铲冠冕等道具会额外 +1
     */
    public getAvailableBoardSlots(): number {
        return Math.max(0, this.getBoardCapacity() - this.getBoardUnitCount());
    }

    /**
     * 获取当前人口上限
     * @description 等级 + 已装备的人口道具（金铲铲冠冕/自然之力）
     */
    public getBoardCapacity(): number {
        let bonus = 0;
        for (const unit of this.getBoardUnits()) {
            if (!unit) continue;
            for (const equip of unit.equips) {
                if (GameStateManager.TEAM_SIZE_ITEMS.has(equip.name)) bonus++;
            }
        }
        return this.getLevel() + bonus;
    }

    /**
     * 获取备战席上的非空棋子列表（带索引）
     * @returns 包含棋子信息和索引的数组
     * @description 用于遍历备战席上的棋子，决定哪些应该上场
     */
    public getBenchUnitsWithIndex(): Array<{ unit: BenchUnit; index: number }> {
        const result: Array<{ unit: BenchUnit; index: number }> = [];
        const benchUnits = this.getBenchUnits();
        
        for (let i = 0; i < benchUnits.length; i++) {
            const unit = benchUnits[i];
            if (unit !== null) {
                result.push({ unit, index: i });
            }
        }
        
        return result;
    }

    /**
     * 查找备战席中的锻造器
     * @returns 锻造器的 BenchUnit 数组
     * @description 锻造器是特殊单位，displayName 包含"锻造器"即可识别
     *              直接返回 BenchUnit，因为它已包含所有需要的信息：
     *              - location: 槽位位置 (如 "SLOT_1")
     *              - tftUnit: 棋子信息 (包含 displayName)
     *              - starLevel: 星级 (锻造器为 -1)
     *              - equips: 装备列表 (锻造器为空数组)
     */
    public findItemForges(): BenchUnit[] {
        return this.getBenchUnits().filter(
            (unit): unit is BenchUnit => unit !== null && unit.tftUnit.displayName.includes('锻造器')
        );
    }

    /**
     * 查找备战席上的所有"未来战士核心"（备战席内显示名为"时空核心"）
     * @returns 时空核心 BenchUnit 数组
     * @description S17 未来战士羁绊会在备战席自动生成"时空核心"道具单位：
     *              - 不可购买、不可上场战斗
     *              - 唯一可执行操作：出售（可获得 2 经验值）
     *              - 与锻造器一样属于"右键弹浮窗"的特殊单位
     *              StrategyService 在 handleItemForges 流程中会专门处理它们
     */
    public findTimebreakerCores(): BenchUnit[] {
        return this.getBenchUnits().filter(
            (unit): unit is BenchUnit => unit !== null && unit.tftUnit.displayName === '未来战士核心'
        );
    }

    /**
     * 获取棋盘上的非空棋子列表（带位置）
     * @returns 包含棋子信息的数组
     * @description 用于遍历棋盘上的棋子，分析当前站位
     */
    public getBoardUnitsWithLocation(): BoardUnit[] {
        const boardUnits = this.getBoardUnits();
        return boardUnits.filter((unit): unit is BoardUnit => unit !== null);
    }

    /**
     * 获取棋盘上的空位列表
     * @returns 空位的 BoardLocation 数组
     * @description 返回所有空槽位的位置标识（如 "R1_C1"）
     */
    public getEmptyBoardLocations(): BoardLocation[] {
        const boardUnits = this.getBoardUnits();
        const occupied = this.getBoardOccupiedSlots();
        const emptyLocations: BoardLocation[] = [];
        const boardLocationKeys = Object.keys(fightBoardSlotPoint) as BoardLocation[];

        for (let i = 0; i < boardUnits.length && i < boardLocationKeys.length; i++) {
            const location = boardLocationKeys[i];
            // 有占位信息时，必须同时满足“没占位”和“身份识别为空”，
            // 避免把识别失败但实际有棋子的格子当成空位。
            if (boardUnits[i] === null && (!occupied || !occupied.has(location))) {
                emptyLocations.push(location);
            }
        }

        return emptyLocations;
    }

    /**
     * 获取前排空位列表
     * @returns 前排（R1, R2）的空位 BoardLocation 数组
     * @description 前排适合放置近战棋子（射程 1-2）
     */
    public getFrontRowEmptyLocations(): BoardLocation[] {
        return this.getEmptyBoardLocations().filter(loc => 
            loc.startsWith('R1_') || loc.startsWith('R2_')
        );
    }

    /**
     * 获取后排空位列表
     * @returns 后排（R3, R4）的空位 BoardLocation 数组
     * @description 后排适合放置远程棋子（射程 3+）
     */
    public getBackRowEmptyLocations(): BoardLocation[] {
        return this.getEmptyBoardLocations().filter(loc => 
            loc.startsWith('R3_') || loc.startsWith('R4_')
        );
    }

    /**
     * 查找装备栏中指定名称的第一个装备索引
     * @param itemName 装备名称
     * @returns 屏幕装备槽位索引 (0..9)，如果未找到返回 -1
     */
    public findEquipmentSlotIndex(itemName: string): number {
        const slot = this.getEquipments().find(equip => equip.name === itemName)?.slot;
        const index = Number(slot?.match(/^SLOT_(10|[1-9])$/)?.[1]) - 1;
        return Number.isInteger(index) ? index : -1;
    }


    /**
     * 查找装备栏中指定名称的所有装备索引
     * @param itemName 装备名称
     * @returns 装备索引数组 (0..n-1)
     */
    public findAllEquipmentIndices(itemName: string): number[] {
        const equipments = this.getEquipments();
        const indices: number[] = [];

        for (let i = 0; i < equipments.length; i++) {
            if (equipments[i].name === itemName) {
                indices.push(i);
            }
        }

        return indices;
    }


    // ============================================================================
    // 重置
    // ============================================================================

    /**
     * 重置所有状态
     * @description 在游戏结束或停止时调用，清理所有状态，准备下一局
     */
    public reset(): void {
        // 清除快照和状态模型
        this.snapshot = null;
        this.boardMeta.clear();
        this.benchMeta.clear();
        this.identityCandidates.clear();
        this.stateVersion = 0;
        this.lastObservedAt = null;
        this.lastConflictCount = 0;

        // 重置等级
        this.currentLevel = 1;

        // 重置玩家状态
        this.selfHp = null;
        this.selfRank = null;

        // 重置游戏进程
        this.progress = {
            currentStage: "",
            currentStageType: GameStageType.UNKNOWN,
            hasFirstPvpOccurred: false,
            isGameRunning: false,
            gameStartTime: 0,
        };

        logger.info("[GameStateManager] 游戏状态已重置，准备下一局");
    }

    // ============================================================
    // 🔧 棋子移动状态同步方法
    // ============================================================

    /**
     * 根据 BoardLocation 获取数组索引
     * @param location 棋盘位置（如 "R1_C1"）
     * @returns 对应的数组索引，如果无效返回 -1
     */
    public getBoardLocationIndex(location: BoardLocation): number {
        const boardLocationKeys = Object.keys(fightBoardSlotPoint) as BoardLocation[];
        return boardLocationKeys.indexOf(location);
    }

    /**
     * 根据 BenchLocation 获取数组索引
     * @param location 备战席位置（如 "SLOT_1"）
     * @returns 对应的数组索引（0-8），如果无效返回 -1
     */
    public getBenchLocationIndex(location: BenchLocation): number {
        // SLOT_1 -> 0, SLOT_2 -> 1, ..., SLOT_9 -> 8
        const match = location.match(/SLOT_(\d+)/);
        if (!match) return -1;
        const slotNum = parseInt(match[1], 10);
        return slotNum >= 1 && slotNum <= 9 ? slotNum - 1 : -1;
    }

    /**
     * 将备战席棋子移动到棋盘（更新内部状态）
     * @param benchLocation 备战席位置
     * @param boardLocation 棋盘目标位置
     * @description 同步更新 GameStateManager 的内部状态，
     *              确保备战席和棋盘的状态与实际游戏一致
     */
    public moveBenchToBoard(benchLocation: BenchLocation, boardLocation: BoardLocation): void {
        const benchIndex = this.getBenchLocationIndex(benchLocation);
        const boardIndex = this.getBoardLocationIndex(boardLocation);

        if (benchIndex === -1 || boardIndex === -1) {
            logger.warn(`[GameStateManager] 无效的移动: ${benchLocation} -> ${boardLocation}`);
            return;
        }

        if (!this.snapshot) {
            logger.warn("[GameStateManager] 快照不存在，无法移动棋子");
            return;
        }

        const benchUnit = this.snapshot.benchUnits[benchIndex];
        if (!benchUnit) {
            logger.warn(`[GameStateManager] 备战席 ${benchLocation} 为空，无法移动`);
            return;
        }

        // 构造 BoardUnit（从 BenchUnit 转换）
        const boardUnit: BoardUnit = {
            location: boardLocation,
            tftUnit: benchUnit.tftUnit,
            starLevel: benchUnit.starLevel,
            equips: benchUnit.equips,
        };

        // 更新棋盘槽位
        this.snapshot.boardUnits[boardIndex] = boardUnit;
        this.setBoardOccupied(boardLocation, true);
        this.markSlotAction(boardLocation);
        // 清空备战席槽位
        this.snapshot.benchUnits[benchIndex] = null;
        this.setBenchOccupied(benchLocation, false);
        this.clearSlotMeta(benchLocation);
        this.bumpVersion();

        logger.debug(
            `[GameStateManager] 棋子移动: ${benchLocation} -> ${boardLocation} ` +
            `(${benchUnit.tftUnit.displayName} ${benchUnit.starLevel}★)`
        );
    }

    /**
     * 将棋盘棋子移回备战席（更新内部状态）
     * @param boardLocation 棋盘位置
     * @param benchIndex 备战席目标槽位索引（0-8）
     */
    public moveBoardToBench(boardLocation: BoardLocation, benchIndex: number): void {
        const boardIndex = this.getBoardLocationIndex(boardLocation);

        if (boardIndex === -1 || benchIndex < 0 || benchIndex > 8) {
            logger.warn(`[GameStateManager] 无效的移动: ${boardLocation} -> SLOT_${benchIndex + 1}`);
            return;
        }

        if (!this.snapshot) {
            logger.warn("[GameStateManager] 快照不存在，无法移动棋子");
            return;
        }

        const boardUnit = this.snapshot.boardUnits[boardIndex];
        if (!boardUnit) {
            logger.warn(`[GameStateManager] 棋盘 ${boardLocation} 为空，无法移动`);
            return;
        }

        // 构造 BenchUnit（从 BoardUnit 转换）
        const benchUnit: BenchUnit = {
            location: `SLOT_${benchIndex + 1}` as BenchLocation,
            tftUnit: boardUnit.tftUnit,
            starLevel: boardUnit.starLevel,
            equips: boardUnit.equips,
        };

        // 更新备战席槽位
        this.snapshot.benchUnits[benchIndex] = benchUnit;
        this.setBenchOccupied(benchUnit.location, true);
        this.markSlotAction(benchUnit.location);
        // 清空棋盘槽位
        this.snapshot.boardUnits[boardIndex] = null;
        this.setBoardOccupied(boardLocation, false);
        this.clearSlotMeta(boardLocation);
        this.bumpVersion();

        logger.debug(
            `[GameStateManager] 棋子移回: ${boardLocation} -> SLOT_${benchIndex + 1} ` +
            `(${boardUnit.tftUnit.displayName} ${boardUnit.starLevel}★)`
        );
    }

    /**
     * 棋盘内移动棋子（调整站位）
     * @param fromLocation 原位置
     * @param toLocation 目标位置
     * @description 同步更新 GameStateManager 的内部状态
     */
    public moveBoardToBoard(fromLocation: BoardLocation, toLocation: BoardLocation): void {
        const fromIndex = this.getBoardLocationIndex(fromLocation);
        const toIndex = this.getBoardLocationIndex(toLocation);

        if (fromIndex === -1 || toIndex === -1) {
            logger.warn(`[GameStateManager] 无效的棋盘移动: ${fromLocation} -> ${toLocation}`);
            return;
        }

        if (!this.snapshot) {
            logger.warn("[GameStateManager] 快照不存在，无法移动棋子");
            return;
        }

        const unit = this.snapshot.boardUnits[fromIndex];
        if (!unit) {
            logger.warn(`[GameStateManager] 棋盘 ${fromLocation} 为空，无法移动`);
            return;
        }

        // 更新棋子的 location 属性
        unit.location = toLocation;

        // 移动到目标位置
        this.snapshot.boardUnits[toIndex] = unit;
        this.setBoardOccupied(toLocation, true);
        this.markSlotAction(toLocation);
        // 清空原位置
        this.snapshot.boardUnits[fromIndex] = null;
        this.setBoardOccupied(fromLocation, false);
        this.clearSlotMeta(fromLocation);
        this.bumpVersion();

        logger.debug(
            `[GameStateManager] 棋盘内移动: ${fromLocation} -> ${toLocation} ` +
            `(${unit.tftUnit.displayName} ${unit.starLevel}★)`
        );
    }

    /**
     * 清空棋盘指定位置（根据 BoardLocation）
     * @param boardLocation 棋盘位置（如 "R1_C1"）
     * @description 当棋子被卖出时，清空对应棋盘位置
     */
    public clearBoardLocation(boardLocation: BoardLocation): void {
        const index = this.getBoardLocationIndex(boardLocation);
        if (index === -1) {
            logger.warn(`[GameStateManager] 无效的棋盘位置: ${boardLocation}`);
            return;
        }
        this.setBoardSlotEmpty(index);
    }
}

// ============================================================================
// 导出单例实例
// ============================================================================

/** GameStateManager 单例实例 */
export const gameStateManager = GameStateManager.getInstance();
