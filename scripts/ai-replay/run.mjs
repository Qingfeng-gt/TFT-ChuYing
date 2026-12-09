import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { LocalWorker } from '../../src-backend/ai/local-worker.mjs';
import { decideExample, isRecord, normalizeObservation, SCHEMA_VERSION, simulateDecision } from '../../src-backend/ai/protocol.mjs';

const DEFAULT_REPLAY = new URL('./example.json', import.meta.url);
const MAX_REPLAY_BYTES = 4 * 1024 * 1024;

async function readReplay(file) {
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_REPLAY_BYTES) throw new Error('回放必须是 4 MiB 以内的 JSON 文件');
    const replay = JSON.parse(await readFile(file, 'utf8'));
    if (!isRecord(replay) || replay.schemaVersion !== SCHEMA_VERSION || !Array.isArray(replay.frames) || !replay.frames.length) {
        throw new Error('回放需要 schemaVersion: 1 和非空 frames 数组');
    }
    return replay.frames;
}

async function main(signal) {
    const { values } = parseArgs({
        options: {
            help: { type: 'boolean' },
            replay: { type: 'string' },
            vision: { type: 'string' },
            'vision-arg': { type: 'string', multiple: true, default: [] },
            image: { type: 'string', multiple: true, default: [] },
            brain: { type: 'string' },
            'brain-arg': { type: 'string', multiple: true, default: [] },
            'timeout-ms': { type: 'string', default: '5000' },
        },
    });
    if (values.help) {
        console.log(`用法: node scripts/ai-replay/run.mjs [--replay 文件 | --vision 程序 --image 图片 ...]
可选: --vision-arg 参数 ... --brain 程序 --brain-arg 参数 ... --timeout-ms 5000
未指定输入时使用内置回放。仅模拟，不启动游戏或发送鼠标输入。`);
        return;
    }
    if (values.vision === '' || values.brain === '' || values.replay === '' || values.image.includes('')) {
        throw new Error('程序、回放和图片路径不能为空');
    }
    const imagePaths = values.image.map(path => resolve(path));
    if (values.vision ? values.replay !== undefined || !imagePaths.length : imagePaths.length || values['vision-arg'].length) {
        throw new Error('请选择 --replay，或配对使用 --vision 和 --image');
    }
    if (!values.brain && values['brain-arg'].length) throw new Error('--brain-arg 需要配合 --brain');
    const timeoutMs = Number(values['timeout-ms']);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
        throw new Error('--timeout-ms 必须是 1 到 120000 的整数');
    }
    for (const path of imagePaths) {
        if (!(await stat(path)).isFile()) throw new Error(`图片路径不是文件: ${path}`);
    }
    const inputs = values.vision ? imagePaths : await readReplay(values.replay ?? DEFAULT_REPLAY);
    signal.throwIfAborted();

    const sessionId = randomUUID();
    let previousResult = null;
    let vision;
    let brain;
    try {
        if (values.vision) vision = new LocalWorker('识别引擎', values.vision, values['vision-arg']);
        if (values.brain) brain = new LocalWorker('AI 大脑', values.brain, values['brain-arg']);

        for (const [index, input] of inputs.entries()) {
            signal.throwIfAborted();
            const observationId = index + 1;
            const frame = vision
                ? await vision.request('observe', { sessionId, observationId, imagePath: input }, timeoutMs, signal)
                : input;
            const observation = normalizeObservation(frame, sessionId, observationId, vision ? 'external' : 'replay');
            const decision = brain
                ? await brain.request('decide', { observation, previousResult }, timeoutMs, signal)
                : decideExample(observation);
            signal.throwIfAborted();
            const result = simulateDecision(decision, observation);
            previousResult = { observationId, ...result };
            if (!process.stdout.write(`${JSON.stringify({ observation, decision, result })}\n`)) {
                await once(process.stdout, 'drain', { signal });
            }
        }
    } finally {
        brain?.close();
        vision?.close();
    }
}

const controller = new AbortController();
process.once('SIGINT', () => controller.abort(new Error('已中止离线会话')));
process.stdout.on('error', error => controller.abort(error));
await main(controller.signal).catch(error => {
    console.error(error.message);
    process.exitCode = controller.signal.aborted ? 130 : 1;
});
