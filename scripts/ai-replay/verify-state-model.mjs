/**
 * 运行权威状态模型离线验收。
 * GameStateManager 会通过 Logger 间接依赖 electron；这里用 esbuild 把 electron
 * 指向最小桩，再在 Node 里执行测试入口，不启动 Electron。
 */
import {build} from 'esbuild';
import {fileURLToPath, pathToFileURL} from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmpDir = path.join(here, '.tmp');
const outfile = path.join(tmpDir, 'state-model.test.mjs');

fs.mkdirSync(tmpDir, {recursive: true});
try {
    await build({
        entryPoints: [path.join(here, 'state-model.test-entry.ts')],
        outfile,
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node20',
        alias: {electron: path.join(here, 'electron-stub.mjs')},
        logLevel: 'silent',
    });
    await import(pathToFileURL(outfile).href);
} finally {
    fs.rmSync(tmpDir, {recursive: true, force: true});
}
