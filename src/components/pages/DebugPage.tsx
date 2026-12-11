import { useCallback, useEffect, useRef, useState } from "react";
import type { ChangeEvent, SyntheticEvent } from "react";
import styled from "styled-components";
import { ThemeType } from "../../styles/theme.ts";
import { hextechPanel, hextechPanelSeeThrough, hextechSectionTitle, hextechButtonGhost, hextechButtonPrimary, hextechButtonGold, hextechButtonDanger } from "../../styles/hextech.ts";
import { ToggleSwitch, ToggleSlider } from "../HextechToggle.tsx";
import { toast } from "../toast/toast-core.ts";
import { usePageActive } from "../../hooks/usePageActive";
import { TFTMode } from "../../../src-backend/TFTProtocol.ts";
import type { DebugScreenshotResult, DebugScreenshotState } from "../../../electron/preload.ts";
import { DEBUG_REGION_GROUPS, DEBUG_SEASONS, DEFAULT_DEBUG_SEASON, cloneDefaultRegionGroups, readRegionGroupsFromProfile,
    type DebugRegionGroup, type DebugRegionPoint, type DebugRegionProfile, type DebugRegionRect } from "../../../src-backend/tft/recognition/RegionCatalog.ts";

// -------------------------------------------------------------------
// ✨ 样式组件定义 (Styled Components Definitions) ✨
// -------------------------------------------------------------------

// 整个页面的根容器
const PageWrapper = styled.div<{ theme: ThemeType }>`
  background:
    radial-gradient(ellipse 80% 35% at 50% 0%, rgba(47, 139, 255, 0.08) 0%, transparent 70%),
    transparent;  /* 底色透明，透出全局背景图 */
  color: ${props => props.theme.colors.text};
  padding: ${props => props.theme.spacing.medium} ${props => props.theme.spacing.large};
  height: 100%;
  overflow-y: auto;
  text-align: left;
`;

// 设置每一组设置的标头
const SectionHeader = styled.h2`
  ${hextechSectionTitle};
  font-size: ${props => props.theme.fontSizes.medium};
  margin: ${props => props.theme.spacing.medium} 4px ${props => props.theme.spacing.small};
`;

// 用来包裹按钮组的卡片
const Card = styled.div`
  ${hextechPanel};
  ${hextechPanelSeeThrough};
  padding: ${props => props.theme.spacing.medium};
  margin-bottom: ${props => props.theme.spacing.small};
`;

// 按钮网格布局
const ButtonGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: ${props => props.theme.spacing.small};
`;

// 美化后的调试按钮
const DebugButton = styled.button<{ $variant?: 'primary' | 'secondary' | 'warning' | 'danger' }>`
  ${props => {
    switch (props.$variant) {
      case 'primary': return hextechButtonPrimary;
      case 'warning': return hextechButtonGold;
      case 'danger': return hextechButtonDanger;
      default: return hextechButtonGhost;
    }
  }};
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`;

// 页面标题
const PageTitle = styled.h1`
  font-size: 1.6rem;
  font-weight: 800;
  letter-spacing: 2px;
  color: ${props => props.theme.colors.goldBright};
  margin: 0 0 0.25rem 0;
`;

// 页面副标题
const PageSubtitle = styled.p`
  margin: 0 0 ${props => props.theme.spacing.medium} 0;
  color: ${props => props.theme.colors.textSecondary};
  font-size: ${props => props.theme.fontSizes.medium};
`;

// 工具行：左侧说明文字，右侧开关
const ToolRow = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: ${props => props.theme.spacing.medium};
  margin-bottom: ${props => props.theme.spacing.medium};
  padding-bottom: ${props => props.theme.spacing.medium};
  border-bottom: 1px solid ${props => props.theme.colors.goldDeep};

  /* 卡片里只有这一行时不需要分隔线 */
  &:last-child {
    margin-bottom: 0;
    padding-bottom: 0;
    border-bottom: none;
  }
`;

const ToolText = styled.div`
  text-align: start;

  h3 {
    margin: 0 0 0.25rem 0;
    font-size: ${props => props.theme.fontSizes.medium};
    font-weight: 600;
    color: ${props => props.theme.colors.goldBright};
  }

  p {
    margin: 0;
    font-size: ${props => props.theme.fontSizes.small};
    color: ${props => props.theme.colors.textSecondary};
    word-break: break-all;
  }
`;

// 卡片底部的提示文字
const HintText = styled.p<{ $warning?: boolean }>`
  margin: ${props => props.theme.spacing.small} 0 0 0;
  font-size: ${props => props.theme.fontSizes.small};
  color: ${props => props.$warning ? props.theme.colors.warning : props.theme.colors.textSecondary};
  text-align: start;
  word-break: break-all;
`;

// 识别区域可视化：区域分组按钮
const RegionGroupButton = styled.button<{ $active?: boolean; $color: string }>`
  background: ${props => props.$active ? `${props.$color}33` : 'transparent'};
  border: 1px solid ${props => props.$active ? props.$color : 'rgba(255, 255, 255, 0.16)'};
  color: ${props => props.$active ? props.$color : props.theme.colors.text};
  border-radius: 4px;
  padding: 5px 10px;
  font-size: ${props => props.theme.fontSizes.small};
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s, color 0.15s;

  &:hover {
    border-color: ${props => props.$color};
  }
`;

// 识别区域可视化：图片 + SVG 覆盖层
const RegionCanvasShell = styled.div`
  margin-top: ${props => props.theme.spacing.small};
  max-height: 70vh;
  overflow: auto;
  border: 1px solid ${props => props.theme.colors.goldDeep};
  background: #000;
`;

// 识别区域可视化：缩放工具条
const ZoomBar = styled.div`
  display: flex;
  align-items: center;
  gap: ${props => props.theme.spacing.small};
  flex-wrap: wrap;
  margin-top: ${props => props.theme.spacing.small};

  input[type='range'] {
    flex: 1;
    min-width: 160px;
  }
`;

// 识别区域可视化：坐标清单
const RegionLegend = styled.pre`
  margin: ${props => props.theme.spacing.small} 0 0 0;
  padding: ${props => props.theme.spacing.small};
  max-height: 180px;
  overflow: auto;
  background: rgba(0, 0, 0, 0.35);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 4px;
  color: ${props => props.theme.colors.textSecondary};
  font-size: 12px;
  line-height: 1.5;
  text-align: left;
  white-space: pre-wrap;
`;

// 识别区域可视化：赛季选择
const SeasonSelect = styled.select`
  background: rgba(0, 0, 0, 0.35);
  border: 1px solid ${props => props.theme.colors.goldDeep};
  border-radius: 4px;
  color: ${props => props.theme.colors.text};
  padding: 6px 10px;
  font-size: ${props => props.theme.fontSizes.small};
`;

// 识别区域可视化：选中项的数值编辑面板
const RegionEditorPanel = styled.div`
  margin-top: ${props => props.theme.spacing.small};
  padding: ${props => props.theme.spacing.small};
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 4px;
  background: rgba(0, 0, 0, 0.25);
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: ${props => props.theme.spacing.small};
`;

