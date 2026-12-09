import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import defaultReplay from '../../scripts/ai-replay/example.json';
import { LocalWorker } from './local-worker.mjs';
import { decideExample, isRecord, normalizeObservation, SCHEMA_VERSION, simulateDecision } from './protocol.mjs';
import { championRules, visionOptions } from './vision-options';
import type { AiOptions, AiSelections, AiSessionState, DecisionRecord, DecisionResult, SessionMode } from './types';

const BUY_TEST_MS = 30_000;
const SIMULATION_MESSAGE = '仅模拟，不发送游戏输入';
const TEST_MESSAGE = '已授权单次买牌；请手动切换到测试对局（30 秒内有效）';

function validMs(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

async function loadReplay(path: string | undefined): Promise<unknown[]> {
    if (!path) return defaultReplay.frames;
    const info = await stat(path);
    if (!info.isFile() || info.size > 4 * 1024 * 1024) throw new Error('回放必须是 4 MiB 以内的 JSON 文件');
    const replay: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!isRecord(replay) || replay.schemaVersion !== SCHEMA_VERSION || !Array.isArray(replay.frames) || !replay.frames.length) {
        throw new Error('回放文件需要 schemaVersion: 1 和非空 frames 数组');
    }
    return replay.frames;
}

export class AiSession {
    private controller: AbortController | null = null;
    private state: AiSessionState = { phase: 'idle', message: '未启动', decisions: [] };

    constructor(private readonly publicRoot: string, private readonly sendState: (state: AiSessionState) => void) {}

    get active(): boolean { return this.controller !== null; }
    snapshot(): AiSessionState { return this.state; }

    start(options: AiOptions, paths: AiSelections, mode: SessionMode = 'simulation'): void {
        if (this.active) throw new Error('请先停止当前识别会话');
        if (mode === 'buy-test' && options.source !== 'window') throw new Error('单次买牌仅支持实时窗口');
        if (options.source !== 'replay') {
            if (process.platform !== 'win32') throw new Error('原生识别引擎目前仅支持 Windows');
            if (!paths.nativeExe || !paths.models) throw new Error('请先选择识别程序和模型目录');
            if (options.source === 'file' && !paths.image) throw new Error('请先选择图片');
        }
        if (options.brain === 'external' && (!paths.pythonExe || !paths.brainScript)) {
            throw new Error('请先选择可信的 Python 程序与大脑脚本');
        }

        const controller = new AbortController();
        this.controller = controller;
        this.publish({ phase: 'starting', mode, message: mode === 'buy-test' ? TEST_MESSAGE : '正在初始化', decisions: [] });
        void this.run(options, paths, controller, mode);
    }

    stop(): void {
        this.controller?.abort(new Error('已停止识别与决策'));
    }

    private publish(state: AiSessionState): void {
        this.state = state;
        this.sendState(state);
    }

