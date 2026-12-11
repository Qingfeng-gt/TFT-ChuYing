/**
 * 数据采集器
 *
 * 在游戏运行期间按固定间隔截取 TFT 客户区画面，调用棋子占位模型，
 * 再结合原版识别缓存（GameStateManager）里的棋子身份 / 星级 / 装备，
 * 把整帧、槽位裁图和 manifest 写入本地数据集。
 *
 * 设计约束：
 * - 只读：不点击、不移动鼠标、不改变游戏状态；
 * - 弱标签：身份来自原版右键详情识别，只有不是 stale 的槽位才标记为可用标签；
 * - 去重：阵面、YOLO 落格和回合都没变化时，同一状态在冷却时间内只保存一次；
 * - 不伪造标注：模型的预测框以 predicted 字段保存，不写成 YOLO ground truth。
 */

import { appendFile, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { gameStateManager } from '../services/GameStateManager';
import { fightBoardSlotRegion, benchSlotRegion, equipmentRegion, fightBoardSlotPoint, benchSlotPoints, unitHealthBar } from '../TFTProtocolS18';
import { screenCapture } from '../tft/recognition/ScreenCapture';
import { logger } from '../utils/Logger';
import { tftWindowLocator } from '../utils/TftWindowLocator';
import { BoardDetector } from './board-detector';
import { resolveBoardDetector, resolveCollectionOutputRoot, readCollectionOptions } from './paths';
import {
    DEFAULT_COLLECTION_OPTIONS,
    normalizeCollectionOptions,
    type BoardDetectorPaths,
    type BoardDetectorResult,
    type CollectionOptions,
    type CollectionStatus,
} from './types';
import { app } from 'electron';
import type { BoardLocation, BenchLocation } from '../tft/types';

/** 状态快照超过这个时间就不再提供身份候选 */
const SNAPSHOT_MAX_AGE_MS = 120_000;

/** 超过这个时间的快照只用来提供身份候选，不再用于判断占位（战斗中的旧阵面可能已失效） */
const SNAPSHOT_OCCUPANCY_MAX_AGE_MS = 30_000;

/** 槽位身份超过这个时间没有重新确认，就不再标记为 fresh */
const IDENTITY_MAX_AGE_MS = 15_000;

/** board-pilot 训练时使用的棋盘 + 备战席 ROI */
const BOARD_ROI = {left: 225, top: 175, width: 750, height: 390};

type Zone = 'board' | 'bench';

interface SlotUnitView {
    zone: Zone;
    slot: string;
    occupied: boolean;
    /** 本帧是否看到己方棋子血条（不依赖 YOLO / 原版识别） */
    healthBar: boolean;
    identity: {
        championId: string;
        name: string;
        star: number;
        items: string[];
        fresh: boolean;
        stale: boolean;
    } | null;
    yolo: {
        score: number;
        xyxy: [number, number, number, number];
        unmappedReason?: string;
    } | null;
}

interface HardCase {
    zone: Zone | 'unknown';
    slot: string | null;
    reason: string;
    crop: string | null;
    identity: string | null;
    yoloScore: number | null;
}

interface FrameObservation {
    round: string | null;
    stageType: string | null;
    /** 原版快照足够新，槽位占位可以当作备战阵面；战斗移动中的坐标不可靠 */
    formationTrusted: boolean;
    slots: SlotUnitView[];
    inventory: Array<{slot: string; name: string; equipId: string; category: string}>;
    detections: BoardDetectorResult['detections'];
    detectorTimings: Record<string, number> | null;
    snapshotAgeMs: number | null;
    signature: string;
    units: number;
    unknownUnits: number;
    hardCases: HardCase[];
}

function formatTimestamp(date: Date): string {
    const pad = (n: number, len = 2) => String(n).padStart(len, '0');
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-`
        + `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function safeName(value: string): string {
    return value.replace(/[^\w一-龥.-]+/g, '_').slice(0, 80) || 'unknown';
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
        if (signal.aborted) return resolve();
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal.removeEventListener('abort', finish);
            resolve();
        };
        const timer = setTimeout(finish, ms);
        signal.addEventListener('abort', finish, {once: true});
    });
}