// 识别区域可视化：数值输入
const EditorField = styled.label`
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12px;
  color: ${props => props.theme.colors.textSecondary};

  input {
    width: 84px;
    background: rgba(0, 0, 0, 0.4);
    border: 1px solid rgba(255, 255, 255, 0.2);
    border-radius: 3px;
    color: ${props => props.theme.colors.text};
    padding: 4px 6px;
    font-size: 12px;
  }
`;

// -------------------------------------------------------------------
// ✨ 工具函数 ✨
// -------------------------------------------------------------------

/**
 * 将结果格式化为可读的字符串
 * @param data 任意数据
 * @param maxLength 最大显示长度（超出则截断）
 */
const formatResult = (data: any, maxLength: number = 2000): string => {
    if (data === null || data === undefined) return '无数据';
    if (typeof data === 'string') return data || '空字符串';
    if (typeof data === 'number' || typeof data === 'boolean') return String(data);
    
    try {
        const jsonStr = JSON.stringify(data, null, 2);
        if (jsonStr.length > maxLength) {
            return jsonStr.substring(0, maxLength) + '... (详见控制台)';
        }
        return jsonStr;
    } catch {
        return String(data);
    }
};

/** 去掉 Electron 给 IPC 错误加的前缀，只留原因 */
const getErrorMessage = (error: any): string =>
    String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/** 识别结果通常有好几行，留在屏幕上直到点确认 */
const showResult = (label: string, lines: string[]) => {
    toast([`【${label}】`, ...lines].join('\n'), {
        type: 'success',
        persistent: true,
        actions: [{ label: '确认', primary: true }],
    });
};

/** 商店：固定 5 格 */
const formatShop = (units: any[]): string[] =>
    units.map((unit, i) => `${i + 1}. ${unit ? `${unit.displayName}（${unit.price} 费）` : '无（空格、自然仙灵或未识别）'}`);

/** 备战席 / 棋盘：只列出有棋子的格子 */
const formatUnits = (units: any[]): string[] => {
    const found = units.filter(Boolean);
    if (found.length === 0) return ['没有识别到棋子'];
    return found.map(unit => {
        const star = unit.starLevel > 0 ? ` ${unit.starLevel}星` : '';
        const equips = unit.equips?.length ? `：${unit.equips.map((e: any) => e.name).join('、')}` : '';
        return `${unit.location} ${unit.tftUnit.displayName}${star}${equips}`;
    });
};

const formatEquips = (equips: any[]): string[] =>
    equips.length === 0 ? ['装备栏为空'] : equips.map(e => `${e.slot} ${e.name}（${Math.round(e.confidence * 100)}%）`);

const formatDebugEquip = ({ units, equips, equip, target, success }: any): string[] => [
    `棋盘：${units.length} 个棋子，装备栏：${equips.map((e: any) => e.name).join('、')}`,
    `${equip.slot} ${equip.name} → ${target.location} ${target.tftUnit.displayName}`,
    success ? '已穿上' : '没有穿上（装备栏没有变化）',
];

const formatLootOrbs = (orbs: any[]): string[] =>
    orbs.length === 0 ? ['没有检测到战利品球'] : orbs.map(o => `${o.type} (${o.x}, ${o.y})（${Math.round(o.confidence * 100)}%）`);

/** 海克斯三选一：名称 + 每个槽位剩余刷新次数 */
const formatAugmentOptions = (options: any[]): string[] => {
    if (!Array.isArray(options) || options.length === 0) return ['没有读到海克斯候选'];
    return options.map(option =>
        `${option.slot}. ${option.name || '未识别'}（可刷新 ${option.refreshCount ?? 0} 次）`
    );
};

/** 人口 / 占位 / 商店锁定等运行状态 */
const formatRuntimeState = (state: any): string[] => {
    if (!state) return ['没有运行状态'];
    const board: string[] = Array.isArray(state.boardOccupied) ? state.boardOccupied : [];
    const bench: string[] = Array.isArray(state.benchOccupied) ? state.benchOccupied : [];
    return [
        `等级 ${state.level}，人口上限 ${state.capacity}，可上场 ${state.availableSlots}`,
        `棋盘占位 ${board.length}/28：${board.join(', ') || '无'}`,
        `棋盘身份识别 ${state.recognizedBoard} 个，未识别 ${state.unrecognizedBoard} 个`,
        `备战席占位 ${bench.length}/9：${bench.join(', ') || '无'}`,
        `备战席空位 ${state.benchEmpty} 个`,
        `商店锁定：${state.shopLocked ? '是' : '否'}`,
    ];
};

/**
 * TFT 识别类按钮的点击处理：执行识别，把结果整理成多行文字显示
 */
const handleRecognize = async <T,>(label: string, asyncFn: () => Promise<T>, format: (result: T) => string[]) => {
    try {
        const result = await asyncFn();
        console.log(`[${label}]`, result);
        showResult(label, format(result));
    } catch (e: any) {
        console.error(`[${label}] 错误:`, e);
        toast.error(`${label}失败: ${getErrorMessage(e)}`);
    }
};

/**
 * TFT 操作类按钮的点击处理：执行操作，成功后提示一句
 */
const handleTftAction = async (asyncFn: () => Promise<any>, successMessage: string) => {
    try {
        await asyncFn();
        toast.success(successMessage);
    } catch (e: any) {
        console.error('[调试操作] 错误:', e);
        toast.error(getErrorMessage(e));
    }
};

/**
 * 通用的调试按钮点击处理函数
 * @param label 按钮标签（用于日志和提示）
 * @param asyncFn 异步操作函数
 */
const handleDebugClick = async (label: string, asyncFn: () => Promise<any>) => {
    try {
        const result = await asyncFn();
        console.log(`[${label}]`, result);
        
        // 处理带 error 字段的响应
        if (result && typeof result === 'object' && 'error' in result && result.error) {
            toast.error(`${label}: ${result.error}`);
            return;
        }
        
        // 处理带 data 字段的响应
        const displayData = result?.data !== undefined ? result.data : result;
        toast.success(`${label}: ${formatResult(displayData)}`);
    } catch (e: any) {
        console.error(`[${label}] 错误:`, e);
        toast.error(`${label} 失败: ${getErrorMessage(e)}`);
    }
};

// -------------------------------------------------------------------
// ✨ React 组件本体 ✨
// -------------------------------------------------------------------

/**
 * TFT 窗口截图工具（仅开发版显示）
 * @description 截取 TFT 虚幻客户端窗口所在的屏幕区域，并裁掉标题栏和边框，
 *              用于采集识别模板。支持按钮截图和全局快捷键截图。
 */
