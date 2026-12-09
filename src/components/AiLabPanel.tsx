import {Link} from 'react-router-dom';
import styled from 'styled-components';
import {useEffect, useState, type ReactNode} from 'react';
import {RoutePath} from '../constants/routes';
import {aiBrainNames, aiProviderNames, aiSourceNames, useAiLab} from '../hooks/useAiLab';
import {hextechButtonDanger, hextechButtonGhost, hextechButtonGold, hextechSectionTitle} from '../styles/hextech';
import {ActionButton, NumberInput, SelectWrapper, SettingInfo, SettingItem, SettingText} from './SettingsControls';
import type {AiOptions, AiPath, AiSessionState, NumberField} from '../../src-backend/ai/types';
import {DEEPSEEK_DEFAULTS, type CloudSettings} from '../../src-backend/ai/cloud-types';
import {settingsStore} from '../stores/settingsStore';

const Fields = styled.fieldset`
  border: 0;
  padding: 0;
  margin: 0;
  min-width: 0;

  &:disabled select, &:disabled input { opacity: 0.6; cursor: not-allowed; }
  input[type='checkbox'] { accent-color: ${props => props.theme.colors.gold}; }
`;

const Row = styled(SettingItem)`
  gap: 12px;

  ${SettingInfo} { min-width: 0; }
`;

const FileControl = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: 55%;

  span {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    color: ${props => props.theme.colors.textSecondary};
    font-size: ${props => props.theme.fontSizes.small};
  }
  button { flex-shrink: 0; }
`;

const Disclosure = styled.details`
  border-top: 1px solid ${props => props.theme.colors.divider};
  margin-top: ${props => props.theme.spacing.medium};
  padding-top: ${props => props.theme.spacing.medium};

  summary {
    cursor: pointer;
    color: ${props => props.theme.colors.goldBright};
    font-size: ${props => props.theme.fontSizes.small};
    font-weight: 600;
  }
  &[open] > summary { margin-bottom: ${props => props.theme.spacing.medium}; }
`;

const Footer = styled.div`
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
  margin-top: ${props => props.theme.spacing.medium};
`;

const HomeLink = styled(Link)`
  ${hextechButtonGhost};
  text-decoration: none;
`;
const SaveButton = styled.button`${hextechButtonGold};`;
const AuthorizationButton = styled.button`${hextechButtonDanger};`;
const Hint = styled.p`
  color: ${props => props.theme.colors.textSecondary};
  font-size: ${props => props.theme.fontSizes.small};
`;
const ErrorText = styled(Hint)`color: ${props => props.theme.colors.error};`;

const CloudInput = styled(NumberInput)`
  width: clamp(140px, 28vw, 340px);
  text-align: start;
  box-sizing: border-box;