    private async run(options: AiOptions, paths: AiSelections, controller: AbortController, mode: SessionMode): Promise<void> {
        const test = mode === 'buy-test';
        const deadline = test ? AbortSignal.timeout(BUY_TEST_MS) : undefined;
        const signal = deadline ? AbortSignal.any([controller.signal, deadline]) : controller.signal;
        let vision: LocalWorker | undefined;
        let brain: LocalWorker | undefined;
        let final: AiSessionState | undefined;
        let pendingTest: Omit<DecisionRecord, 'result'> | undefined;
        const decisions: DecisionRecord[] = [];
        try {
            const replay = options.source === 'replay' ? await loadReplay(paths.replay) : undefined;
            signal.throwIfAborted();
            const sessionId = randomUUID();
            const init = options.source === 'replay' ? undefined : visionOptions(options, this.publicRoot);
            let provider: AiSessionState['provider'];
            let providerMessage: string | undefined;
            if (init && paths.nativeExe && paths.models) {
                const args = ['--models', paths.models, '--provider', options.provider, '--capture', options.capture, '--device', String(options.device)];
                if (options.allowCpuFallback) args.push('--allow-cpu-fallback');
                if (test) args.push('--authorized-test-input');
                vision = new LocalWorker('识别引擎', paths.nativeExe, args, { captureStderr: true, cwd: dirname(paths.nativeExe) });
                const capabilities = await vision.request('hello', { sessionId, ...init }, 40_000, signal);
                if (!isRecord(capabilities) || !['cpu', 'directml', 'cuda'].includes(String(capabilities.provider))) {
                    throw new Error('识别程序未返回可用的推理 provider');
                }
                if (test && capabilities.testBuy !== true) throw new Error('所选识别程序不支持安全单步测试');
                provider = capabilities.provider as AiSessionState['provider'];
                providerMessage = typeof capabilities.fallback === 'string' ? capabilities.fallback.slice(0, 1024) : undefined;
                const exactProviderRequested = options.provider !== 'auto' && options.provider !== provider;
                if (exactProviderRequested && !(options.allowCpuFallback && provider === 'cpu')) throw new Error('识别程序未使用所选 provider');
            }
            if (options.brain === 'external' && paths.pythonExe && paths.brainScript) {
                brain = new LocalWorker('AI 大脑', paths.pythonExe, ['-u', paths.brainScript], { captureStderr: true, cwd: dirname(paths.brainScript) });
            }
            let previousResult: (DecisionRecord['result'] & { observationId: number }) | null = null;
            const rules = new Map<string, ReturnType<typeof championRules>>();
            const limit = replay?.length ?? (options.source === 'file' ? 1 : Infinity);
            const frameInterval = 1000 / options.fps;
            let nextPreviewAt = 0;
            let sawLiveFrame = false;
            for (let index = 0; index < limit; index++) {
                signal.throwIfAborted();
                const startedAt = performance.now();
                const observationId = index + 1;
                const frame = vision
                    ? await vision.request('observe', {
                        sessionId, observationId, imagePath: options.source === 'file' ? paths.image : undefined,
                        preview: startedAt >= nextPreviewAt,
                    }, 8_000, signal)
                    : replay?.[index];
                signal.throwIfAborted();
                if (!isRecord(frame)) throw new Error('识别引擎未返回观察帧');
                if (typeof frame.unavailable === 'string') {
                    const unavailable: AiSessionState = { phase: 'running', mode, message: frame.unavailable.slice(0, 1024), provider, decisions: [...decisions] };
                    if (test && sawLiveFrame) {
                        final = { ...unavailable, phase: 'completed', message: `单次授权已取消：${unavailable.message}` };
                        break;
                    }
                    this.publish(unavailable);
                    await sleep(Math.max(250, frameInterval - (performance.now() - startedAt)), undefined, { signal });
                    continue;
                }
                const observation = normalizeObservation(frame, sessionId, observationId, vision ? 'native' : 'replay');
                if (vision && (observation.source.provider !== provider || observation.source.season !== options.season ||
                    (options.source === 'file' ? observation.source.capture !== 'file' : !['dxgi', 'gdi'].includes(observation.source.capture)))) {
                    throw new Error('识别帧的 provider、赛季或截图来源与当前会话不符');
                }
                if (options.source === 'window') sawLiveFrame = true;
                const season = observation.source.season;
                if (brain && (season === 'S18' || season === 'S19') && !rules.has(season)) rules.set(season, championRules(season));
                const decision = brain
                    ? await brain.request('decide', { observation, previousResult, roster: season ? rules.get(season) : undefined }, 3_000, signal)
                    : decideExample(observation);
                signal.throwIfAborted();
                let result: DecisionResult = simulateDecision(decision, observation);
                const move = isRecord(decision) && isRecord(decision.action) ? decision.action : undefined;
                const action = typeof move?.type === 'string'
                    ? `${move.type}${move.type === 'buy' && typeof move.slot === 'string' ? ` ${move.slot}` : ''}`.slice(0, 80) : 'invalid';
                const record = { observationId, action, reason: isRecord(decision) && typeof decision.reason === 'string' ? decision.reason.slice(0, 240) : undefined };
                const finishTest = test && !(result.status === 'simulated' && result.code === 'wait');
                if (finishTest && result.status === 'simulated') {
                    if (!vision || move?.type !== 'buy') {
                        result = { status: 'rejected', code: 'test-only-buy' };
                    } else {
                        pendingTest = record;
                        const outcome = await vision.request('test-buy', {
                            sessionId, basedOnObservationId: observationId, slot: move.slot, expectedUnitId: move.expectedUnitId,
                        }, 4_000, signal);
                        if (!isRecord(outcome) || (outcome.status !== 'confirmed' && outcome.status !== 'unconfirmed' && outcome.status !== 'rejected') ||
                            typeof outcome.code !== 'string' || !/^[a-z-]{1,64}$/.test(outcome.code)) throw new Error('单步测试结果无效');
                        result = { status: outcome.status, code: outcome.code };
                        pendingTest = undefined;
                    }
                }
                previousResult = { observationId, ...result };
                decisions.unshift({ ...record, result });
                if (decisions.length > 12) decisions.pop();
                const preview = typeof frame.preview === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(frame.preview)
                    ? `data:image/jpeg;base64,${frame.preview}` : this.state.preview;
                if (preview && preview !== this.state.preview) nextPreviewAt = startedAt + 1000;
                const timings = isRecord(frame.timings) ? frame.timings : {};
                const notice = typeof frame.notice === 'string' ? frame.notice.slice(0, 1024) : undefined;
                const next: AiSessionState = {
                    phase: finishTest ? 'completed' : 'running', mode,
                    message: finishTest ? '单次授权已结束，不再发出输入' : notice ?? providerMessage ?? (test ? TEST_MESSAGE : SIMULATION_MESSAGE),
                    observation, preview,
                    provider, decisions: [...decisions], timings: {
                        captureMs: validMs(timings.captureMs), preprocessMs: validMs(timings.preprocessMs),
                        inferenceMs: validMs(timings.inferenceMs), postprocessMs: validMs(timings.postprocessMs),
                        endToEndMs: Math.round(performance.now() - startedAt),
                    },
                };
                if (finishTest) {
                    final = next;
                    break;
                }
                this.publish(next);
                if (index + 1 < limit) await sleep(Math.max(0, frameInterval - (performance.now() - startedAt)), undefined, { signal });
            }
            final ??= { ...this.state, phase: 'completed', message: this.state.message === SIMULATION_MESSAGE ? '分析完成（仅模拟）' : this.state.message };
        } catch (error) {
            const stopped = controller.signal.aborted;
            const expired = deadline?.aborted;
            if (pendingTest) decisions.unshift({ ...pendingTest, result: { status: 'unconfirmed', code: 'test-interrupted' } });
            final = {
                ...this.state, mode, phase: stopped ? 'stopped' : expired ? 'completed' : 'error', decisions: decisions.slice(0, 12),
                message: stopped ? '已停止识别与决策' : expired ? '单次授权已过期' : (error instanceof Error ? error.message : String(error)).slice(0, 2048),
            };
        } finally {
            brain?.close();
            vision?.close();
            this.controller = null;
            if (final) this.publish(final);
        }
    }
}
