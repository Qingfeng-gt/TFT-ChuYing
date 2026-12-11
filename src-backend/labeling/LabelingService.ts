/**
 * 数据标注服务（主进程）
 *
 * 扫描 collected/ 里数据采集生成的槽位裁图和 manifest，
 * 把自动弱标签、人工标注合并成可查询的列表；标注写入 collected/manual-labels.jsonl，
 * 导出为 dataset-export/labeled/index.jsonl，供身份分类训练使用。
 */

import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { app } from 'electron';
import sharp from 'sharp';
import { CURRENT_SEASON, getChessDataBySeasonId } from '../TFTInfo/SeasonRegistry';
import { UNPURCHASABLE_CHESS } from '../TFTInfo/chess';
import { resolveCollectionOutputRoot } from '../collector/paths';
import { TEST_TFT_S19_CHESS } from '../../public/TFTInfo/S19/chess';
import type {
    AutoLabel, ChampionOption, CropRow, ExportLabelsResult, LabelFilter, LabelPage, LabelQuery,
    ManualLabel, SaveLabelInput, SessionOption,
} from './types';

interface LabelRow {
    key: string;
    session: string;
    match: string;
    frameId: string;
    zone: 'board' | 'bench';
    slot: string;
    round: string | null;
    formationTrusted: boolean;
    auto: AutoLabel;
    path: string;
}

const MANUAL_FILE = 'manual-labels.jsonl';

function catalogForCurrentSeason(): ChampionOption[] {
    const chessIdByName = new Map<string, string>();
    for (const item of TEST_TFT_S19_CHESS) {
        if (item.displayName && item.chessId) chessIdByName.set(item.displayName, String(item.chessId));
    }
    const units = getChessDataBySeasonId(CURRENT_SEASON);
    const options = Object.values(units ?? {})
        .filter(unit => unit.price > 0 && !UNPURCHASABLE_CHESS.has(unit.displayName))
        .map(unit => ({
            id: unit.englishId,
            name: unit.displayName,
            cost: unit.price,
            traits: unit.traits,
            chessId: chessIdByName.get(unit.displayName) ?? null,
        }));
    return options.sort((left, right) => left.cost - right.cost || left.name.localeCompare(right.name, 'zh-CN'));
}

function parseCropName(file: string): {frameId: string; zone: 'board' | 'bench'; slot: string; championId: string; star: number} | null {
    const match = /^(\d+)__(board|bench)__(.+?)__(.+?)__s(-?\d+)\.(?:png|jpe?g)$/i.exec(file);
    if (!match) return null;
    return {
        frameId: match[1],
        zone: match[2] as 'board' | 'bench',
        slot: match[3],
        championId: match[4],
        star: Number(match[5]),
    };
}

function normalizeId(value: unknown): string | null {
    return typeof value === 'string' && value !== 'unknown' && value !== '' ? value : null;
}

export class LabelingService {
    private rows: LabelRow[] | null = null;
    private manual = new Map<string, ManualLabel>();
    private catalog = catalogForCurrentSeason();
    private thumbCache = new Map<string, string>();
    private root = '';

    public async refresh(): Promise<LabelPage> {
        this.rows = null;
        this.thumbCache.clear();
        return this.query({filter: 'all', page: 1, pageSize: 40});
    }

    public async query(query: LabelQuery): Promise<LabelPage> {
        await this.ensureLoaded();
        const pageSize = Math.max(10, Math.min(120, Math.round(query.pageSize || 40)));
        const base = (this.rows ?? []).filter(row =>
            (!query.session || row.session === query.session) &&
            (!query.match || row.match === query.match));
        const counts = this.count(base);
        const filtered = base.filter(row => this.matchesFilter(row, query.filter));
        const total = filtered.length;
        const pages = Math.max(1, Math.ceil(total / pageSize));
        const page = Math.max(1, Math.min(pages, Math.round(query.page || 1)));
        const slice = filtered.slice((page - 1) * pageSize, page * pageSize);
        const rows: CropRow[] = [];
        for (const row of slice) {
            rows.push({
                key: row.key, session: row.session, match: row.match, frameId: row.frameId,
                zone: row.zone, slot: row.slot, round: row.round, formationTrusted: row.formationTrusted,
                auto: row.auto, manual: this.manual.get(row.key) ?? null,
                imageUrl: await this.thumbnail(row),
            });
        }
        return {
            rows, total, page, pageSize, counts,
            sessions: this.sessions(),
            catalog: this.catalog,
            manualTotal: [...this.manual.values()].filter(label => label.status === 'confirmed').length,
        };
    }