`;

function SettingRow({title, description, forId, children}: {title: string; description?: string; forId?: string; children: ReactNode}) {
    return (
        <Row>
            <SettingInfo>
                <SettingText>
                    <h3>{forId ? <label htmlFor={forId}>{title}</label> : title}</h3>
                    {description && <p>{description}</p>}
                </SettingText>
            </SettingInfo>
            {children}
        </Row>
    );
}

const sourceHints = {
    window: '读取前台 TFT 窗口，不修改画面设置。',
    file: '分析一张本地游戏截图。',
    replay: '使用内置或自选的观测回放，无需游戏和模型。',
};

export function CloudBrainSettings() {
    const ai = useAiLab();
    const {cloud} = ai;
    const [draft, setDraft] = useState<CloudSettings>({...DEEPSEEK_DEFAULTS});
    const [apiKey, setApiKey] = useState('');
    useEffect(() => {
        setDraft({platform: cloud.platform, baseUrl: cloud.baseUrl, model: cloud.model});
        setApiKey('');
    }, [cloud]);
    const changed = draft.platform !== cloud.platform || draft.baseUrl !== cloud.baseUrl || draft.model !== cloud.model || Boolean(apiKey.trim());
    const disabled = !ai.ready || ai.busy || ai.request !== null;

    return <>
        <Fields disabled={disabled}>
            <SettingRow title="AI 平台" forId="s19-cloud-platform" description="内置 S19 提示词，不需要 Python 或自行编写提示词。">
                <SelectWrapper id="s19-cloud-platform" value={draft.platform} onChange={event => {
                    setDraft(event.target.value === 'deepseek' ? {...DEEPSEEK_DEFAULTS} : {platform: 'compatible', baseUrl: '', model: ''});
                    setApiKey('');
                }}>
                    <option value="deepseek">DeepSeek</option>
                    <option value="compatible">兼容 Chat Completions 的平台</option>
                </SelectWrapper>
            </SettingRow>
            {draft.platform === 'compatible' && <SettingRow title="Base URL" forId="s19-cloud-url" description="填写 API 根地址，不附带 /chat/completions。">
                <CloudInput id="s19-cloud-url" type="url" placeholder="https://…/v1" value={draft.baseUrl} onChange={event => setDraft({...draft, baseUrl: event.target.value})}/>
            </SettingRow>}
            <SettingRow title="模型 ID" forId="s19-cloud-model" description={draft.platform === 'deepseek' ? '用默认值即可，也可换成账号有权限的模型。' : '输入平台提供的模型 ID。'}>
                <CloudInput id="s19-cloud-model" value={draft.model} onChange={event => setDraft({...draft, model: event.target.value})}/>
            </SettingRow>
            <SettingRow title="API Key" forId="s19-cloud-key" description={cloud.hasKey ? '已加密保存。留空不改密钥。' : '仅在本机加密保存，不显示已保存的密钥。'}>
                <CloudInput id="s19-cloud-key" type="password" autoComplete="new-password" spellCheck={false} maxLength={512}
                    value={apiKey} onChange={event => setApiKey(event.target.value)} placeholder={cloud.hasKey ? '留空保留密钥' : '粘贴 API Key'}/>
            </SettingRow>
        </Fields>
        <Footer>
            <SaveButton type="button" disabled={disabled || !cloud.storageAvailable || !changed}
                onClick={() => void ai.saveCloud({...draft, apiKey})}>保存平台配置</SaveButton>
            <ActionButton type="button" disabled={disabled || !cloud.hasKey || changed} onClick={() => void ai.testCloud()}>
                {ai.request === 'testCloud' ? '测试中…' : '测试连接'}
            </ActionButton>
            {cloud.hasKey && <ActionButton type="button" disabled={disabled} onClick={() => void ai.clearCloudKey()}>清除密钥</ActionButton>}
            <HomeLink to={RoutePath.HOME} onClick={() => {
                void settingsStore.setRunBrain('ai');
                ai.setView('legacy');
            }}>返回首页 AI 接管</HomeLink>
        </Footer>
        <Hint>AI 接管会把识别到的棋子、经济和阵容信息发给平台；识别和鼠标操作都在本地完成，不发送游戏截图。</Hint>
        {ai.ready && !cloud.storageAvailable && <ErrorText>系统密钥存储不可用，不能保存 API Key。</ErrorText>}
        {ai.cloudTested && !changed && <Hint role="status">连接成功，平台已返回有效的 S19 策略。</Hint>}
        {ai.error && <ErrorText role="alert">{ai.error}</ErrorText>}
    </>;
}

export function AiLabSettings() {    const {options, paths, ready, busy, request, missing, dirty, hotkey, error, update, pick, save, testBuy, stop, setView} = useAiLab();
    const disabled = !ready || busy || request !== null;
    const pathRow = (key: AiPath, label: string, empty = '未选择') => {
        const path = paths[key];
        return (
            <SettingRow title={label}>
                <FileControl>
                    <span title={path}>{path?.split(/[\\/]/).filter(Boolean).at(-1) ?? empty}</span>
                    <ActionButton type="button" aria-label={`选择${label}`} onClick={() => void pick(key)}>选择</ActionButton>
                </FileControl>
            </SettingRow>
        );
    };

    return (
        <section aria-label="识别与 AI 设置">
            <Fields disabled={disabled}>
                <SettingRow title="识别来源" description={sourceHints[options.source]} forId="ai-source">
                    <SelectWrapper id="ai-source" value={options.source} onChange={event => update('source', event.target.value as AiOptions['source'])}>
                        <option value="window">TFT 窗口</option>
                        <option value="file">图片文件</option>
                        <option value="replay">状态回放</option>
                    </SelectWrapper>
                </SettingRow>
                {options.source === 'replay' ? pathRow('replay', '回放文件', '内置示例') : <>
                    {pathRow('nativeExe', '原生识别程序')}
                    {pathRow('models', '模型目录')}
                    {options.source === 'file' && pathRow('image', '截图文件')}
                    <SettingRow title="识别赛季" description="简体中文、16:9 标准布局。" forId="ai-season">
                        <SelectWrapper id="ai-season" value={options.season} onChange={event => update('season', event.target.value as AiOptions['season'])}>
                            <option value="S19">S19</option><option value="S18">S18</option>
                        </SelectWrapper>
                    </SettingRow>
                    <SettingRow title="推理设备" forId="ai-provider">
                        <SelectWrapper id="ai-provider" value={options.provider} onChange={event => update('provider', event.target.value as AiOptions['provider'])}>
                            <option value="auto">自动</option><option value="cpu">CPU</option>
                            <option value="directml">DirectML</option><option value="cuda">CUDA</option>
                        </SelectWrapper>
                    </SettingRow>
                    {options.source === 'window' && <SettingRow title="截图方式" forId="ai-capture">
                        <SelectWrapper id="ai-capture" value={options.capture} onChange={event => update('capture', event.target.value as AiOptions['capture'])}>
                            <option value="auto">自动</option><option value="dxgi">DXGI</option><option value="gdi">GDI</option>
                        </SelectWrapper>
                    </SettingRow>}
                </>}
                <SettingRow title="策略大脑" description={options.brain === 'external' ? '脚本以当前用户权限运行，请只选信任的脚本。' : '使用示例规则生成模拟建议。'} forId="ai-brain">
                    <SelectWrapper id="ai-brain" value={options.brain} onChange={event => update('brain', event.target.value as AiOptions['brain'])}>
                        <option value="builtin">内置示例规则</option><option value="external">自定义 Python</option>
                    </SelectWrapper>
                </SettingRow>
                {options.brain === 'external' && <>
                    {pathRow('pythonExe', 'Python 程序')}
                    {pathRow('brainScript', '策略脚本')}
                </>}
                <Disclosure>
                    <summary>高级参数</summary>
                    <div>
                        {options.source !== 'replay' && <>
                            {options.provider !== 'cpu' && <SettingRow title="GPU 设备编号" description="从 0 开始。" forId="ai-device">
                                <NumberInput id="ai-device" type="number" min={0} max={31} value={options.device} onChange={event => update('device', event.target.valueAsNumber || 0)} />
                            </SettingRow>}
                            <SettingRow title="OCR 置信度下限" forId="ai-confidence">
                                <NumberInput id="ai-confidence" type="number" min={0.8} max={0.99} step={0.01} value={options.minConfidence} onChange={event => update('minConfidence', event.target.valueAsNumber || 0.88)} />
                            </SettingRow>
                            <SettingRow title="允许降级到 CPU" description="启用后，GPU 初始化失败时可继续识别。" forId="ai-fallback">
                                <input id="ai-fallback" type="checkbox" checked={options.allowCpuFallback} onChange={event => update('allowCpuFallback', event.target.checked)} />
                            </SettingRow>
                        </>}
                        {options.source !== 'file' && <SettingRow title="帧率上限" description="1–5 帧/秒。" forId="ai-fps">
                            <NumberInput id="ai-fps" type="number" min={1} max={5} value={options.fps} onChange={event => update('fps', event.target.valueAsNumber || 1)} />
                        </SettingRow>}
                    </div>
                </Disclosure>
            </Fields>
            <Footer>
                <HomeLink to={RoutePath.HOME} onClick={() => setView('ai')}>{busy ? '查看运行状态' : '返回首页模拟'}</HomeLink>
                {busy ? <AuthorizationButton type="button" onClick={stop}>立即停止</AuthorizationButton>
                    : <SaveButton type="button" disabled={disabled || !dirty} onClick={() => void save()}>{request === 'save' ? '保存中…' : '保存配置'}</SaveButton>}
                <Hint>{busy ? '运行中不能修改设置。' : dirty ? '返回首页开始模拟时也会保存。' : '首页模拟只读，不发送游戏输入。'}</Hint>
            </Footer>
            {options.source === 'window' && <Disclosure>
                <summary>开发者测试 · 单次买牌</summary>
                <Hint>与首页模拟分开，仅用于已获授权的测试对局；需要实时窗口和急停快捷键。</Hint>
                <Footer>
                    <AuthorizationButton type="button" disabled={disabled || !hotkey || !!missing} onClick={() => void testBuy()}>授权单次买牌…</AuthorizationButton>
                </Footer>
            </Disclosure>}
            {error && <ErrorText role="alert">{error}</ErrorText>}
        </section>
    );
}

/**
 * 原生识别引擎的程序/模型选择
 * @description 和 AI 模拟共用 ai-lab 路径；开发版会自动发现 native/vision/.local
 */
export function NativeEngineSettings() {
    const {paths, pick, ready, busy, request} = useAiLab();
    const disabled = !ready || busy || request !== null;
    const pathRow = (key: 'nativeExe' | 'models', label: string, empty: string) => {
        const path = paths[key];
        return (
            <SettingRow title={label}>
                <FileControl>
                    <span title={path}>{path?.split(/[\\/]/).filter(Boolean).at(-1) ?? empty}</span>
                    <ActionButton type="button" aria-label={`选择${label}`} disabled={disabled} onClick={() => void pick(key)}>选择</ActionButton>
                </FileControl>
            </SettingRow>
        );
    };
    return <>
        <Fields disabled={disabled}>
            {pathRow('nativeExe', '原生识别程序', '未选择 tft-vision.exe')}
            {pathRow('models', 'PP-OCR 模型目录', '未选择模型目录')}
        </Fields>
        <Hint>开发版会自动发现 native/vision/.local。原生识别目前接管 HUD、商店和阶段；棋盘/备战席仍由原版右键详情识别。</Hint>
        {(!paths.nativeExe || !paths.models) && <ErrorText>原生识别程序或模型目录未配置，启动时会回退原版识别。</ErrorText>}
    </>;
}

const phaseNames = {idle: '未开始', starting: '启动中', running: '运行中', completed: '已完成', error: '异常', stopped: '已停止'};const gamePhases = {planning: '备战', combat: '战斗', ended: '结束', unknown: '未知'};
const actionNames: Record<string, string> = {wait: '等待', buy: '买牌', refresh: '刷新商店', level: '购买经验', invalid: '无效决策'};
const resultNames = {simulated: '模拟通过', rejected: '拒绝', confirmed: '已复核买入', unconfirmed: '结果未确认'};

function actionLabel(action: string) {
    const slot = /^buy SHOP_SLOT_([1-5])$/.exec(action);
    if (slot) return `买牌 · ${slot[1]} 号位`;
    return Object.prototype.hasOwnProperty.call(actionNames, action) ? actionNames[action] : action;
}

const StatusBadge = styled.span<{$phase: AiSessionState['phase']}>`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border: 1px solid ${props => props.theme.colors.goldDim};
  color: ${props => props.$phase === 'error' ? props.theme.colors.error :
    props.$phase === 'running' || props.$phase === 'starting' ? props.theme.colors.accentCyan : props.theme.colors.goldBright};
  background: ${props => props.theme.colors.sidebarBg};
  white-space: nowrap;
  font-size: 0.78rem;

  &::before {
    content: '';
    width: 5px;
    height: 5px;
    background: currentColor;
    transform: rotate(45deg);
  }