function clampBox(
    box: [number, number, number, number],
    width = 1280,
    height = 720,
    padding = 6,
): {left: number; top: number; width: number; height: number} | null {
    const left = Math.max(0, Math.floor(box[0]) - padding);
    const top = Math.max(0, Math.floor(box[1]) - padding);
    const right = Math.min(width, Math.ceil(box[2]) + padding);
    const bottom = Math.min(height, Math.ceil(box[3]) + padding);
    if (right - left < 8 || bottom - top < 8) return null;
    return {left, top, width: right - left, height: bottom - top};
}

function regionBox(region: {leftTop: {x: number; y: number}; rightBottom: {x: number; y: number}}) {
    return {
        left: region.leftTop.x,
        top: region.leftTop.y,
        width: region.rightBottom.x - region.leftTop.x,
        height: region.rightBottom.y - region.leftTop.y,
    };
}

/**
 * 从整帧里找己方棋子血条
 *
 * 和原版 TftOperator.findSlotsWithUnit 同一套判据：血条 42×3 纯绿，
 * 至少连续两行有 24 个绿色像素。它不依赖 YOLO 和右键详情，
 * 可以在手动游玩、YOLO 漏检时仍然判断“这一格有棋子”。
 */
async function detectHealthBars(image: Buffer): Promise<Set<string>> {
    const {data, info} = await sharp(image).raw().toBuffer({resolveWithObject: true});
    const channels = info.channels;
    const occupied = new Set<string>();
    const slots = {...fightBoardSlotPoint, ...benchSlotPoints} as Record<string, {x: number; y: number}>;
    const {width, offsetYMin, offsetYMax, centerX, lean} = unitHealthBar;

    for (const [slot, point] of Object.entries(slots)) {
        const bench = slot.startsWith('SLOT_');
        const left = Math.round(point.x + (point.x - centerX) * lean) - width / 2;
        const top = Math.max(bench ? 420 : 165, point.y + offsetYMin);
        const bottom = Math.min(info.height - 1, bench ? 500 : 419, point.y + offsetYMax);
        let matchedRows = 0;
        for (let y = top; y <= bottom; y++) {
            let barPixels = 0;
            for (let x = left; x < left + width; x++) {
                if (x < 0 || x >= info.width) continue;
                const index = (y * info.width + x) * channels;
                if (data[index] < 60 && data[index + 1] > 150 && data[index + 2] < 60) barPixels++;
            }
            matchedRows = barPixels >= 24 ? matchedRows + 1 : 0;
            if (matchedRows === 2) {
                occupied.add(slot);
                break;
            }
        }
    }
    return occupied;
}

export class DataCollector {
    private controller: AbortController | null = null;
    private runPromise: Promise<void> | null = null;
    private detector: BoardDetector | null = null;
    private detectorPaths: BoardDetectorPaths;
    private outputRoot: string;
    private options: CollectionOptions = {...DEFAULT_COLLECTION_OPTIONS};
    private status: CollectionStatus;
    private sessionDir = '';
    private tempDir = '';
    private matchDir = '';
    private matchKey = '';
    private matchIndex = 0;
    private frameSeq = 0;
    private tempSeq = 0;
    private lastSignature = '';
    private lastSavedAt = 0;
    private lastError = '';

    constructor(private readonly sendState: (status: CollectionStatus) => void) {
        this.detectorPaths = resolveBoardDetector();
        this.outputRoot = resolveCollectionOutputRoot();
        this.options = readCollectionOptions();
        this.status = this.initialStatus();
    }

    public get snapshot(): CollectionStatus {
        return {...this.status};
    }

    public get active(): boolean {
        return this.controller !== null;
    }

    public get currentOptions(): CollectionOptions {
        return {...this.options};
    }

    public get paths(): {outputRoot: string; detector: BoardDetectorPaths} {
        return {outputRoot: this.outputRoot, detector: this.detectorPaths};
    }

    private initialStatus(): CollectionStatus {
        const detector = this.detectorPaths;
        return {
            phase: 'idle',
            message: '未开始采集',
            sessionDir: null,
            matchDir: null,
            startedAt: null,
            lastCaptureAt: null,
            frames: 0,
            captures: 0,
            units: 0,
            unknownUnits: 0,
            hardCases: 0,
            items: 0,
            lastRound: null,
            lastPhase: null,
            detectorAvailable: detector.available,
            ...(detector.error ? {detectorError: detector.error} : {}),
        };
    }

