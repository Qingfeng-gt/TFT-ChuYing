import {useRef, useState} from 'react';
import {voteOnFrames} from './voteOnFrames';
import ReviewTraining from './ReviewTraining';
import NativeBoard, {UnitLoadout} from './NativeBoard';
import styled from 'styled-components';
import ScienceIcon from '@mui/icons-material/Science';
import ImageSearchIcon from '@mui/icons-material/ImageSearch';
import PhotoCameraIcon from '@mui/icons-material/PhotoCamera';
import ZoomInIcon from '@mui/icons-material/ZoomIn';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import {LinearProgress} from '@mui/material';
import RefreshIcon from '@mui/icons-material/Refresh';
import {hextechButtonGhost, hextechButtonGold, hextechPanel, hextechPanelSeeThrough} from '../../styles/hextech';
import type {
    NativeField, NativeTestFullState, NativeTestMode, NativeTestResult,
} from '../../../src-backend/native-test/types';

type Tab = 'overview' | 'shop' | 'heroes' | 'equipment' | 'traits';

const Page = styled.div`
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px;
  overflow: auto;
  container-type: inline-size;
  color: ${props => props.theme.colors.text};
  background:
    radial-gradient(ellipse 70% 40% at 45% 0%, rgba(47, 139, 255, 0.10) 0%, transparent 70%),
    transparent;
`;

const Header = styled.div`
  ${hextechPanel};
  ${hextechPanelSeeThrough};
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 8px 12px;
  flex-shrink: 0;

  h1 {
    margin: 0;
    font-size: 1.1rem;
    letter-spacing: 1px;
    color: ${props => props.theme.colors.goldBright};
    display: inline-flex;
    align-items: center;
    gap: 7px;
  }
  h1 svg { font-size: 1.3rem; color: ${props => props.theme.colors.accentCyan}; }
  @container (max-width: 590px) {
    h1 { width: 100%; }
    gap: 8px;
    padding: 10px;
  }
`;

const Spacer = styled.div`flex: 1;`;

const Actions = styled.div`
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  justify-content: center;
`;

const Button = styled.button<{$variant?: 'gold'}>`
  ${props => props.$variant === 'gold' ? hextechButtonGold : hextechButtonGhost};
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 11px;
  font-size: 0.78rem;
  white-space: nowrap;

  svg { font-size: 1rem; }
`;

const TimeField = styled.label`
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 13px;
  color: #afbed0;
  input {
    width: 80px;
    padding: 6px;
    color: #f0e6d2;
    border: 1px solid #46627b;
    border-radius: 4px;
    background: #0c1726;
  }
`;

const Welcome = styled.section`
  ${hextechPanel};
  flex: 1;
  min-height: 320px;
  display: grid;
  place-content: center;
  justify-items: center;
  text-align: center;
  gap: 14px;
  padding: 20px;
  background:
    radial-gradient(ellipse at 50% 36%, #14487799, transparent 65%),
    radial-gradient(#81bcff16 1px, transparent 1px) center / 18px 18px,
    #0c1726df;
  h2 { margin: 0; color: #f0e6d2; font-size: 20px; letter-spacing: 2px; }
  p { margin: 0; color: #afbed0; font-size: 13px; line-height: 1.8; overflow-wrap: anywhere; }
  button { padding: 10px 22px; }
`;

const FileName = styled.span`
  min-width: 0;
  flex: 1;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 13px;
  color: #f0e6d2;
  user-select: text;
`;

const ErrorText = styled.div`
  color: #ff9da9;
  background: #51192588;
  max-height: 80px;
  overflow: auto;
  overflow-wrap: anywhere;
  user-select: text;
  font-size: 0.78rem;
  padding: 8px 12px;
  flex-shrink: 0;
`;

const Summary = styled.div`
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  @container (max-width: 490px) { grid-template-columns: repeat(4, 1fr); }
  gap: 7px;
  flex-shrink: 0;
`;

const FieldCard = styled.div<{$accent: string}>`
  padding: 8px 10px;
  @container (max-width: 665px) {
    padding: 6px 4px;
    && strong { font-size: 14px; }
  }
  border: 1px solid ${props => props.$accent}42;
  background: linear-gradient(120deg, ${props => props.$accent}1a, transparent), #101b2bec;
  span {
    display: block;
    color: ${props => props.theme.colors.textSecondary};
    font-size: 0.68rem;
    letter-spacing: 1px;
  }
  strong {
    display: block;
    margin-top: 3px;
    color: ${props => props.$accent};
    font-size: 1.08rem;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
`;

