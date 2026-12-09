/* eslint-disable react-refresh/only-export-components -- 本文件同时导出 Provider、hook 和展示用常量，拆分会增加无谓的跨文件耦合 */
import {createContext, useContext, useEffect, useRef, useState, type ReactNode} from 'react';
import {DEFAULT_AI_OPTIONS, type AiOptions, type AiPath, type AiSelections, type AiSessionState} from '../../src-backend/ai/types';
import {DEEPSEEK_DEFAULTS, type CloudDraft, type CloudProfile} from '../../src-backend/ai/cloud-types';
import type {AiTakeoverState} from '../../src-backend/ai/takeover-types';

const INITIAL_TAKEOVER: AiTakeoverState = {phase: 'idle', message: '未启动', history: []};

export const aiSourceNames = {window: 'TFT 窗口', file: '图片文件', replay: '状态回放'};
export const aiBrainNames = {builtin: '内置示例规则', external: '自定义 Python'};
export const aiProviderNames = {auto: '自动', cpu: 'CPU', directml: 'DirectML', cuda: 'CUDA', unknown: '未知'};

type Request = 'pick' | 'save' | 'start' | 'testBuy' | 'saveCloud' | 'clearCloud' | 'testCloud';

function useAiController() {
    const [view, setView] = useState<'legacy' | 'ai'>('legacy');
    const [options, setOptions] = useState<AiOptions>(DEFAULT_AI_OPTIONS);
    const [savedOptions, setSavedOptions] = useState<AiOptions>(DEFAULT_AI_OPTIONS);
    const [paths, setPaths] = useState<AiSelections>({});
    const [state, setState] = useState<AiSessionState>({phase: 'idle', message: '未启动', decisions: []});
    const [cloud, setCloud] = useState<CloudProfile>({...DEEPSEEK_DEFAULTS, hasKey: false, storageAvailable: false});
    const [takeover, setTakeover] = useState<AiTakeoverState>(INITIAL_TAKEOVER);
    const [cloudTested, setCloudTested] = useState(false);
    const [hotkey, setHotkey] = useState(false);
    const [ready, setReady] = useState(false);
    const [error, setError] = useState('');
    const [request, setRequest] = useState<Request | null>(null);
    const currentRequest = useRef<Request | null>(null);
    const simBusy = request === 'start' || request === 'testBuy' || state.phase === 'starting' || state.phase === 'running';
    const busy = simBusy;

    useEffect(() => {
        let mounted = true;
        let receivedState = false;
        let receivedTakeover = false;
        const unsubscribe = window.aiLab.onState(next => {
            receivedState = true;
            if (mounted) setState(next);
        });
        const unsubscribeTakeover = window.aiLab.onTakeoverState(next => {
            receivedTakeover = true;
            if (mounted) setTakeover(next);
        });
        window.aiLab.get().then(config => {
            if (!mounted) return;
            setOptions(config.options);
            setSavedOptions(config.options);
            setPaths(config.paths);
            if (!receivedState) setState(config.state);
            if (!receivedTakeover) setTakeover(config.takeover);
            setCloud(config.cloud);
            setHotkey(config.hotkey);
            setReady(true);
        }).catch((reason: Error) => { if (mounted) setError(reason.message); });
        return () => { mounted = false; unsubscribe(); unsubscribeTakeover(); };
    }, []);

    const update = <Key extends keyof AiOptions>(key: Key, next: AiOptions[Key]) => {
        setOptions(current => ({...current, [key]: next}));
    };

    const run = async (kind: Request, operation: () => Promise<unknown>) => {
        if (busy || currentRequest.current) return false;
        currentRequest.current = kind;
        setRequest(kind);
        setError('');
        try {
            await operation();
            return true;
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : String(reason));
            return false;
        } finally {
            currentRequest.current = null;
            setRequest(null);
        }
    };

    const missing = [
        ...(options.source !== 'replay' ? [!paths.nativeExe && '原生识别程序', !paths.models && '模型目录'] : []),
        options.source === 'file' && !paths.image && '截图文件',
        ...(options.brain === 'external' ? [!paths.pythonExe && 'Python 程序', !paths.brainScript && '策略脚本'] : []),
    ].filter(Boolean).join('、');
    const dirty = (Object.keys(options) as (keyof AiOptions)[]).some(key => options[key] !== savedOptions[key]);

    return {
        view, setView, options, paths, state, cloud, takeover, hotkey, ready, error, busy, simBusy, request, missing, dirty, update, cloudTested,
        pick: (key: AiPath) => run('pick', async () => { setPaths(await window.aiLab.pick(key)); }),
        save: () => run('save', async () => { await window.aiLab.saveOptions(options); setSavedOptions(options); }),
        start: () => run('start', async () => { await window.aiLab.start(options); setSavedOptions(options); }),
        testBuy: () => run('testBuy', () => {
            setView('ai');
            return window.aiLab.testBuy(options);
        }),
        saveCloud: (draft: CloudDraft) => run('saveCloud', async () => {
            setCloud(await window.aiLab.saveCloud(draft));
            setCloudTested(false);
        }),
        clearCloudKey: () => run('clearCloud', async () => {
            setCloud(await window.aiLab.clearCloudKey());
            setCloudTested(false);
        }),
        testCloud: () => run('testCloud', async () => {
            setCloudTested(false);
            await window.aiLab.testCloud();
            setCloudTested(true);
        }),
        stop: () => {
            setError('');
            void window.aiLab.stop().catch((reason: Error) => setError(reason.message));
        },
    };
}

const AiLabContext = createContext<ReturnType<typeof useAiController> | null>(null);

export function AiLabProvider({children}: {children: ReactNode}) {
    const controller = useAiController();
    return <AiLabContext.Provider value={controller}>{children}</AiLabContext.Provider>;
}

export function useAiLab() {
    const controller = useContext(AiLabContext);
    if (!controller) throw new Error('AiLabProvider missing');
    return controller;
}
