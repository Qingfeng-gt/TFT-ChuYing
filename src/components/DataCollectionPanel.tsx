import {useEffect, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import styled from 'styled-components';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import StopIcon from '@mui/icons-material/Stop';
import FolderOpenIcon from '@mui/icons-material/FolderOpen';
import StorageIcon from '@mui/icons-material/Storage';
import TuneIcon from '@mui/icons-material/Tune';
import {hextechButtonDanger, hextechButtonGhost, hextechButtonGold, hextechPanel, hextechPanelSeeThrough, hextechSectionTitle} from '../styles/hextech';
import type {CollectionOptions, CollectionStatus} from '../../src-backend/collector/types';
import {DEFAULT_COLLECTION_OPTIONS} from '../../src-backend/collector/types';
import {RoutePath} from '../constants/routes';

const Panel = styled.section`
  ${hextechPanel};
  ${hextechPanelSeeThrough};
  padding: 10px ${props => props.theme.spacing.medium};
  flex-shrink: 0;
  container-type: inline-size;
`;

const Header = styled.div`
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
`;

const Title = styled.h3`
  ${hextechSectionTitle};
  margin: 0;
  font-size: 0.82rem;
  display: inline-flex;
  align-items: center;
  gap: 6px;

  .MuiSvgIcon-root { font-size: 1.05rem; }
`;

const Badge = styled.span<{$phase: CollectionStatus['phase']}>`
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  font-size: 0.72rem;
  white-space: nowrap;
  border: 1px solid ${props => props.$phase === 'error' ? props.theme.colors.error : props.theme.colors.goldDim};
  color: ${props => props.$phase === 'error' ? props.theme.colors.error :
    props.$phase === 'running' || props.$phase === 'starting' ? props.theme.colors.accentCyan :
    props.theme.colors.textSecondary};
  background: ${props => props.theme.colors.sidebarBg};

  &::before {
    content: '';
    width: 5px;
    height: 5px;
    background: currentColor;
    transform: rotate(45deg);
  }
`;

const Spacer = styled.div`flex: 1;`;

const Button = styled.button<{$variant?: 'gold' | 'danger' | 'ghost'}>`
  ${props => props.$variant === 'gold' ? hextechButtonGold : props.$variant === 'danger' ? hextechButtonDanger : hextechButtonGhost};
  padding: 5px 12px;
  font-size: 0.78rem;
  display: inline-flex;
  align-items: center;
  gap: 5px;

  .MuiSvgIcon-root { font-size: 1rem; }
`;

const LabelLink = styled(Link)`
  ${hextechButtonGhost};
  padding: 5px 10px;
  font-size: 0.78rem;
  text-decoration: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
`;

const Body = styled.div`
  display: grid;
  gap: 8px;
  margin-top: 8px;
`;

const Hint = styled.p`
  margin: 0;
  color: ${props => props.theme.colors.textSecondary};
  font-size: ${props => props.theme.fontSizes.small};
  overflow-wrap: anywhere;
`;

const ErrorText = styled(Hint)`color: ${props => props.theme.colors.error};`;

const Metrics = styled.dl`
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(74px, 1fr));
  gap: 6px;
  margin: 0;

  div {
    padding: 5px 8px;
    background: ${props => props.theme.colors.statsCardBg};
    border: 1px solid ${props => props.theme.colors.statsCardBorder};
  }
  dt { color: ${props => props.theme.colors.textSecondary}; font-size: 0.7rem; }
  dd { margin: 2px 0 0; font-weight: 600; color: ${props => props.theme.colors.goldBright}; font-variant-numeric: tabular-nums; }
`;

const Settings = styled.details`
  border-top: 1px solid ${props => props.theme.colors.divider};
  padding-top: 8px;

  summary {
    cursor: pointer;
    color: ${props => props.theme.colors.goldBright};
    font-size: ${props => props.theme.fontSizes.small};
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  summary .MuiSvgIcon-root { font-size: 1rem; }
`;

const SettingsGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 10px;
  margin-top: 8px;

  label {
    display: grid;
    gap: 4px;
    font-size: 0.76rem;
    color: ${props => props.theme.colors.textSecondary};
  }
  input[type='number'] {
    width: 100%;
    box-sizing: border-box;
    padding: 5px 8px;
    background: ${props => props.theme.colors.sidebarBg};
    color: ${props => props.theme.colors.goldBright};
    border: 1px solid ${props => props.theme.colors.goldDim};
  }
  input[type='checkbox'] { accent-color: ${props => props.theme.colors.gold}; }
  .checks {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: center;
    grid-column: 1 / -1;
  }
  .checks label { display: inline-flex; align-items: center; gap: 5px; }
`;

const STATUS_TEXT: Record<CollectionStatus['phase'], string> = {
    idle: '未开始',
    starting: '启动中',
    running: '运行中',
    waiting: '等待画面',
    error: '异常',
};

function shortPath(path: string | null): string {
    if (!path) return '尚未创建';
    const parts = path.split(/[\\/]/).filter(Boolean);
    return parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : path;
}

export function DataCollectionPanel({isRunning}: {isRunning: boolean}) {
    const [options, setOptions] = useState<CollectionOptions>({...DEFAULT_COLLECTION_OPTIONS});
    const [status, setStatus] = useState<CollectionStatus | null>(null);
    const [outputRoot, setOutputRoot] = useState('');
    const [detectorError, setDetectorError] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');

    useEffect(() => {
        let mounted = true;
        const unsubscribe = window.dataCollection.onState(next => {
            if (mounted) setStatus(next);
        });
        window.dataCollection.get().then(payload => {
            if (!mounted) return;
            setOptions(payload.options);
            setStatus(payload.status);
            setOutputRoot(payload.outputRoot);
            setDetectorError(payload.detector.available ? '' : (payload.detector.error ?? '棋子检测程序不可用'));
        }).catch((reason: Error) => {
            if (mounted) setError(reason.message);
        });
        return () => {
            mounted = false;
            unsubscribe();
        };
    }, []);

    const running = status?.phase === 'running' || status?.phase === 'starting' || status?.phase === 'waiting';

    const start = async () => {
        setBusy(true);
        setError('');
        try {
            setStatus(await window.dataCollection.start(options));
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : String(reason));
        } finally {
            setBusy(false);
        }
    };

    const stop = async () => {
        setBusy(true);
        setError('');
        try {
            setStatus(await window.dataCollection.stop());
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : String(reason));
        } finally {
            setBusy(false);
        }
    };

    const openDir = async () => {
        const result = await window.dataCollection.openDir();
        if (result.error) setError(result.error);
    };

    // 跟随挂机：用 ref 读取最新的运行 / busy 状态，避免把 start/stop 放进 effect 依赖里反复触发
    const runningRef = useRef(running);
    const busyRef = useRef(busy);
    const startRef = useRef(start);
    const stopRef = useRef(stop);
    runningRef.current = running;
    busyRef.current = busy;
    startRef.current = start;
    stopRef.current = stop;

    useEffect(() => {
        if (!options.autoFollowHex) return;
        if (isRunning && !runningRef.current && !busyRef.current) {
            void startRef.current();
        }
    }, [isRunning, options.autoFollowHex]);

    useEffect(() => {
        if (!options.autoFollowHex) return;
        if (!isRunning && runningRef.current) {
            void stopRef.current();
        }
        // 只在挂机状态变化时判断，避免采集状态更新时重复调用
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isRunning]);

    const phase = status?.phase ?? 'idle';
    const metrics = status ? [
        ['保存帧', status.frames],
        ['占位棋子', status.units],
        ['身份未知', status.unknownUnits],
        ['困难样本', status.hardCases],
        ['装备图标', status.items],
        ['回合', status.lastRound ?? '未知'],
    ] as const : [];

    return (
        <Panel>
            <Header>
                <Title><StorageIcon/>数据采集</Title>
                <Badge $phase={phase}>{STATUS_TEXT[phase]}</Badge>
                {status?.message && <Hint>{status.message}</Hint>}
                <Spacer/>
                <LabelLink to={RoutePath.LABELS}>去标注</LabelLink>
                <Button $variant="ghost" type="button" onClick={() => void openDir()}>
                    <FolderOpenIcon/>数据集目录
                </Button>
                {running
                    ? <Button $variant="danger" type="button" disabled={busy} onClick={() => void stop()}>
                        <StopIcon/>{busy ? '停止中…' : '停止采集'}
                    </Button>
                    : <Button $variant="gold" type="button" disabled={busy} onClick={() => void start()}>
                        <PlayArrowIcon/>{busy ? '启动中…' : '开始采集'}
                    </Button>}
            </Header>

            <Body>
                {(running || (status?.frames ?? 0) > 0) && metrics.length > 0 && <Metrics>
                    {metrics.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
                </Metrics>}
                <Hint>
                    只读屏幕，不点击、不发送游戏输入。素材写入 <strong>{shortPath(status?.sessionDir ?? outputRoot)}</strong>。
                </Hint>
                {detectorError && <ErrorText>棋子检测模型不可用：{detectorError}。仍会保存整帧和槽位裁图，但不会写 YOLO 落格。</ErrorText>}
                {status?.detectorError && status.detectorError !== detectorError && <ErrorText>{status.detectorError}</ErrorText>}
                {(error || status?.lastError) && <ErrorText role="alert">{error || status?.lastError}</ErrorText>}

                <Settings>
                    <summary><TuneIcon/>采集设置</summary>
                    <SettingsGrid>
                        <label>采集间隔（秒）
                            <input type="number" min={1} max={60} value={options.intervalSeconds} disabled={running}
                                onChange={event => setOptions({...options, intervalSeconds: Number(event.target.value)})}/>
                        </label>
                        <label>同状态冷却（秒）
                            <input type="number" min={0} max={600} value={options.sameStateCooldownSeconds} disabled={running}
                                onChange={event => setOptions({...options, sameStateCooldownSeconds: Number(event.target.value)})}/>
                        </label>
                        <label>检测阈值
                            <input type="number" min={0.05} max={0.95} step={0.05} value={options.detectionThreshold} disabled={running}
                                onChange={event => setOptions({...options, detectionThreshold: Number(event.target.value)})}/>
                        </label>
                        <div className="checks">
                            <label><input type="checkbox" checked={options.saveFrames} disabled={running}
                                onChange={event => setOptions({...options, saveFrames: event.target.checked})}/>保存整帧</label>
                            <label><input type="checkbox" checked={options.saveCrops} disabled={running}
                                onChange={event => setOptions({...options, saveCrops: event.target.checked})}/>保存槽位裁图</label>
                            <label><input type="checkbox" checked={options.saveInventory} disabled={running}
                                onChange={event => setOptions({...options, saveInventory: event.target.checked})}/>保存装备图标</label>
                            <label><input type="checkbox" checked={options.autoFollowHex}
                                onChange={event => setOptions({...options, autoFollowHex: event.target.checked})}/>跟随挂机自动开始 / 停止</label>
                        </div>
                    </SettingsGrid>
                    <Hint>
                        每帧同时写入整帧、750×390 棋盘 ROI、槽位裁图和 manifest；身份来自原版识别，
                        未运行挂机时只保存无标签素材。YOLO 漏检和身份未知的条目会记入困难样本。
                    </Hint>
                </Settings>
            </Body>
        </Panel>
    );
}
