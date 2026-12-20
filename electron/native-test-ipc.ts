/**
 * 原生识别测试 IPC
 *
 * 选择 / 截取一张截图后，调用 native/vision/board/test_frame.py：
 * 占位检测 + 英雄分类 + 装备分类，返回 JSON 和叠框图。
 * 仅在开发版可用：需要本机 Python、onnxruntime、numpy、pillow 和源码脚本。
 *
 * test_frame.py 以 --serve 常驻运行：Python、OCR 模型、分类器和原生 exe
 * 只初始化一次，多次「运行识别」复用同一批进程。
 */

import { app, dialog, ipcMain, type BrowserWindow, type OpenDialogOptions } from 'electron';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { NativeTestMode, NativeTestResult, ReviewRequest, ReviewReply } from '../src-backend/native-test/types';
import { createTrainer } from './native-training';
import { IpcChannel } from './protocol';

const RUN_TIMEOUT_MS = 120_000;

interface Pending {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
}

export function registerNativeTestIpc(getWindow: () => BrowserWindow | null) {
    const tempDir = join(app.getPath('temp'), 'tft-native-test');
    const boardDir = join(app.getAppPath(), 'native', 'vision', 'board');
    const scriptFor = (mode: NativeTestMode) => join(boardDir, mode === 'video' ? 'video_frame.py' : 'test_frame.py');
    let workerMode: NativeTestMode = 'default';
    let worker: ChildProcessWithoutNullStreams | null = null;
    let stdoutBuffer = '';
    let stderrTail = '';
    let sequence = 0;
    const pending = new Map<number, Pending>();

    const rejectAll = (error: Error) => {
        for (const [id, entry] of pending) {
            pending.delete(id);
            clearTimeout(entry.timer);
            entry.reject(error);
        }
    };

    const killWorker = () => {
        const child = worker;
        worker = null;
        stdoutBuffer = '';
        if (!child) return;
        try {
            if (process.platform === 'win32' && child.pid) {
                // 原生 exe 是 Python 的子进程，必须按进程树结束，避免残留 OCR 进程。
                execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => undefined);
            } else {
                child.kill('SIGKILL');
            }
        } catch {
            // 退出阶段忽略清理错误
        }
        rejectAll(new Error('识别进程已重启'));
    };

    const trainer = createTrainer(app.getAppPath(), () => {
        if (pending.size) throw new Error('请等待识别完成再切换模型');
        killWorker();
    });
    ipcMain.handle(IpcChannel.NATIVE_TEST_TRAINING, (_event, action) => {
        if (app.isPackaged) throw new Error('本地训练仅在开发版可用');
        return trainer.handle(action);
    });

    const ensureWorker = (mode: NativeTestMode): ChildProcessWithoutNullStreams => {
        if (worker && worker.exitCode === null && !worker.killed && workerMode === mode) return worker;
        if (pending.size) throw new Error('请等待识别完成再切换模式');
        killWorker();
        workerMode = mode;
        const python = process.env.PYTHON || 'python';
        const child = spawn(python, ['-X', 'utf8', '-B', scriptFor(mode), '--serve'], {
            cwd: app.getAppPath(),
            env: mode === 'video' ? process.env : trainer.environment(),
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        worker = child;
        stdoutBuffer = '';
        stderrTail = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');

        child.stdout.on('data', (chunk: string) => {
            if (worker !== child) return;
            stdoutBuffer += chunk;
            let newline: number;
            while ((newline = stdoutBuffer.indexOf('\n')) >= 0) {
                const line = stdoutBuffer.slice(0, newline).trim();
                stdoutBuffer = stdoutBuffer.slice(newline + 1);
                if (!line) continue;
                let message: { id?: number; result?: unknown; error?: string };
                try {
                    message = JSON.parse(line);
                } catch {
                    continue;
                }
                const entry = message.id === undefined ? undefined : pending.get(Number(message.id));
                if (!entry) continue;
                pending.delete(Number(message.id));
                clearTimeout(entry.timer);
                if (message.error) entry.reject(new Error(message.error));
                else entry.resolve(message.result);
            }
        });

        child.stderr.on('data', (chunk: string) => {
            if (worker !== child) return;
            stderrTail = (stderrTail + chunk).slice(-4000);
        });

        child.on('error', error => {
            if (worker !== child) return;
            worker = null;
            rejectAll(new Error(`无法启动识别进程: ${error.message}`));
        });

        child.on('exit', (code, signal) => {
            // killWorker 已经清空 worker 并拒绝过请求；迟到的 exit 不能再影响新进程的请求。
            if (worker !== child) return;
            worker = null;
            const detail = stderrTail.trim() || `退出码 ${code ?? signal ?? '未知'}`;
            rejectAll(new Error(`识别进程已退出: ${detail.slice(0, 1000)}`));
        });

        return child;
    };

    /** 选图 / 截图后提前拉起进程，用户点「运行识别」时模型已经加载好。 */
    const warmWorker = (mode: NativeTestMode) => {
        if (app.isPackaged || worker) return;
        try {
            ensureWorker(mode);
        } catch {
            // Python 不可用时留到运行阶段再报错
        }
    };

    ipcMain.handle(IpcChannel.NATIVE_TEST_PICK, async (_event, mode: NativeTestMode = 'default'): Promise<{ path?: string; error?: string }> => {
        try {
            const window = getWindow();
            const defaultPath = join(app.getAppPath(), 'native', 'vision', 'board', 'eval', 'images');
            const options: OpenDialogOptions = {
                title: mode === 'video' ? '选择 TFT 截图或本地录像' : '选择一张 TFT 截图',
                defaultPath: existsSync(defaultPath) ? defaultPath : app.getPath('pictures'),
                properties: ['openFile'],
                filters: mode === 'video'
                    ? [{name: '截图或录像', extensions: ['png', 'jpg', 'jpeg', 'bmp', 'mp4', 'mov', 'mkv', 'webm']}]
                    : [{name: '截图', extensions: ['png', 'jpg', 'jpeg', 'bmp']}],
            };
            const reply = window
                ? await dialog.showOpenDialog(window, options)
                : await dialog.showOpenDialog(options);
            if (reply.canceled || !reply.filePaths[0]) return {};
            warmWorker(mode);
            return {path: reply.filePaths[0]};
        } catch (error) {
            return {error: error instanceof Error ? error.message : String(error)};
        }
    });

    ipcMain.handle(IpcChannel.NATIVE_TEST_CAPTURE, async (_event, mode: NativeTestMode = 'default'): Promise<{ path?: string; error?: string }> => {
        try {
            const module = await import('../src-backend/utils/TftWindowCapture.ts');
            const result = await module.tftWindowCapture.capture(tempDir);
            warmWorker(mode);
            return {path: result.filePath};
        } catch (error) {
            return {error: error instanceof Error ? error.message : String(error)};
        }
    });

    const requestWorker = (payload: Record<string, unknown>, mode: NativeTestMode) => {
        const child = ensureWorker(mode);
        const id = ++sequence;

        return new Promise<unknown>((resolve, reject) => {
            const timer = setTimeout(() => {
                pending.delete(id);
                reject(new Error(`识别超时（${RUN_TIMEOUT_MS / 1000} 秒）`));
                killWorker();
            }, RUN_TIMEOUT_MS);
            pending.set(id, {resolve, reject, timer});
            try {
                child.stdin.write(JSON.stringify({id, ...payload}) + '\n');
            } catch (error) {
                pending.delete(id);
                clearTimeout(timer);
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
    };

    ipcMain.handle(IpcChannel.NATIVE_TEST_REVIEW, async (_event, review: ReviewRequest): Promise<ReviewReply> => {
        if (app.isPackaged || !worker || !review) throw new Error('请先重新识别截图');
        if (workerMode === 'video') throw new Error('录像增强只读，不能写入纠错库');
        return await requestWorker({review}, workerMode) as ReviewReply;
    });

    ipcMain.handle(IpcChannel.NATIVE_TEST_RUN, async (
        _event, imagePath: string, mode: NativeTestMode = 'default', seconds?: number,
    ): Promise<NativeTestResult> => {
        if (typeof imagePath !== 'string' || !existsSync(imagePath)) throw new Error('请选择有效的截图');
        if (mode !== 'default' && mode !== 'video') throw new Error('未知的识别模式');
        if (seconds !== undefined && (!Number.isFinite(seconds) || seconds < 0)) throw new Error('录像秒数无效');
        if (app.isPackaged || !existsSync(scriptFor(mode))) {
            throw new Error(`原生识别测试页仅在开发版可用，需要 Python 和 ${scriptFor(mode)}`);
        }
        await mkdir(tempDir, {recursive: true});
        const output = join(tempDir, `${Date.now()}-annotated.jpg`);
        const result = await requestWorker({imagePath, out: output, topk: 5, seconds}, mode) as NativeTestResult;

        const annotatedPath = result.annotated;
        result.annotatedPath = annotatedPath;
        try {
            const image = await readFile(annotatedPath);
            result.annotated = `data:image/jpeg;base64,${image.toString('base64')}`;
        } catch {
            result.annotated = '';
        }
        return result;
    });

    return {
        get available() { return !app.isPackaged && existsSync(scriptFor('default')); },
        close: () => { trainer.close(); killWorker(); },
    };
}
