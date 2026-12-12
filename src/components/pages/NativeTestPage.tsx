import {useState} from 'react';
import styled from 'styled-components';
import ScienceIcon from '@mui/icons-material/Science';
import ImageSearchIcon from '@mui/icons-material/ImageSearch';
import PhotoCameraIcon from '@mui/icons-material/PhotoCamera';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import RefreshIcon from '@mui/icons-material/Refresh';
import {hextechButtonGhost, hextechButtonGold, hextechPanel, hextechPanelSeeThrough} from '../../styles/hextech';
import type {
    NativeField, NativeTestFullState, NativeTestResult,
} from '../../../src-backend/native-test/types';

type Tab = 'overview' | 'shop' | 'board' | 'heroes' | 'equipment' | 'traits';

const Page = styled.div`
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 20px;
  overflow: hidden;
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
  padding: 12px 16px;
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
  p {
    margin: 2px 0 0;
    color: ${props => props.theme.colors.textSecondary};
    font-size: ${props => props.theme.fontSizes.small};
  }
`;

const Spacer = styled.div`flex: 1;`;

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

const PathText = styled.code`
  padding: 5px 10px;
  background: ${props => props.theme.colors.sidebarBg};
  border: 1px solid ${props => props.theme.colors.goldDeep};
  color: ${props => props.theme.colors.textSecondary};
  font-size: 0.72rem;
  overflow-wrap: anywhere;
`;

const ErrorText = styled.div`
  color: ${props => props.theme.colors.error};
  font-size: 0.78rem;
  padding: 0 4px;
  flex-shrink: 0;
`;

const Summary = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(105px, 1fr));
  gap: 7px;
  flex-shrink: 0;
