/**
 * 原生识别引擎适配器
 *
 * 通过 NDJSON 子进程调用 native/vision/tft-vision.exe，把它的观察帧映射成
 * 原版识别接口需要的形状（金币、等级、商店、阶段）。
 *
 * 原生引擎目前只能识别 HUD、商店和占位；棋盘/备战席的具体棋子仍由原版右键详情识别，
 * 所以这里只接管 TftOperator 中不操作鼠标的识别方法。
 */

import { dirname } from 'node:path';
import { LocalWorker } from '../../ai/local-worker.mjs';
import { isRecord } from '../../ai/protocol.mjs';
import { visionOptions } from '../../ai/vision-options';
import { nativeVisionPublicRoot, resolveNativeVision } from '../../ai/native-paths';
import { getChessDataByMode, getSeasonIdByMode } from '../../TFTInfo/SeasonRegistry';
import { TFTMode, type TFTUnit } from '../../TFTProtocol';
import { logger } from '../../utils/Logger';

export type NativePhase = 'planning' | 'combat' | 'ended' | 'unknown';
export type NativeModalStatus = 'none' | 'augment' | 'carousel' | 'other' | 'unknown';
export type NativeShopStatus = 'open' | 'closed' | 'unknown';

export interface NativeFrame {
    round: string | null;
    phase: NativePhase;
    modalStatus: NativeModalStatus;
    shopStatus: NativeShopStatus;
    gold: number | null;
    level: { level: number; currentXp: number; totalXp: number } | null;
    /** 5 个商店槽位；认不出的为 null */
    shop: (TFTUnit | null)[];
    geometry: { width: number; height: number } | null;
    capture: string;
    provider: string;
}

/** 同一帧在短时间内被多个识别方法共用，避免重复截图和 OCR */
const CACHE_MS = 250;

class NativeVision {
    private worker: LocalWorker | null = null;
    private controller: AbortController | null = null;
    private sessionId = '';
    private observationId = 0;
    private provider = 'unknown';
    private lastError = '';
    private unitsById = new Map<string, TFTUnit>();
    private cache: { at: number; frame: NativeFrame | null } | null = null;
    private pending: Promise<NativeFrame | null> | null = null;

    public get isRunning(): boolean {
        return this.worker !== null;
    }

    public get providerName(): string {
        return this.provider;
    }

    public get error(): string {
        return this.lastError;
    }

