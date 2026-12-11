import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import styled from 'styled-components';
import RefreshIcon from '@mui/icons-material/Refresh';
import FileDownloadIcon from '@mui/icons-material/FileDownload';
import CheckIcon from '@mui/icons-material/Check';
import BlockIcon from '@mui/icons-material/Block';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import SearchIcon from '@mui/icons-material/Search';
import {hextechButtonGhost, hextechButtonGold, hextechPanel, hextechPanelSeeThrough} from '../../styles/hextech';
import {toast} from '../toast/toast-core';
import type {CropRow, LabelFilter, LabelPage} from '../../../src-backend/labeling/types';

const FILTERS: Array<{key: LabelFilter; label: string}> = [
    {key: 'all', label: '全部'},
    {key: 'unknown', label: '身份未知'},
    {key: 'stale', label: '历史身份'},
    {key: 'fresh', label: '自动新鲜'},
    {key: 'manual', label: '已标注'},
    {key: 'ignored', label: '已忽略'},
];

/** 和阵容页相同的腾讯 CDN 头像源，按 chessId 取英雄头像 */
const AVATAR_URL_BASE = 'https://game.gtimg.cn/images/lol/act/img/tft/champions/{chessId}.png';

/** 本地打包的 S19 原画，按 chessId 索引；优先于远程头像，避免显示成名字模板图 */
const LOCAL_SPLASH_ART: Record<string, string> = Object.fromEntries(
    Object.entries(import.meta.glob('../../assets/splash/s19/*.webp', {eager: true, import: 'default'}) as Record<string, string>)
        .map(([file, url]) => [file.replace(/^.*\/(\d+)\.webp$/, '$1'), url]),
);

function avatarUrl(chessId: string | null | undefined): string | null {
    if (!chessId) return null;
    return LOCAL_SPLASH_ART[chessId] ?? AVATAR_URL_BASE.replace('{chessId}', chessId);
}

const Page = styled.div`
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: ${props => props.theme.spacing.small};
  padding: ${props => props.theme.spacing.medium} ${props => props.theme.spacing.large};
  overflow: hidden;
  color: ${props => props.theme.colors.text};
`;

const Header = styled.div`
  ${hextechPanel};
  ${hextechPanelSeeThrough};
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 10px 14px;
  flex-shrink: 0;

  h1 {
    margin: 0;
    font-size: 1.05rem;
    letter-spacing: 1px;
    color: ${props => props.theme.colors.goldBright};
  }
`;

const Hint = styled.span`
  color: ${props => props.theme.colors.textSecondary};
  font-size: ${props => props.theme.fontSizes.small};
`;

const Spacer = styled.div`flex: 1;`;

const Button = styled.button<{$variant?: 'gold' | 'danger'}>`
  ${props => props.$variant === 'gold' ? hextechButtonGold : props.$variant === 'danger' ? hextechButtonGhost : hextechButtonGhost};
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  font-size: 0.78rem;

  svg { font-size: 1rem; }
`;

const Toolbar = styled.div`
  ${hextechPanel};
  ${hextechPanelSeeThrough};
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 12px;
  flex-shrink: 0;
`;

const Select = styled.select`
  background: ${props => props.theme.colors.sidebarBg};
  color: ${props => props.theme.colors.goldBright};
  border: 1px solid ${props => props.theme.colors.goldDim};
  padding: 5px 8px;
  max-width: 260px;
  font-size: 0.78rem;
`;

const FilterButton = styled.button<{$active: boolean}>`
  appearance: none;
  background: ${props => props.$active ? props.theme.colors.navActiveBg : 'transparent'};
  border: 1px solid ${props => props.$active ? props.theme.colors.accentCyan : props.theme.colors.goldDim};
  color: ${props => props.$active ? props.theme.colors.goldBright : props.theme.colors.textSecondary};
  padding: 4px 9px;
  font-size: 0.75rem;
  cursor: pointer;

  b { margin-left: 4px; font-weight: 600; color: ${props => props.theme.colors.accentCyan}; }
`;