const TftScreenshotTool = () => {
    const [state, setState] = useState<DebugScreenshotState | null>(null);
    const [lastFilePath, setLastFilePath] = useState<string | null>(null);

    /** 统一处理截图结果（按钮截图和快捷键截图共用） */
    const handleResult = useCallback((result: DebugScreenshotResult) => {
        if (result.error || !result.data) {
            toast.error(`TFT 窗口截图失败: ${result.error ?? '未知错误'}`);
            return;
        }
        const { filePath, width, height, elapsedMs } = result.data;
        setLastFilePath(filePath);
        toast.success(`已截图 ${width}x${height}，耗时 ${elapsedMs}ms`);
    }, []);

    useEffect(() => {
        window.debugTools.getScreenshotState().then(setState);
        // 快捷键截图在主进程完成，结果通过事件推送过来
        return window.debugTools.onScreenshotTaken(handleResult);
    }, [handleResult]);

    const handleToggleHotkey = async () => {
        if (!state) return;
        const enabled = !state.hotkeyEnabled;
        const result = await window.debugTools.setScreenshotHotkeyEnabled(enabled);
        if (!result.success) {
            toast.error(result.error ?? '设置快捷键失败');
            return;
        }
        setState(await window.debugTools.getScreenshotState());
        toast.success(enabled ? `已开启 ${state.hotkey} 截图快捷键` : `已关闭 ${state.hotkey} 截图快捷键`);
    };

    const handleOpenDir = async () => {
        const result = await window.debugTools.openScreenshotDir();
        if (result.error) {
            toast.error(`打开文件夹失败: ${result.error}`);
        }
    };

    // 非开发版（release 包）不显示
    if (!state?.available) return null;

    return (
        <>
            <SectionHeader>🖼️ TFT 窗口截图（开发版）</SectionHeader>
            <Card>
                <ToolRow>
                    <ToolText>
                        <h3>{state.hotkey} 快捷键截图</h3>
                        <p>截取 TFT 窗口当前所在的屏幕区域（拖动窗口也能截对，TFT 不在前台时会先切到前台），自动裁掉标题栏和边框，只保留游戏画面。</p>
                    </ToolText>
                    <ToggleSwitch onClick={handleToggleHotkey}>
                        <ToggleSlider $isOn={state.hotkeyEnabled} />
                    </ToggleSwitch>
                </ToolRow>
                <ButtonGrid>
                    <DebugButton $variant="primary" onClick={async () => handleResult(await window.debugTools.captureTftWindow())}>
                        截取 TFT 窗口
                    </DebugButton>
                    <DebugButton onClick={handleOpenDir}>
                        打开截图文件夹
                    </DebugButton>
                </ButtonGrid>
                {state.hotkeyEnabled && !state.hotkeyRegistered && (
                    <HintText $warning>快捷键已开启但没有生效，可能和挂机快捷键冲突，详见日志</HintText>
                )}
                <HintText>保存目录：{state.saveDir}</HintText>
                {lastFilePath && <HintText>最近一张：{lastFilePath}</HintText>}
            </Card>
        </>
    );
};

/**
 * 识别区域可视化 / 编辑器（调试版）
 * @description 选择一张 TFT 客户区截图，叠加 TFTProtocolS18 里的识别区域和点击点；
 *              可以按赛季保存，并直接拖动矩形/点、拖手柄缩放或输入精确数值。
 *              截图可以本地选择，也可以读取截图目录里最新的一张。
 */
const REGION_REFERENCE_WIDTH = 1280;
const REGION_REFERENCE_HEIGHT = 720;
const MIN_REGION_SIZE = 4;

type RegionSelection = { groupId: string; kind: 'rect' | 'point'; itemId: string };
type RectHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';
type DragEventLike = { clientX: number; clientY: number; preventDefault: () => void; stopPropagation: () => void };

const HANDLE_POINTS: Array<{ key: RectHandle; fx: number; fy: number; cursor: string }> = [
    { key: 'nw', fx: 0, fy: 0, cursor: 'nwse-resize' },
    { key: 'n', fx: 0.5, fy: 0, cursor: 'ns-resize' },
    { key: 'ne', fx: 1, fy: 0, cursor: 'nesw-resize' },
    { key: 'e', fx: 1, fy: 0.5, cursor: 'ew-resize' },
    { key: 'se', fx: 1, fy: 1, cursor: 'nwse-resize' },
    { key: 's', fx: 0.5, fy: 1, cursor: 'ns-resize' },
    { key: 'sw', fx: 0, fy: 1, cursor: 'nesw-resize' },
    { key: 'w', fx: 0, fy: 0.5, cursor: 'ew-resize' },
];

const readInputInt = (value: string, fallback: number): number => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.round(parsed) : fallback;
};

const resizeRegionRect = (origin: DebugRegionRect, dx: number, dy: number, handle: RectHandle): Pick<DebugRegionRect, 'left' | 'top' | 'width' | 'height'> => {
    let { left, top, width, height } = origin;
    if (handle.includes('w')) { left += dx; width -= dx; }
    if (handle.includes('e')) { width += dx; }
    if (handle.includes('n')) { top += dy; height -= dy; }
    if (handle.includes('s')) { height += dy; }
    if (width < MIN_REGION_SIZE) {
        if (handle.includes('w')) left -= MIN_REGION_SIZE - width;
        width = MIN_REGION_SIZE;
    }
    if (height < MIN_REGION_SIZE) {
        if (handle.includes('n')) top -= MIN_REGION_SIZE - height;
        height = MIN_REGION_SIZE;
    }
    return { left: Math.round(left), top: Math.round(top), width: Math.round(width), height: Math.round(height) };
};

