import {Link} from 'react-router-dom';
import styled from 'styled-components';
import {useEffect, useState, type ReactNode} from 'react';
import {RoutePath} from '../constants/routes';
import {useAiLab} from '../hooks/useAiLab';
import {hextechButtonGhost, hextechButtonGold} from '../styles/hextech';
import {ActionButton, NumberInput, SelectWrapper, SettingInfo, SettingItem, SettingText} from './SettingsControls';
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
            }}>返回首页 AI 接管</HomeLink>
        </Footer>
        <Hint>AI 接管会把识别到的棋子、经济和阵容信息发给平台；识别和鼠标操作都在本地完成，不发送游戏截图。</Hint>
        {ai.ready && !cloud.storageAvailable && <ErrorText>系统密钥存储不可用，不能保存 API Key。</ErrorText>}
        {ai.cloudTested && !changed && <Hint role="status">连接成功，平台已返回有效的 S19 策略。</Hint>}
        {ai.error && <ErrorText role="alert">{ai.error}</ErrorText>}
    </>;
}

/**
 * 原生识别引擎的程序/模型选择
 * @description 开发版会自动发现 native/vision/.local
 */
export function NativeEngineSettings() {
    const {paths, pick, ready, busy, request, options, update, dirty, save} = useAiLab();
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
            <SettingRow title="推理设备" forId="native-provider" description="自动会优先尝试 GPU，失败时按允许降级设置回退。">
                <SelectWrapper id="native-provider" value={options.provider} onChange={event => update('provider', event.target.value as typeof options.provider)}>
                    <option value="auto">自动</option><option value="cpu">CPU</option>
                    <option value="directml">DirectML</option><option value="cuda">CUDA</option>
                </SelectWrapper>
            </SettingRow>
            <SettingRow title="截图方式" forId="native-capture">
                <SelectWrapper id="native-capture" value={options.capture} onChange={event => update('capture', event.target.value as typeof options.capture)}>
                    <option value="auto">自动</option><option value="dxgi">DXGI</option><option value="gdi">GDI</option>
                </SelectWrapper>
            </SettingRow>
            {options.provider !== 'cpu' && <SettingRow title="GPU 设备编号" description="从 0 开始。" forId="native-device">
                <NumberInput id="native-device" type="number" min={0} max={31} value={options.device}
                    onChange={event => update('device', Number.isFinite(event.target.valueAsNumber) ? event.target.valueAsNumber : 0)} />
            </SettingRow>}
            <SettingRow title="允许降级到 CPU" description="启用后，GPU 初始化失败时可继续识别。" forId="native-fallback">
                <input id="native-fallback" type="checkbox" checked={options.allowCpuFallback}
                    onChange={event => update('allowCpuFallback', event.target.checked)} />
            </SettingRow>
        </Fields>
        <Footer>
            <SaveButton type="button" disabled={disabled || !dirty} onClick={() => void save()}>
                {request === 'save' ? '保存中…' : '保存识别设置'}
            </SaveButton>
        </Footer>
        <Hint>开发版会自动发现 native/vision/.local。原生识别目前接管 HUD、商店和阶段；棋盘/备战席仍由原版右键详情识别。</Hint>
        {(!paths.nativeExe || !paths.models) && <ErrorText>原生识别程序或模型目录未配置，启动时会回退原版识别。</ErrorText>}
    </>;
}
