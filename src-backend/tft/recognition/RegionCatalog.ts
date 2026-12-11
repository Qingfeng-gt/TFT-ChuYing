/**
 * 识别区域目录 / 赛季调试点位
 * @description
 * - 把 TFTProtocolS18 里的识别/点击区域整理成可视化分组；
 * - 记录每组/每项对应的真实协议对象，供运行时应用赛季调试点位；
 * - 坐标全部按 1280×720 客户区。
 */

import {
    benchSlotPoints,
    benchSlotRegion,
    buyExpPoint,
    buyExpPointClockwork,
    coinRegion,
    coinRegionClockwork,
    combatPhaseTextRegion,
    detailChampionNameRegion,
    detailChampionStarRegion,
    detailEquipRegion,
    detailPanelRegion,
    equipmentRegion,
    equipmentRegionClockwork,
    fightBoardSlotPoint,
    fightBoardSlotRegion,
    gameStageDisplayNormal,
    gameStageDisplayStageOne,
    gameStageDisplayTheClockworkTrails,
    hexRefreshButtonRegions,
    hexRefreshCountRegions,
    hexRefreshSlot,
    hexSlot,
    hexSlotNameRegions,
    levelRegion,
    levelRegionClockwork,
    lootClickRegion,
    lootRegion,
    playerHpStripRegion,
    refreshShopPoint,
    refreshShopPointClockwork,
    shopLockPoint,
    shopLockPointClockwork,
    shopSlot,
    shopSlotClockwork,
    shopSlotNameRegions,
    shopSlotNameRegionsClockwork,
    streakCountRegion,
    streakCountRegionClockwork,
    streakIconRegion,
    streakIconRegionClockwork,
    syncFightBoardUnitPoints,
} from "../../TFTProtocolS18.ts";

type Pt = {x: number; y: number};
type Rect = {leftTop: Pt; rightBottom: Pt};
type RectMap = Record<string, Rect>;
type PointMap = Record<string, Pt>;

export interface DebugRegionRect {
    id: string;
    label: string;
    left: number;
    top: number;
    width: number;
    height: number;
}

export interface DebugRegionPoint {
    id: string;
    label: string;
    x: number;
    y: number;
}

export interface DebugRegionGroup {
    id: string;
    label: string;
    description: string;
    color: string;
    rects: DebugRegionRect[];
    points: DebugRegionPoint[];
}

export interface DebugRegionProfile {
    season: string;
    updatedAt: string;
    groups: DebugRegionGroup[];
}

/** 调试页可切换的赛季。默认 S19；其它赛季可以先以 S19 为底再自行校准。 */
export const DEBUG_SEASONS = [
    {id: "S19", label: "S19 棱彩音乐盛典"},
    {id: "S18", label: "S18"},
    {id: "S17", label: "S17"},
    {id: "S16", label: "S16"},
    {id: "S4", label: "S4 回归赛季"},
] as const;

export const DEFAULT_DEBUG_SEASON = "S19";

/**
 * 可视化项 ID -> TFTProtocolS18 里的真实对象。
 * 运行时按保存的 profile 修改这些对象的坐标，所有识别代码都会立即读到新值。
 */
export const REGION_TARGET_OBJECTS: {rects: Record<string, Rect>; points: Record<string, Pt>} = {
    rects: {},
    points: {},
};

const makeRect = (id: string, label: string, region: Rect): DebugRegionRect => {
    REGION_TARGET_OBJECTS.rects[id] = region;
    return {
        id,
        label,
        left: region.leftTop.x,
        top: region.leftTop.y,
        width: region.rightBottom.x - region.leftTop.x,
        height: region.rightBottom.y - region.leftTop.y,
    };
};

const rectMap = (labelPrefix: string, regions: RectMap): DebugRegionRect[] =>
    Object.entries(regions).map(([key, region]) =>
        makeRect(`${labelPrefix}:${key}`, `${labelPrefix} ${key}`, region));

const makePoint = (id: string, label: string, point: Pt): DebugRegionPoint => {
    REGION_TARGET_OBJECTS.points[id] = point;
    return {id, label, x: point.x, y: point.y};
};

const pointMap = (labelPrefix: string, points: PointMap): DebugRegionPoint[] =>
    Object.entries(points).map(([key, point]) =>
        makePoint(`${labelPrefix}:${key}`, `${labelPrefix} ${key}`, point));