const DebugRegionViewer = () => {
    const [season, setSeason] = useState<string>(DEFAULT_DEBUG_SEASON);
    const [groups, setGroups] = useState<DebugRegionGroup[]>(() => cloneDefaultRegionGroups());
    const [dirty, setDirty] = useState(false);
    const [loadingProfile, setLoadingProfile] = useState(false);
    const [savingProfile, setSavingProfile] = useState(false);

    const [imageUrl, setImageUrl] = useState<string | null>(null);
    const [imageName, setImageName] = useState<string | null>(null);
    const [imageKey, setImageKey] = useState(0);
    const [natural, setNatural] = useState<{width: number; height: number} | null>(null);
    const [zoom, setZoom] = useState(1);
    const [groupId, setGroupId] = useState(DEBUG_REGION_GROUPS[0].id);
    const [showLabels, setShowLabels] = useState(true);
    const [selected, setSelected] = useState<RegionSelection | null>(null);
    const [loadingLatest, setLoadingLatest] = useState(false);

    const fileRef = useRef<HTMLInputElement>(null);
    const profileFileRef = useRef<HTMLInputElement>(null);
    const shellRef = useRef<HTMLDivElement>(null);
    const svgRef = useRef<SVGSVGElement>(null);
    const contentRef = useRef<SVGGElement>(null);
    const blobUrlRef = useRef<string | null>(null);
    const dragCleanupRef = useRef<(() => void) | null>(null);
    const loadSequenceRef = useRef(0);

    useEffect(() => () => {
        dragCleanupRef.current?.();
        if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current);
    }, []);

    const activeGroup: DebugRegionGroup = groups.find(item => item.id === groupId) ?? groups[0] ?? DEBUG_REGION_GROUPS[0];
    const selectedGroup = selected ? groups.find(item => item.id === selected.groupId) : undefined;
    const selectedRect = selected?.kind === 'rect'
        ? selectedGroup?.rects.find(item => item.id === selected.itemId) : undefined;
    const selectedPoint = selected?.kind === 'point'
        ? selectedGroup?.points.find(item => item.id === selected.itemId) : undefined;

    const loadSeason = useCallback(async (nextSeason: string) => {
        const sequence = ++loadSequenceRef.current;
        setLoadingProfile(true);
        try {
            const result = await window.debugTools.readRegionProfile(nextSeason);
            if (sequence !== loadSequenceRef.current) return;
            if (result.error) {
                toast.error(result.error);
                setGroups(cloneDefaultRegionGroups());
            } else {
                setGroups(readRegionGroupsFromProfile(result.data) ?? cloneDefaultRegionGroups());
            }
            setSeason(nextSeason);
            setSelected(null);
            setDirty(false);
        } catch (error) {
            if (sequence !== loadSequenceRef.current) return;
            toast.error(`读取 ${nextSeason} 区域配置失败: ${getErrorMessage(error)}`);
            setGroups(cloneDefaultRegionGroups());
            setSeason(nextSeason);
            setSelected(null);
            setDirty(false);
        } finally {
            if (sequence === loadSequenceRef.current) setLoadingProfile(false);
        }
    }, []);

    useEffect(() => {
        void loadSeason(DEFAULT_DEBUG_SEASON);
    }, [loadSeason]);

    const handleSeasonChange = (event: ChangeEvent<HTMLSelectElement>) => {
        const next = event.target.value;
        if (next === season) return;
        if (dirty && !window.confirm('当前赛季有未保存修改，切换会丢失。继续？')) return;
        void loadSeason(next);
    };

    const handleSaveProfile = async () => {
        setSavingProfile(true);
        try {
            const profile: DebugRegionProfile = { season, updatedAt: new Date().toISOString(), groups };
            const result = await window.debugTools.saveRegionProfile(season, profile);
            if (result.error) {
                toast.error(result.error);
                return;
            }
            setDirty(false);
            toast.success(`已保存 ${season} 区域配置`);
        } catch (error) {
            toast.error(`保存 ${season} 区域配置失败: ${getErrorMessage(error)}`);
        } finally {
            setSavingProfile(false);
        }
    };

    const handleResetProfile = () => {
        if (!window.confirm('重置为当前内置默认区域？未保存的修改会丢失。')) return;
        setGroups(cloneDefaultRegionGroups());
        setSelected(null);
        setDirty(true);
    };

    const handleOpenProfileDir = async () => {
        const result = await window.debugTools.openRegionProfileDir();
        if (result.error) toast.error(result.error);
    };

    const handleCopyJson = async () => {
        try {
            const profile: DebugRegionProfile = { season, updatedAt: new Date().toISOString(), groups };
            await navigator.clipboard.writeText(JSON.stringify(profile, null, 2));
            toast.success('已复制当前赛季 JSON');
        } catch {
            toast.error('复制 JSON 失败');
        }
    };

    const handleImportProfile = async (event: ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        try {
            const raw: unknown = JSON.parse(await file.text());
            const parsed = readRegionGroupsFromProfile(raw);
            if (!parsed) {
                toast.error('JSON 中没有可用的区域数据');
                return;
            }
            setGroups(parsed);
            setSelected(null);
            setDirty(true);
            toast.success('已导入区域配置，记得点保存');
        } catch (error) {
            toast.error(`导入失败: ${getErrorMessage(error)}`);
        }
    };

    const setBlobImage = (file: File) => {
        if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current);
        const url = URL.createObjectURL(file);
        blobUrlRef.current = url;
        setImageUrl(url);
        setImageName(file.name);
        setNatural(null);
        setImageKey(key => key + 1);
    };

    const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        if (file) setBlobImage(file);
        // 允许连续选择同一个文件
        event.target.value = '';
    };

    const handleLoadLatest = async () => {
        setLoadingLatest(true);
        try {
            const result = await window.debugTools.getLatestScreenshot();
            if (result.error || !result.dataUrl) {
                toast.error(result.error ?? '没有可用的 TFT 截图');
                return;
            }
            if (blobUrlRef.current) {
                URL.revokeObjectURL(blobUrlRef.current);
                blobUrlRef.current = null;
            }
            setImageUrl(result.dataUrl);
            setImageName(result.fileName ?? 'latest.png');
            setNatural(null);
            setImageKey(key => key + 1);
        } catch (error) {
            toast.error(`读取最新截图失败: ${getErrorMessage(error)}`);
        } finally {
            setLoadingLatest(false);
        }
    };

    const handleImageLoad = (event: SyntheticEvent<HTMLImageElement>) => {
        const { naturalWidth, naturalHeight } = event.currentTarget;
        if (!naturalWidth || !naturalHeight) return;
        setNatural({ width: naturalWidth, height: naturalHeight });
        const available = (shellRef.current?.clientWidth ?? naturalWidth) - 8;
        setZoom(Math.min(1, Math.max(0.25, available / naturalWidth)));
    };

    const fitToWidth = () => {
        if (!natural) return;
        const available = (shellRef.current?.clientWidth ?? natural.width) - 8;
        setZoom(Math.min(1, Math.max(0.25, available / natural.width)));
    };

    const clearImage = () => {
        if (blobUrlRef.current) {
            URL.revokeObjectURL(blobUrlRef.current);
            blobUrlRef.current = null;
        }
        setImageUrl(null);
        setImageName(null);
        setNatural(null);
    };

    const updateGroup = (targetGroupId: string, updater: (group: DebugRegionGroup) => DebugRegionGroup) => {
        setGroups(prev => prev.map(group => group.id === targetGroupId ? updater(group) : group));
        setDirty(true);
    };

    const updateRect = (targetGroupId: string, rectId: string, patch: Partial<DebugRegionRect>) => {
        updateGroup(targetGroupId, group => ({
            ...group,
            rects: group.rects.map(rect => rect.id === rectId ? { ...rect, ...patch } : rect),
        }));
    };

    const updatePoint = (targetGroupId: string, pointId: string, patch: Partial<DebugRegionPoint>) => {
        updateGroup(targetGroupId, group => ({
            ...group,
            points: group.points.map(point => point.id === pointId ? { ...point, ...patch } : point),
        }));
    };

    const toReferencePoint = (event: {clientX: number; clientY: number}): {x: number; y: number} | null => {
        const svg = svgRef.current;
        const content = contentRef.current;
        if (!svg || !content) return null;
        const matrix = content.getScreenCTM();
        if (!matrix) return null;
        const point = svg.createSVGPoint();
        point.x = event.clientX;
        point.y = event.clientY;
        const local = point.matrixTransform(matrix.inverse());
        return { x: local.x, y: local.y };
    };

    const beginDrag = (event: DragEventLike, target: RegionSelection, mode: 'move' | 'resize', handle?: RectHandle) => {
        event.preventDefault();
        event.stopPropagation();
        setSelected(target);
        const start = toReferencePoint(event);
        if (!start) return;
        const group = groups.find(item => item.id === target.groupId);
        const rectStart = target.kind === 'rect' ? group?.rects.find(item => item.id === target.itemId) : undefined;
        const pointStart = target.kind === 'point' ? group?.points.find(item => item.id === target.itemId) : undefined;
        if (!rectStart && !pointStart) return;
        const rectOrigin = rectStart ? { ...rectStart } : null;
        const pointOrigin = pointStart ? { ...pointStart } : null;

        const onMove = (moveEvent: PointerEvent) => {
            const current = toReferencePoint(moveEvent);
            if (!current) return;
            const dx = Math.round(current.x - start.x);
            const dy = Math.round(current.y - start.y);
            if (mode === 'move') {
                if (rectOrigin) updateRect(target.groupId, target.itemId, { left: rectOrigin.left + dx, top: rectOrigin.top + dy });
                else if (pointOrigin) updatePoint(target.groupId, target.itemId, { x: pointOrigin.x + dx, y: pointOrigin.y + dy });
            } else if (rectOrigin && handle) {
                updateRect(target.groupId, target.itemId, resizeRegionRect(rectOrigin, dx, dy, handle));
            }
        };
        const onUp = () => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            dragCleanupRef.current = null;
        };
        dragCleanupRef.current?.();
        dragCleanupRef.current = onUp;
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
    };

    const legend = [
        ...activeGroup.rects.map(item => `${item.label}: x=${item.left} y=${item.top} w=${item.width} h=${item.height}`),
        ...activeGroup.points.map(item => `${item.label}: (${item.x}, ${item.y})`),
    ].join('\n');

    const copyCoordinates = async () => {
        try {
            await navigator.clipboard.writeText(legend);
            toast.success('已复制当前区域坐标');
        } catch {
            toast.error('复制坐标失败');
        }
    };

    return (
        <>
            <SectionHeader>🎯 识别区域可视化 / 编辑器</SectionHeader>
            <Card>
                <ToolRow>
                    <ToolText>
                        <h3>按赛季保存点位</h3>
                        <p>每个赛季可以保存一套自己的区域数据。未保存过时使用内置默认（当前以 S19 为底），保存后写入用户数据目录的 region-profiles/&lt;赛季&gt;.json，下一次开始挂机时按当前模式对应赛季应用（主赛季用 S19，S4 回归用 S4）。</p>
                    </ToolText>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                        <SeasonSelect value={season} onChange={handleSeasonChange} disabled={loadingProfile}>
                            {DEBUG_SEASONS.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
                        </SeasonSelect>
                        <DebugButton $variant="primary" onClick={handleSaveProfile} disabled={savingProfile || loadingProfile}>
                            {savingProfile ? '保存中…' : '保存'}
                        </DebugButton>
                        <DebugButton onClick={handleResetProfile} disabled={loadingProfile}>重置默认</DebugButton>
                        <DebugButton onClick={handleOpenProfileDir}>打开配置目录</DebugButton>
                        <DebugButton onClick={handleCopyJson}>复制 JSON</DebugButton>
                        <DebugButton onClick={() => profileFileRef.current?.click()}>导入 JSON</DebugButton>
                    </div>
                </ToolRow>
                <input
                    ref={profileFileRef}
                    type="file"
                    accept="application/json,.json"
                    style={{ display: 'none' }}
                    onChange={handleImportProfile}
                />
                <HintText $warning={dirty}>
                    {dirty ? `${season} 有未保存修改，切换赛季或重置前记得保存。` : `当前赛季：${season}（内置默认或已保存）。`}
                </HintText>
                <ButtonGrid>
                    <DebugButton onClick={() => fileRef.current?.click()}>选择本地图片</DebugButton>
                    <DebugButton $variant="primary" onClick={handleLoadLatest} disabled={loadingLatest}>
                        {loadingLatest ? '读取中…' : '加载最新 TFT 截图'}
                    </DebugButton>
                    {imageUrl && <DebugButton $variant="danger" onClick={clearImage}>清空图片</DebugButton>}
                </ButtonGrid>
                <input
                    ref={fileRef}
                    type="file"
                    accept="image/png,image/jpeg"
                    style={{ display: 'none' }}
                    onChange={handleFileChange}
                />
                {imageUrl ? (
                    <>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
                            {groups.map(item => (
                                <RegionGroupButton
                                    key={item.id}
                                    $active={item.id === activeGroup.id}
                                    $color={item.color}
                                    onClick={() => { setGroupId(item.id); setSelected(null); }}
                                >
                                    {item.label}
                                </RegionGroupButton>
                            ))}
                        </div>
                        <ToolRow style={{ marginTop: 8 }}>
                            <ToolText>
                                <h3>{activeGroup.label}</h3>
                                <p>{activeGroup.description}。拖动矩形/点可移动，选中矩形后拖白色手柄可缩放，也可以在下方输入精确数值。</p>
                            </ToolText>
                            <label style={{ display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' }}>
                                <input type="checkbox" checked={showLabels} onChange={event => setShowLabels(event.target.checked)} />
                                显示名称
                            </label>
                        </ToolRow>
                        {activeGroup.id === 'hud' && (
                            <HintText>
                                经典/排位阶段文字会随回合数移动：1-x 只有 4 局，文字靠右；2-x 起变成 7 局，文字靠左。
                                识别会按上一可信阶段自动选择对应小区域，两块可以分别编辑；发条鸟阶段在「HUD（发条鸟）」分类里。
                            </HintText>
                        )}
                        <ZoomBar>
                            <span style={{ whiteSpace: 'nowrap' }}>缩放 {Math.round(zoom * 100)}%</span>
                            <input
                                type="range"
                                min={0.25}
                                max={2}
                                step={0.05}
                                value={zoom}
                                onChange={event => setZoom(Number(event.target.value))}
                            />
                            <DebugButton onClick={fitToWidth}>适应宽度</DebugButton>
                            <DebugButton onClick={() => setZoom(1)}>100%</DebugButton>
                            <DebugButton onClick={copyCoordinates}>复制坐标清单</DebugButton>
                        </ZoomBar>
                        <RegionCanvasShell ref={shellRef}>
                            <div style={{ width: natural ? natural.width * zoom : '100%', margin: '0 auto', position: 'relative' }}>
                                <img
                                    key={imageKey}
                                    src={imageUrl}
                                    alt={imageName ?? 'TFT 截图'}
                                    draggable={false}
                                    onLoad={handleImageLoad}
                                    style={{ display: 'block', width: '100%', userSelect: 'none' }}
                                />
                                {natural && (
                                    <svg
                                        ref={svgRef}
                                        viewBox={`0 0 ${natural.width} ${natural.height}`}
                                        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }}
                                    >
                                        <g
                                            ref={contentRef}
                                            transform={`scale(${natural.width / REGION_REFERENCE_WIDTH} ${natural.height / REGION_REFERENCE_HEIGHT})`}
                                        >
                                            <rect
                                                x={0}
                                                y={0}
                                                width={REGION_REFERENCE_WIDTH}
                                                height={REGION_REFERENCE_HEIGHT}
                                                fill="transparent"
                                                style={{ pointerEvents: 'all' }}
                                                onPointerDown={() => setSelected(null)}
                                            />
                                            {activeGroup.rects.map(item => {
                                                const isSelected = selectedRect?.id === item.id && selected?.groupId === activeGroup.id;
                                                return (
                                                    <g key={item.id}>
                                                        <rect
                                                            x={item.left}
                                                            y={item.top}
                                                            width={item.width}
                                                            height={item.height}
                                                            fill={activeGroup.color}
                                                            fillOpacity={0.12}
                                                            stroke={isSelected ? '#ffffff' : activeGroup.color}
                                                            strokeWidth={isSelected ? 3 : 2}
                                                            strokeDasharray={isSelected ? '8 4' : undefined}
                                                            style={{ pointerEvents: 'all', cursor: 'move' }}
                                                            onPointerDown={event => beginDrag(event, { groupId: activeGroup.id, kind: 'rect', itemId: item.id }, 'move')}
                                                        />
                                                        {showLabels && (
                                                            <text
                                                                x={item.left + 4}
                                                                y={item.top + 15}
                                                                fill={activeGroup.color}
                                                                stroke="#000"
                                                                strokeWidth={3}
                                                                paintOrder="stroke"
                                                                fontSize={13}
                                                                fontFamily="monospace"
                                                                style={{ pointerEvents: 'none' }}
                                                            >
                                                                {item.label}
                                                            </text>
                                                        )}
                                                    </g>
                                                );
                                            })}
                                            {activeGroup.points.map(item => {
                                                const isSelected = selectedPoint?.id === item.id && selected?.groupId === activeGroup.id;
                                                return (
                                                    <g key={item.id}>
                                                        <circle
                                                            cx={item.x}
                                                            cy={item.y}
                                                            r={isSelected ? 7 : 5}
                                                            fill={isSelected ? '#ffffff' : activeGroup.color}
                                                            stroke="#000"
                                                            strokeWidth={2}
                                                            style={{ pointerEvents: 'all', cursor: 'move' }}
                                                            onPointerDown={event => beginDrag(event, { groupId: activeGroup.id, kind: 'point', itemId: item.id }, 'move')}
                                                        />
                                                        {showLabels && (
                                                            <text
                                                                x={item.x + 8}
                                                                y={item.y + 4}
                                                                fill={activeGroup.color}
                                                                stroke="#000"
                                                                strokeWidth={3}
                                                                paintOrder="stroke"
                                                                fontSize={12}
                                                                fontFamily="monospace"
                                                                style={{ pointerEvents: 'none' }}
                                                            >
                                                                {item.label}
                                                            </text>
                                                        )}
                                                    </g>
                                                );
                                            })}
                                            {selectedRect && selected && selected.groupId === activeGroup.id && HANDLE_POINTS.map(handle => (
                                                <rect
                                                    key={handle.key}
                                                    x={selectedRect.left + selectedRect.width * handle.fx - 5}
                                                    y={selectedRect.top + selectedRect.height * handle.fy - 5}
                                                    width={10}
                                                    height={10}
                                                    fill="#ffffff"
                                                    stroke="#000"
                                                    strokeWidth={1}
                                                    style={{ pointerEvents: 'all', cursor: handle.cursor }}
                                                    onPointerDown={event => beginDrag(event, selected, 'resize', handle.key)}
                                                />
                                            ))}
                                        </g>
                                    </svg>
                                )}
                            </div>
                        </RegionCanvasShell>
                        {(selectedRect || selectedPoint) && selected && (
                            <RegionEditorPanel>
                                <strong style={{ width: '100%' }}>编辑：{selectedRect ? '矩形' : '点'}</strong>
                                {selectedRect ? (
                                    <>
                                        <EditorField>
                                            名称
                                            <input
                                                value={selectedRect.label}
                                                style={{ width: 160 }}
                                                onChange={event => updateRect(selected.groupId, selectedRect.id, { label: event.target.value })}
                                            />
                                        </EditorField>
                                        <EditorField>
                                            X
                                            <input
                                                type="number"
                                                value={selectedRect.left}
                                                onChange={event => updateRect(selected.groupId, selectedRect.id, { left: readInputInt(event.target.value, selectedRect.left) })}
                                            />
                                        </EditorField>
                                        <EditorField>
                                            Y
                                            <input
                                                type="number"
                                                value={selectedRect.top}
                                                onChange={event => updateRect(selected.groupId, selectedRect.id, { top: readInputInt(event.target.value, selectedRect.top) })}
                                            />
                                        </EditorField>
                                        <EditorField>
                                            宽
                                            <input
                                                type="number"
                                                value={selectedRect.width}
                                                onChange={event => updateRect(selected.groupId, selectedRect.id, { width: Math.max(MIN_REGION_SIZE, readInputInt(event.target.value, selectedRect.width)) })}
                                            />
                                        </EditorField>
                                        <EditorField>
                                            高
                                            <input
                                                type="number"
                                                value={selectedRect.height}
                                                onChange={event => updateRect(selected.groupId, selectedRect.id, { height: Math.max(MIN_REGION_SIZE, readInputInt(event.target.value, selectedRect.height)) })}
                                            />
                                        </EditorField>
                                    </>
                                ) : selectedPoint ? (
                                    <>
                                        <EditorField>
                                            名称
                                            <input
                                                value={selectedPoint.label}
                                                style={{ width: 160 }}
                                                onChange={event => updatePoint(selected.groupId, selectedPoint.id, { label: event.target.value })}
                                            />
                                        </EditorField>
                                        <EditorField>
                                            X
                                            <input
                                                type="number"
                                                value={selectedPoint.x}
                                                onChange={event => updatePoint(selected.groupId, selectedPoint.id, { x: readInputInt(event.target.value, selectedPoint.x) })}
                                            />
                                        </EditorField>
                                        <EditorField>
                                            Y
                                            <input
                                                type="number"
                                                value={selectedPoint.y}
                                                onChange={event => updatePoint(selected.groupId, selectedPoint.id, { y: readInputInt(event.target.value, selectedPoint.y) })}
                                            />
                                        </EditorField>
                                    </>
                                ) : null}
                            </RegionEditorPanel>
                        )}
                        {legend && <RegionLegend>{legend}</RegionLegend>}
                        <HintText>
                            图片：{imageName}{natural ? `（${natural.width}×${natural.height}）` : ''}
                        </HintText>
                    </>
                ) : (
                    <HintText>先选择图片，或点「加载最新 TFT 截图」读取截图目录里最新的一张。区域编辑需要先加载图片。</HintText>
                )}
            </Card>
        </>
    );
};

