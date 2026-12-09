export type Provider = 'auto' | 'cpu' | 'directml' | 'cuda';
export type CaptureBackend = 'auto' | 'dxgi' | 'gdi';
export type InputSource = 'replay' | 'file' | 'window';
export type SessionMode = 'simulation' | 'buy-test';
export type AiPath = 'nativeExe' | 'models' | 'image' | 'replay' | 'pythonExe' | 'brainScript';
export type AiSelections = Partial<Record<AiPath, string>>;

export interface AiOptions {
    source: InputSource;
    provider: Provider;
    capture: CaptureBackend;
    brain: 'builtin' | 'external';
    season: 'S19' | 'S18';
    fps: number;
    minConfidence: number;
    device: number;
    allowCpuFallback: boolean;
}

export type NumberField = { status: 'known'; value: number; confidence: number } | { status: 'unknown'; value: null };
export type Slot = { status: 'unknown' } | { status: 'empty' | 'occupied'; confidence: number } |
    { status: 'identified'; confidence: number; unitId: string; cost?: number | null };

export interface Observation {
    schemaVersion: 1;
    sessionId: string;
    observationId: number;
    capturedAtMs: number | null;
    source: { engine: string; season: string | null; provider: Exclude<Provider, 'auto'> | 'unknown'; capture: 'file' | 'dxgi' | 'gdi' | 'unknown' };
    geometry: { width: number; height: number } | null;
    round: string | null;
    phase: 'planning' | 'combat' | 'ended' | 'unknown';
    shopStatus: 'open' | 'closed' | 'unknown';
    modalStatus: 'none' | 'augment' | 'carousel' | 'other' | 'unknown';
    gold: NumberField;
    level: NumberField;
    xp: { status: 'known'; current: number; total: number; confidence: number } | { status: 'unknown' };
    playerHp: NumberField;
    board: Record<string, Slot>;
    bench: Record<string, Slot>;
    shop: Record<string, Slot>;
}

export interface SimulationResult {
    status: 'simulated' | 'rejected';
    code: string;
}

export interface DecisionResult {
    status: SimulationResult['status'] | 'confirmed' | 'unconfirmed';
    code: string;
}

export interface DecisionRecord {
    observationId: number;
    action: string;
    reason?: string;
    result: DecisionResult;
}

export interface AiSessionState {
    phase: 'idle' | 'starting' | 'running' | 'completed' | 'error' | 'stopped';
    mode?: SessionMode;
    message: string;
    observation?: Observation;
    decisions: DecisionRecord[];
    preview?: string;
    timings?: { captureMs?: number; preprocessMs?: number; inferenceMs?: number; postprocessMs?: number; endToEndMs: number };
    provider?: Observation['source']['provider'];
}

export interface AiApi {
    get(): Promise<{ options: AiOptions; paths: AiSelections; state: AiSessionState; hotkey: boolean;
        cloud: import('./cloud-types').CloudProfile; takeover: import('./takeover-types').AiTakeoverState }>;
    pick(key: AiPath): Promise<AiSelections>;
    saveOptions(options: AiOptions): Promise<void>;
    start(options: AiOptions): Promise<AiSessionState>;
    testBuy(options: AiOptions): Promise<void>;
    stop(): Promise<void>;
    onState(callback: (state: AiSessionState) => void): () => void;
    onTakeoverState(callback: (state: import('./takeover-types').AiTakeoverState) => void): () => void;
    saveCloud(draft: import('./cloud-types').CloudDraft): Promise<import('./cloud-types').CloudProfile>;
    clearCloudKey(): Promise<import('./cloud-types').CloudProfile>;
    testCloud(): Promise<void>;
}

export const DEFAULT_AI_OPTIONS: AiOptions = {
    source: 'replay', provider: 'auto', capture: 'auto', brain: 'builtin', season: 'S19', fps: 2,
    minConfidence: 0.88, device: 0, allowCpuFallback: false,
};
