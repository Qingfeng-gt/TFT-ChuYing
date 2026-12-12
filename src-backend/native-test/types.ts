/** 原生识别测试页面的共享类型 */

export interface NativeTestPrediction {
    id: number;
    key: string;
    name: string;
    score: number;
}

export interface NativeTestDetection {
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
    board?: Record<string, { status: string; confidence?: number }>;
    bench?: Record<string, { status: string; confidence?: number }>;
    timings?: Record<string, unknown>;
}

export interface NativeTestResult {
    image: string;
    width: number;
    height: number;
    board: Record<string, { status: string; confidence?: number }>;
    bench: Record<string, { status: string; confidence?: number }>;
    detections: NativeTestDetection[];
    equipment: NativeTestEquipment[];
    fullState: NativeTestFullState | null;
    fullStateError: string | null;
    timings: {
        occupancy?: Record<string, number>;
        fullState?: Record<string, unknown>;
    };
    /** 叠框图的 data URL */
    annotated: string;
    /** 叠框图落盘路径 */
    annotatedPath: string;
}

export interface NativeTestApi {
    pickImage(): Promise<{ path?: string; error?: string }>;
    capture(): Promise<{ path?: string; error?: string }>;
    run(imagePath: string): Promise<NativeTestResult>;
}