/**
 * 调试用的模式开关
 * @description 发条鸟的商店、等级、金币、装备栏位置和普通模式不同，选错了会识别不出来。
 *              只影响调试面板，不改主页选的模式；没动过时跟随主页
 */
const DebugModeToggle = () => {
    const isPageActive = usePageActive();
    const [isClockwork, setIsClockwork] = useState(false);
    const isChosen = useRef(false);

    useEffect(() => {
        if (!isPageActive || isChosen.current) return;
        window.lineup.getTftMode().then(mode => setIsClockwork(mode === TFTMode.CLOCKWORK_TRAILS));
    }, [isPageActive]);

    const handleToggle = async () => {
        const next = !isClockwork;
        await window.tft.setDebugClockwork(next);
        isChosen.current = true;
        setIsClockwork(next);
    };

    return (
        <ToolRow>
            <ToolText>
                <h3>发条鸟模式</h3>
                <p>当前按{isClockwork ? '发条鸟' : '普通模式'}的位置识别，要和正在打的对局一致。只影响调试面板，挂机中以挂机的模式为准。</p>
            </ToolText>
            <ToggleSwitch onClick={handleToggle}>
                <ToggleSlider $isOn={isClockwork} />
            </ToggleSwitch>
        </ToolRow>
    );
};

