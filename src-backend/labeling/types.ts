/** 数据标注页面的共享类型 */

export interface ChampionOption {
    id: string;
    name: string;
    cost: number;
    traits: string[];
    /** 腾讯 CDN 头像使用的 chessId；缺失时页面显示文字占位 */
    chessId: string | null;
}

export type LabelFilter = 'all' | 'unknown' | 'stale' | 'fresh' | 'manual' | 'ignored';

export interface AutoLabel {
    championId: string | null;
    championName: string | null;
    star: number;
    fresh: boolean;
    stale: boolean;
    yoloScore: number | null;
    healthBar: boolean;
}

export interface ManualLabel {
    championId: string | null;
    championName: string | null;
    star: number;
    status: 'confirmed' | 'ignored';
    updatedAt: number;
}

export interface CropRow {
    key: string;
    session: string;
    match: string;
    frameId: string;
    zone: 'board' | 'bench';
    slot: string;
    round: string | null;
    formationTrusted: boolean;
    auto: AutoLabel;
    manual: ManualLabel | null;
    imageUrl: string;
}

export interface SessionOption {
    session: string;
    matches: string[];
}

export interface LabelQuery {
    session?: string;
    match?: string;
    filter: LabelFilter;
    page: number;
    pageSize: number;
}

export interface LabelPage {
    rows: CropRow[];
    total: number;
    page: number;
    pageSize: number;
    counts: Record<LabelFilter, number>;
    sessions: SessionOption[];
    catalog: ChampionOption[];
    manualTotal: number;
}

export interface SaveLabelInput {
    key: string;
    championId: string | null;
    championName: string | null;
    star: number;
    status: 'confirmed' | 'ignored';
}

export interface ExportLabelsResult {
    path: string;
    total: number;
    byClass: Record<string, number>;
    skipped: number;
}

export interface LabelingApi {
    get(): Promise<LabelPage>;
    query(query: LabelQuery): Promise<LabelPage>;
    save(input: SaveLabelInput): Promise<ManualLabel>;
    refresh(): Promise<LabelPage>;
    export(includeAuto: boolean): Promise<ExportLabelsResult>;
}