    /** 开始采集；重复调用会先停止旧会话 */
    public async start(rawOptions: CollectionOptions): Promise<CollectionStatus> {
        if (this.active) {
            this.stop();
            // 等上一轮采集中途的截图 / 检测退出，避免旧循环清理掉新会话
            await this.runPromise?.catch(() => undefined);
        }
        this.options = normalizeCollectionOptions(rawOptions);
        this.detectorPaths = resolveBoardDetector();
        this.outputRoot = resolveCollectionOutputRoot();

        const now = new Date();
        this.sessionDir = join(this.outputRoot,
            `session-${formatTimestamp(now)}-${String(now.getMilliseconds()).padStart(3, '0')}`);
        this.tempDir = join(this.sessionDir, '.tmp');
        await mkdir(this.tempDir, {recursive: true});

        this.frameSeq = 0;
        this.tempSeq = 0;
        this.matchIndex = 0;
        this.matchKey = '';
        this.matchDir = '';
        this.lastSignature = '';
        this.lastSavedAt = 0;
        this.lastError = '';
        this.detector?.close();
        this.detector = this.detectorPaths.available ? new BoardDetector(this.detectorPaths) : null;

        await writeFile(join(this.sessionDir, 'session.json'), JSON.stringify({
            schemaVersion: 1,
            createdAt: now.toISOString(),
            appVersion: app.getVersion(),
            outputRoot: this.outputRoot,
            options: this.options,
            detector: this.detectorPaths,
        }, null, 2), 'utf8');
        await writeFile(join(this.sessionDir, 'README.md'), this.readme(), 'utf8');

        const controller = new AbortController();
        this.controller = controller;
        this.status = {
            ...this.initialStatus(),
            phase: 'starting',
            message: this.detectorPaths.available ? '正在定位 TFT 窗口…' : '检测程序不可用，仅保存整帧与槽位裁图',
            sessionDir: this.sessionDir,
            startedAt: Date.now(),
        };
        this.publish();
        this.runPromise = this.run(controller);
        return {...this.status};
    }

    public stop(): void {
        const controller = this.controller;
        this.controller = null;
        controller?.abort(new Error('已停止数据采集'));
        this.detector?.close();
        this.detector = null;
        this.status = {...this.status, phase: 'idle', message: '数据采集已停止'};
        this.publish();
    }

    public async openDir(): Promise<string> {
        const target = this.status.sessionDir ?? this.status.matchDir ?? this.outputRoot;
        await mkdir(target, {recursive: true});
        return target;
    }

    private publish(): void {
        this.sendState({...this.status});
    }

    private readme(): string {
        return `# 数据采集会话

由褚嬴「数据采集模式」生成。采集过程只读屏幕，不点击、不发送游戏输入。

## 目录

- \`frames/\`：1280×720 的整帧截图（JPEG）。检测模型和原版识别的结果记录在 manifest 里。
- \`crops/units/\`：棋盘 / 备战席槽位裁图。文件名包含槽位、身份和星级；\`unknown\` 表示原版识别没认出身份。
- \`crops/items/\`：装备栏图标裁图，文件名包含原版识别到的装备名。
- \`manifest.jsonl\`：每行一帧的完整观测，包含回合、槽位占位、弱标签、YOLO 预测框、困难样本原因。
- \`hard-cases.jsonl\`：仅包含 YOLO 漏检、身份未知、预测框无法落格等需要人工检查的条目。

## 标签强度

- \`identity.fresh=true\`：本帧原版识别刚刚确认的身份，通常可以作为弱标签使用。
- \`identity.stale=true\`：身份来自上一帧或动作缓存，不能直接当作本帧训练标签。
- \`yolo.*\`：模型预测，不是人工标注；不要直接写成 YOLO 训练标签，避免确认偏差。
- 未识别到身份的槽位仍会保存裁图，适合后续人工补标 / 分类训练。

## 建议的后续使用

1. 先用 \`hard-cases.jsonl\` 找到漏检和身份未知的帧；
2. 人工复核 \`frames/\` 和 \`crops/\` 后，再导入标注工具生成训练集；
3. 身份已确认的 \`crops/units/\` 可直接作为棋子分类模型的训练素材；
4. 装备图标可按 \`crops/items/\` 的文件名建立装备分类数据集。
`;
    }