`;

const FieldCard = styled.div<{$accent: string}>`
  ${hextechPanel};
  ${hextechPanelSeeThrough};
  position: relative;
  padding: 8px 11px 9px;
  overflow: hidden;

  &::before {
    content: '';
    position: absolute;
    inset: 0 auto 0 0;
    width: 3px;
    background: ${props => props.$accent};
  }
  span {
    display: block;
    color: ${props => props.theme.colors.textSecondary};
    font-size: 0.68rem;
    letter-spacing: 1px;
  }
  strong {
    display: block;
    margin-top: 3px;
    color: ${props => props.theme.colors.goldBright};
    font-size: 1.02rem;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
`;

const Main = styled.div`
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1.45fr) minmax(360px, 1fr);
  gap: 10px;

  @media (max-width: 1080px) {
    grid-template-columns: minmax(0, 1fr);
    overflow-y: auto;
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

  img {
    display: block;
    width: 100%;
    height: auto;
    border: 1px solid ${props => props.theme.colors.goldDim};
    background: #0b111b;
  }
`;

const PreviewMeta = styled.div`
  display: flex;
  gap: 12px;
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
  padding: 7px 11px;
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

const BoardGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 4px;
`;

const BenchGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(9, minmax(0, 1fr));
  gap: 4px;
`;

const Slot = styled.div<{$occupied: boolean}>`
  min-height: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 0.66rem;
  border: 1px solid ${props => props.$occupied ? props.theme.colors.accentCyan : props.theme.colors.goldDeep};
  background: ${props => props.$occupied ? `${props.theme.colors.accentCyan}20` : 'rgba(0,0,0,0.16)'};
  color: ${props => props.$occupied ? props.theme.colors.goldBright : props.theme.colors.textSecondary};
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
        {items.slice(0, 5).map(item => <span key={`${item.name}-${item.score}`}>{item.name} {item.score.toFixed(2)}</span>)}
    </Chips>;
}

export default function NativeTestPage() {
    const [imagePath, setImagePath] = useState('');
    const [result, setResult] = useState<NativeTestResult | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [tab, setTab] = useState<Tab>('overview');

    const full: NativeTestFullState | null = result?.fullState ?? null;
    const hud = full ?? {};

    const pick = async () => {
        setError('');
        const reply = await window.nativeTest.pickImage();
        if (reply.error) setError(reply.error);
        else if (reply.path) {
            setImagePath(reply.path);
            setResult(null);
        }
    };

    const capture = async () => {
        setBusy(true);
        setError('');
        try {
            const reply = await window.nativeTest.capture();
            if (reply.error) throw new Error(reply.error);
            if (!reply.path) return;
            setImagePath(reply.path);
            setResult(await window.nativeTest.run(reply.path));
            setTab('overview');
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : String(reason));
        } finally {
            setBusy(false);
        }
    };

    const run = async () => {
        if (!imagePath || busy) return;
        setBusy(true);
        setError('');
        try {
            setResult(await window.nativeTest.run(imagePath));
            setTab('overview');
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : String(reason));
        } finally {
            setBusy(false);
        }
    };

    const summary = [
        {label: '回合', value: known(hud.round), accent: '#C8AA6E'},
        {label: '阶段', value: phaseName(hud.phase), accent: '#3d9bff'},
        {label: '血量', value: known(hud.player?.hp), accent: '#e36a8a'},
        {label: '排名', value: known(hud.player?.rank, '未知'), accent: '#ffba6e'},
        {label: '等级', value: known(hud.level), accent: '#3dd68c'},
        {label: '经验', value: hud.xp?.status === 'known' && hud.xp.value ? `${hud.xp.value.current}/${hud.xp.value.target}` : '未知', accent: '#b06cff'},
        {label: '金币', value: known(hud.gold), accent: '#f1c40f'},
    ];

    const boardSlots = result ? Object.keys(result.board).sort() : [];
    const benchSlots = result ? Object.keys(result.bench).sort() : [];
    const shop = hud.shop ?? [];
    const inventory = hud.inventory?.slots ?? [];

    return (
        <Page>
            <Header>
                <div>
                    <h1><ScienceIcon/>原生识别测试</h1>
                    <p>单帧观察：HUD、商店、玩家、羁绊、装备、棋盘占位和英雄分类。</p>
                </div>
                <Spacer/>
                <Button type="button" disabled={busy} onClick={() => void pick()}><ImageSearchIcon/>选择截图</Button>
                <Button type="button" disabled={busy} onClick={() => void capture()}><PhotoCameraIcon/>截取 TFT 窗口</Button>
                <Button $variant="gold" type="button" disabled={busy || !imagePath} onClick={() => void run()}>
                    <PlayArrowIcon/>{busy ? '识别中…' : '运行识别'}
                </Button>
                {result && <Button type="button" disabled={busy} onClick={() => void run()}><RefreshIcon/>重新识别</Button>}
            </Header>

            {imagePath && <PathText>{imagePath}</PathText>}
            {error && <ErrorText role="alert">{error}</ErrorText>}
            {result?.fullStateError && <ErrorText role="alert">HUD 识别不可用：{result.fullStateError}</ErrorText>}

            {result && <>
                <Summary>
                    {summary.map(item => <FieldCard key={item.label} $accent={item.accent}>
                        <span>{item.label}</span>
                        <strong title={item.value}>{item.value}</strong>
                    </FieldCard>)}
                </Summary>

                <Main>
                    <PreviewPanel>
                        {result.annotated ? <img src={result.annotated} alt="原生识别叠框图"/> :
                            <Hint>识别完成，但没有生成叠框图。</Hint>}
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

                    <RightPanel>
                        <Tabs>
                            {([
                                ['overview', '总览'], ['shop', '商店'], ['board', '棋盘'],
                                ['heroes', '英雄'], ['equipment', '装备'], ['traits', '羁绊'],
                            ] as Array<[Tab, string]>).map(([key, label]) => (
                                <TabButton key={key} type="button" $active={tab === key} onClick={() => setTab(key)}>{label}</TabButton>
                            ))}
                        </Tabs>
                        <Content>
                            {tab === 'overview' && <>
                                <Section>
                                    <SectionTitle>玩家</SectionTitle>
                                    <MetricGrid>
                                        <Metric><span>血量</span><b>{known(hud.player?.hp)}</b></Metric>
                                        <Metric><span>排名</span><b>{known(hud.player?.rank)}</b></Metric>
                                        <Metric><span>等级</span><b>{known(hud.level)}</b></Metric>
                                        <Metric><span>经验</span><b>{hud.xp?.status === 'known' && hud.xp.value ? `${hud.xp.value.current}/${hud.xp.value.target}` : '未知'}</b></Metric>
                                        <Metric><span>金币</span><b>{known(hud.gold)}</b></Metric>
                                        <Metric><span>升级缺口</span><b>{hud.nextLevel?.status === 'known' && hud.nextLevel.value ? `${hud.nextLevel.value.xpRemaining} XP` : '未知'}</b></Metric>
                                        <Metric><span>买满经验</span><b>{hud.nextLevel?.status === 'known' && hud.nextLevel.value?.purchaseCostGold?.status === 'known' ? `${hud.nextLevel.value.purchaseCostGold.value} 金` : '未知'}</b></Metric>
                                        <Metric><span>刷新费用</span><b>{hud.shopReroll?.costGold?.status === 'known' ? hud.shopReroll.costGold.value : '未知'}</b></Metric>
                                    </MetricGrid>
                                </Section>
                                <Section>
                                    <SectionTitle>玩家列表</SectionTitle>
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
                                    <SectionTitle>耗时</SectionTitle>
                                    <Hint>
                                        占位 {Number(result.timings?.occupancy?.totalMs ?? 0).toFixed(0)} ms ·
                                        全字段 {Number(result.timings?.fullState?.totalMs ?? 0).toFixed(0)} ms
                                    </Hint>
                                </Section>
                            </>}

                            {tab === 'shop' && <Section>
                                <SectionTitle>商店</SectionTitle>
                                <ShopGrid>
                                    {shop.map(item => {
                                        const cost = item.costGold?.status === 'known' ? Number(item.costGold.value) : 0;
                                        return <ShopCard key={item.slot} $cost={cost}>
                                            <b>{item.unit?.status === 'known' ? item.unit.value?.name : '未知'}</b>
                                            <span>{cost || '?'} 费 · {starPips(item.star)}</span>
                                        </ShopCard>;
                                    })}
                                </ShopGrid>
                                <Hint>免费刷新：{hud.shopReroll?.hasFree?.status === 'known' ? (hud.shopReroll.hasFree.value ? '有' : '无') : '未知'}
                                    {hud.shopReroll?.count?.status === 'known' ? ` · 剩余 ${hud.shopReroll.count.value}` : ''}</Hint>
                            </Section>}

                            {tab === 'board' && <>
                                <Section>
                                    <SectionTitle>棋盘占位</SectionTitle>
                                    <BoardGrid>
                                        {boardSlots.map(slot => <Slot key={slot} $occupied={result.board[slot]?.status === 'occupied'} title={slot}>
                                            {slot.replace('R', '').replace('_C', ':')}
                                        </Slot>)}
                                    </BoardGrid>
                                </Section>
                                <Section>
                                    <SectionTitle>备战席占位</SectionTitle>
                                    <BenchGrid>
                                        {benchSlots.map(slot => <Slot key={slot} $occupied={result.bench[slot]?.status === 'occupied'} title={slot}>
                                            {slot.replace('SLOT_', '')}
                                        </Slot>)}
                                    </BenchGrid>
                                </Section>
                                <Hint>亮色表示有占位；暗色是 unknown，不代表空格。</Hint>
                            </>}

                            {tab === 'heroes' && <Section>
                                <SectionTitle>英雄分类（检测框 top-5）</SectionTitle>
                                <List>
                                    {result.detections.length === 0 && <Hint>没有检测到己方棋子。</Hint>}
                                    {result.detections.map((detection, index) => (
                                        <ListItem key={`${detection.slot ?? 'unmapped'}-${index}`}>
                                            <strong>{detection.slot ?? '未落格'} · 检测 {detection.score.toFixed(2)}</strong>
                                            <small>{detection.unmappedReason ? `原因: ${detection.unmappedReason}` : '已映射到棋盘 / 备战席'}</small>
                                            <TopPredictions items={detection.heroes}/>
                                        </ListItem>
                                    ))}
                                </List>
                            </Section>}

                            {tab === 'equipment' && <>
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

                            <Section>
                                <Json>
                                    <summary>原始识别 JSON</summary>
                                    <pre>{JSON.stringify(result, null, 2)}</pre>
                                </Json>
                            </Section>
                        </Content>
                    </RightPanel>
                </Main>
            </>}
        </Page>
    );
}