const Main = styled.div`
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 420px;
  gap: ${props => props.theme.spacing.small};

  @media (max-width: 980px) {
    grid-template-columns: minmax(0, 1fr);
    overflow-y: auto;
  }
`;

const Grid = styled.div`
  ${hextechPanel};
  ${hextechPanelSeeThrough};
  min-height: 0;
  overflow-y: auto;
  padding: 10px;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
  align-content: start;
  gap: 10px;
`;

const Card = styled.button<{$selected: boolean}>`
  appearance: none;
  background: ${props => props.$selected ? props.theme.colors.navActiveBg : props.theme.colors.statsCardBg};
  border: 1px solid ${props => props.$selected ? props.theme.colors.accentCyan : props.theme.colors.statsCardBorder};
  color: ${props => props.theme.colors.text};
  padding: 7px;
  cursor: pointer;
  text-align: left;
  display: grid;
  gap: 6px;
  min-width: 0;

  img {
    width: 100%;
    aspect-ratio: 1 / 1;
    object-fit: contain;
    background: #0b111b;
    image-rendering: auto;
  }

  strong {
    font-size: 0.86rem;
    line-height: 1.25;
    color: ${props => props.theme.colors.goldBright};
    overflow-wrap: anywhere;
  }

  small {
    font-size: 0.72rem;
    color: ${props => props.theme.colors.textSecondary};
    overflow-wrap: anywhere;
  }
`;

const BadgeRow = styled.div`
  display: flex;
  gap: 4px;
  flex-wrap: wrap;

  span {
    font-size: 0.62rem;
    padding: 1px 5px;
    border: 1px solid currentColor;
    color: ${props => props.theme.colors.textSecondary};
  }
  .fresh { color: ${props => props.theme.colors.accentCyan}; }
  .manual { color: ${props => props.theme.colors.gold}; }
  .ignored { color: ${props => props.theme.colors.error}; }
`;

const Detail = styled.aside`
  ${hextechPanel};
  ${hextechPanelSeeThrough};
  min-height: 0;
  overflow-y: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
`;

const BigImage = styled.img`
  width: 100%;
  max-height: 260px;
  object-fit: contain;
  background: #0b111b;
  border: 1px solid ${props => props.theme.colors.goldDim};
`;

const DetailTitle = styled.h2`
  margin: 0;
  font-size: 0.95rem;
  color: ${props => props.theme.colors.goldBright};
`;

const Meta = styled.div`
  display: grid;
  gap: 3px;
  font-size: 0.75rem;
  color: ${props => props.theme.colors.textSecondary};

  b { color: ${props => props.theme.colors.text}; font-weight: 600; }
`;

const SearchBox = styled.label`
  display: flex;
  align-items: center;
  gap: 6px;
  background: ${props => props.theme.colors.sidebarBg};
  border: 1px solid ${props => props.theme.colors.goldDim};
  padding: 6px 9px;

  input {
    flex: 1;
    min-width: 0;
    background: transparent;
    border: 0;
    color: ${props => props.theme.colors.text};
    outline: none;
    font-size: 0.86rem;
  }
  svg { font-size: 1.05rem; color: ${props => props.theme.colors.textSecondary}; }
`;

const ChampionList = styled.div`
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
  max-height: 280px;
  overflow-y: auto;
  padding-right: 2px;
`;