    private async run(controller: AbortController): Promise<void> {
        const signal = controller.signal;
        try {
            while (!signal.aborted) {
                const started = Date.now();
                try {
                    await this.captureOnce(signal);
                } catch (error) {
                    if (!signal.aborted) {
                        this.lastError = error instanceof Error ? error.message : String(error);
                        logger.error(`[DataCollection] 单帧采集失败: ${this.lastError}`);
                        this.status = {...this.status, phase: 'error', message: this.lastError};
                        this.publish();
                    }
                }
                const elapsed = Date.now() - started;
                await sleep(Math.max(250, this.options.intervalSeconds * 1000 - elapsed), signal);
            }
        } catch (error) {
            if (!signal.aborted) {
                this.lastError = error instanceof Error ? error.message : String(error);
                logger.error(`[DataCollection] 采集循环异常: ${this.lastError}`);
                this.status = {...this.status, phase: 'error', message: this.lastError};
                this.publish();
            }
        } finally {
            this.runPromise = null;
            if (this.controller === controller) {
                this.detector?.close();
                this.detector = null;
                this.controller = null;
                if (this.status.phase !== 'idle') {
                    this.status = {...this.status, phase: 'idle', message: '数据采集已停止'};
                    this.publish();
                }
            }
        }
    }

    private async captureOnce(signal: AbortSignal): Promise<void> {
        this.status.captures++;
        let tempFile = '';
        try {
            let region;
            try {
                region = await tftWindowLocator.getClientRegion();
            } catch (error) {
                this.lastError = error instanceof Error ? error.message : String(error);
                this.status = {
                    ...this.status,
                    phase: 'waiting',
                    message: '等待 TFT 对局画面…',
                    lastError: this.lastError,
                };
                this.publish();
                return;
            }

            const png = await screenCapture.captureRegionAsReferencePng(region);
            if (signal.aborted) return;
            const jpg = await sharp(png).jpeg({quality: 92}).toBuffer();
            tempFile = join(this.tempDir, `capture-${Date.now()}-${++this.tempSeq}.jpg`);
            await writeFile(tempFile, jpg);
            if (signal.aborted) return;

            const detector = this.detector;
            const detection = detector
                ? await detector.detect(tempFile, this.options.detectionThreshold, signal)
                : null;
            if (signal.aborted) return;

            // 血条是纯绿色，JPEG 压缩会改变像素值，必须用无损 PNG 判断
            const healthBarOccupied = await detectHealthBars(png);
            if (signal.aborted) return;
            const observation = this.observe(detection, healthBarOccupied);
            const now = Date.now();

            if (observation.units === 0 && observation.detections.length === 0) {
                this.status = {
                    ...this.status,
                    phase: 'waiting',
                    message: '已连接 TFT，但当前画面没有检测到己方棋子（大厅 / 加载 / 战斗移动中）',
                    lastCaptureAt: now,
                    detectorError: this.detector?.error || this.detectorPaths.error,
                };
                this.publish();
                return;
            }

            const sameState = observation.signature === this.lastSignature;
            const cooled = now - this.lastSavedAt >= this.options.sameStateCooldownSeconds * 1000;
            if (sameState && !cooled) {
                this.status = {
                    ...this.status,
                    phase: 'running',
                    message: '阵面未变化，跳过重复帧',
                    lastCaptureAt: now,
                    units: observation.units,
                    unknownUnits: observation.unknownUnits,
                    lastRound: observation.round,
                    detectorError: this.detector?.error || this.detectorPaths.error,
                };
                this.publish();
                return;
            }

            const saved = await this.saveFrame(jpg, tempFile, observation, detection);
            this.lastSignature = observation.signature;
            this.lastSavedAt = now;
            this.status = {
                ...this.status,
                phase: 'running',
                message: this.options.saveFrames ? '正在采集中' : '正在采集裁图（不保存整帧）',
                lastCaptureAt: now,
                frames: this.status.frames + (this.options.saveFrames ? 1 : 0),
                units: observation.units,
                unknownUnits: observation.unknownUnits,
                hardCases: this.status.hardCases + observation.hardCases.length,
                items: this.status.items + saved.items,
                lastRound: observation.round,
                lastPhase: observation.stageType,
                matchDir: this.matchDir || null,
                detectorError: this.detector?.error || this.detectorPaths.error,
            };
            this.publish();
        } finally {
            // 保存整帧时已经 rename，成功路径下 unlink 失败可以忽略
            if (tempFile) await unlink(tempFile).catch(() => undefined);
        }
    }