`;

export function AiActivityStatus() {
    const {state, request} = useAiLab();
    const phase = request === 'start' || request === 'testBuy' ? 'starting' : state.phase;
    return <StatusBadge $phase={phase}>{request === 'testBuy' ? '等待授权' : phaseNames[phase]}</StatusBadge>;
}

const Activity = styled.section`
  display: grid;
  gap: 12px;
  padding: 4px 6px 6px;
  min-width: 0;
`;

const ActivitySummary = styled.div`
  display: grid;
  gap: 6px;
  overflow-wrap: anywhere;

  strong { color: ${props => props.theme.colors.goldBright}; font-size: ${props => props.theme.fontSizes.small}; }
`;

const Metrics = styled.dl`
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(82px, 1fr));
  gap: 6px;
  margin: 0;

  div {
    padding: 6px 8px;
    color: ${props => props.theme.colors.goldBright};
    background: ${props => props.theme.colors.statsCardBg};
    border: 1px solid ${props => props.theme.colors.statsCardBorder};
  }
  dt { color: ${props => props.theme.colors.textSecondary}; font-size: 0.72rem; }
  dd { margin: 2px 0 0; font-weight: 600; font-variant-numeric: tabular-nums; }
`;

const ResultGrid = styled.div<{$withPreview: boolean}>`
  display: grid;
  gap: 12px;
  grid-template-columns: ${props => props.$withPreview ? 'minmax(0, 1.35fr) minmax(0, 1fr)' : 'minmax(0, 1fr)'};

  @container (max-width: 540px) { grid-template-columns: minmax(0, 1fr); }