const Main = styled.div`
  flex: 1;
  display: grid;
  grid-template-columns: minmax(0, 1.45fr) minmax(326px, 1fr);
  gap: 10px;

  min-height: 310px;
  @container (max-width: 700px) {
    grid-template-columns: minmax(0, 1fr);
    flex: none;
    grid-template-rows: auto 440px;
  }
`;

const PreviewPanel = styled.div`
  ${hextechPanel};
  ${hextechPanelSeeThrough};
  min-height: 0;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  overflow: auto;

  min-width: 0;
`;

const Viewer = styled.div`
  background: #080f19;
  flex: 1;
  min-height: 150px;
  display: grid;
  place-items: center;
  container-type: size;
  overflow: hidden;
  figure { position: relative; margin: 0; }
  img { display: block; width: 100%; cursor: zoom-in; }
  button {
    position: absolute;
    background: transparent;
    border: none;
    cursor: pointer;
    padding: 0;
  }
  button:hover, button:focus-visible, button[data-selected=true] {
    outline: 2px solid #68efff;
    background: #5bd3ff33;
    box-shadow: 0 0 0 100vmax #01091280;
    z-index: 1;
  }
  @container (max-width: 700px) { min-height: 190px; flex: none; height: 54cqw; }
`;

const Lightbox = styled.dialog`
  background: #0d141e;
  border: 1px solid #785a28;
  padding: 12px;
  width: 94vw;
  max-height: 94vh;
  margin: auto;
  &::backdrop { background: #020812dc; }
  div { overflow: auto; max-height: calc(94vh - 80px); margin-top: 10px; }
  img { display: block; margin: auto; }
`;

const PreviewMeta = styled.div`
  display: flex;
  align-items: center;
  gap: 6px 12px;
  flex-wrap: wrap;
  color: ${props => props.theme.colors.textSecondary};
  font-size: 0.72rem;

  b { color: ${props => props.theme.colors.goldBright}; font-weight: 600; }
`;

const RightPanel = styled.div`
  ${hextechPanel};
  ${hextechPanelSeeThrough};
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
`;

const Tabs = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 0;
  border-bottom: 1px solid ${props => props.theme.colors.goldDeep};
  flex-shrink: 0;
`;

const TabButton = styled.button<{$active: boolean}>`
  appearance: none;
  background: ${props => props.$active ? props.theme.colors.navActiveBg : 'transparent'};
  border: 0;
  border-bottom: 2px solid ${props => props.$active ? props.theme.colors.accentCyan : 'transparent'};
  color: ${props => props.$active ? props.theme.colors.goldBright : props.theme.colors.textSecondary};
  flex: 1;
  padding: 10px 4px;
  font-size: 0.76rem;
  cursor: pointer;

  &:hover { color: ${props => props.theme.colors.goldBright}; }
`;

const Content = styled.div`
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
`;

const Section = styled.section`
  display: flex;
  flex-direction: column;
  gap: 7px;
`;

const SectionTitle = styled.h2`
  margin: 0;
  font-size: 0.82rem;
  color: ${props => props.theme.colors.goldBright};
  display: flex;
  align-items: center;
  gap: 6px;
`;

const Hint = styled.div`
  color: ${props => props.theme.colors.textSecondary};
  font-size: 0.73rem;
  line-height: 1.5;
`;

const MetricGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
`;

const Metric = styled.div`
  padding: 6px 8px;
  background: ${props => props.theme.colors.statsCardBg};
  border: 1px solid ${props => props.theme.colors.statsCardBorder};
  min-width: 0;

  span { display: block; color: ${props => props.theme.colors.textSecondary}; font-size: 0.68rem; }
  b { display: block; margin-top: 2px; color: ${props => props.theme.colors.goldBright}; font-size: 0.85rem; overflow-wrap: anywhere; }
`;

const ShopGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 7px;
`;

const ShopCard = styled.div<{$cost: number}>`
  padding: 7px 8px;
  background: ${props => props.theme.colors.statsCardBg};
  border: 1px solid ${props => props.theme.colors.statsCardBorder};
  border-top: 3px solid ${props => props.$cost >= 5 ? '#f1c40f' : props.$cost === 4 ? '#b06cff' :
    props.$cost === 3 ? '#3d9bff' : props.$cost === 2 ? '#3dd68c' : '#9aa6b6'};
  min-width: 0;

  b { display: block; color: ${props => props.theme.colors.goldBright}; font-size: 0.82rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  span { display: block; margin-top: 2px; color: ${props => props.theme.colors.textSecondary}; font-size: 0.7rem; }
`;

const List = styled.div`
  display: grid;
  gap: 6px;
`;

const ListItem = styled.div`
  padding: 7px 9px;
  background: ${props => props.theme.colors.statsCardBg};
  border-left: 2px solid ${props => props.theme.colors.goldDim};
  min-width: 0;

  strong { display: block; color: ${props => props.theme.colors.goldBright}; font-size: 0.77rem; }
  small { display: block; color: ${props => props.theme.colors.textSecondary}; font-size: 0.68rem; margin-top: 2px; }
`;

const Chips = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 5px;

  span {
    padding: 2px 7px;
    font-size: 0.7rem;
    border: 1px solid ${props => props.theme.colors.goldDeep};
    color: ${props => props.theme.colors.textSecondary};
  }
  span.hot { color: ${props => props.theme.colors.accentCyan}; border-color: ${props => props.theme.colors.accentCyan}66; }
`;

const Table = styled.div`
  display: grid;
  gap: 3px;
  font-size: 0.72rem;
`;

const Row = styled.div<{$head?: boolean}>`
  display: grid;
  grid-template-columns: 30px 72px 1fr;
  gap: 6px;
  padding: 4px 6px;
  background: ${props => props.$head ? 'transparent' : props.theme.colors.statsCardBg};
  color: ${props => props.$head ? props.theme.colors.textSecondary : props.theme.colors.text};
  border-bottom: 1px solid ${props => props.theme.colors.goldDeep}55;
`;

const Json = styled.details`
  color: ${props => props.theme.colors.textSecondary};
  font-size: 0.72rem;
  summary { cursor: pointer; color: ${props => props.theme.colors.goldBright}; }
  pre {
    user-select: text;
    max-height: 320px;
    overflow: auto;
    padding: 8px;
    background: ${props => props.theme.colors.sidebarBg};
    border: 1px solid ${props => props.theme.colors.goldDeep};
  }
`;

function known<T>(field: NativeField<T> | undefined, fallback = '未知'): string {
    return field?.status === 'known' && field.value !== null && field.value !== undefined
        ? String(field.value) : fallback;
}

function phaseName(field: NativeField<string> | undefined): string {
    const value = known(field, '');
    return value === 'planning' ? '备战' : value === 'combat' ? '战斗' : value === 'choice_modal' ? '选择' : '未知';
}

function starPips(field: NativeField<number> | undefined): string {
    if (!field || (field.status !== 'known' && field.status !== 'candidate') || typeof field.value !== 'number') return '未知';
    return '★'.repeat(Math.max(0, Math.min(3, field.value))) || '1 星';
}

function TopPredictions({items}: {items: Array<{name: string; score: number}>}) {
    return <Chips>
        {items.slice(0, 5).map((item, index) => <span className={index === 0 ? 'hot' : ''} key={`${item.name}-${item.score}`}>{item.name} {item.score.toFixed(2)}</span>)}
    </Chips>;
}

function ResultJson({result}: {result: NativeTestResult}) {
    const [open, setOpen] = useState(false);
    const [message, setMessage] = useState('');
    // 图片已保存在 annotatedPath，避免把整张图片的 Base64 写进调试日志。
    const serialize = () => JSON.stringify({...result, annotated: undefined}, null, 2);
    const copy = async () => {
        try {
            await navigator.clipboard.writeText(serialize());
            setMessage('已复制');
        } catch {
            setMessage('复制失败，请展开后手动复制');
        }
    };
    return <Section>
        <PreviewMeta>
            <Button onClick={() => void copy()}><ContentCopyIcon/>复制 JSON</Button>
            <span role="status">{message || '不含图片数据'}</span>
        </PreviewMeta>
        <Json onToggle={event => setOpen(event.currentTarget.open)}>
            <summary>查看识别 JSON</summary>
            {open && <pre>{serialize()}</pre>}
        </Json>
    </Section>;
}

function duration(value: unknown) {
    return typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value)} ms` : '—';
}

const isRecording = (path: string) => /\.(mp4|mov|mkv|webm)$/i.test(path);

const videoSkipped = {
    phase: '当前阶段不适合补识别，请选准备阶段的截图',
    size: '请使用 16∶9 的完整截图，画面高度至少 360 像素',
    error: '原生识别出错，已暂停自动确认',
    noGrid: '未找到可定位的血条，且未能确认准备阶段',
};

export default function NativeTestPage() {
    const [mode, setMode] = useState<NativeTestMode>('default');
    const video = mode === 'video';
    const [seconds, setSeconds] = useState('0');
    const [training,setTraining] = useState(false);
    const [imagePath, setImagePath] = useState('');
    const [result, setResult] = useState<NativeTestResult | null>(null);
    const [busy, setBusy] = useState('');
    const [error, setError] = useState('');
    const [showBoard, setShowBoard] = useState(true);
    const [tab, setTab] = useState<Tab>('overview');
    const [selected, setSelected] = useState<number | null>(null);
    const [zoom, setZoom] = useState(false);
    const details = useRef<HTMLDivElement>(null);
    const preview = useRef<HTMLDivElement>(null);
    const dialog = useRef<HTMLDialogElement>(null);
    const full: NativeTestFullState | null = result?.fullState ?? null;
    const hud = full ?? {};
    const filename = imagePath.split(/[\\/]/).pop();

    const run = async (source: 'pick' | 'capture' | 'burst' | 'retry', runMode = mode) => {
        if (busy) return;
        setBusy(source === 'pick' ? '选择截图' : source === 'capture' || source === 'burst' ? '正在截取 TFT 窗口' : '正在识别');
        setError('');
        try {
            let path = imagePath;
            const burst: string[] = [];
            if (source === 'burst') {
                for (let i = 0; i < 2; i++) {
                    const shot = await window.nativeTest.capture();
                    if (!shot.path) throw new Error(shot.error || '截取失败');
                    burst.push(shot.path);
                    await new Promise(resolve => setTimeout(resolve, 140));
                }
            }
            if (source !== 'retry') {
                const reply = await (source === 'pick' ? window.nativeTest.pickImage(runMode) : window.nativeTest.capture(runMode));
                if (reply.error) throw new Error(reply.error);
                if (!reply.path) return;
                path = reply.path;
                setImagePath(path);
                setTab('overview');
                setShowBoard(true);
            }
            setSelected(null);
            setResult(null);
            const history: NativeTestResult[] = [];
            for (const shot of burst) {
                setBusy(`正在识别第 ${history.length + 1} / 3 帧`);
                history.push(await window.nativeTest.run(shot));
            }
            setBusy(burst.length ? '正在识别第 3 / 3 帧' : '正在识别');
            const seek = runMode === 'video' && isRecording(path);
            if (seek && (!seconds.trim() || !Number.isFinite(Number(seconds)) || Number(seconds) < 0)) {
                throw new Error('请填写非负的录像秒数');
            }
            if (seek) setBusy(`正在识别第 ${seconds} 秒及相邻帧`);
            const latest = await window.nativeTest.run(path, runMode, seek ? Number(seconds) : undefined);
            setResult(history.length ? voteOnFrames(history, latest) : latest);
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : String(reason));
        } finally {
            setBusy('');
        }
    };

    const actions = <Actions>
        {video && <TimeField>录像秒数
            <input type="number" min="0" step="any" disabled={!!busy} value={seconds}
                onChange={event => setSeconds(event.target.value)}
                onKeyDown={event => {
                    if (event.key === 'Enter' && isRecording(imagePath)) void run('retry');
                }}/>
        </TimeField>}
        <Button $variant="gold" disabled={!!busy} onClick={() => void run('pick')}>
            <ImageSearchIcon/>{video ? '选择截图或录像' : '选择截图'}
        </Button>
        <Button disabled={!!busy} onClick={() => void run('capture')}><PhotoCameraIcon/>截取 TFT 窗口</Button>
        {!video && <Button disabled={!!busy} title="连续截取三帧，补充同一格的低置信结果" onClick={() => void run('burst')}>三帧识别</Button>}
        {imagePath && <Button disabled={!!busy} onClick={() => void run('retry')}><RefreshIcon/>重新识别</Button>}
    </Actions>;

    const summary = [
        {label: '回合', field: hud.round, value: known(hud.round), accent: '#C8AA6E'},
        {label: '阶段', field: hud.phase, value: phaseName(hud.phase), accent: '#75baff'},
        {label: '血量', field: hud.player?.hp, value: known(hud.player?.hp), accent: '#e36a8a'},
        {label: '排名', field: hud.player?.rank, value: known(hud.player?.rank, '未知'), accent: '#ffba6e'},
        {label: '等级', field: hud.level, value: known(hud.level), accent: '#3dd68c'},
        {label: '经验', field: hud.xp, value: hud.xp?.status === 'known' && hud.xp.value ? `${hud.xp.value.current}/${hud.xp.value.target}` : '未知', accent: '#c090ff'},
        {label: '金币', field: hud.gold, value: known(hud.gold), accent: '#f1c40f'},
    ];

    const boardSlots = result ? Object.keys(result.board).sort() : [];
    const benchSlots = result ? Object.keys(result.bench).sort() : [];
    const equipped = result ? Object.entries({...result.board, ...result.bench}).filter(([, cell]) =>
        cell.equipment?.value?.length || cell.equipment?.visibleCandidates?.length) : [];
    const boardCount = new Set([...boardSlots, ...Object.keys(result?.labels ?? {}).filter(k => k.startsWith('R'))]);
    const shop = hud.shop ?? [];
    const inventory = hud.inventory?.slots ?? [];

    return (
        <Page>
            <Header>
                <h1><ScienceIcon/>原生识别测试</h1>
                <Spacer/>
                {result && actions}
                <Button disabled={!!busy} aria-pressed={video} $variant={video ? 'gold' : undefined}
                    title="使用独立的 94 类候选模型，适用于准备阶段的录像截图，不写入纠错库"
                    onClick={() => {
                        const next = video ? 'default' : 'video';
                        setMode(next);
                        if (next === 'default' && isRecording(imagePath)) {
                            setImagePath('');
                            setResult(null);
                            setError('');
                        } else if (imagePath) void run('retry', next);
                    }}>S19 录像增强{video && ' · 已开'}</Button>
                {!video && <Button disabled={!!busy} onClick={() => setTraining(true)}>重新训练</Button>}
            </Header>

            {training && <ReviewTraining close={() => setTraining(false)} switched={() => {
                setTraining(false);
                if (imagePath) void run('retry');
            }}/>}
            {error && <ErrorText role="alert">{error}</ErrorText>}
            {!result && <Welcome>
                <svg width="184" height="94" viewBox="0 0 184 94" fill="none" aria-hidden="true">
                    <path d="M20 22V6H38 M146 6H164V22 M20 72V88H38 M146 88H164V72" stroke="#d9b875" strokeWidth="2"/>
                    {Array.from({length: 15}, (_, i) => {
                        const row = Math.floor(i / 5);
                        const active = [2, 6, 8, 12].includes(i);
                        return <path key={i} transform={`translate(${38 + i % 5 * 24 + row % 2 * 12} ${26 + row * 21})`}
                            d="M0 -12L10 -6V6L0 12L-10 6V-6Z" stroke={active ? '#79e8ff' : '#386080'}
                            fill={active ? '#2187c4' : '#112740'}/>;
                    })}
                </svg>
                <h2 role="status">{busy || (imagePath ? '识别未完成' : '开始单帧识别')}</h2>
                <p title={imagePath}>{filename || '选图或截取游戏窗口后自动识别，查看棋盘、英雄和对局数据。'}</p>
                {busy ? <LinearProgress sx={{width: '80%'}}/> : <>
                    {actions}
                    <Hint>{video ? '准备阶段 · 截图或指定秒数的本地录像 · 94 类模型 · 只读' : '支持 PNG、JPG、JPEG、BMP'}</Hint>
                </>}
            </Welcome>}
            {result?.videoRecovery && <Hint role="status">
                录像增强 · 94 类 · 只读 · {result.videoRecovery.seconds != null && `${result.videoRecovery.seconds} 秒 · `}{result.videoRecovery.skipped
                    ? videoSkipped[result.videoRecovery.skipped]
                    : `血条定位 ${result.videoRecovery.anchors} 格 · 新增候选 ${result.videoRecovery.added} 格 · 复核通过 ${result.videoRecovery.confirmed} 格`}
                {result.videoRecovery.temporalAdded != null &&
                    ` · 邻帧补位 ${result.videoRecovery.temporalAdded} 格 · 邻帧确认 ${result.videoRecovery.temporalConfirmed} 格`}
            </Hint>}
            {result?.recoveryError && <ErrorText role="alert">补识别不可用：{result.recoveryError}</ErrorText>}
            {result?.fullStateError && <ErrorText role="alert">HUD 识别不可用：{result.fullStateError}</ErrorText>}

            {result && <>
                <Summary>
                    {summary.map(item => <FieldCard key={item.label} $accent={item.accent}>
                        <span>{item.label}</span>
                        <strong title={[item.value, item.field?.reason || item.field?.source].filter(Boolean).join(' · ')}>{item.value}</strong>
                    </FieldCard>)}
                </Summary>

                <PreviewMeta>
                    <Button aria-pressed={showBoard} $variant={showBoard ? 'gold' : undefined} onClick={() => setShowBoard(true)}>阵容棋盘</Button>
                    <Button aria-pressed={!showBoard} $variant={!showBoard ? 'gold' : undefined} onClick={() => setShowBoard(false)}>截图与数据</Button>
                    <FileName title={imagePath}>{filename}</FileName>
                    <span>场上 <b>{[...boardCount].filter(k => result.labels?.[k]?.occupied ?? result.board[k]?.status === 'occupied').length}</b></span>
                    <span>未落格 <b>{result.detections.filter(d => !d.slot).length}</b></span>
                    <span>{duration(result.timings?.python?.totalMs)}</span>
                </PreviewMeta>
                {showBoard ? <NativeBoard result={result} onLabels={labels => setResult({...result, labels})} onLocate={index => {
                    setSelected(index);
                    setTab('heroes');
                    setShowBoard(false);
                }}/> : <Main>
                    <PreviewPanel ref={preview}>
                        <PreviewMeta>
                            <FileName title={imagePath}>{filename}</FileName>
                            {result.annotated && <Button onClick={() => dialog.current?.showModal()}><ZoomInIcon/>放大</Button>}
                        </PreviewMeta>
                        <Viewer>
                            {result.annotated ? <figure style={{width: `min(100cqw, ${100 * result.width / result.height}cqh)`}}>
                                <img src={result.annotated} alt="原生识别叠框图" onClick={() => dialog.current?.showModal()}/>
                                {result.detections.map((d, index) => {
                                    const [x, y, right, bottom] = d.xyxy;
                                    const label = `${d.slot ?? '未落格'} · ${d.forge?.name ?? d.heroes[0]?.name ?? '未知'}`;
                                    return <button key={index} title={label} aria-label={label} data-selected={selected === index}
                                        style={{left: x / result.width * 100 + '%', top: y / result.height * 100 + '%',
                                            width: (right - x) / result.width * 100 + '%', height: (bottom - y) / result.height * 100 + '%'}}
                                        onClick={() => {
                                            setTab('heroes');
                                            setSelected(index);
                                            details.current?.scrollIntoView({block: 'nearest'});
                                        }}/>;
                                })}
                            </figure> : <Hint>没有生成叠框图</Hint>}
                        </Viewer>
                        {result.annotated && <Lightbox ref={dialog} aria-label="叠框图预览" onClose={() => setZoom(false)}>
                            <PreviewMeta>
                                <FileName>{filename}</FileName>
                                <Button onClick={() => setZoom(!zoom)}>{zoom ? '适应窗口' : '原始尺寸'}</Button>
                                <Button onClick={() => dialog.current?.close()}>关闭</Button>
                            </PreviewMeta>
                            <div><img src={result.annotated} alt="叠框图大图" style={zoom ? {} : {maxWidth: '100%', maxHeight: 'calc(94vh - 80px)'}}/></div>
                        </Lightbox>}
                        {result.annotated && result.detections.length > 0 && <Hint>点击检测框查看英雄候选，点击图片空白处放大。</Hint>}
                        <PreviewMeta>
                            <span>图像 <b>{result.width} × {result.height}</b></span>
                            <span>检测框 <b>{result.detections.length}</b></span>
                            <span>装备槽 <b>{result.equipment.length}</b></span>
                            {result.timings?.fullState?.totalMs !== undefined &&
                                <span>全字段 <b>{Math.round(Number(result.timings.fullState.totalMs))} ms</b></span>}
                            {result.timings?.occupancy?.totalMs !== undefined &&
                                <span>占位 <b>{Math.round(Number(result.timings.occupancy.totalMs))} ms</b></span>}
                        </PreviewMeta>
                    </PreviewPanel>

                    <RightPanel ref={details}>
                        <Tabs>
                            {([
                                ['overview', '总览'], ['shop', '商店'],
                                ['heroes', '英雄'], ['equipment', '装备'], ['traits', '羁绊'],
                            ] as Array<[Tab, string]>).map(([key, label]) => (
                                <TabButton key={key} type="button" $active={tab === key} aria-pressed={tab === key} onClick={() => { setSelected(null); setTab(key); }}>{label}</TabButton>
                            ))}
                        </Tabs>
                        <Content key={`${tab}-${selected}`}>
                            {tab === 'overview' && <>
                                <Section>
                                    <SectionTitle>识别概况</SectionTitle>
                                    <MetricGrid>
                                        <Metric><span>棋盘占位</span><b>{boardSlots.filter(key => result.board[key].status === 'occupied').length} / {boardSlots.length}</b></Metric>
                                        <Metric><span>备战席占位</span><b>{benchSlots.filter(key => result.bench[key].status === 'occupied').length} / {benchSlots.length}</b></Metric>
                                        <Metric><span>未落格检测框</span><b>{result.detections.filter(item => !item.slot).length}</b></Metric>
                                        <Metric><span>单帧处理</span><b>{duration(result.timings?.python?.totalMs)}</b></Metric>
                                    </MetricGrid>
                                </Section>
                                <Section>
                                    <SectionTitle>升级与刷新</SectionTitle>
                                    <MetricGrid>
                                        <Metric><span>升级还差</span><b>{hud.nextLevel?.status === 'known' ? known(hud.nextLevel.value?.additionalGold) : '未知'} 金</b></Metric>
                                        <Metric><span>升级缺口</span><b>{hud.nextLevel?.status === 'known' && hud.nextLevel.value ? `${hud.nextLevel.value.xpRemaining} XP` : '未知'}</b></Metric>
                                        <Metric><span>买满经验</span><b>{hud.nextLevel?.status === 'known' && hud.nextLevel.value?.purchaseCostGold?.status === 'known' ? `${hud.nextLevel.value.purchaseCostGold.value} 金` : '未知'}</b></Metric>
                                        <Metric><span>刷新费用</span><b>{hud.shopReroll?.costGold?.status === 'known' ? hud.shopReroll.costGold.value : '未知'}</b></Metric>
                                    </MetricGrid>
                                </Section>
                                <Section>
                                    <SectionTitle>玩家列表</SectionTitle>
                                    {!hud.player?.leaderboard?.length && <Hint>暂无玩家数据</Hint>}
                                    <Table>
                                        <Row $head><span>行</span><span>血量</span><span>标记</span></Row>
                                        {(hud.player?.leaderboard ?? []).map(row => (
                                            <Row key={row.row}>
                                                <span>{row.row}</span>
                                                <span>{known(row.hp)}</span>
                                                <span>{row.self?.status === 'known' && row.self.value ? '自己' : ''}</span>
                                            </Row>
                                        ))}
                                    </Table>
                                </Section>
                                <Section>
                                    <SectionTitle>处理耗时</SectionTitle>
                                    <Hint>
                                        解码 {duration(result.timings?.python?.decodeMs)} · 分类 {duration(result.timings?.python?.classifyMs)} · 叠框 {duration(result.timings?.python?.annotateMs)}
                                    </Hint>
                                </Section>
                            </>}

                            {tab === 'shop' && <Section>
                                <SectionTitle>商店</SectionTitle>
                                {!shop.length && <Hint>暂无商店数据</Hint>}
                                <ShopGrid>
                                    {shop.map(item => {
                                        const cost = item.costGold?.status === 'known' ? Number(item.costGold.value) : 0;
                                        return <ShopCard key={item.slot} $cost={cost}>
                                            <b>#{item.slot} · {item.unit?.status === 'known' ? item.unit.value?.name : '未知'}</b>
                                            <span>{cost || '?'} 费 · {starPips(item.star)}</span>
                                        </ShopCard>;
                                    })}
                                </ShopGrid>
                                <Hint>免费刷新：{hud.shopReroll?.hasFree?.status === 'known' ? (hud.shopReroll.hasFree.value ? '有' : '无') : '未知'}
                                    {hud.shopReroll?.count?.status === 'known' ? ` · 剩余 ${hud.shopReroll.count.value}` : ''}</Hint>
                            </Section>}

                            {tab === 'heroes' && <Section>
                                <PreviewMeta>
                                    <SectionTitle>英雄候选 · Top 5</SectionTitle>
                                    <Spacer/>
                                    {selected !== null && <Button onClick={() => setSelected(null)}>显示全部 ({result.detections.length})</Button>}
                                </PreviewMeta>
                                <List>
                                    {result.detections.length === 0 && <Hint>没有检测到己方棋子。</Hint>}
                                    {result.detections.map((detection, index) => selected === null || selected === index ? (
                                        <ListItem key={`${detection.slot ?? 'unmapped'}-${index}`}>
                                            <PreviewMeta>
                                                <strong>{detection.slot ?? '未落格'} · {detection.forge?.name ?? (detection.source === 'videoTemporal' ? '邻帧补位'
                                                    : detection.temporalViews ? '邻帧复核通过'
                                                    : detection.originalSlot ? `从 ${detection.originalSlot} 校正`
                                                    : detection.source === 'videoBar' ? '录像补位'
                                                    : detection.videoAgreement ? '血条复核通过'
                                                    : detection.source === 'healthBar' ? '血条补位' : `检测 ${detection.score.toFixed(2)}`)}{detection.uncertain && ' · 待核对'}</strong>
                                                <Spacer/>
                                                {result.annotated && selected === null && <Button onClick={() => {
                                                    setSelected(index);
                                                    preview.current?.scrollIntoView({block: 'nearest'});
                                                }}>定位</Button>}
                                            </PreviewMeta>
                                            <small>{detection.unmappedReason ? `原因: ${detection.unmappedReason}` : '已映射到棋盘 / 备战席'}</small>
                                            {!detection.forge && detection.slot && <UnitLoadout cell={result.board[detection.slot] ?? result.bench[detection.slot]}/>}
                                            {detection.forge ? <Hint>锻造器外观相似度 {(detection.forge.similarity * 100).toFixed(1)}%</Hint> :
                                                <TopPredictions items={detection.heroes}/>}
                                        </ListItem>
                                    ) : null)}
                                </List>
                            </Section>}

                            {tab === 'equipment' && <>
                                <Section>
                                    <SectionTitle>棋子随身装备 · {equipped.length}</SectionTitle>
                                    {!equipped.length && <Hint>未识别到随身装备。</Hint>}
                                    {equipped.map(([slot, cell]) => <ListItem key={slot}>
                                        <strong>{slot} · {result.detections.find(d => d.slot === slot)?.heroes[0]?.name ?? '未知'}</strong>
                                        <UnitLoadout cell={cell}/>
                                    </ListItem>)}
                                </Section>
                                <Section>
                                    <SectionTitle>装备栏（原生模板）</SectionTitle>
                                    <List>
                                        {inventory.filter(item => item.status === 'known').map(item => (
                                            <ListItem key={item.slot}>
                                                <strong>{item.name ?? item.value ?? `槽位 ${item.slot}`}</strong>
                                                <small>槽位 {item.slot} · 数量 {known(item.quantity, '未知')}</small>
                                            </ListItem>
                                        ))}
                                        {inventory.filter(item => item.status === 'known').length === 0 && <Hint>没有识别到装备。</Hint>}
                                    </List>
                                </Section>
                                <Section>
                                    <SectionTitle>装备栏（分类模型）</SectionTitle>
                                    <List>
                                        {result.equipment.map(item => (
                                            <ListItem key={item.slot}>
                                                <strong>{item.slot}</strong>
                                                <TopPredictions items={item.predictions}/>
                                            </ListItem>
                                        ))}
                                        {result.equipment.length === 0 && <Hint>左侧装备栏没有检测到非空图标。</Hint>}
                                    </List>
                                </Section>
                            </>}

                            {tab === 'traits' && <Section>
                                <SectionTitle>已激活羁绊</SectionTitle>
                                <Chips>
                                    {(hud.traits?.observedActive ?? []).map(trait => (
                                        <span className="hot" key={trait.id}>{trait.name} {trait.count}</span>
                                    ))}
                                    {(hud.traits?.observedActive ?? []).length === 0 && <Hint>没有识别到激活羁绊。</Hint>}
                                </Chips>
                                <SectionTitle>可见羁绊行</SectionTitle>
                                <Table>
                                    <Row $head><span>行</span><span>数量</span><span>名称</span></Row>
                                    {(hud.traits?.rows ?? []).filter(row => row.name?.status === 'known').map(row => (
                                        <Row key={row.row}>
                                            <span>{row.row}</span>
                                            <span>{known(row.count)}</span>
                                            <span>{known(row.name)}</span>
                                        </Row>
                                    ))}
                                </Table>
                            </Section>}

                            <ResultJson result={result}/>
                        </Content>
                    </RightPanel>
                </Main>}
            </>}
        </Page>
    );
}