export const DEBUG_REGION_GROUPS: DebugRegionGroup[] = [
    {
        id: "augment",
        label: "海克斯三选一",
        description: "名称、刷新按钮、刷新次数识别区域，以及卡片和刷新按钮点击点",
        color: "#ffb547",
        rects: [
            ...rectMap("名称", hexSlotNameRegions),
            ...rectMap("刷新按钮", hexRefreshButtonRegions),
            ...rectMap("刷新次数", hexRefreshCountRegions),
        ],
        points: [
            ...pointMap("卡片点击", hexSlot),
            ...pointMap("刷新点击", hexRefreshSlot),
        ],
    },
    {
        id: "loot",
        label: "战利品 / 法球",
        description: "法球检测区域，以及允许点击的棋盘外区域",
        color: "#4fc3f7",
        rects: [
            makeRect("loot:detect", "法球检测区域", lootRegion),
            makeRect("loot:click", "棋盘外点击区域", lootClickRegion),
        ],
        points: [],
    },
    {
        id: "board",
        label: "棋盘槽位",
        description: "4×7 棋盘格子识别区域与点击点",
        color: "#81c784",
        rects: rectMap("棋盘", fightBoardSlotRegion),
        points: pointMap("棋盘点击", fightBoardSlotPoint),
    },
    {
        id: "bench",
        label: "备战席",
        description: "9 个备战席格子的识别区域与点击点",
        color: "#64b5f6",
        rects: rectMap("备战席", benchSlotRegion),
        points: pointMap("备战席点击", benchSlotPoints),
    },
    {
        id: "shop",
        label: "商店 / 底部 HUD",
        description: "商店名字区域、商店卡片、购买经验、刷新和锁定按钮；普通模式",
        color: "#ba68c8",
        rects: rectMap("商店名字", shopSlotNameRegions),
        points: [
            ...pointMap("商店卡片", shopSlot),
            makePoint("hud:buyExp", "购买经验", buyExpPoint),
            makePoint("hud:refreshShop", "刷新商店", refreshShopPoint),
            makePoint("hud:shopLock", "锁定商店", shopLockPoint),
        ],
    },
    {
        id: "shop-clockwork",
        label: "商店 / 底部 HUD（发条鸟）",
        description: "发条鸟模式的商店与底部按钮位置（整体左移 69px）",
        color: "#ba68c8",
        rects: rectMap("商店名字(发条鸟)", shopSlotNameRegionsClockwork),
        points: [
            ...pointMap("商店卡片(发条鸟)", shopSlotClockwork),
            makePoint("hud:buyExpClockwork", "购买经验(发条鸟)", buyExpPointClockwork),
            makePoint("hud:refreshShopClockwork", "刷新商店(发条鸟)", refreshShopPointClockwork),
            makePoint("hud:shopLockClockwork", "锁定商店(发条鸟)", shopLockPointClockwork),
        ],
    },
    {
        id: "hud",
        label: "HUD / 阶段文字",
        description: "等级、金币、连胜、玩家血量、阶段和战斗/备战文字；1-x 与 2-x+ 阶段文字分两块小区域",
        color: "#4db6ac",
        rects: [
            makeRect("hud:level", "等级", levelRegion),
            makeRect("hud:coin", "金币", coinRegion),
            makeRect("hud:streakIcon", "连胜图标", streakIconRegion),
            makeRect("hud:streakCount", "连胜次数", streakCountRegion),
            makeRect("hud:playerHp", "玩家血量条", playerHpStripRegion),
            makeRect("hud:stage", "阶段文字(2-x+，靠左)", gameStageDisplayNormal),
            makeRect("hud:stage1x", "阶段文字(1-x，靠右)", gameStageDisplayStageOne),
            makeRect("hud:combatPhase", "战斗/备战文字", combatPhaseTextRegion),
        ],
        points: [makePoint("hud:showRank", "显示排名按钮", playerHpStripRegion.showTop)],
    },
    {
        id: "hud-clockwork",
        label: "HUD（发条鸟）",
        description: "发条鸟模式的等级、金币、连胜和阶段文字位置",
        color: "#4db6ac",
        rects: [
            makeRect("hud:levelClockwork", "等级(发条鸟)", levelRegionClockwork),
            makeRect("hud:coinClockwork", "金币(发条鸟)", coinRegionClockwork),
            makeRect("hud:streakIconClockwork", "连胜图标(发条鸟)", streakIconRegionClockwork),
            makeRect("hud:streakCountClockwork", "连胜次数(发条鸟)", streakCountRegionClockwork),
            makeRect("hud:stageClockwork", "阶段文字(发条鸟)", gameStageDisplayTheClockworkTrails),
        ],
        points: [],
    },
    {
        id: "equipment",
        label: "左侧装备栏",
        description: "10 个装备格子的识别区域；普通模式",
        color: "#ff8a65",
        rects: rectMap("装备栏", equipmentRegion),
        points: [],
    },
    {
        id: "equipment-clockwork",
        label: "左侧装备栏（发条鸟）",
        description: "发条鸟模式的装备栏位置（左移 3px）",
        color: "#ff8a65",
        rects: rectMap("装备栏(发条鸟)", equipmentRegionClockwork),
        points: [],
    },
    {
        id: "detail",
        label: "棋子详情面板",
        description: "右键棋子后详情面板的识别区域：面板、名字、装备和星级",
        color: "#f06292",
        rects: [
            makeRect("detail:panel", "详情面板", detailPanelRegion),
            makeRect("detail:name", "详情名字", detailChampionNameRegion),
            ...rectMap("详情装备", detailEquipRegion),
            makeRect("detail:star", "详情星级", detailChampionStarRegion),
        ],
        points: [],
    },
];

