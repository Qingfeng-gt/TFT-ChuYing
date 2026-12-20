/** 原生识别测试页面的共享类型 */

export interface NativeTestPrediction {
    matchingTraits?: string[];
    id: number;
    key: string;
    name: string;
    score: number;
}

export const forgeNames = {
    UNKNOWN: '锻造器', BASIC: '基础装备锻造器', COMPLETED: '成装锻造器',
    ARTIFACT: '神器装备锻造器', SUPPORT: '辅助装锻造器',
} as const;

export type ForgeType = keyof typeof forgeNames;

interface ForgeCandidate {
    type: ForgeType;
    name: string;
    similarity: number;
    status: 'candidate';
}

export type NativeTestMode = 'default' | 'video';

export interface NativeTestDetection {
    originalSlot?: string;
    temporalViews?: Array<{offset: number; predictions: NativeTestPrediction[]}>;
    videoAgreement?: boolean;
    videoConflict?: string;
    videoViews?: Array<{box: number[]; predictions: NativeTestPrediction[]}>;
    forge?: ForgeCandidate;
    source?: string;
    uncertain?: boolean;
    consensus?: {hero?: NativeTestPrediction; star?: number};
    score: number;
    xyxy: [number, number, number, number];
    slot: string | null;
    unmappedReason?: string;
    heroes: NativeTestPrediction[];
}

export interface NativeTestEquipment {
    slot: string;
    box: [number, number, number, number];
    predictions: NativeTestPrediction[];
}

export interface NativeField<T> {
    status: 'known' | 'unknown' | 'candidate' | 'notApplicable' | string;
    value: T | null;
    confidence?: number;
    source?: string;
    reason?: string;
}

export interface NativeAttachedItem extends NativeField<string> {
    position: number;
    name?: string;
}

export interface NativeBoardSlot {
    forge?: ForgeCandidate;
    status: string;
    confidence?: number;
    star?: NativeField<number> & {score?: number};
    equipment?: NativeField<NativeAttachedItem[]> & {visibleCandidates?: NativeAttachedItem[]};
}

export interface NativeTestFullState {
    round?: NativeField<string>;
    phase?: NativeField<string>;
    gold?: NativeField<number>;
    level?: NativeField<number>;
    xp?: NativeField<{current: number; target: number}>;
    nextLevel?: NativeField<{
        xpRemaining: number;
        purchaseCostGold?: NativeField<number>;
        additionalGold?: NativeField<number>;
    }>;
    player?: {
        hp?: NativeField<number>;
        rank?: NativeField<number>;
        leaderboard?: Array<{
            row: number;
            hp?: NativeField<number>;
            self?: NativeField<boolean>;
        }>;
    };
    traits?: {
        observedActive?: Array<{id: string; name: string; count: number}>;
        rows?: Array<{row: number; name?: NativeField<string>; count?: NativeField<number>; active?: NativeField<boolean>}>;
    };
    inventory?: {
        slots?: Array<{
            slot: number;
            status: string;
            name?: string | null;
            value?: string | null;
            quantity?: NativeField<number>;
        }>;
        identifiedIcons?: number;
        emptySlotCandidates?: number;
    };
    shop?: Array<{
        slot: number;
        unit?: NativeField<{id: string; name: string}>;
        costGold?: NativeField<number>;
        star?: NativeField<number>;
    }>;
    shopReroll?: {
        count?: NativeField<number>;
        costGold?: NativeField<number>;
        hasFree?: NativeField<boolean>;
    };
    board?: Record<string, NativeBoardSlot>;
    bench?: Record<string, NativeBoardSlot>;
    timings?: Record<string, unknown>;
}

export interface ReviewLabel {
    forgeType?: ForgeType | null;
    occupied: boolean;
    heroId: string | null;
    heroName?: string | null;
    star: number | null;
    items: string[] | null;
    itemNames?: string[] | null;
}

export type ReviewRequest = {frame: string; slot: string} & (
    {action: 'preview' | 'remove'} | {action: 'save'; label: ReviewLabel}
);

export type ReviewReply = {
    preview: string; heroes: Record<string, string>; items: Record<string, string>; hasBadge: boolean;
} | {
    labels: Record<string, ReviewLabel>; count: number; path: string;
};

export interface NativeTestResult {
    videoRecovery?: {
        phase: string | null;
        anchors: number;
        added: number;
        confirmed: number;
        seconds?: number;
        temporalAdded?: number;
        temporalConfirmed?: number;
        skipped?: 'phase' | 'size' | 'error' | 'noGrid';
    };
    recoveryError?: string | null;
    frame: string;
    labels: Record<string, ReviewLabel>;
    image: string;
    width: number;
    height: number;
    board: Record<string, NativeBoardSlot>;
    bench: Record<string, NativeBoardSlot>;
    detections: NativeTestDetection[];
    equipment: NativeTestEquipment[];
    fullState: NativeTestFullState | null;
    fullStateError: string | null;
    timings: {
        occupancy?: Record<string, number>;
        fullState?: Record<string, unknown>;
        /** Python 侧解码 / 分类 / 叠框耗时 */
        python?: Record<string, number>;
    };
    /** 叠框图的 data URL */
    annotated: string;
    /** 叠框图落盘路径 */
    annotatedPath: string;
}

export type TrainingAction = 'status' | 'open' | 'start' | 'apply' | 'rollback';

export interface TrainingReport {
    classes: number;
    train: number;
    test: number;
    currentTest: number;
    candidateTest: number;
    manualHeroes: number;
    manualStars: number;
    indexHash: string;
}

export interface TrainingState {
    folder: string;
    frames: number;
    labels: number;
    heroes: number;
    stars: number;
    missingBadge: number;
    running: boolean;
    stage: string;
    error: string;
    active: string;
    latest?: string;
    previous?: string;
    report?: TrainingReport;
    changed: boolean;
}

export interface NativeTestApi {
    training(action: TrainingAction): Promise<TrainingState>;
    review(request: ReviewRequest): Promise<ReviewReply>;
    pickImage(mode?: NativeTestMode): Promise<{ path?: string; error?: string }>;
    capture(mode?: NativeTestMode): Promise<{ path?: string; error?: string }>;
    run(imagePath: string, mode?: NativeTestMode, seconds?: number): Promise<NativeTestResult>;
}