    /** 把当前快照 + 检测结果整理成可写入 manifest 的观测 */
    private observe(detection: BoardDetectorResult | null, healthBarOccupied: Set<string>): FrameObservation {
        const snapshot = gameStateManager.getSnapshotSync();
        const snapshotAgeMs = snapshot ? Date.now() - snapshot.timestamp : null;
        const snapshotForIdentity = snapshot && snapshotAgeMs !== null && snapshotAgeMs <= SNAPSHOT_MAX_AGE_MS
            ? snapshot
            : null;
        const snapshotForOccupancy = snapshot && snapshotAgeMs !== null && snapshotAgeMs <= SNAPSHOT_OCCUPANCY_MAX_AGE_MS
            ? snapshot
            : null;
        const progress = gameStateManager.getProgress();

        const units = new Map<string, {zone: Zone; unit: {tftUnit: {displayName: string; englishId: string}; starLevel: number; equips: Array<{name: string}>}}>();
        if (snapshotForIdentity) {
            for (const unit of snapshotForIdentity.boardUnits) {
                if (unit) units.set(unit.location, {zone: 'board', unit});
            }
            for (const unit of snapshotForIdentity.benchUnits) {
                if (unit) units.set(unit.location, {zone: 'bench', unit});
            }
        }

        const occupied = new Set<string>();
        if (snapshotForOccupancy) {
            for (const slot of snapshotForOccupancy.boardOccupiedSlots ?? []) occupied.add(slot);
            for (const slot of snapshotForOccupancy.benchOccupiedSlots ?? []) occupied.add(slot);
        }

        const detectionBySlot = new Map<string, NonNullable<FrameObservation['detections'][number]>>();
        for (const item of detection?.detections ?? []) {
            if (item.slot) detectionBySlot.set(item.slot, item);
        }
        const detectorOccupied = new Set<string>();
        for (const [slot, value] of Object.entries(detection?.board ?? {})) {
            if (value.status === 'occupied') detectorOccupied.add(slot);
        }
        for (const [slot, value] of Object.entries(detection?.bench ?? {})) {
            if (value.status === 'occupied') detectorOccupied.add(slot);
        }

        const boardSlots = Object.keys(fightBoardSlotRegion);
        const benchSlots = Object.keys(benchSlotRegion);
        const views: SlotUnitView[] = [];
        const hardCases: HardCase[] = [];

        for (const [zone, slots] of [['board', boardSlots], ['bench', benchSlots]] as const) {
            for (const slot of slots) {
                const unit = units.get(slot)?.unit;
                const meta = gameStateManager.getSlotMeta(slot as BoardLocation | BenchLocation);
                const fresh = !!meta && !meta.stale && (meta.source === 'action' || meta.observedInLastScan) &&
                    Date.now() - meta.updatedAt <= IDENTITY_MAX_AGE_MS;
                const yolo = detectionBySlot.get(slot) ?? null;
                const healthBar = healthBarOccupied.has(slot);
                const occupiedHere = healthBar || occupied.has(slot) || detectorOccupied.has(slot) || !!yolo;
                const identity = unit ? {
                    championId: unit.tftUnit.englishId,
                    name: unit.tftUnit.displayName,
                    star: unit.starLevel,
                    items: unit.equips.map(equip => equip.name),
                    fresh,
                    stale: !fresh,
                } : null;
                views.push({zone, slot, occupied: occupiedHere, healthBar, identity, yolo});
                if (snapshotForOccupancy && detection && occupiedHere && !yolo) {
                    hardCases.push({
                        zone, slot, reason: 'yolo_missed', crop: null,
                        identity: identity?.championId ?? null, yoloScore: null,
                    });
                }
                if (yolo && !identity) {
                    hardCases.push({
                        zone, slot, reason: 'identity_unknown', crop: null,
                        identity: null, yoloScore: yolo.score,
                    });
                }
                if (yolo && identity && !fresh) {
                    hardCases.push({
                        zone, slot, reason: 'identity_stale', crop: null,
                        identity: identity.championId, yoloScore: yolo.score,
                    });
                }
            }
        }

        for (const item of detection?.detections ?? []) {
            if (item.slot) continue;
            hardCases.push({
                zone: 'unknown', slot: null,
                reason: `yolo_unmapped_${item.unmappedReason ?? 'unknown'}`,
                crop: null, identity: null, yoloScore: item.score,
            });
        }

        const inventory: FrameObservation['inventory'] = [];
        if (snapshotForIdentity) {
            for (const equip of snapshotForIdentity.equipments) {
                inventory.push({
                    slot: equip.slot,
                    name: equip.name,
                    equipId: equip.equipId,
                    category: equip.category,
                });
            }
        }

        const signature = [
            progress.currentStage || '-',
            ...views.map(view => `${view.zone}:${view.slot}:${view.occupied ? '1' : '0'}:${view.healthBar ? 'h' : '-'}:` +
                `${view.identity?.championId ?? '-'}:${view.identity?.star ?? 0}:${view.identity?.fresh ? 'f' : 's'}:` +
                `${view.identity?.items.join(',') ?? ''}:${view.yolo ? 'y' : 'n'}`),
            ...inventory.map(item => `${item.slot}:${item.name}`),
        ].join('|');

        return {
            round: progress.currentStage || null,
            stageType: progress.currentStageType || null,
            formationTrusted: snapshotForOccupancy !== null,
            slots: views,
            inventory,
            detections: detection?.detections ?? [],
            detectorTimings: detection?.timings ?? null,
            snapshotAgeMs,
            signature,
            units: views.filter(view => view.occupied).length,
            unknownUnits: views.filter(view => view.occupied && !view.identity?.fresh).length,
            hardCases,
        };
    }