`;

const ActivityTitle = styled.h3`
  ${hextechSectionTitle};
  font-size: 0.8rem;
  margin: 0 0 6px;
`;

const Preview = styled.img`
  display: block;
  width: 100%;
  height: auto;
  border: 1px solid ${props => props.theme.colors.goldDim};
  border-radius: ${props => props.theme.borderRadius};
`;

const Decisions = styled.ol`
  list-style: none;
  display: grid;
  gap: 4px;
  padding: 0;
  margin: 0;

  li {
    padding: 6px 8px;
    border-left: 2px solid ${props => props.theme.colors.goldDim};
    background: ${props => props.theme.colors.statsCardBg};
    overflow-wrap: anywhere;
  }
  small { display: block; color: ${props => props.theme.colors.textSecondary}; margin-top: 2px; }
`;

const DebugJson = styled.details`
  color: ${props => props.theme.colors.textSecondary};
  summary { cursor: pointer; }
  pre {
    max-height: 240px;
    overflow: auto;
    padding: 8px;
    background: ${props => props.theme.colors.sidebarBg};
  }
`;

function fieldValue(field: NumberField) { return field.status === 'known' ? field.value : '未知'; }

export function AiActivity() {
    const {state, options, missing, ready, hotkey, error, request, busy} = useAiLab();
    const [showJson, setShowJson] = useState(false);
    const {observation, timings, provider, decisions, preview} = state;
    const buyTest = request === 'testBuy' || state.mode === 'buy-test';
    const message = request === 'testBuy' ? '请在确认窗口选择是否授权。' : state.phase !== 'idle' ? state.message :
        !ready ? (error ? '无法读取识别设置。' : '正在读取识别设置…') : missing ? `请先在「识别设置」中选择${missing}。` : '点击「开始模拟」，在这里查看识别结果与决策。';
    const metrics = observation ? [
        ['回合', observation.round ?? '未知'], ['阶段', gamePhases[observation.phase]],
        ['金币', fieldValue(observation.gold)], ['等级', fieldValue(observation.level)],
        ...(observation.xp.status === 'known' ? [['经验', `${observation.xp.current}/${observation.xp.total}`]] : []),
        ['商店识别', `${Object.values(observation.shop).filter(slot => slot.status === 'identified').length}/5`],
        ...(timings ? [['整帧', `${timings.endToEndMs} ms`]] : []),
        ...(timings?.inferenceMs !== undefined ? [['推理', `${timings.inferenceMs} ms`]] : []),
    ] : [];
    const capture = observation?.source.capture;

    return (
        <Activity aria-label="识别与决策">
            <ActivitySummary>
                <Hint>{!busy && state.phase !== 'idle' ? '下次模拟：' : ''}{aiSourceNames[options.source]} · {aiBrainNames[options.brain]} · {busy && buyTest ? '单步测试' : '只读，不发送游戏输入'}</Hint>
                <strong role="status">{message}</strong>
                {error && <ErrorText role="alert">{error}</ErrorText>}
                {(provider || capture && capture !== 'unknown' || hotkey) && <Hint>
                    {[
                        provider && `实际推理：${aiProviderNames[provider]}`,
                        capture && capture !== 'unknown' && `采集：${capture === 'file' ? '文件' : capture.toUpperCase()}`,
                        hotkey && '急停：Ctrl/⌘+Shift+F10',
                    ].filter(Boolean).join(' · ')}
                </Hint>}
            </ActivitySummary>
            {metrics.length > 0 && <Metrics>{metrics.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</Metrics>}
            {(preview || decisions.length > 0) && <ResultGrid $withPreview={!!preview && decisions.length > 0}>
                {preview && <div>
                    <ActivityTitle>识别预览{observation?.geometry && ` · ${observation.geometry.width} × ${observation.geometry.height}`}</ActivityTitle>
                    <Preview src={preview} alt="标出 OCR 识别区域的本地截图" />
                </div>}
                {decisions.length > 0 && <div>
                    <ActivityTitle>{buyTest ? '单步测试记录' : '决策记录'}</ActivityTitle>
                    <Decisions>{decisions.slice(0, 6).map(entry => <li key={entry.observationId}>
                        #{entry.observationId} · {actionLabel(entry.action)} · {resultNames[entry.result.status]}
                        {entry.result.status === 'rejected' || entry.result.status === 'unconfirmed'
                            ? <small>{[entry.result.code, entry.reason].filter(Boolean).join(' · ')}</small>
                            : entry.reason && <small>{entry.reason}</small>}
                    </li>)}</Decisions>
                </div>}
            </ResultGrid>}
            {observation && <DebugJson open={showJson} onToggle={event => setShowJson(event.currentTarget.open)}>
                <summary>调试 · 观察 JSON</summary>
                {showJson && <pre>{JSON.stringify(observation, null, 2)}</pre>}
            </DebugJson>}
        </Activity>
    );
}