const ChampionButton = styled.button<{$active: boolean; $cost: number}>`
  appearance: none;
  display: flex;
  align-items: center;
  gap: 7px;
  text-align: left;
  padding: 5px 7px;
  background: ${props => props.$active ? props.theme.colors.navActiveBg : 'rgba(0,0,0,0.18)'};
  border: 1px solid ${props => props.$active ? props.theme.colors.accentCyan : props.theme.colors.goldDeep};
  border-left: 3px solid ${props => props.$cost >= 5 ? '#f1c40f' : props.$cost === 4 ? '#b06cff' :
    props.$cost === 3 ? '#3d9bff' : props.$cost === 2 ? '#3dd68c' : '#9aa6b6'};
  color: ${props => props.$active ? props.theme.colors.goldBright : props.theme.colors.text};
  font-size: 0.84rem;
  cursor: pointer;
  min-width: 0;

  img {
    width: 30px;
    height: 30px;
    flex-shrink: 0;
    object-fit: cover;
    object-position: center 30%;
    border-radius: 3px;
    background: #0b111b;
  }

  .name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  small {
    margin-left: auto;
    flex-shrink: 0;
    color: ${props => props.theme.colors.textSecondary};
    font-size: 0.7rem;
  }
`;

const SelectedChampion = styled.div`
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px;
  background: ${props => props.theme.colors.statsCardBg};
  border: 1px solid ${props => props.theme.colors.goldDim};
  min-height: 52px;

  img {
    width: 40px;
    height: 40px;
    object-fit: cover;
    object-position: center 30%;
    border-radius: 4px;
    background: #0b111b;
  }

  div { display: grid; gap: 2px; min-width: 0; }
  b { color: ${props => props.theme.colors.goldBright}; font-size: 0.95rem; }
  span { color: ${props => props.theme.colors.textSecondary}; font-size: 0.72rem; }
`;

const Row = styled.div`
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
`;

const StarButton = styled.button<{$active: boolean}>`
  appearance: none;
  padding: 3px 8px;
  background: ${props => props.$active ? props.theme.colors.navActiveBg : 'transparent'};
  border: 1px solid ${props => props.$active ? props.theme.colors.gold : props.theme.colors.goldDeep};
  color: ${props => props.$active ? props.theme.colors.goldBright : props.theme.colors.textSecondary};
  cursor: pointer;
  font-size: 0.75rem;
`;

const ErrorText = styled.div`
  color: ${props => props.theme.colors.error};
  font-size: 0.76rem;
`;

const Empty = styled.div`
  grid-column: 1 / -1;
  padding: 40px 10px;
  text-align: center;
  color: ${props => props.theme.colors.textSecondary};
`;

function labelOf(row: CropRow): string {
    if (row.manual?.status === 'ignored') return '已忽略';
    if (row.manual?.status === 'confirmed') return row.manual.championName ?? row.manual.championId ?? '已标注';
    if (row.auto.championName) return `${row.auto.championName}${row.auto.fresh ? '' : '（历史）'}`;
    return row.auto.championId ?? '身份未知';
}

function starText(star: number): string {
    return star > 0 ? `${star}星` : '星级未知';
}