    private async ensureMatchDir(): Promise<void> {
        const progress = gameStateManager.getProgress();
        const key = progress.gameStartTime > 0 ? `game-${progress.gameStartTime}` : 'manual';
        if (key === this.matchKey && this.matchDir) return;
        this.matchKey = key;
        this.matchIndex++;
        const date = new Date();
        const name = `${String(this.matchIndex).padStart(3, '0')}-${key}-${formatTimestamp(date)}`;
        this.matchDir = join(this.sessionDir, name);
        await mkdir(join(this.matchDir, 'frames'), {recursive: true});
        await mkdir(join(this.matchDir, 'crops', 'units', 'board'), {recursive: true});
        await mkdir(join(this.matchDir, 'crops', 'units', 'bench'), {recursive: true});
        await mkdir(join(this.matchDir, 'crops', 'items'), {recursive: true});
        logger.info(`[DataCollection] 新对局采集目录: ${this.matchDir}`);
    }

    private async saveFrame(
        jpg: Buffer,
        tempFile: string,
        observation: FrameObservation,
        detection: BoardDetectorResult | null,
    ): Promise<{items: number}> {
        await this.ensureMatchDir();
        const frameId = String(++this.frameSeq).padStart(6, '0');
        const round = safeName(observation.round ?? 'unknown');
        const phase = safeName(observation.stageType ?? 'unknown');
        const fileName = `${frameId}-${round}-${phase}.jpg`;
        const framePath = join(this.matchDir, 'frames', fileName);

        let frameRelative: string | null = null;
        if (this.options.saveFrames) {
            await rename(tempFile, framePath);
            frameRelative = `frames/${fileName}`;
        }

        const crops: string[] = [];
        let boardRoi: string | null = null;
        if (this.options.saveCrops) {
            boardRoi = `crops/board-roi/${frameId}.png`;
            try {
                await mkdir(join(this.matchDir, 'crops', 'board-roi'), {recursive: true});
                await sharp(jpg).extract(BOARD_ROI).png().toFile(join(this.matchDir, boardRoi));
            } catch {
                boardRoi = null;
            }
            for (const view of observation.slots) {
                if (!view.occupied) continue;
                const box = view.yolo
                    ? clampBox(view.yolo.xyxy)
                    : regionBox(view.zone === 'board'
                        ? fightBoardSlotRegion[view.slot as keyof typeof fightBoardSlotRegion]
                        : benchSlotRegion[view.slot as keyof typeof benchSlotRegion]);
                if (!box) continue;
                if (box.left < 0 || box.top < 0 || box.left + box.width > 1280 || box.top + box.height > 720) continue;
                const name = safeName(`${frameId}__${view.zone}__${view.slot}__${view.identity?.championId ?? 'unknown'}__s${view.identity?.star ?? 0}`);
                const relative = `crops/units/${view.zone}/${name}.png`;
                try {
                    await sharp(jpg).extract(box).png().toFile(join(this.matchDir, relative));
                    crops.push(relative);
                } catch (error) {
                    logger.warn(`[DataCollection] 保存槽位裁图失败 ${view.slot}: ${error instanceof Error ? error.message : error}`);
                }
            }
        }

        const inventoryCrops: Array<{slot: string; name: string | null; crop: string}> = [];
        if (this.options.saveInventory) {
            const known = new Map(observation.inventory.map(item => [item.slot, item]));
            for (let index = 1; index <= 10; index++) {
                const slot = `SLOT_${index}`;
                const region = equipmentRegion[slot as keyof typeof equipmentRegion];
                if (!region) continue;
                const box = regionBox(region);
                const knownItem = known.get(slot);
                try {
                    // 装备栏是暗底方格；先看图标区域是否足够亮，跳过空槽，保留识别失败的亮图标
                    const {data, info} = await sharp(jpg).extract(box).raw().toBuffer({resolveWithObject: true});
                    let max = 0;
                    for (let i = 0; i < data.length; i += info.channels) {
                        max = Math.max(max, data[i], data[i + 1], data[i + 2]);
                    }
                    if (max <= 23 && !knownItem) continue;

                    const label = knownItem && knownItem.name !== '未识别装备' ? safeName(knownItem.name) : 'unknown-item';
                    const name = safeName(`${frameId}__${slot}__${label}`);
                    const relative = `crops/items/${name}.png`;
                    await sharp(jpg).extract(box).png().toFile(join(this.matchDir, relative));
                    inventoryCrops.push({slot, name: knownItem?.name ?? null, crop: relative});
                } catch {
                    // 单个装备格裁图失败不影响整帧
                }
            }
        }

        // 把困难样本和刚写出的裁图对应起来（槽位裁图顺序与困难样本顺序不完全一致时，
        // 只保留第一个匹配的裁图，避免 manifest 里出现不存在的路径）
        for (const item of observation.hardCases) {
            const prefix = `crops/units/${item.zone}/`;
            item.crop = crops.find(path => path.startsWith(prefix) && item.slot !== null && path.includes(`__${item.slot}__`)) ?? null;
        }

        const record = {
            schemaVersion: 1,
            frameId,
            capturedAt: new Date().toISOString(),
            image: frameRelative,
            boardRoi,
            round: observation.round,
            stageType: observation.stageType,
            formationTrusted: observation.formationTrusted,
            snapshotAgeMs: observation.snapshotAgeMs,
            units: observation.units,
            unknownUnits: observation.unknownUnits,
            inventory: observation.inventory,
            inventoryCrops,
            slots: observation.slots,
            yolo: {
                available: !!detection,
                threshold: this.options.detectionThreshold,
                detections: observation.detections,
                timings: observation.detectorTimings,
                error: detection ? null : (this.detector?.error || this.detectorPaths.error || null),
            },
            hardCases: observation.hardCases,
        };

        await appendFile(join(this.matchDir, 'manifest.jsonl'), `${JSON.stringify(record)}\n`, 'utf8');
        if (observation.hardCases.length > 0) {
            await appendFile(join(this.matchDir, 'hard-cases.jsonl'), `${JSON.stringify({
                frameId, image: frameRelative, round: observation.round, cases: observation.hardCases,
            })}\n`, 'utf8');
        }
        logger.debug(`[DataCollection] 已保存 ${frameRelative ?? '裁图'}（${observation.units} 个占位，${observation.hardCases.length} 个困难样本）`);
        return {items: inventoryCrops.length};
    }
}

/** 单例（主进程） */
let collector: DataCollector | null = null;

export function getDataCollector(sendState: (status: CollectionStatus) => void): DataCollector {
    if (!collector) collector = new DataCollector(sendState);
    return collector;
}

/** 应用退出时调用 */
export function stopDataCollector(): void {
    collector?.stop();
    collector = null;
}