    public async save(input: SaveLabelInput): Promise<ManualLabel> {
        await this.ensureLoaded();
        const row = (this.rows ?? []).find(item => item.key === input.key);
        if (!row) throw new Error('裁图不存在或索引已过期');
        if (input.status === 'confirmed') {
            if (!input.championId) throw new Error('确认标注必须选择英雄');
            if (!this.catalog.some(option => option.id === input.championId)) throw new Error('未知英雄 ID');
        }
        const label: ManualLabel = {
            championId: input.status === 'ignored' ? null : input.championId,
            championName: input.status === 'ignored' ? null : input.championName,
            star: Number.isFinite(input.star) ? Math.max(0, Math.min(3, Math.round(input.star))) : 0,
            status: input.status,
            updatedAt: Date.now(),
        };
        this.manual.set(input.key, label);
        const file = join(this.root, MANUAL_FILE);
        await mkdir(this.root, {recursive: true});
        await appendFile(file, `${JSON.stringify({...label, key: input.key})}\n`, 'utf8');
        return label;
    }

    public async exportLabels(includeAuto: boolean): Promise<ExportLabelsResult> {
        await this.ensureLoaded();
        const outputRoot = app.isPackaged
            ? join(app.getPath('userData'), 'dataset-export', 'labeled')
            : join(app.getAppPath(), 'dataset-export', 'labeled');
        await mkdir(outputRoot, {recursive: true});
        const target = join(outputRoot, 'index.jsonl');
        const byClass: Record<string, number> = {};
        let total = 0;
        let skipped = 0;
        const lines: string[] = [];
        for (const row of this.rows ?? []) {
            const manual = this.manual.get(row.key);
            if (manual?.status === 'ignored') {
                skipped++;
                continue;
            }
            const useManual = manual?.status === 'confirmed';
            if (!useManual && (!includeAuto || !row.auto.fresh || !row.auto.championId)) {
                skipped++;
                continue;
            }
            const championId = useManual ? manual!.championId : row.auto.championId;
            if (!championId) {
                skipped++;
                continue;
            }
            const championName = useManual ? manual!.championName : row.auto.championName;
            const star = useManual ? manual!.star : row.auto.star;
            lines.push(JSON.stringify({
                kind: 'unit', path: row.path, session: row.session, match: row.match,
                frameId: row.frameId, zone: row.zone, slot: row.slot,
                championId, championName, star, fresh: useManual ? true : row.auto.fresh,
                healthBar: row.auto.healthBar, yoloScore: row.auto.yoloScore,
                source: useManual ? 'manual' : 'auto',
            }));
            byClass[championId] = (byClass[championId] ?? 0) + 1;
            total++;
        }
        await writeFile(target, lines.join('\n') + (lines.length ? '\n' : ''), 'utf8');
        await writeFile(join(outputRoot, 'summary.json'), JSON.stringify({
            createdAt: new Date().toISOString(),
            includeAuto,
            total,
            skipped,
            byClass,
        }, null, 2), 'utf8');
        return {path: target, total, byClass, skipped};
    }

    private async ensureLoaded(): Promise<void> {
        if (this.rows) return;
        this.root = resolveCollectionOutputRoot();
        this.catalog = catalogForCurrentSeason();
        this.manual = await this.loadManual();
        const nameById = new Map(this.catalog.map(option => [option.id, option.name]));
        const rows: LabelRow[] = [];
        if (!existsSync(this.root)) {
            this.rows = rows;
            return;
        }
        const sessions = (await readdir(this.root, {withFileTypes: true}))
            .filter(entry => entry.isDirectory() && entry.name.startsWith('session-'))
            .map(entry => entry.name)
            .sort();
        for (const session of sessions) {
            const sessionDir = join(this.root, session);
            const matches = (await readdir(sessionDir, {withFileTypes: true}))
                .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
                .map(entry => entry.name)
                .sort();
            for (const match of matches) {
                const matchDir = join(sessionDir, match);
                const manifest = join(matchDir, 'manifest.jsonl');
                if (!existsSync(manifest)) continue;
                const records = await this.readManifest(manifest);
                for (const zone of ['board', 'bench'] as const) {
                    const folder = join(matchDir, 'crops', 'units', zone);
                    if (!existsSync(folder)) continue;
                    for (const file of await readdir(folder)) {
                        const parsed = parseCropName(file);
                        if (!parsed || parsed.zone !== zone) continue;
                        const record = records.get(parsed.frameId);
                        const slotInfo = record?.slots?.find((slot: any) => slot.zone === zone && slot.slot === parsed.slot);
                        const identity = slotInfo?.identity;
                        const autoId = normalizeId(identity?.championId) ?? normalizeId(parsed.championId);
                        const autoName = identity?.name ?? (autoId ? nameById.get(autoId) ?? null : null);
                        const auto: AutoLabel = {
                            championId: autoId,
                            championName: autoName,
                            star: Math.max(0, Number(identity?.star ?? parsed.star) || 0),
                            fresh: identity?.fresh === true,
                            stale: identity ? identity.stale !== false : true,
                            yoloScore: typeof slotInfo?.yolo?.score === 'number' ? slotInfo.yolo.score : null,
                            healthBar: slotInfo?.healthBar === true,
                        };
                        const relativePath = relative(this.root, join(folder, file)).split(sep).join('/');
                        rows.push({
                            key: relativePath, session, match, frameId: parsed.frameId,
                            zone, slot: parsed.slot, round: record?.round ?? null,
                            formationTrusted: record?.formationTrusted === true,
                            auto, path: join(folder, file),
                        });
                    }
                }
            }
        }
        rows.sort((left, right) =>
            left.session.localeCompare(right.session) || left.match.localeCompare(right.match) ||
            left.frameId.localeCompare(right.frameId) || left.zone.localeCompare(right.zone) ||
            left.slot.localeCompare(right.slot));
        this.rows = rows;
    }