/** 深拷贝内置默认区域，供新赛季 / 重置使用 */
export const cloneDefaultRegionGroups = (): DebugRegionGroup[] =>
    DEBUG_REGION_GROUPS.map(group => ({
        ...group,
        rects: group.rects.map(rect => ({...rect})),
        points: group.points.map(point => ({...point})),
    }));

const DEFAULT_REGION_TARGETS = {
    rects: new Map(Object.entries(REGION_TARGET_OBJECTS.rects).map(([id, region]) =>
        [id, {leftTop: {...region.leftTop}, rightBottom: {...region.rightBottom}}] as const)),
    points: new Map(Object.entries(REGION_TARGET_OBJECTS.points).map(([id, point]) =>
        [id, {...point}] as const)),
};

/** 把所有协议点位恢复成代码里的内置默认值 */
export const resetRegionTargets = (): void => {
    for (const [id, region] of DEFAULT_REGION_TARGETS.rects) {
        const target = REGION_TARGET_OBJECTS.rects[id];
        if (!target) continue;
        target.leftTop.x = region.leftTop.x;
        target.leftTop.y = region.leftTop.y;
        target.rightBottom.x = region.rightBottom.x;
        target.rightBottom.y = region.rightBottom.y;
    }
    for (const [id, point] of DEFAULT_REGION_TARGETS.points) {
        const target = REGION_TARGET_OBJECTS.points[id];
        if (!target) continue;
        target.x = point.x;
        target.y = point.y;
    }
    syncFightBoardUnitPoints();
};

/**
 * 把某个赛季的调试点位应用到真实协议对象
 * @returns applied/skipped；skipped 是 profile 里找不到对应协议项的数量
 */
export const applyRegionProfile = (groups: DebugRegionGroup[]): {applied: number; skipped: number} => {
    let applied = 0;
    let skipped = 0;
    for (const group of groups) {
        for (const item of group.rects) {
            const target = REGION_TARGET_OBJECTS.rects[item.id];
            if (!target || !Number.isFinite(item.left) || !Number.isFinite(item.top) ||
                !Number.isFinite(item.width) || !Number.isFinite(item.height)) {
                skipped++;
                continue;
            }
            const left = Math.round(item.left);
            const top = Math.round(item.top);
            target.leftTop.x = left;
            target.leftTop.y = top;
            target.rightBottom.x = left + Math.max(1, Math.round(item.width));
            target.rightBottom.y = top + Math.max(1, Math.round(item.height));
            applied++;
        }
        for (const item of group.points) {
            const target = REGION_TARGET_OBJECTS.points[item.id];
            if (!target || !Number.isFinite(item.x) || !Number.isFinite(item.y)) {
                skipped++;
                continue;
            }
            target.x = Math.round(item.x);
            target.y = Math.round(item.y);
            applied++;
        }
    }
    // 棋盘点击点变化后，右键/抓取用的棋子身体中间点也要跟着走。
    syncFightBoardUnitPoints();
    return {applied, skipped};
};

const isRecordValue = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

const readFiniteInt = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;

/** 校验从磁盘/JSON 导入的区域数据，坏条目直接丢弃 */
export const sanitizeRegionGroups = (value: unknown): DebugRegionGroup[] | null => {
    if (!Array.isArray(value)) return null;
    const groups: DebugRegionGroup[] = [];
    for (const raw of value) {
        if (!isRecordValue(raw) || typeof raw.id !== "string" || typeof raw.label !== "string") continue;
        const rects: DebugRegionRect[] = [];
        if (Array.isArray(raw.rects)) {
            for (const item of raw.rects) {
                if (!isRecordValue(item) || typeof item.id !== "string") continue;
                const left = readFiniteInt(item.left);
                const top = readFiniteInt(item.top);
                const width = readFiniteInt(item.width);
                const height = readFiniteInt(item.height);
                if (left === null || top === null || width === null || height === null) continue;
                rects.push({
                    id: item.id,
                    label: typeof item.label === "string" ? item.label : item.id,
                    left, top, width, height,
                });
            }
        }
        const points: DebugRegionPoint[] = [];
        if (Array.isArray(raw.points)) {
            for (const item of raw.points) {
                if (!isRecordValue(item) || typeof item.id !== "string") continue;
                const x = readFiniteInt(item.x);
                const y = readFiniteInt(item.y);
                if (x === null || y === null) continue;
                points.push({id: item.id, label: typeof item.label === "string" ? item.label : item.id, x, y});
            }
        }
        groups.push({
            id: raw.id,
            label: raw.label,
            description: typeof raw.description === "string" ? raw.description : "",
            color: typeof raw.color === "string" ? raw.color : "#888888",
            rects,
            points,
        });
    }
    return groups.length > 0 ? groups : null;
};

/** 从 profile 对象或直接的 groups 数组里读出合法的区域分组 */
export const readRegionGroupsFromProfile = (value: unknown): DebugRegionGroup[] | null => {
    const groupsValue = isRecordValue(value) && "groups" in value ? value.groups : value;
    return sanitizeRegionGroups(groupsValue);
};
