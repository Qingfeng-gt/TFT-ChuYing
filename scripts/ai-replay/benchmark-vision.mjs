import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { LocalWorker } from '../../src-backend/ai/local-worker.mjs';
import { visionOptions } from '../../src-backend/ai/vision-options.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const maxSamples = 120;
const timingKeys = ['captureMs', 'preprocessMs', 'inferenceMs', 'postprocessMs', 'workerMs'];
const timeoutMs = 40_000;

function integer(value, min, max, key) {
    const parsed = Number(value);
    if (!/^\d+$/.test(value) || parsed < min || parsed > max) throw new Error(`${key} 需要 ${min} 到 ${max} 的整数`);
    return parsed;
}

async function capturedImages(path) {
    const info = await stat(path);
    if (!info.isFile() || info.size > 256 * 1024) throw new Error('采集清单必须是 256 KiB 以内的文件');
    return (await readFile(path, 'utf8')).split(/\r?\n/u).filter(Boolean).flatMap(line => {
        const record = JSON.parse(line);
        if (record.unavailable || typeof record.file !== 'string') return [];
        if (!/^frame-\d{1,3}\.png$/.test(record.file)) throw new Error('采集清单的图片名无效');
        return [resolve(dirname(path), record.file)];
    });
}

function distribution(values) {
    if (!values.length) return null;
    const ordered = values.toSorted((left, right) => left - right);
    const middle = Math.floor(ordered.length / 2);
    return {
        count: ordered.length,
        median: ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2,
        p95: ordered[Math.ceil(ordered.length * 0.95) - 1],
    };
}

async function emit(record, signal) {
    if (!process.stdout.write(`${JSON.stringify(record)}\n`)) await once(process.stdout, 'drain', { signal });
}

async function main(signal) {
    const { values } = parseArgs({ options: {
        help: { type: 'boolean' }, manifest: { type: 'string' }, image: { type: 'string', multiple: true, default: [] },
        live: { type: 'string' }, season: { type: 'string', default: 'S19' },
        provider: { type: 'string', multiple: true }, capture: { type: 'string', default: 'auto' },
        vision: { type: 'string', default: resolve(root, 'native/vision/.local/bin-directml/tft-vision.exe') },
        models: { type: 'string', default: resolve(root, 'native/vision/.local/models') },
        warmup: { type: 'string', default: '3' }, 'interval-ms': { type: 'string', default: '500' }, 'ocr-text': { type: 'boolean' },
    } });
    if (values.help) {
        console.log(`用法: npm run ai:benchmark -- (--manifest capture.ndjson | --image 图片 ... | --live 采样次数)
可选: --season S18|S19 --provider cpu|directml|cuda (可重复) --capture auto|dxgi|gdi
      --vision 程序 --models 目录 --warmup 3 --interval-ms 500 --ocr-text (仅图片)
只读，输出 NDJSON。图片默认按 CPU、DirectML 顺序运行；实时只接受一个 provider，默认 DirectML。`);
        return;
    }
    if (process.platform !== 'win32') throw new Error('此基准需要 Windows 原生识别引擎');
    if ([values.manifest !== undefined, values.image.length > 0, values.live !== undefined].filter(Boolean).length !== 1 || values.manifest === '') {
        throw new Error('请选择 --manifest、--image 或 --live 之一');
    }
    if (!['S18', 'S19'].includes(values.season) || !['auto', 'dxgi', 'gdi'].includes(values.capture)) {
        throw new Error('赛季或截图方式无效');
    }
    const live = values.live !== undefined;
    if (live && values['ocr-text']) throw new Error('--ocr-text 仅用于离线图片');
    const providers = [...new Set(values.provider ?? (live ? ['directml'] : ['cpu', 'directml']))];
    if (providers.some(provider => !['cpu', 'directml', 'cuda'].includes(provider)) || (live && providers.length !== 1)) {
        throw new Error('provider 无效或实时选择了多个 provider');
    }
    const warmup = integer(values.warmup, 0, 20, '--warmup');
    const interval = integer(values['interval-ms'], 250, 5000, '--interval-ms');
    const files = values.manifest ? await capturedImages(resolve(values.manifest)) : values.image.map(path => resolve(path));
    const count = live ? integer(values.live, 1, maxSamples, '--live') : files.length;
    if (!count || count > maxSamples) throw new Error(`需要 1 到 ${maxSamples} 张图片`);
    for (const file of files) if (!(await stat(file)).isFile()) throw new Error(`图片不是文件: ${file}`);

    const executable = resolve(values.vision);
    const options = visionOptions({ season: values.season, minConfidence: 0.88 }, resolve(root, 'public'));
    await emit({ type: 'run', source: live ? 'window' : 'file', season: values.season, warmup, count, providers }, signal);
    for (const provider of providers) {
        const worker = new LocalWorker('识别引擎', executable,
            ['--models', resolve(values.models), '--provider', provider, '--capture', values.capture],
            { captureStderr: true, cwd: dirname(executable) });
        try {
            const sessionId = randomUUID();
            const initialized = performance.now();
            const capabilities = await worker.request('hello', { sessionId, ...options }, timeoutMs, signal);
            if (capabilities.provider !== provider || capabilities.testBuy !== false) throw new Error('实际 provider 或只读能力不符');
            const initMs = performance.now() - initialized;
            const samples = [];
            let unavailable = 0;
            for (let index = 0; index < warmup + count; ++index) {
                if (live && index > 0) await sleep(interval, undefined, { signal });
                const imagePath = live ? undefined : files[Math.max(0, index - warmup)];
                const started = performance.now();
                const observation = await worker.request('observe', {
                    sessionId, observationId: index + 1, imagePath, ocrText: values['ocr-text'],
                }, timeoutMs, signal);
                const workerMs = performance.now() - started;
                if (index < warmup) continue;
                const timings = { ...observation.timings, workerMs };
                if (observation.unavailable || observation.notice) ++unavailable;
                else samples.push(timings);
                await emit({ type: 'sample', provider, sample: index - warmup + 1,
                    file: imagePath && basename(imagePath), workerMs, observation }, signal);
            }
            const timings = Object.fromEntries(timingKeys.map(key => [key, distribution(samples.map(sample => sample[key]).filter(Number.isFinite))]));
            await emit({ type: 'summary', provider, initMs, available: samples.length, unavailable, timings }, signal);
            if (!samples.length) process.exitCode = 2;
        } finally {
            worker.close();
        }
    }
}

const controller = new AbortController();
process.once('SIGINT', () => controller.abort(new Error('已停止基准测试')));
process.stdout.on('error', error => controller.abort(error));
await main(controller.signal).catch(error => {
    console.error(error.message);
    process.exitCode = controller.signal.aborted ? 130 : 1;
});
