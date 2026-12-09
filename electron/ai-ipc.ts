import { app, dialog, globalShortcut, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import Store from 'electron-store';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AiSession } from '../src-backend/ai/AiSession';
import { isRecord } from '../src-backend/ai/protocol.mjs';
import { DEFAULT_AI_OPTIONS, type AiOptions, type AiPath, type AiSelections } from '../src-backend/ai/types';
import { IpcChannel } from './protocol';
import { cloudCredentials } from './cloud-credentials';
import { CLOUD_CONNECTION_PROBE, requestCloudPlan } from '../src-backend/ai/cloud-brain';
import { takeoverState } from '../src-backend/ai/takeover-state';

const STOP_ACCELERATOR = 'CommandOrControl+Shift+F10';
const FILES: Record<AiPath, { label: string; extensions: string[] }> = {
    nativeExe: { label: '选择可信的原生识别程序', extensions: ['exe'] },
    models: { label: '选择 PP-OCR 模型目录', extensions: [] },
    image: { label: '选择游戏截图', extensions: ['png', 'bmp', 'jpg', 'jpeg'] },
    replay: { label: '选择状态回放', extensions: ['json'] },
    pythonExe: { label: '选择可信的 Python 可执行程序', extensions: process.platform === 'win32' ? ['exe'] : [] },
    brainScript: { label: '选择可信的大脑脚本（将执行此脚本）', extensions: ['py'] },
};

function choice<T extends string>(value: unknown, choices: readonly T[], name: string): T {
    const selected = choices.find(option => option === value);
    if (selected === undefined) throw new Error(`${name} 设置无效`);
    return selected;
}

function readOptions(value: unknown): AiOptions {
    if (!isRecord(value) || typeof value.fps !== 'number' || !Number.isInteger(value.fps) || value.fps < 1 || value.fps > 5 ||
        typeof value.minConfidence !== 'number' || !Number.isFinite(value.minConfidence) || value.minConfidence < 0.8 || value.minConfidence > 0.99 ||
        typeof value.device !== 'number' || !Number.isInteger(value.device) || value.device < 0 || value.device > 31 ||
        typeof value.allowCpuFallback !== 'boolean') throw new Error('识别会话设置无效');
    return {
        source: choice(value.source, ['replay', 'file', 'window'], '输入来源'),
        provider: choice(value.provider, ['auto', 'cpu', 'directml', 'cuda'], '推理 provider'),
        capture: choice(value.capture, ['auto', 'dxgi', 'gdi'], '截图后端'),
        brain: choice(value.brain, ['builtin', 'external'], '大脑'),
        season: choice(value.season, ['S18', 'S19'], '赛季'),
        fps: value.fps, minConfidence: value.minConfidence, device: value.device, allowCpuFallback: value.allowCpuFallback,
    };
}