    private async readManifest(file: string): Promise<Map<string, any>> {
        const records = new Map<string, any>();
        const text = await readFile(file, 'utf8');
        for (const line of text.split(/\r?\n/)) {
            if (!line.trim()) continue;
            try {
                const record = JSON.parse(line);
                if (record?.frameId) records.set(String(record.frameId), record);
            } catch {
                // 单行损坏不影响整个索引
            }
        }
        return records;
    }

    private async loadManual(): Promise<Map<string, ManualLabel>> {
        const map = new Map<string, ManualLabel>();
        const file = join(this.root, MANUAL_FILE);
        if (!existsSync(file)) return map;
        const text = await readFile(file, 'utf8');
        for (const line of text.split(/\r?\n/)) {
            if (!line.trim()) continue;
            try {
                const label = JSON.parse(line);
                if (label?.key && (label.status === 'confirmed' || label.status === 'ignored')) {
                    map.set(label.key, {
                        championId: label.championId ?? null,
                        championName: label.championName ?? null,
                        star: Number(label.star) || 0,
                        status: label.status,
                        updatedAt: Number(label.updatedAt) || 0,
                    });
                }
            } catch {
                // 忽略损坏行
            }
        }
        return map;
    }

    private sessions(): SessionOption[] {
        const map = new Map<string, Set<string>>();
        for (const row of this.rows ?? []) {
            if (!map.has(row.session)) map.set(row.session, new Set());
            map.get(row.session)!.add(row.match);
        }
        return [...map.entries()].map(([session, matches]) => ({session, matches: [...matches].sort()}));
    }

    private count(rows: LabelRow[]): Record<LabelFilter, number> {
        const counts: Record<LabelFilter, number> = {all: rows.length, unknown: 0, stale: 0, fresh: 0, manual: 0, ignored: 0};
        for (const row of rows) {
            const manual = this.manual.get(row.key);
            if (manual?.status === 'ignored') counts.ignored++;
            else if (manual?.status === 'confirmed') counts.manual++;
            else if (!row.auto.championId) counts.unknown++;
            else if (row.auto.fresh) counts.fresh++;
            else counts.stale++;
        }
        return counts;
    }

    private matchesFilter(row: LabelRow, filter: LabelFilter): boolean {
        const manual = this.manual.get(row.key);
        switch (filter) {
            case 'unknown': return !manual && !row.auto.championId;
            case 'stale': return !manual && !!row.auto.championId && !row.auto.fresh;
            case 'fresh': return !manual && !!row.auto.championId && row.auto.fresh;
            case 'manual': return manual?.status === 'confirmed';
            case 'ignored': return manual?.status === 'ignored';
            default: return true;
        }
    }

    private async thumbnail(row: LabelRow): Promise<string> {
        const cached = this.thumbCache.get(row.key);
        if (cached) return cached;
        try {
            const buffer = await sharp(row.path)
                .resize(160, 160, {fit: 'inside', withoutEnlargement: true})
                .jpeg({quality: 82})
                .toBuffer();
            const url = `data:image/jpeg;base64,${buffer.toString('base64')}`;
            if (this.thumbCache.size >= 600) {
                const first = this.thumbCache.keys().next().value;
                if (first) this.thumbCache.delete(first);
            }
            this.thumbCache.set(row.key, url);
            return url;
        } catch {
            return '';
        }
    }
}

let service: LabelingService | null = null;

export function getLabelingService(): LabelingService {
    service ??= new LabelingService();
    return service;
}
