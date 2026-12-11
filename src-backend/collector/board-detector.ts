/**
 * 棋子占位检测器
 *
 * 复用已合并到 native/vision/board 的 YOLO11n friendly_unit 模型，
 * 通过 board-pilot.exe 的 NDJSON 协议读取一张 1280×720 截图，返回棋盘/备战席落格结果。
 * 检测进程常驻；超时、协议错误或崩溃后会在下一次采集时自动重建。
 */

import { dirname } from 'node:path';
import { LocalWorker } from '../ai/local-worker.mjs';
import { isRecord } from '../ai/protocol.mjs';
import { logger } from '../utils/Logger';
import type { BoardDetectorPaths, BoardDetectorResult } from './types';

const REQUEST_TIMEOUT_MS = 15_000;

function finite(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function parseBox(value: unknown): [number, number, number, number] | null {
    if (!Array.isArray(value) || value.length !== 4 || !value.every(finite)) return null;
    const [left, top, right, bottom] = value;
    return right > left && bottom > top ? [left, top, right, bottom] : null;
}

function parseSlots(value: unknown): Record<string, {status: string; confidence?: number}> {
    if (!isRecord(value)) return {};
    const slots: Record<string, {status: string; confidence?: number}> = {};
    for (const [key, slot] of Object.entries(value)) {
        if (!isRecord(slot) || typeof slot.status !== 'string') continue;
        const confidence = finite(slot.confidence) ? slot.confidence : undefined;
        slots[key] = {status: slot.status, ...(confidence === undefined ? {} : {confidence})};
    }
    return slots;
}

export class BoardDetector {
    private worker: LocalWorker | null = null;
    private lastError = '';

    constructor(private readonly paths: BoardDetectorPaths) {}

    public get error(): string {
        return this.lastError;
    }

    public async detect(imagePath: string, threshold: number, signal: AbortSignal): Promise<BoardDetectorResult | null> {
        if (!this.paths.available) {
            this.lastError = this.paths.error ?? '棋子检测程序不可用';
            return null;
        }

        try {
            this.worker ??= new LocalWorker('棋子检测', this.paths.exe, [this.paths.model, this.paths.geometry], {
                cwd: dirname(this.paths.exe),
                captureStderr: true,
            });
            const raw = await this.worker.request('observe', {imagePath, threshold}, REQUEST_TIMEOUT_MS, signal);
            if (!isRecord(raw) || !Array.isArray(raw.detections)) {
                throw new Error('检测程序返回格式无效');
            }

            const detections: BoardDetectorResult['detections'] = [];
            for (const value of raw.detections) {
                if (!isRecord(value)) continue;
                const box = parseBox(value.xyxy);
                if (!box || !finite(value.score)) continue;
                detections.push({
                    score: value.score,
                    xyxy: box,
                    slot: typeof value.slot === 'string' ? value.slot : null,
                    ...(typeof value.unmappedReason === 'string' ? {unmappedReason: value.unmappedReason} : {}),
                });
            }

            const timings: Record<string, number> = {};
            if (isRecord(raw.timings)) {
                for (const [key, value] of Object.entries(raw.timings)) {
                    if (finite(value)) timings[key] = value;
                }
            }

            this.lastError = '';
            return {
                board: parseSlots(raw.board),
                bench: parseSlots(raw.bench),
                detections,
                ...(Object.keys(timings).length ? {timings} : {}),
            };
        } catch (error) {
            this.lastError = error instanceof Error ? error.message : String(error);
            logger.warn(`[DataCollection] 棋子占位检测失败: ${this.lastError}`);
            this.close();
            return null;
        }
    }

    public close(): void {
        this.worker?.close('采集会话已结束');
        this.worker = null;
    }
}