const DebugPage = () => {
    return (
        <PageWrapper>
            <PageTitle>调试面板</PageTitle>
            <PageSubtitle>开发调试用，结果会通过弹窗显示（详细数据请查看控制台 F12）</PageSubtitle>

            {/* TFT 窗口截图（仅开发版显示） */}
            <TftScreenshotTool />

            {/* 识别区域可视化 */}
            <DebugRegionViewer />

            {/* LCU 客户端操作 */}
            <SectionHeader>🎮 LCU 客户端</SectionHeader>
            <Card>
                <ButtonGrid>
                    <DebugButton $variant="danger" onClick={async () => {
                        const result = await window.lcu.killGameProcess();
                        console.log('杀进程结果:', result);
                        toast(result ? '游戏进程已终止' : '终止失败', { type: result ? 'success' : 'error' });
                    }}>强制杀掉游戏进程</DebugButton>
                    
                    <DebugButton $variant="danger" onClick={() => handleDebugClick('退出游戏', window.lcu.quitGame)}>
                        退出游戏 (LCU)
                    </DebugButton>
                    
                    <DebugButton $variant="danger" onClick={async () => {
                        try {
                            if (await window.tft.surrender()) toast.success('已确认投降');
                            else toast.error('投降失败：没有等到【发起投降】或确认框，详见日志');
                        } catch (e: any) {
                            toast.error(`投降失败: ${getErrorMessage(e)}`);
                        }
                    }}>
                        投降（点界面）
                    </DebugButton>
                    
                    <DebugButton onClick={() => handleDebugClick('召唤师信息', window.lcu.getSummonerInfo)}>
                        获取召唤师信息
                    </DebugButton>
                    
                    <DebugButton onClick={async () => {
                        const connected = await window.lcu.getConnectionStatus();
                        toast(connected ? '已连接 LOL 客户端' : '未连接', { type: connected ? 'success' : 'warning' });
                    }}>检查连接状态</DebugButton>
                    
                    <DebugButton onClick={() => handleDebugClick('游戏流程', window.lcu.getGameflowSession)}>
                        游戏流程 Session
                    </DebugButton>
                    
                    <DebugButton onClick={() => handleDebugClick('客户端参数', window.lcu.getExtraGameClientArgs)}>
                        游戏客户端参数
                    </DebugButton>
                </ButtonGrid>
            </Card>

            {/* 房间 & 匹配 */}
            <SectionHeader>🏠 房间 & 匹配</SectionHeader>
            <Card>
                <ButtonGrid>
                    <DebugButton $variant="primary" onClick={() => handleDebugClick('创建房间', () => window.lcu.createLobbyByQueueId(1160))}>
                        创建云顶匹配房间
                    </DebugButton>
                    
                    <DebugButton $variant="primary" onClick={() => handleDebugClick('开始匹配', window.lcu.startMatch)}>
                        开始匹配
                    </DebugButton>
                    
                    <DebugButton $variant="danger" onClick={async () => {
                        const result = await window.lcu.leaveLobby();
                        console.log('退出房间结果:', result);
                        toast(result.error ? `退出失败: ${result.error}` : '已退出房间', { type: result.error ? 'error' : 'success' });
                    }}>退出房间</DebugButton>
                    
                    <DebugButton onClick={() => handleDebugClick('当前房间', window.lcu.getLobby)}>
                        获取当前房间
                    </DebugButton>
                    
                    <DebugButton onClick={() => handleDebugClick('游戏模式', window.lcu.getCurrentGamemodeInfo)}>
                        当前游戏模式
                    </DebugButton>
                    
                    <DebugButton onClick={() => handleDebugClick('排队状态', window.lcu.checkMatchState)}>
                        检查排队状态
                    </DebugButton>
                    
                    <DebugButton onClick={() => handleDebugClick('自定义房间', window.lcu.getCustomGames)}>
                        获取自定义房间
                    </DebugButton>
                    
                    <DebugButton onClick={async () => {
                        const queues: any = await window.lcu.getQueues();
                        if (queues.data) {
                            const count = queues.data.length;
                            console.log(`[游戏模式] 共 ${count} 个:`);
                            for (const queue of queues.data) {
                                console.log(`  [${queue.name || '无名'}] ID:${queue.id} | ${queue.queueAvailability}`);
                            }
                            toast.success(`共 ${count} 个游戏模式 (详见控制台)`);
                        } else {
                            toast.error('获取游戏模式失败');
                        }
                    }}>获取所有游戏模式</DebugButton>
                </ButtonGrid>
            </Card>

            {/* 下面的 TFT 识别按哪个模式的位置 */}
            <SectionHeader>🎮 TFT 识别模式</SectionHeader>
            <Card>
                <DebugModeToggle />
            </Card>

            {/* TFT 商店操作 */}
            <SectionHeader>🛒 TFT 商店</SectionHeader>
            <Card>
                <ButtonGrid>
                    <DebugButton $variant="primary" onClick={() => handleTftAction(() => window.tft.buyAtSlot(1), '已点击槽位 1')}>
                        购买槽位 1
                    </DebugButton>
                    
                    <DebugButton $variant="primary" onClick={() => handleTftAction(() => window.tft.buyAtSlot(2), '已点击槽位 2')}>
                        购买槽位 2
                    </DebugButton>
                    
                    <DebugButton $variant="primary" onClick={() => handleTftAction(() => window.tft.buyAtSlot(3), '已点击槽位 3')}>
                        购买槽位 3
                    </DebugButton>
                    
                    <DebugButton $variant="primary" onClick={() => handleTftAction(() => window.tft.buyAtSlot(4), '已点击槽位 4')}>
                        购买槽位 4
                    </DebugButton>
                    
                    <DebugButton $variant="primary" onClick={() => handleTftAction(() => window.tft.buyAtSlot(5), '已点击槽位 5')}>
                        购买槽位 5
                    </DebugButton>
                    
                    <DebugButton onClick={() => handleRecognize('商店信息', window.tft.getShopInfo, formatShop)}>
                        查看商店信息
                    </DebugButton>
                </ButtonGrid>
            </Card>

            {/* TFT 游戏信息 */}
            <SectionHeader>📊 TFT 游戏信息</SectionHeader>
            <Card>
                <ButtonGrid>
                    <DebugButton $variant="primary" onClick={async () => {
                        try {
                            const result = await window.tft.getStageInfo();
                            console.log('[阶段信息]', result);
                            if (result && result.stageText) {
                                const source = result.source === 'clockwork' ? '发条鸟区域'
                                    : result.source === 'classic-1x' ? '1-x 靠右区域'
                                    : result.source === 'classic-2x' ? '2-x+ 靠左区域' : '未知区域';
                                toast.success(`当前阶段: ${result.stageText} (类型: ${result.type}，${source})`);
                            } else {
                                toast.warning('未检测到阶段信息');
                            }
                        } catch (e: any) {
                            toast.error(`获取阶段失败: ${getErrorMessage(e)}`);
                        }
                    }}>当前阶段</DebugButton>
                    
                    <DebugButton onClick={() => handleRecognize('备战席信息', window.tft.getBenchInfo, formatUnits)}>
                        备战席信息
                    </DebugButton>
                    
                    <DebugButton onClick={() => handleRecognize('棋盘信息', window.tft.getFightBoardInfo, formatUnits)}>
                        棋盘信息
                    </DebugButton>
                    
                    <DebugButton onClick={() => handleRecognize('装备信息', window.tft.getEquipInfo, formatEquips)}>
                        装备信息
                    </DebugButton>

                    <DebugButton $variant="warning" onClick={() => handleRecognize('随机穿装备', window.tft.equipRandomForDebug, formatDebugEquip)}>
                        随机穿一件装备
                    </DebugButton>
                    
                    <DebugButton onClick={async () => {
                        try {
                            const result = await window.tft.getLevelInfo();
                            console.log('[等级信息]', result);
                            if (result && result.level !== undefined) {
                                toast.success(`等级: ${result.level}, 经验: ${result.currentXp}/${result.totalXp}`);
                            } else {
                                toast.warning('未检测到等级信息');
                            }
                        } catch (e: any) {
                            toast.error(`获取等级失败: ${getErrorMessage(e)}`);
                        }
                    }}>等级信息</DebugButton>
                    
                    <DebugButton onClick={async () => {
                        try {
                            const result = await window.tft.getCoinCount();
                            console.log('[金币数量]', result);
                            toast.success(`当前金币: ${result ?? '未知'}`);
                        } catch (e: any) {
                            toast.error(`获取金币失败: ${getErrorMessage(e)}`);
                        }
                    }}>金币数量</DebugButton>
                    
                    <DebugButton onClick={() => handleRecognize('战利品球', window.tft.getLootOrbs, formatLootOrbs)}>
                        检测战利品球
                    </DebugButton>
                </ButtonGrid>
            </Card>

            {/* 人口 / 占位 / 商店锁定 */}
            <SectionHeader>🧩 人口 / 占位</SectionHeader>
            <Card>
                <ButtonGrid>
                    <DebugButton $variant="primary" onClick={() => handleRecognize('运行状态', window.tft.getRuntimeDebugState, formatRuntimeState)}>
                        读取人口 / 占位
                    </DebugButton>
                    <DebugButton $variant="warning" onClick={() => handleTftAction(() => window.tft.setShopLock(true), '已锁定商店')}>
                        锁定商店
                    </DebugButton>
                    <DebugButton $variant="warning" onClick={() => handleTftAction(() => window.tft.setShopLock(false), '已解锁商店')}>
                        解锁商店
                    </DebugButton>
                    <DebugButton onClick={async () => {
                        try {
                            const status = await window.tft.getPlayerStatus();
                            toast(`血量 ${status.hp ?? '未知'}，当前排名 ${status.rank ?? '未知'}`, {
                                type: status.hp !== null ? 'success' : 'warning',
                            });
                        } catch (e: any) {
                            toast.error(`读取玩家状态失败: ${getErrorMessage(e)}`);
                        }
                    }}>
                        读取血量 / 排名
                    </DebugButton>
                    <DebugButton onClick={async () => {
                        try {
                            const visible = await window.tft.checkExitButton();
                            toast(visible ? '结算【现在退出】按钮可见' : '结算【现在退出】按钮不可见', {
                                type: visible ? 'success' : 'info',
                            });
                        } catch (e: any) {
                            toast.error(`检查结算按钮失败: ${getErrorMessage(e)}`);
                        }
                    }}>
                        检查结算按钮
                    </DebugButton>
                </ButtonGrid>
                <HintText>棋盘/备战席占位基于血条检测，包含未识别出身份的棋子；人口上限 = 等级 + 金铲铲冠冕/自然之力。</HintText>
            </Card>

            {/* 海克斯候选 / 刷新 / 选择 */}
            <SectionHeader>🧠 海克斯</SectionHeader>
            <Card>
                <ButtonGrid>
                    <DebugButton $variant="primary" onClick={() => handleRecognize('海克斯候选', window.tft.getAugmentOptions, formatAugmentOptions)}>
                        读取海克斯候选
                    </DebugButton>
                    {[1, 2, 3].map(slot => (
                        <DebugButton key={`refresh-${slot}`} $variant="warning"
                            onClick={() => handleTftAction(() => window.tft.refreshAugmentSlot(slot), `已刷新海克斯槽位 ${slot}`)}>
                            刷新槽位 {slot}
                        </DebugButton>
                    ))}
                    {[1, 2, 3].map(slot => (
                        <DebugButton key={`select-${slot}`} $variant="primary"
                            onClick={() => handleTftAction(() => window.tft.selectAugmentSlot(slot), `已点击海克斯槽位 ${slot}`)}>
                            选择槽位 {slot}
                        </DebugButton>
                    ))}
                </ButtonGrid>
                <HintText>
                    读取候选会同时 OCR 三个名称和每个槽位的剩余刷新次数；刷新/选择会直接点击游戏界面，请在海克斯选择界面使用。
                    名称/刷新次数点位按 S18 1280×720 实测，S19 如有偏移需要调整。
                </HintText>
            </Card>

            {/* 测试 & 截图 */}
            <SectionHeader>🧪 测试工具</SectionHeader>
            <Card>
                <ButtonGrid>
                    <DebugButton $variant="warning" onClick={async () => {
                        try {
                            const result = await window.tft.saveStageSnapshots();
                            console.log('[阶段截图]', result);
                            if (result.success.length > 0) {
                                toast.success(`阶段截图已保存: ${result.success.join(', ')}`);
                            }
                            if (result.failed.length > 0) {
                                toast.error(`部分截图失败: ${result.failed.join(', ')}`);
                            }
                        } catch (e: any) {
                            toast.error(`保存阶段截图失败: ${getErrorMessage(e)}`);
                        }
                    }}>保存阶段区域截图</DebugButton>
                    
                    <DebugButton $variant="warning" onClick={() => handleTftAction(window.tft.saveBenchSlotSnapshots, '备战席截图已保存')}>
                        保存备战席截图
                    </DebugButton>
                    
                    <DebugButton $variant="warning" onClick={() => handleTftAction(window.tft.saveFightBoardSlotSnapshots, '棋盘截图已保存')}>
                        保存棋盘截图
                    </DebugButton>
                    
                    <DebugButton $variant="warning" onClick={() => handleTftAction(window.tft.saveQuitButtonSnapshot, '发条鸟退出按钮截图已保存')}>
                        发条鸟退出按钮截图
                    </DebugButton>
                    
                    <DebugButton onClick={() => {
                        toast("这是一个测试弹窗！", { type: "success" });
                    }}>测试 Toast 弹窗</DebugButton>
                    
                    <DebugButton onClick={() => handleDebugClick('通用测试', window.lcu.testFunc)}>
                        通用测试功能
                    </DebugButton>
                </ButtonGrid>
            </Card>

            {/* 聊天 & 英雄选择 */}
            <SectionHeader>💬 聊天 & 选人</SectionHeader>
            <Card>
                <ButtonGrid>
                    <DebugButton onClick={() => handleDebugClick('英雄选择', window.lcu.getChampSelectSession)}>
                        英雄选择 Session
                    </DebugButton>
                    
                    <DebugButton onClick={() => handleDebugClick('聊天会话', window.lcu.getChatConversations)}>
                        聊天会话列表
                    </DebugButton>
                    
                    <DebugButton onClick={() => handleDebugClick('聊天配置', window.lcu.getChatConfig)}>
                        聊天配置
                    </DebugButton>
                </ButtonGrid>
            </Card>
        </PageWrapper>
    );
};

export default DebugPage;
