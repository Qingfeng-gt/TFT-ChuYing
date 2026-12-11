/**
 * 数据采集模式类型
 *
 * 采集模式不参与决策或鼠标操作：只读取 TFT 客户区画面、调用棋子占位模型，
 * 并把画面、槽位裁图和弱标签写入本地数据集，供后续 YOLO / 分类模型训练使用。
 */

/** 采集参数（由首页数据采集面板保存到 electron-store） */
export interface CollectionOptions {
    /** 两次采集尝试之间的间隔（秒） */
    intervalSeconds: number;
    /**
     * 同一阵面状态再次保存的最小间隔（秒）。
     * 阵面、YOLO 落格和回合都没变化时，不会每帧都写盘。
     */
    sameStateCooldownSeconds: number;
    /** YOLO 检测阈值，默认 0.25 */
    detectionThreshold: number;
    /** 是否保存整帧截图 */
    saveFrames: boolean;
    /** 是否保存棋盘 / 备战席槽位裁图 */
    saveCrops: boolean;
    /** 是否保存装备栏图标裁图 */
    saveInventory: boolean;
    /** 跟随挂机：开始挂机时自动开始采集，停止挂机时自动停止 */
    autoFollowHex: boolean;
}

export const DEFAULT_COLLECTION_OPTIONS: CollectionOptions = {
    intervalSeconds: 4,
    sameStateCooldownSeconds: 20,
    detectionThreshold: 0.25,
    saveFrames: true,
    saveCrops: true,
    saveInventory: true,
    autoFollowHex: false,
};

/** 把来自 UI / electron-store 的参数收敛到安全范围 */
export function normalizeCollectionOptions(value: Partial<CollectionOptions>): CollectionOptions {
    const integer = (n: unknown, min: number, max: number, fallback: number) =>
        typeof n === 'number' && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
    const number = (n: unknown, min: number, max: number, fallback: number) =>
        typeof n === 'number' && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
    return {
        intervalSeconds: integer(value.intervalSeconds, 1, 60, DEFAULT_COLLECTION_OPTIONS.intervalSeconds),
        sameStateCooldownSeconds: integer(value.sameStateCooldownSeconds, 0, 600, DEFAULT_COLLECTION_OPTIONS.sameStateCooldownSeconds),
        detectionThreshold: number(value.detectionThreshold, 0.05, 0.95, DEFAULT_COLLECTION_OPTIONS.detectionThreshold),
        saveFrames: value.saveFrames !== false,
        saveCrops: value.saveCrops !== false,
        saveInventory: value.saveInventory !== false,
        autoFollowHex: value.autoFollowHex === true,
    };
}

/** 棋子检测程序的路径解析结果 */
export interface BoardDetectorPaths {
    exe: string;
    model: string;
    geometry: string;
    available: boolean;
    error?: string;
}

/** board-pilot 的单帧输出（只保留采集需要的字段） */
export interface BoardDetectorResult {
    board: Record<string, { status: string; confidence?: number }>;
    bench: Record<string, { status: string; confidence?: number }>;
    detections: Array<{
        score: number;
        xyxy: [number, number, number, number];
        slot: string | null;
        unmappedReason?: string;
    }>;
    timings?: Record<string, number>;
}

/** 采集会话状态（推送给首页面板） */
export interface CollectionStatus {
    phase: 'idle' | 'starting' | 'running' | 'waiting' | 'error';
    message: string;
    /** 当前采集会话目录 */
    sessionDir: string | null;
    /** 当前对局目录 */
    matchDir: string | null;
    startedAt: number | null;
    lastCaptureAt: number | null;
    /** 已保存帧数 */
    frames: number;
    /** 采集尝试次数（包含因状态未变化而跳过的帧） */
    captures: number;
    /** 最近一帧看到的占位棋子数 */
    units: number;
    /** 最近一帧身份未知的占位棋子数 */
    unknownUnits: number;
    /** 累计写入的困难样本数 */
    hardCases: number;
    /** 累计识别的装备图标数 */
    items: number;
    lastRound: string | null;
    lastPhase: string | null;
    /** 检测模型是否可用 */
    detectorAvailable: boolean;
    detectorError?: string;
    lastError?: string;
}

/** 首页数据采集面板使用的 preload API */
export interface DataCollectionApi {
    get(): Promise<{
        options: CollectionOptions;
        status: CollectionStatus;
        outputRoot: string;
        detector: BoardDetectorPaths;
    }>;
    start(options: CollectionOptions): Promise<CollectionStatus>;
    stop(): Promise<CollectionStatus>;
    openDir(): Promise<{ data?: string; error?: string }>;
    onState(callback: (status: CollectionStatus) => void): () => void;
}