export function registerAiIpc(getWindow: () => BrowserWindow | null, legacyRunning: () => boolean) {
    const settings = new Store<{ options: AiOptions; paths: AiSelections }>({ name: 'ai-lab', defaults: { options: DEFAULT_AI_OPTIONS, paths: {} } });
    const publicRoot = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'public');
    const session = new AiSession(publicRoot, state => {
        const window = getWindow();
        if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(IpcChannel.AI_STATE, state);
    });
    let confirmation: AbortController | undefined;
    let cloudProbe: AbortController | undefined;
    const cloud = cloudCredentials;
    const stop = () => {
        confirmation?.abort();
        session.stop();
        cloudProbe?.abort();
    };
    const busy = () => session.active || confirmation !== undefined || cloudProbe !== undefined;
    const hotkey = globalShortcut.register(STOP_ACCELERATOR, stop);
    const packagedView = pathToFileURL(join(__dirname, '../renderer/index.html')).href;

    const trustedWindow = (event: IpcMainInvokeEvent): BrowserWindow => {
        const window = getWindow();
        const frame = event.senderFrame;
        if (!window || event.sender !== window.webContents || !frame || frame.parent !== null) throw new Error('无权操作识别实验');
        const actual = new URL(frame.url);
        actual.hash = '';
        const devUrl = process.env.ELECTRON_RENDERER_URL;
        if (devUrl ? actual.origin !== new URL(devUrl).origin : actual.href !== packagedView) throw new Error('无权操作识别实验');
        return window;
    };

    const selectedPaths = (): AiSelections => {
        const paths = { ...settings.get('paths') };
        if (!app.isPackaged && (!paths.nativeExe || !paths.models)) {
            const root = join(app.getAppPath(), 'native', 'vision', '.local');
            const selected = join(root, 'selected-runtime.txt');
            const variant = existsSync(selected) && readFileSync(selected, 'utf8').trim() === 'cpu' ? 'cpu' : 'directml';
            const nativeExe = join(root, `bin-${variant}`, 'tft-vision.exe');
            const models = join(root, 'models');
            if (!paths.nativeExe && existsSync(nativeExe)) paths.nativeExe = nativeExe;
            if (!paths.models && existsSync(models)) paths.models = models;
        }
        return paths;
    };

    ipcMain.handle(IpcChannel.AI_GET, event => {
        trustedWindow(event);
        return { options: { ...DEFAULT_AI_OPTIONS, ...settings.get('options') }, paths: selectedPaths(), state: session.snapshot(), hotkey,
            cloud: cloud.profile(), takeover: takeoverState.snapshot() };
    });
    ipcMain.handle(IpcChannel.AI_PICK, async (event, key: AiPath) => {
        const window = trustedWindow(event);
        if (busy() || typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(FILES, key)) throw new Error('当前无法更改选项');
        const spec = FILES[key];
        const reply = await dialog.showOpenDialog(window, {
            title: spec.label,
            properties: key === 'models' ? ['openDirectory'] : ['openFile'],
            filters: spec.extensions.length ? [{ name: spec.label, extensions: spec.extensions }] : undefined,
        });
        if (reply.canceled || !reply.filePaths[0]) return selectedPaths();
        if (busy()) throw new Error('请先停止当前识别会话');
        const file = reply.filePaths[0];
        if (spec.extensions.length && !spec.extensions.includes(extname(file).slice(1).toLowerCase())) throw new Error('文件类型不匹配');
        settings.set('paths', { ...settings.get('paths'), [key]: file });
        return selectedPaths();
    });
    ipcMain.handle(IpcChannel.AI_SAVE_OPTIONS, (event, rawOptions: unknown) => {
        trustedWindow(event);
        if (busy()) throw new Error('请先停止当前识别会话');
        settings.set('options', readOptions(rawOptions));
    });
    ipcMain.handle(IpcChannel.AI_START, (event, rawOptions: unknown) => {
        trustedWindow(event);
        if (busy()) throw new Error('请先停止当前识别会话');
        if (legacyRunning()) throw new Error('请先停止原版挂机或等待调试操作完成');
        const options = readOptions(rawOptions);
        session.start(options, selectedPaths());
        settings.set('options', options);
        return session.snapshot();
    });
    ipcMain.handle(IpcChannel.AI_TEST_BUY, async (event, rawOptions: unknown) => {
        const window = trustedWindow(event);
        if (busy() || legacyRunning()) throw new Error('请先停止其他识别或挂机会话');
        if (!hotkey) throw new Error('无法注册急停快捷键，不能授权真实输入');
        const options = readOptions(rawOptions);
        const paths = selectedPaths();
        if (process.platform !== 'win32' || options.source !== 'window' || !paths.nativeExe || !paths.models) {
            throw new Error('请先选择 Windows 原生窗口识别程序和模型目录');
        }
        const controller = new AbortController();
        confirmation = controller;
        try {
            const reply = await dialog.showMessageBox(window, {
                type: 'warning', title: '真实输入授权', message: '允许 AI 在已获授权的测试对局里尝试买一张牌？',
                detail: '仅限 1280×720 标准布局的一次左键购买，不排队、不刷新、不升级。确认后手动切到测试对局；30 秒后失效。按 Ctrl+Shift+F10 可立即取消。',
                buttons: ['取消', '授权一次'], cancelId: 0, defaultId: 0, noLink: true, signal: controller.signal,
            });
            if (reply.response !== 1 || controller.signal.aborted || window.isDestroyed()) return;
            trustedWindow(event);
            if (legacyRunning()) throw new Error('请先停止原版挂机或等待调试操作完成');
            session.start(options, paths, 'buy-test');
        } finally {
            confirmation = undefined;
        }
    });
    ipcMain.handle(IpcChannel.AI_STOP, event => {
        trustedWindow(event);
        stop();
    });
    ipcMain.handle(IpcChannel.CLOUD_SAVE, (event, raw: unknown) => {
        trustedWindow(event);
        if (busy()) throw new Error('请先停止当前会话');
        return cloud.save(raw);
    });
    ipcMain.handle(IpcChannel.CLOUD_CLEAR_KEY, event => {
        trustedWindow(event);
        if (busy()) throw new Error('请先停止当前会话');
        return cloud.clear();
    });
    ipcMain.handle(IpcChannel.CLOUD_TEST, async event => {
        trustedWindow(event);
        if (busy()) throw new Error('请先停止当前会话');
        const config = cloud.read();
        const controller = new AbortController();
        cloudProbe = controller;
        try { await requestCloudPlan(config.settings, config.apiKey, CLOUD_CONNECTION_PROBE, controller.signal, 15_000); }
        finally { cloudProbe = undefined; }
    });
    return {
        get active() { return busy(); },
        stop,
        close() {
            stop();
            if (hotkey) globalShortcut.unregister(STOP_ACCELERATOR);
        },
    };
}