    /**
     * 启动原生识别子进程
     * @returns 是否成功；失败时保留 lastError，调用方应回退原版识别
     */
    public async start(mode: TFTMode): Promise<boolean> {
        if (this.worker) return true;
        try {
            const season = getSeasonIdByMode(mode);
            if (season !== 'S18' && season !== 'S19') {
                throw new Error(`原生识别引擎目前只支持 S18/S19 标准模式（当前: ${season}）`);
            }
            if (mode === TFTMode.CLOCKWORK_TRAILS) {
                throw new Error('原生识别引擎暂不支持发条鸟的试炼');
            }

            const { nativeExe, models, options } = resolveNativeVision();
            const vision = visionOptions({ season, minConfidence: 0.88 }, nativeVisionPublicRoot());
            this.unitsById = new Map(
                Object.values(getChessDataByMode(mode)).map(unit => [unit.englishId, unit]),
            );

            const args = [
                '--models', models,
                '--provider', options.provider,
                '--capture', options.capture,
                '--device', String(options.device),
            ];
            if (options.allowCpuFallback) args.push('--allow-cpu-fallback');

            this.sessionId = `hextech-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
            this.controller = new AbortController();
            const worker = new LocalWorker('原生识别', nativeExe, args, {
                captureStderr: true,
                cwd: dirname(nativeExe),
            });
            this.worker = worker;

            const capabilities = await worker.request(
                'hello',
                { sessionId: this.sessionId, ...vision },
                40_000,
                this.controller.signal,
            );
            if (!isRecord(capabilities) || !['cpu', 'directml', 'cuda'].includes(String(capabilities.provider))) {
                throw new Error('原生识别程序未返回可用的推理 provider');
            }
            this.provider = String(capabilities.provider);
            this.lastError = '';
            const fallback = typeof capabilities.fallback === 'string' ? capabilities.fallback : '';
            logger.info(
                `[NativeVision] 原生识别已启动: ${nativeExe} (${this.provider})` +
                `${fallback ? `，${fallback}` : ''}`,
            );
            return true;
        } catch (error) {
            this.lastError = error instanceof Error ? error.message : String(error);
            logger.warn(`[NativeVision] 原生识别启动失败: ${this.lastError}`);
            this.close();
            return false;
        }
    }

    /**
     * 获取一帧原生观察
     * @param maxAgeMs 允许复用缓存的最长时间
     * @returns 不可用（窗口不在前台、黑屏等）时返回 null
     */
    public async observe(maxAgeMs = CACHE_MS): Promise<NativeFrame | null> {
        if (!this.worker) return null;
        const now = Date.now();
        if (this.cache && now - this.cache.at <= maxAgeMs) return this.cache.frame;
        if (this.pending) return this.pending;

        this.pending = this.requestObservation().finally(() => {
            this.pending = null;
        });
        return this.pending;
    }

    public close(): void {
        const worker = this.worker;
        this.worker = null;
        this.cache = null;
        this.pending = null;
        this.unitsById.clear();
        this.controller?.abort();
        this.controller = null;
        worker?.close('原生识别会话已结束');
        if (worker) logger.info('[NativeVision] 原生识别已停止');
    }

    private async requestObservation(): Promise<NativeFrame | null> {
        const worker = this.worker;
        const controller = this.controller;
        if (!worker || !controller) return null;

        try {
            const frame = await worker.request(
                'observe',
                { sessionId: this.sessionId, observationId: ++this.observationId, preview: false },
                8_000,
                controller.signal,
            );
            if (!isRecord(frame)) throw new Error('原生识别未返回观察帧');
            if (typeof frame.unavailable === 'string') {
                // 窗口不在前台、黑屏等属于正常情况，不刷屏
                logger.debug(`[NativeVision] 本帧不可用: ${frame.unavailable}`);
                this.cache = { at: Date.now(), frame: null };
                return null;
            }
            const mapped = this.mapFrame(frame);
            this.cache = { at: Date.now(), frame: mapped };
            return mapped;
        } catch (error) {
            if (controller.signal.aborted) return null;
            this.lastError = error instanceof Error ? error.message : String(error);
            logger.warn(`[NativeVision] 观察失败，回退原版识别: ${this.lastError}`);
            this.cache = { at: Date.now(), frame: null };
            // LocalWorker 在超时/协议错误/进程退出后会永久失效，直接结束会话，
            // 让 shouldUseNative() 变为 false，后续全部走原版识别。
            this.close();
            return null;
        }
    }

    private mapFrame(frame: Record<string, unknown>): NativeFrame {
        const gold = isRecord(frame.gold) && frame.gold.status === 'known' && typeof frame.gold.value === 'number'
            ? frame.gold.value
            : null;

        let level: NativeFrame['level'] = null;
        if (isRecord(frame.level) && frame.level.status === 'known' && typeof frame.level.value === 'number' &&
            isRecord(frame.xp) && frame.xp.status === 'known' &&
            typeof frame.xp.current === 'number' && typeof frame.xp.total === 'number' &&
            frame.xp.total > 0 && frame.xp.current <= frame.xp.total) {
            level = {
                level: frame.level.value,
                currentXp: frame.xp.current,
                totalXp: frame.xp.total,
            };
        }

        const shop: (TFTUnit | null)[] = Array.from({ length: 5 }, () => null);
        if (isRecord(frame.shop)) {
            for (let index = 0; index < 5; index++) {
                const slot = frame.shop[`SHOP_SLOT_${index + 1}`];
                if (isRecord(slot) && slot.status === 'identified' && typeof slot.unitId === 'string') {
                    shop[index] = this.unitsById.get(slot.unitId) ?? null;
                }
            }
        }

        const round = typeof frame.round === 'string' ? frame.round : null;
        const phase: NativePhase = frame.phase === 'planning' || frame.phase === 'combat' || frame.phase === 'ended'
            ? frame.phase
            : 'unknown';
        const modalStatus: NativeModalStatus = frame.modalStatus === 'none' || frame.modalStatus === 'augment' ||
            frame.modalStatus === 'carousel' || frame.modalStatus === 'other'
            ? frame.modalStatus
            : 'unknown';
        const shopStatus: NativeShopStatus = frame.shopStatus === 'open' || frame.shopStatus === 'closed'
            ? frame.shopStatus
            : 'unknown';
        const geometry = isRecord(frame.geometry) &&
            typeof frame.geometry.width === 'number' && typeof frame.geometry.height === 'number'
            ? { width: frame.geometry.width, height: frame.geometry.height }
            : null;

        return {
            round,
            phase,
            modalStatus,
            shopStatus,
            gold,
            level,
            shop,
            geometry,
            capture: typeof frame.capture === 'string' ? frame.capture : 'unknown',
            provider: typeof frame.provider === 'string' ? frame.provider : this.provider,
        };
    }
}

/** 原生识别单例 */
export const nativeVision = new NativeVision();