export default function LabelingPage() {
    const [page, setPage] = useState<LabelPage | null>(null);
    const [session, setSession] = useState('');
    const [match, setMatch] = useState('');
    const [filter, setFilter] = useState<LabelFilter>('unknown');
    const [pageNo, setPageNo] = useState(1);
    const [selectedKey, setSelectedKey] = useState<string | null>(null);
    const [draft, setDraft] = useState<{championId: string | null; championName: string | null; star: number}>({
        championId: null, championName: null, star: 0,
    });
    const [search, setSearch] = useState('');
    const [includeAuto, setIncludeAuto] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [reload, setReload] = useState(0);
    const [exportInfo, setExportInfo] = useState('');
    const pendingIndex = useRef<number | null>(null);

    const load = useCallback(async (targetPage = pageNo) => {
        setBusy(true);
        setError('');
        try {
            const next = await window.labeling.query({session: session || undefined, match: match || undefined, filter, page: targetPage, pageSize: 40});
            setPage(next);
            if (next.page !== targetPage) setPageNo(next.page);
            if (pendingIndex.current !== null) {
                const index = Math.min(Math.max(0, pendingIndex.current), next.rows.length - 1);
                setSelectedKey(next.rows[index]?.key ?? null);
                pendingIndex.current = null;
            } else {
                setSelectedKey(current => current && next.rows.some(row => row.key === current)
                    ? current : (next.rows[0]?.key ?? null));
            }
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : String(reason));
        } finally {
            setBusy(false);
        }
    }, [session, match, filter, pageNo]);

    useEffect(() => {
        void load(pageNo);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [session, match, filter, pageNo, reload]);

    const selected = page?.rows.find(row => row.key === selectedKey) ?? null;

    useEffect(() => {
        if (!selected) return;
        setDraft({
            championId: selected.manual?.championId ?? selected.auto.championId,
            championName: selected.manual?.championName ?? selected.auto.championName,
            star: selected.manual?.star ?? selected.auto.star ?? 0,
        });
        setSearch('');
    }, [selected]);

    const options = useMemo(() => {
        const query = search.trim().toLowerCase();
        const list = page?.catalog ?? [];
        return query
            ? list.filter(option => option.name.includes(search.trim()) || option.id.toLowerCase().includes(query))
            : list;
    }, [page?.catalog, search]);

    const move = (direction: -1 | 1) => {
        if (!page || page.rows.length === 0) return;
        const index = Math.max(0, page.rows.findIndex(row => row.key === selectedKey));
        const next = index + direction;
        if (next >= 0 && next < page.rows.length) {
            setSelectedKey(page.rows[next].key);
            return;
        }
        if (direction > 0 && pageNo < Math.ceil(page.total / page.pageSize)) {
            pendingIndex.current = 0;
            setPageNo(pageNo + 1);
        } else if (direction < 0 && pageNo > 1) {
            pendingIndex.current = 39;
            setPageNo(pageNo - 1);
        }
    };

    const saveAndNext = async (status: 'confirmed' | 'ignored') => {
        if (!selected || busy) return;
        if (status === 'confirmed' && !draft.championId) {
            setError('请先选择英雄');
            return;
        }
        const index = Math.max(0, page?.rows.findIndex(row => row.key === selected.key) ?? 0);
        setBusy(true);
        setError('');
        try {
            await window.labeling.save({
                key: selected.key,
                championId: status === 'ignored' ? null : draft.championId,
                championName: status === 'ignored' ? null : draft.championName,
                star: status === 'ignored' ? 0 : draft.star,
                status,
            });
            pendingIndex.current = index;
            setReload(value => value + 1);
            toast.success(status === 'ignored' ? '已忽略这张裁图' : '标注已保存');
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : String(reason));
        } finally {
            setBusy(false);
        }
    };

    const refresh = async () => {
        setBusy(true);
        try {
            await window.labeling.refresh();
            setSelectedKey(null);
            pendingIndex.current = 0;
            setPageNo(1);
            setReload(value => value + 1);
            toast.success('标注索引已刷新');
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : String(reason));
        } finally {
            setBusy(false);
        }
    };

    const exportLabels = async () => {
        setBusy(true);
        setError('');
        try {
            const result = await window.labeling.export(includeAuto);
            const text = `已导出 ${result.total} 张，跳过 ${result.skipped} 张：${result.path}`;
            setExportInfo(text);
            toast.success('标注已导出');
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : String(reason));
        } finally {
            setBusy(false);
        }
    };

    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            const target = event.target as HTMLElement | null;
            if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
            if (event.key === 'ArrowRight') { event.preventDefault(); move(1); }
            else if (event.key === 'ArrowLeft') { event.preventDefault(); move(-1); }
            else if (event.key === 'Enter') { event.preventDefault(); void saveAndNext('confirmed'); }
            else if (event.key === 'Escape') { setSelectedKey(null); }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [page, selectedKey, pageNo, draft, busy]);

    const sessionOptions = page?.sessions ?? [];
    const matchOptions = sessionOptions.find(option => option.session === session)?.matches ?? [];
    const totalPages = page ? Math.max(1, Math.ceil(page.total / page.pageSize)) : 1;
    const selectedChampion = draft.championId
        ? page?.catalog.find(option => option.id === draft.championId) ?? null
        : null;

    return (
        <Page>
            <Header>
                <h1>数据标注</h1>
                <Hint>修正 / 确认采集裁图的英雄身份，导出后用于训练分类器。</Hint>
                <Spacer/>
                <label style={{fontSize: '0.75rem', display: 'inline-flex', alignItems: 'center', gap: 4}}>
                    <input type="checkbox" checked={includeAuto} onChange={event => setIncludeAuto(event.target.checked)}/>
                    导出时包含自动新鲜标签
                </label>
                <Button type="button" disabled={busy} onClick={() => void refresh()}><RefreshIcon/>刷新索引</Button>
                <Button $variant="gold" type="button" disabled={busy} onClick={() => void exportLabels()}><FileDownloadIcon/>导出标注</Button>
            </Header>

            <Toolbar>
                <Select value={session} onChange={event => { setSession(event.target.value); setMatch(''); setPageNo(1); }}>
                    <option value="">全部 session</option>
                    {sessionOptions.map(option => <option key={option.session} value={option.session}>{option.session}</option>)}
                </Select>
                <Select value={match} onChange={event => { setMatch(event.target.value); setPageNo(1); }}>
                    <option value="">全部对局</option>
                    {matchOptions.map(value => <option key={value} value={value}>{value}</option>)}
                </Select>
                {FILTERS.map(item => (
                    <FilterButton key={item.key} type="button" $active={filter === item.key}
                        onClick={() => { setFilter(item.key); setPageNo(1); setSelectedKey(null); }}>
                        {item.label}<b>{page?.counts[item.key] ?? 0}</b>
                    </FilterButton>
                ))}
                <Spacer/>
                <Hint>{page?.total ?? 0} 张 · 第 {pageNo}/{totalPages} 页 · 已标注 {page?.manualTotal ?? 0}</Hint>
                <Button type="button" disabled={busy || pageNo <= 1} onClick={() => setPageNo(pageNo - 1)}><ChevronLeftIcon/></Button>
                <Button type="button" disabled={busy || pageNo >= totalPages} onClick={() => setPageNo(pageNo + 1)}><ChevronRightIcon/></Button>
            </Toolbar>

            {error && <ErrorText>{error}</ErrorText>}
            {exportInfo && <Hint>{exportInfo}</Hint>}

            <Main>
                <Grid>
                    {!page || page.rows.length === 0 ? (
                        <Empty>{busy ? '正在加载裁图…' : '当前筛选没有裁图。先运行数据采集，或点「刷新索引」。'}</Empty>
                    ) : page.rows.map(row => (
                        <Card key={row.key} type="button" $selected={row.key === selectedKey}
                            onClick={() => setSelectedKey(row.key)}>
                            {row.imageUrl ? <img src={row.imageUrl} alt={labelOf(row)}/> : <div style={{aspectRatio: '1 / 1'}}/>}
                            <strong>{labelOf(row)}</strong>
                            <small>{starText(row.auto.star)} · {row.zone === 'board' ? row.slot : `备战 ${row.slot.replace('SLOT_', '')}`} · 帧 {row.frameId}</small>
                            <BadgeRow>
                                {row.manual?.status === 'confirmed' && <span className="manual">已标注</span>}
                                {row.manual?.status === 'ignored' && <span className="ignored">忽略</span>}
                                {!row.manual && row.auto.fresh && <span className="fresh">自动</span>}
                                {!row.manual && !row.auto.fresh && <span>历史</span>}
                            </BadgeRow>
                        </Card>
                    ))}
                </Grid>

                <Detail>
                    {!selected ? <Empty>选择左侧一张裁图开始标注。</Empty> : <>
                        {selected.imageUrl && <BigImage src={selected.imageUrl} alt={labelOf(selected)}/>}
                        <DetailTitle>{labelOf(selected)}</DetailTitle>
                        <Meta>
                            <span>对局：<b>{selected.match}</b> · 帧 <b>{selected.frameId}</b></span>
                            <span>位置：<b>{selected.zone === 'board' ? '棋盘' : '备战席'} {selected.slot}</b> · 回合 <b>{selected.round ?? '未知'}</b></span>
                            <span>自动标签：<b>{selected.auto.championName ?? selected.auto.championId ?? '未知'}</b> · {starText(selected.auto.star)} · {selected.auto.fresh ? '新鲜' : '历史'}</span>
                            <span>YOLO：<b>{selected.auto.yoloScore === null ? '无检测框' : selected.auto.yoloScore.toFixed(2)}</b> · 血条 <b>{selected.auto.healthBar ? '有' : '无'}</b> · 阵面 <b>{selected.formationTrusted ? '可信' : '战斗/未知'}</b></span>
                        </Meta>

                        <SearchBox>
                            <SearchIcon/>
                            <input value={search} onChange={event => setSearch(event.target.value)} placeholder="搜索英雄中文名 / ID"/>
                        </SearchBox>
                        <SelectedChampion>
                            {selectedChampion && avatarUrl(selectedChampion.chessId) &&
                                <img src={avatarUrl(selectedChampion.chessId)!} alt=""
                                    onError={event => { event.currentTarget.style.visibility = 'hidden'; }}/>}
                            <div>
                                <b>{selectedChampion?.name ?? '未选择英雄'}</b>
                                <span>{selectedChampion ? `${selectedChampion.cost} 费 · ${selectedChampion.id}` : '从下面列表选择，或用搜索框查找'}</span>
                            </div>
                            {selectedChampion && <Button type="button" onClick={() => setDraft({...draft, championId: null, championName: null})}>清除</Button>}
                        </SelectedChampion>
                        <ChampionList>
                            {options.map(option => (
                                <ChampionButton key={option.id} type="button" $active={draft.championId === option.id} $cost={option.cost}
                                    title={`${option.name} · ${option.id} · ${option.cost}费`}
                                    onClick={() => setDraft({championId: option.id, championName: option.name, star: draft.star})}>
                                    {avatarUrl(option.chessId) && <img src={avatarUrl(option.chessId)!} alt=""
                                        onError={event => { event.currentTarget.style.visibility = 'hidden'; }}/>}
                                    <span className="name">{option.name}</span>
                                    <small>{option.cost}费</small>
                                </ChampionButton>
                            ))}
                        </ChampionList>

                        <Row>
                            <Hint>星级：</Hint>
                            {[0, 1, 2, 3].map(star => (
                                <StarButton key={star} type="button" $active={draft.star === star}
                                    onClick={() => setDraft({...draft, star})}>{star === 0 ? '未知' : `${star}星`}</StarButton>
                            ))}
                        </Row>

                        <Row>
                            <Button $variant="gold" type="button" disabled={busy} onClick={() => void saveAndNext('confirmed')}>
                                <CheckIcon/>确认并下一张
                            </Button>
                            <Button type="button" disabled={busy} onClick={() => void saveAndNext('ignored')}>
                                <BlockIcon/>忽略
                            </Button>
                            <Spacer/>
                            <Button type="button" disabled={busy} onClick={() => move(-1)}><ChevronLeftIcon/></Button>
                            <Button type="button" disabled={busy} onClick={() => move(1)}><ChevronRightIcon/></Button>
                        </Row>
                        <Hint>快捷键：Enter 确认，← → 切换，Esc 取消选择。自动标签只是弱标签，确认前请核对。</Hint>
                    </>}
                </Detail>
            </Main>
        </Page>
    );
}
