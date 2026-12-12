/**
 * 原生识别测试 IPC
 *
 * 选择 / 截取一张截图后，调用 native/vision/board/test_frame.py：
 * 占位检测 + 英雄分类 + 装备分类，返回 JSON 和叠框图。
 * 仅在开发版可用：需要本机 Python、onnxruntime、numpy、pillow 和源码脚本。
 */

import { app, dialog, ipcMain, type BrowserWindow, type OpenDialogOptions } from 'electron';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { NativeTestResult } from '../src-backend/native-test/types';
import { IpcChannel } from './protocol';

const RUN_TIMEOUT_MS = 120_000;

export function registerNativeTestIpc(getWindow: () => BrowserWindow | null) {
    const tempDir = join(app.getPath('temp'), 'tft-native-test');
    const script = join(app.getAppPath(), 'native', 'vision', 'board', 'test_frame.py');

    ipcMain.handle(IpcChannel.NATIVE_TEST_PICK, async (): Promise<{ path?: string; error?: string }> => {
        try {
            const window = getWindow();
            const defaultPath = join(app.getAppPath(), 'native', 'vision', 'board', 'eval', 'images');
            const options: OpenDialogOptions = {
                title: '选择一张 TFT 截图',
                defaultPath: existsSync(defaultPath) ? defaultPath : app.getPath('pictures'),
                properties: ['openFile'],
                filters: [{name: '截图', extensions: ['png', 'jpg', 'jpeg', 'bmp']}],
            };
            const reply = window
                ? await dialog.showOpenDialog(window, options)
                : await dialog.showOpenDialog(options);
            if (reply.canceled || !reply.filePaths[0]) return {};
            return {path: reply.filePaths[0]};
        } catch (error) {
            return {error: error instanceof Error ? error.message : String(error)};
        }
    });

    ipcMain.handle(IpcChannel.NATIVE_TEST_CAPTURE, async (): Promise<{ path?: string; error?: string }> => {
        try {
            const module = await import('../src-backend/utils/TftWindowCapture.ts');
            const result = await module.tftWindowCapture.capture(tempDir);
            return {path: result.filePath};
        } catch (error) {
            return {error: error instanceof Error ? error.message : String(error)};
        }
    });

    ipcMain.handle(IpcChannel.NATIVE_TEST_RUN, async (_event, imagePath: string): Promise<NativeTestResult> => {
        if (typeof imagePath !== 'string' || !existsSync(imagePath)) throw new Error('请选择有效的截图');
        if (app.isPackaged || !existsSync(script)) {
            throw new Error('原生识别测试页仅在开发版可用（需要 Python 和 native/vision/board/test_frame.py）');
        }
        await mkdir(tempDir, {recursive: true});
        const output = join(tempDir, `${Date.now()}-annotated.jpg`);
        const python = process.env.PYTHON || 'python';
        const args = ['-X', 'utf8', '-B', script, imagePath, '--out', output, '--topk', '5'];

        const result = await new Promise<NativeTestResult>((resolve, reject) => {
            const child = spawn(python, args, {
                cwd: app.getAppPath(),
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            let stdout = '';
            let stderr = '';
            let settled = false;
            const finish = (error?: Error, value?: NativeTestResult) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (error) reject(error);
                else resolve(value!);
            };
            const timer = setTimeout(() => {
                child.kill();
                finish(new Error(`识别超时（${RUN_TIMEOUT_MS / 1000} 秒）`));
            }, RUN_TIMEOUT_MS);
            child.stdout.setEncoding('utf8');
            child.stderr.setEncoding('utf8');
            child.stdout.on('data', chunk => { stdout += chunk; });
            child.stderr.on('data', chunk => { stderr += chunk; });
            child.on('error', error => finish(new Error(`无法启动 Python: ${error.message}`)));
            child.on('close', code => {
                if (code !== 0) {
                    finish(new Error((stderr.trim() || `Python 退出码 ${code}`).slice(0, 2000)));
                    return;
                }
                try {
                    const start = stdout.indexOf('{');
                    const end = stdout.lastIndexOf('}');
                    if (start < 0 || end <= start) throw new Error('识别脚本没有返回 JSON');
                    const parsed = JSON.parse(stdout.slice(start, end + 1)) as NativeTestResult;
                    finish(undefined, parsed);
                } catch (error) {
                    finish(new Error(`解析识别结果失败: ${error instanceof Error ? error.message : error}\n${stderr.slice(0, 1000)}`));
                }
            });
        });

        try {
            const image = await readFile(output);
            result.annotated = `data:image/jpeg;base64,${image.toString('base64')}`;
        } catch {
            result.annotated = '';
        }
        result.annotatedPath = output;
        return result;
    });

    return {
        get available() { return !app.isPackaged && existsSync(script); },
    };
}
