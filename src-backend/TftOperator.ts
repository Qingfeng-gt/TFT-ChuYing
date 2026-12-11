/**
 * @file TFT 操作器
 * @description 云顶之弈自动化工具的核心操作类，提供游戏识别和操作的统一接口
 * 
 * 数据来源：
 * - 官方模拟器: https://lol.qq.com/act/a20220802tftsimulator/#/index (高清棋子图标)
 * - OP.GG: https://op.gg/zh-cn/tft/meta-trends/item (标清版最新信息)
 * 
 * 游戏分辨率: 1024x768
 * 
 * @author TFT-ChuYing
 */

import { logger } from "./utils/Logger";
import { tftWindowLocator, type ScreenRect } from "./utils/TftWindowLocator";
import { Region } from "@nut-tree-fork/nut-js";
import path from "path";
import fs from "fs-extra";
import sharp from "sharp";
import cv from "@techstark/opencv-js";

// 协议层导入
// 类型、枚举，以及 S18 还没有截图测量的点位（阵亡后的"现在退出"按钮、装备锻造器浮窗）仍来自老协议
import {
    clockworkTrailsQuitNowButtonPoint,
    clockworkTrailsQuitNowButtonRegion,
    GameStageResult,
    GameStageType,
    ItemForgeType,
    ShopSlotIndex,
    TFTEquip,
    TFTMode,
    TFTUnit,
    SimplePoint,
} from "./TFTProtocol";
// 界面点位：S18 虚幻客户端（1280x720 客户区）
// 底部 HUD（商店、等级、金币、升级/刷新按钮）发条鸟模式整体左移，通过 this.hud 按模式选取
import {
    benchSlotPoints,
    benchSlotRegion,
    detailChampionNameRegion,
    detailChampionStarRegion,
    detailEquipRegion,
    detailPanelRegion,
    equipmentRegion,
    equipmentRegionClockwork,
    equipmentSlot,
    fightBoardSlotPoint,
    fightBoardSlotRegion,
    fightBoardUnitPoint,
    unitHealthBar,
    boardHealthBarRegion,
    benchHealthBarRegion,
    gameStageDisplayNormal,
    gameStageDisplayStageOne,
    gameStageDisplayTheClockworkTrails,
    hexSlot,
    hexSlotNameRegions,
    hexRefreshSlot,
    hexRefreshCountRegions,
    hexRefreshButtonRegions,
    littleLegendDefaultPoint,
    lootRegion,
    lootOrbScaleAt,
    selfWalkAroundPoints,
    shopSlot,
    shopSlotNameRegions,
    shopSlotClockwork,
    shopSlotNameRegionsClockwork,
    shopLockPoint,
    shopLockPointClockwork,
    playerHpStripRegion,
    levelRegion,
    levelRegionClockwork,
    coinRegion,
    coinRegionClockwork,
    streakIconRegion,
    streakIconRegionClockwork,
    streakCountRegion,
    streakCountRegionClockwork,
    refreshShopPoint,
    refreshShopPointClockwork,
    buyExpPoint,
    buyExpPointClockwork,
    buyExpIconRegion,
    buyExpIconRegionClockwork,
    heldHintRegion,
    heldHintRegionClockwork,
    itemForgeTooltipRegion,
    forgePickPoint,
    exitGameButtonPoint,
    exitGameButtonRegion,
    playAgainButtonPoint,
    playAgainButtonRegion,
    settingsButtonPoint,
    settingsCloseButtonPoint,
    surrenderButtonPoint,
    surrenderButtonRegion,
    surrenderConfirmButtonPoint,
    surrenderConfirmButtonRegion,
} from "./TFTProtocolS18";
// 赛季数据通过统一管理接口访问
import { getCurrentChessData, getChessDataByMode, getSeasonIdByMode, getSeasonTemplateDirByMode, getScreenshotTemplateDir } from "./TFTInfo/SeasonRegistry";
import {expectedLevelXp, goldReadingNeedsConfirmation, hasDuplicatedXpSeparator,
    isUsableLevelXp, readGoldDigits, type LevelReading, type PlayerReading} from './tft/recognition/HudValidation';



// 内部模块导入
import {
    GAME_WIDTH,
    GAME_HEIGHT,
    ocrService,
    OcrWorkerType,
    templateLoader,
    templateMatcher,
    screenCapture,
    mouseController,
    MouseButtonType,
    EQUIP_DRAG_OPTIONS,
    FRAME_MS,
    parseStageStringToEnum,
    isValidStageFormat,
    normalizeStageText,
    reconstructMissingStagePart,
    gameGeometry,
    nativeVision,
} from "./tft";
import { settingsStore } from "./utils/SettingsStore";
import type {
    IdentifiedEquip,
    BenchUnit,
    BenchLocation,
    BoardUnit,
    BoardLocation,
    ShopUnit,
    LootOrb,
    DebugEquipResult,
    StreakInfo,
    SimpleRegion,
} from "./tft";
import { sleep } from "./utils/HelperTools";
import type { OcrPreprocessOptions } from "./tft/recognition/ScreenCapture";

/** 等级 / 经验 OCR 预处理：经验值文字偏暗，阈值调低（S18 截图实测 120 时三个样本全部能解析） */
const LEVEL_OCR_OPTIONS: OcrPreprocessOptions = { threshold: 120 };

/**
 * 等级 OCR 的备选预处理。
 * @description 同一个阈值在不同画质/背景下可能把细笔画抹掉或让 "/" 与数字粘连；
 *              主阈值解析失败时再换两档重试，比直接返回 null 更稳。
 */
const LEVEL_OCR_FALLBACK_OPTIONS: OcrPreprocessOptions[] = [
    { threshold: 100 },
];

/**
 * 每个等级可能的升级所需经验总量。
 * @description 不同赛季 / 客户端版本的 XP 曲线略有差异（例如 5 级可能是 10 或 20），
 *              这里只用于 "/" 或数字被 OCR 误识别时做容错匹配，不作为硬性校验。
 */
const LEVEL_XP_TOTAL_CANDIDATES: Record<number, number[]> = {
    1: [2],
    2: [2],
    3: [2, 6],
    4: [6, 10],
    5: [10, 20],
    6: [20, 36],
    7: [36, 48],
    8: [48, 60, 68, 76],
    9: [68, 76, 84],
    10: [68, 84, 100],
};

/** 金币 OCR 预处理：用 RGB 最小值灰度去掉左侧的金币图标（S18 截图实测三个样本全部正确） */
const COIN_OCR_OPTIONS: OcrPreprocessOptions = { grayscale: 'minChannel' };

/** 连胜 / 连败图标里，红蓝通道相差超过这个值的像素才算有颜色（灰色火焰相差 15 左右） */
const STREAK_COLOR_DIFF = 60;

/** 图标里至少这么多个有颜色的像素，才算连胜 / 连败（实测橙色 70 多个、蓝色 230 多个，灰色 0 个） */
const STREAK_MIN_COLORED_PIXELS = 25;

/**
 * 海克斯刷新按钮可用时，按钮区域里的黄色像素下限。
 * @description S19 1280x720 截图实测：可用按钮（完整区域）约 500 个黄色像素，
 *              已用完的深色按钮为 0。阈值取 300，避免只靠少量金色误判为可用。
 */
const AUGMENT_REFRESH_MIN_YELLOW_PIXELS = 300;

/** 投降时等设置界面、确认框出现的最长时间 (ms) */
const SURRENDER_STEP_TIMEOUT_MS = 2500;

/** 装备栏里认不出来的装备的占位名 */
const UNKNOWN_EQUIP_NAME = "未识别装备";

/** 关闭锻造器浮窗后等待界面刷新的时间 (ms) */
const TOOLTIP_CLOSE_SETTLE_MS = 100;

/** 有血条、确定是棋子的格子，等待详情面板打开的最长时间 (ms)。认出棋子后会立刻继续 */
const DETAIL_PANEL_TIMEOUT_MS = 500;

/** 没有血条的格子，等待详情面板或浮窗的最长时间 (ms)。左键已经确认格子上有东西，所以等久一点；认出锻造器后会立刻继续 */
const NO_BAR_TIMEOUT_MS = 600;

/** 详情面板检查几次还没认出棋子，就开始看是不是锻造器的浮窗 */
const FORGE_CHECK_AFTER_POLLS = 3;

/** 左键按住备战席格子，等东西被拿起来的最长时间 (ms)，约 5 帧 */
const PICK_UP_HOLD_MS = 170;

/** 松开左键后，再等东西被拿起来的最长时间 (ms)，约 5 帧 */
const PICK_UP_AFTER_RELEASE_MS = 170;

/** 等拿起的东西放回原位的最长时间 (ms) */
const PUT_DOWN_TIMEOUT_MS = 300;

/** 等待详情面板刷新时的检查间隔 (ms) */
const DETAIL_PANEL_POLL_MS = 15;

/** 两张面板截图的同一个像素，任一通道差值超过这个值才算不同 */
const PANEL_PIXEL_DIFF_THRESHOLD = 24;

/** 不同的像素达到这个数量，才算面板有变化（星级不同约 60 个像素，名字、血量不同会更多） */
const PANEL_CHANGED_PIXELS = 10;

/** 一行里至少这么多个绿色像素才算血条（血条宽 42；实测有棋子的格子不低于 32，空格子不高于 6） */
const HEALTH_BAR_MIN_PIXELS = 24;

/** 右键查看一个格子的结果 */
interface InspectResult {
    /** 认出的棋子，没认出来为 null */
    tftUnit: TFTUnit | null;
    /** 锻造器类型，不是锻造器为 NONE */
    forgeType: ItemForgeType;
    /** 识别过程的中间结果，识别失败时用于排查 */
    cleanName: string;
    namePng: Buffer;
}

/** 锻造器浮窗名称：文字偏暗，默认阈值 160 会丢笔画，原图（不放大）会漏字 */
const FORGE_TOOLTIP_OCR_OPTIONS: OcrPreprocessOptions = { threshold: 110 };

// ============================================================================
// 类型重导出 (保持向后兼容)
// ============================================================================

export { IdentifiedEquip, ShopUnit, BoardLocation, BoardUnit, BenchLocation, BenchUnit, LootOrb };

// 重新导出游戏分辨率常量，供其他模块使用
export { GAME_WIDTH, GAME_HEIGHT };

/** 装备资源路径优先级 (向后兼容导出) */
export const equipResourcePath = ["component", "special", "core", "emblem", "artifact", "radiant"];

// ============================================================================
// TftOperator 主类
// ============================================================================

/**
 * TFT 操作器
 * @description 单例模式，提供云顶之弈游戏的所有识别和操作功能
 * 
 * 核心功能：
 * - 游戏阶段识别 (PVE/PVP/选秀/海克斯)
 * - 商店棋子识别
 * - 备战席棋子识别
 * - 装备栏识别
 * - 棋子购买操作
 * 
 * 使用方式：
 * ```typescript
 * const operator = TftOperator.getInstance();
 * operator.init();
 * const stage = await operator.getGameStage();
 * const shopUnits = await operator.getShopInfo();
 * ```
 */
class TftOperator {
    private static instance: TftOperator;

    /** 游戏窗口左上角坐标 */
    private gameWindowRegion: SimplePoint | null = null;

    /** 最近一次扫描到的棋盘/备战席占位（包含识别失败的棋子） */
    private lastBoardOccupiedSlots: Set<BoardLocation> = new Set();
    private lastBenchOccupiedSlots: Set<BenchLocation> = new Set();

    /** 本程序记录的商店锁定状态（游戏图标无法可靠读取） */
    private shopLocked = false;

    /** 当前游戏模式 */
    private tftMode: TFTMode = TFTMode.CLASSIC;

    /**
     * 最近一次成功识别的阶段文本与时间
     * @description 阶段 OCR 会因为海克斯动画、升级弹窗、鼠标悬停等短暂失败；
     *              短时间内的失败沿用上一次结果，避免阶段监视器误判为 UNKNOWN。
     */
    private lastValidStageText = '';
    private lastValidStageAt = 0;
    /** 上一次输出“无法识别阶段”警告的时间，用于限流 */
    private lastStageWarnAt = 0;
    /** 上一次因为阶段识别失败而尝试把游戏切到前台的时间，用于限流 */
    private lastForegroundRetryAt = 0;

    /**
     * 当前赛季对应的棋子数据集
     * 根据 tftMode 自动切换，用于 OCR/模板匹配后查找英雄
     * 默认使用当前主赛季（通过 getCurrentChessData 动态获取），init() 时会通过 getActiveChessData() 覆盖
     */
    private currentChessData: Record<string, TFTUnit> = getCurrentChessData();

    /** 调试面板临时指定的模式，null 表示用设置里的模式 */
    private debugMode: TFTMode | null = null;

    /** 当前使用的模式 */
    private get activeMode(): TFTMode {
        return this.debugMode ?? (settingsStore.get('tftMode') as TFTMode || TFTMode.NORMAL);
    }

    /** 【调试用】临时指定模式，操作做完要传 null 恢复 */
    public setDebugMode(mode: TFTMode | null): void {
        this.debugMode = mode;
    }

    /**
     * 获取当前模式对应的棋子数据集
     * 从 settingsStore 读取当前模式，返回对应赛季的棋子数据
     * 同时更新内部缓存（避免每次都重新创建引用）
     */
    private getActiveChessData(): Record<string, TFTUnit> {
        const mode = this.activeMode;
        this.currentChessData = getChessDataByMode(mode);
        return this.currentChessData;
    }

    /**
     * 当前模式的 HUD 点位
     * @description 发条鸟模式的商店、等级、金币、升级/刷新按钮整体左移 69px，装备栏左移 3px，其余模式用常规布局
     */
    private get hud() {
        const isClockwork = this.activeMode === TFTMode.CLOCKWORK_TRAILS;
        return isClockwork
            ? {
                shopSlot: shopSlotClockwork,
                shopSlotNameRegions: shopSlotNameRegionsClockwork,
                levelRegion: levelRegionClockwork,
                coinRegion: coinRegionClockwork,
                streakIconRegion: streakIconRegionClockwork,
                streakCountRegion: streakCountRegionClockwork,
                refreshShopPoint: refreshShopPointClockwork,
                buyExpPoint: buyExpPointClockwork,
                shopLockPoint: shopLockPointClockwork,
                buyExpIconRegion: buyExpIconRegionClockwork,
                heldHintRegion: heldHintRegionClockwork,
                equipmentRegion: equipmentRegionClockwork,
            }
            : { shopSlot, shopSlotNameRegions, levelRegion, coinRegion, streakIconRegion, streakCountRegion, refreshShopPoint, buyExpPoint, shopLockPoint, buyExpIconRegion, heldHintRegion, equipmentRegion };
    }

    /** 同步游戏窗口位置的定时器（虚幻客户端窗口可以拖动，需要持续跟随） */
    private windowSyncTimer: NodeJS.Timeout | null = null;

    /** 同步游戏窗口位置的间隔 (ms)，读一次窗口位置只要几微秒 */
    private static readonly WINDOW_SYNC_INTERVAL_MS = 500;

    /** 空槽匹配阈值：平均像素差值大于此值视为"有棋子占用" */
    private readonly benchEmptyDiffThreshold = 6;

    /** OpenCV 是否已初始化 */
    private isOpenCVReady = false;

    /** 
     * 上一次随机走位的方向
     * @description 用于实现左右交替走动，让行为更像真人
     *              'left' 表示上次走的是左边，下次应该走右边
     *              'right' 表示上次走的是右边，下次应该走左边
     */
    private lastWalkSide: 'left' | 'right' = 'left';

    // ========== 路径 Getter ==========


    private get failChampionTemplatePath(): string {
        return path.join(process.env.VITE_PUBLIC || ".", "resources/assets/images/英雄备份");
    }

    private get starLevelTemplatePath(): string {
        return path.join(process.env.VITE_PUBLIC || ".", "resources/assets/images/starLevel");
    }

    /** 当前模式的空槽位模板目录名（如 s18），和 TemplateLoader 读取的目录一致 */
    private get seasonTemplateDir(): string {
        return getScreenshotTemplateDir(getSeasonTemplateDirByMode(this.activeMode));
    }

    private get benchSlotSnapshotPath(): string {
        return path.join(process.env.VITE_PUBLIC || ".", "resources/assets/images/benchSlot", this.seasonTemplateDir);
    }

    private get fightBoardSlotSnapshotPath(): string {
        return path.join(process.env.VITE_PUBLIC || ".", "resources/assets/images/fightBoardSlot", this.seasonTemplateDir);
    }




    // ========== 构造函数 ==========

    private constructor() {
        this.initOpenCV();
    }

    /**
     * 初始化 OpenCV
     * @description 在 OpenCV WASM 加载完成后初始化模板加载器
     */
    private initOpenCV(): void {
        cv["onRuntimeInitialized"] = async () => {
            logger.info("[TftOperator] OpenCV (WASM) 核心模块加载完毕");
            this.isOpenCVReady = true;

            // 初始化模板加载器
            await templateLoader.initialize();
        };
    }

    /**
     * 获取 TftOperator 单例
     */
    public static getInstance(): TftOperator {
        if (!TftOperator.instance) {
            TftOperator.instance = new TftOperator();
        }
        return TftOperator.instance;
    }

    // ============================================================================
    // 公共接口 (Public API)
    // ============================================================================

    /**
     * 读取 TFT 客户区当前位置，更新截图和点击的基准点
     * @throws 找不到窗口或窗口最小化时抛出错误
     */
    public async syncWindowOrigin(): Promise<ScreenRect> {
        const rect = await tftWindowLocator.getClientRect();
        this.setWindowOrigin(rect);
        return rect;
    }

    public setWindowOrigin(rect: ScreenRect): void {
        const previous = this.gameWindowRegion;
        const previousGeometry = gameGeometry.clientRect;
        if (!previous || previous.x !== rect.left || previous.y !== rect.top) {
            if (previous) {
                logger.info(`[TftOperator] 游戏窗口位置变化: (${previous.x}, ${previous.y}) → (${rect.left}, ${rect.top})`);
            }
            this.gameWindowRegion = { x: rect.left, y: rect.top };
            screenCapture.setGameWindowOrigin(this.gameWindowRegion);
            mouseController.setGameWindowOrigin(this.gameWindowRegion);
        }
        gameGeometry.setClientRect(rect);
        if (!previousGeometry || previousGeometry.width !== rect.width || previousGeometry.height !== rect.height) {
            logger.info(`[TftOperator] 游戏客户区尺寸: ${rect.width}x${rect.height}（参考坐标 1280x720，缩放 ${gameGeometry.scaleX.toFixed(3)}x${gameGeometry.scaleY.toFixed(3)}）`);
        }
    }

    public async isS19ChoiceVisible(): Promise<boolean> {
        const header = await screenCapture.captureGameRegionAsPng({leftTop: {x: 582, y: 120}, rightBottom: {x: 698, y: 150}}, false);
        return ocrService.recognizeS19Choice(await sharp(header).resize(348).grayscale().png().toBuffer());
    }

    /**
     * 读取玩家自己的血量和当前排名
     * @description 右侧玩家列表按血量/名次排序；自己的那一行 HP 框比对手大，
     *              OCR 文字框的高度/位置可以把这一行区分出来。行号即当前名次。
     */
    public async getPlayerStatus(threshold = 150): Promise<PlayerReading> {
        this.ensureInitialized();

        const region = playerHpStripRegion;
        const width = region.rightBottom.x - region.leftTop.x;
        const height = region.rightBottom.y - region.leftTop.y;
        //截图之前先保证排名列表是打开的，所以先点击显示排名按钮
        await mouseController.clickAt(playerHpStripRegion.showTop, MouseButtonType.LEFT);

        const raw = await screenCapture.captureGameRegionAsPng(region, false);
        const png = await sharp(raw)
            .resize({width: width * 6, height: height * 6, kernel: 'lanczos3'})
            .grayscale()
            .normalize()
            .threshold(threshold)
            .png()
            .toBuffer();

        const words = await ocrService.recognizeWithBoxes(png, OcrWorkerType.PLAYER_HP);
        // 自己的 HP 框更大、位置更靠左；对手的 HP 数字在更右侧
        const selfWord = words.filter(word =>
            /^(?:0|[1-9]\d?|100)$/.test(word.text) &&
            (word.y1 - word.y0) >= 45 && word.x1 >= 190 && word.x1 <= 280)
            .sort((a, b) =>
                (b.y1 - b.y0) - (a.y1 - a.y0) ||
                (b.x1 - b.x0) - (a.x1 - a.x0)
            )[0];
        if (!selfWord) {
            logger.debug('[TftOperator] 未识别到自己的血量栏');
            return {hp: null, rank: null};
        }

        const centerY = region.leftTop.y + ((selfWord.y0 + selfWord.y1) / 2) / 6;
        // 玩家列表行中心约 136 起、每行约 53.5px；行号 = 排名
        const rowIndex = Math.round((centerY - 136) / 53.5);
        if (rowIndex < 0 || rowIndex > 7) return {hp: null, rank: null};
        const hp = Number(selfWord.text);
        const rank = rowIndex + 1;

        logger.info(
            `[TftOperator] 玩家状态: HP ${hp ?? '未知'}, 排名 ${rank ?? '未知'} ` +
            `(行 ${rowIndex + 1}, OCR "${selfWord.text}")`
        );
        return {hp, rank};
    }

    /**
     * 识别海克斯三选一的候选名称和每个槽位的剩余刷新次数
     * @returns 三个槽位；识别失败的名称为空，次数识别失败按 0 处理
     */
    public async getAugmentOptions(): Promise<Array<{slot: number; name: string; refreshCount: number}>> {
        this.ensureInitialized();
        const options: Array<{slot: number; name: string; refreshCount: number}> = [];

        for (const [key, region] of Object.entries(hexSlotNameRegions)) {
            const slot = Number(key.slice(-1));
            const slotKey = key as keyof typeof hexRefreshButtonRegions;
            let name = '';
            let refreshCount = 0;

            try {
                const png = await screenCapture.captureGameRegionAsPng(region, true, {threshold: 160});
                const raw = await ocrService.recognize(png, OcrWorkerType.AUGMENT);
                // 只保留中文/字母/数字/间隔点，去掉背景装饰带出来的符号
                name = raw.replace(/[^一-龥A-Za-z0-9·-]/g, '').slice(0, 20);
                logger.debug(`[TftOperator] 海克斯槽位 ${slot} OCR: "${raw.trim()}" -> "${name}"`);
            } catch (error) {
                logger.warn(`[TftOperator] 海克斯槽位 ${slot} 名称识别失败: ${error instanceof Error ? error.message : error}`);
            }

            // 先看刷新按钮是不是黄色：黄色代表这个槽位还有刷新机会。
            // 按钮变暗时即使 OCR 读到一个数字，也不应该当成可用次数。
            const refreshButtonAvailable = await this.hasAugmentRefreshButton(slotKey);

            let ocrRefreshCount: number | null = null;
            try {
                const countRegion = hexRefreshCountRegions[key as keyof typeof hexRefreshCountRegions];
                if (countRegion) {
                    const countPng = await screenCapture.captureGameRegionAsPng(countRegion, true, {threshold: 120});
                    const countText = await ocrService.recognize(countPng, OcrWorkerType.LEVEL);
                    const parsed = parseInt(countText.replace(/\D/g, ''), 10);
                    if (Number.isFinite(parsed)) ocrRefreshCount = Math.max(0, Math.min(9, parsed));
                    logger.debug(
                        `[TftOperator] 海克斯槽位 ${slot} 刷新次数 OCR: "${countText.trim()}" -> ` +
                        `${ocrRefreshCount ?? '未知'}，按钮可用: ${refreshButtonAvailable}`
                    );
                }
            } catch (error) {
                logger.warn(`[TftOperator] 海克斯槽位 ${slot} 刷新次数识别失败: ${error instanceof Error ? error.message : error}`);
            }

            if (hexRefreshButtonRegions[slotKey]) {
                // 黄色按钮至少代表 1 次刷新；OCR 读到更大次数时以 OCR 为准
                refreshCount = refreshButtonAvailable ? Math.max(1, ocrRefreshCount ?? 1) : 0;
            } else {
                // 没有按钮区域数据时退回旧逻辑
                refreshCount = ocrRefreshCount ?? 0;
            }

            options.push({slot, name, refreshCount});
        }

        return options;
    }

    /**
     * 判断某个海克斯槽位的刷新按钮是不是黄色（有刷新机会）
     * @description 直接统计按钮区域里的黄色像素；按钮变暗/灰时不返回可用。
     */
    private async hasAugmentRefreshButton(slotKey: keyof typeof hexRefreshButtonRegions): Promise<boolean> {
        const region = hexRefreshButtonRegions[slotKey];
        if (!region) return false;

        try {
            const mat = await screenCapture.captureGameRegionAsMat(region);
            try {
                const channels = mat.channels();
                if (channels < 3) return false;

                let yellowPixels = 0;
                for (let i = 0; i < mat.data.length; i += channels) {
                    const r = mat.data[i];
                    const g = mat.data[i + 1];
                    const b = mat.data[i + 2];
                    if (r > 120 && g > 80 && b < 100 && r > b + 40) yellowPixels++;
                }
                const available = yellowPixels >= AUGMENT_REFRESH_MIN_YELLOW_PIXELS;
                logger.debug(
                    `[TftOperator] 海克斯刷新按钮 ${slotKey}: 黄色像素 ${yellowPixels} ` +
                    `(阈值 ${AUGMENT_REFRESH_MIN_YELLOW_PIXELS}) -> ${available ? '可用' : '已用完'}`
                );
                return available;
            } finally {
                mat.delete();
            }
        } catch (error) {
            logger.warn(
                `[TftOperator] 海克斯刷新按钮颜色识别失败 (${slotKey}): ` +
                `${error instanceof Error ? error.message : error}`
            );
            return false;
        }
    }

    /**
     * 刷新指定海克斯槽位
     * @returns 是否发出了点击
     */
    public async refreshAugmentSlot(slot: number): Promise<boolean> {
        this.ensureInitialized();
        const key = `SLOT_${slot}` as keyof typeof hexRefreshSlot;
        const point = hexRefreshSlot[key];
        if (!point) {
            logger.error(`[TftOperator] 无效的海克斯刷新槽位: ${slot}`);
            return false;
        }
        logger.info(`[TftOperator] 刷新海克斯槽位 ${slot}`);
        await mouseController.clickAt(point, MouseButtonType.LEFT);
        // 等刷新动画和新卡片出现
        await sleep(1200);
        return true;
    }

    /**
     * 调试：点击选择一个海克斯槽位
     */
    public async selectAugmentSlot(slot: number): Promise<boolean> {
        this.ensureInitialized();
        const key = `SLOT_${slot}` as keyof typeof hexSlot;
        const point = hexSlot[key];
        if (!point) {
            logger.error(`[TftOperator] 无效的海克斯槽位: ${slot}`);
            return false;
        }
        logger.info(`[TftOperator] 选择海克斯槽位 ${slot}`);
        await mouseController.clickAt(point, MouseButtonType.LEFT);
        await sleep(300);
        return true;
    }

    /** 开始定时同步窗口位置（重复调用没有副作用） */
    private startWindowSync(): void {
        if (this.windowSyncTimer) return;
        this.windowSyncTimer = setInterval(() => {
            this.syncWindowOrigin().catch((e: any) => {
                logger.debug(`[TftOperator] 同步游戏窗口位置失败: ${e.message}`);
            });
        }, TftOperator.WINDOW_SYNC_INTERVAL_MS);
    }

    /** 停止定时同步窗口位置（对局结束时调用） */
    public stopWindowSync(): void {
        if (this.windowSyncTimer) {
            clearInterval(this.windowSyncTimer);
            this.windowSyncTimer = null;
        }
    }

    /** 关闭原生识别子进程（对局结束/退出时调用） */
    public stopNativeVision(): void {
        nativeVision.close();
    }

    /**
     * 原生引擎给出的备战/战斗状态
     * @returns 原生未启用或本帧不可用时返回 null，调用方回退原版 OCR
     */
    public async getNativePhase(): Promise<'planning' | 'combat' | 'ended' | null> {
        if (!this.shouldUseNative()) return null;
        const frame = await nativeVision.observe();
        return frame && frame.phase !== 'unknown' ? frame.phase : null;
    }

    /** 当前是否启用原生识别（已成功启动且不是发条鸟模式） */
    private shouldUseNative(): boolean {
        return settingsStore.get('recognitionEngine') === 'native' &&
            nativeVision.isRunning &&
            this.activeMode !== TFTMode.CLOCKWORK_TRAILS;
    }

    /**
     * 按设置启动原生识别
     * @description 启动失败时只记录警告，本次对局回退原版识别，不中断挂机
     */
    private async startNativeVisionIfNeeded(): Promise<void> {
        if (settingsStore.get('recognitionEngine') !== 'native') {
            nativeVision.close();
            return;
        }
        // 每局重新握手，避免沿用上一局的赛季字典和窗口状态
        nativeVision.close();
        if (this.activeMode === TFTMode.CLOCKWORK_TRAILS) {
            logger.warn('[TftOperator] 原生识别不支持发条鸟的试炼，本次使用原版识别');
            return;
        }
        const started = await nativeVision.start(this.activeMode);
        if (started) {
            logger.info(`[TftOperator] 原生识别引擎已启用 (${nativeVision.providerName})`);
        } else {
            logger.warn(`[TftOperator] 原生识别不可用，本次使用原版识别: ${nativeVision.error}`);
        }
    }

    /**
     * 初始化操作器
     * @description 通过 TftWindowLocator 找到 TFT 窗口的游戏画面（客户区）位置，作为截图和点击的基准点，
     *              并把窗口切到前台（点击必须落在游戏窗口上）。
     *              虚幻客户端的窗口可以拖动，初始化后会定时同步位置，对局结束时调用 stopWindowSync() 停止。
     * @returns 初始化结果，包含成功状态和客户区信息
     */
    public async init(): Promise<{
        success: boolean;
        windowInfo?: { left: number; top: number; width: number; height: number };
        usedFallback: boolean;
    }> {
        try {
            // 新对局默认未锁定商店（不点击，只重置本地记录）
            this.shopLocked = false;
            // 每局重新开始阶段缓存，避免沿用上一局的回合号
            this.lastValidStageText = '';
            this.lastValidStageAt = 0;
            this.lastStageWarnAt = 0;
            this.lastForegroundRetryAt = 0;
            const rect = await this.syncWindowOrigin();
            await tftWindowLocator.ensureForeground();
            this.startWindowSync();
            await this.startNativeVisionIfNeeded();

            logger.info(`[TftOperator] ✅ 已定位 TFT 游戏画面: (${rect.left}, ${rect.top}) ${rect.width}x${rect.height}`);

            return {
                success: true,
                windowInfo: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
                usedFallback: false,
            };
        } catch (e: any) {
            logger.error(`[TftOperator] 初始化失败: ${e.message}`);
            this.gameWindowRegion = null;
            gameGeometry.reset();
            return {
                success: false,
                windowInfo: undefined,
                usedFallback: false,
            };
        }
    }

    /**
     * 为调试面板做准备：定位游戏窗口、切到前台、加载当前模式的识别资源
     * @description 挂机时这些由 GameLoadingState / GameRunningState 完成，调试时可能还没开过挂机
     * @throws 找不到窗口、窗口尺寸不对或模板没加载完时抛出错误，错误信息会直接显示给用户
     */
    public async prepareForDebug(): Promise<void> {
        const rect = await this.syncWindowOrigin();
        const native = settingsStore.get('recognitionEngine') === 'native';
        const compatible = native
            ? gameGeometry.matches16x9() && gameGeometry.hasNativeMinimumSize()
            : rect.width === GAME_WIDTH && rect.height === GAME_HEIGHT;
        if (!compatible) {
            throw new Error(native
                ? `游戏画面是 ${rect.width}x${rect.height}，原生识别要求 16:9 且宽度至少 960（建议 1280x720 或 1920x1080）`
                : `游戏画面是 ${rect.width}x${rect.height}，识别点位按 ${GAME_WIDTH}x${GAME_HEIGHT} 设置，请先把云顶之弈调成这个尺寸的窗口化（开启挂机时会自动调整）`);
        }
        if (!templateLoader.isReady()) {
            throw new Error("识别模板还在加载，请稍后再试");
        }

        const mode = this.activeMode;
        await templateLoader.switchSeason(getSeasonTemplateDirByMode(mode));
        await ocrService.switchChessWorker(mode);

        // 截的是屏幕像素，游戏窗口必须在最前面
        await tftWindowLocator.ensureForeground();
    }

    /**
     * 阶段监视器确认某个阶段后调用，记录为“可信阶段”
     * @description 只有被单调校验接受过的阶段才会写入缓存，避免一次误读污染后续缺位重建
     */
    public acceptStage(stageText: string): void {
        const normalized = normalizeStageText(stageText);
        if (!isValidStageFormat(normalized)) return;
        this.lastValidStageText = normalized;
        this.lastValidStageAt = Date.now();
    }

    /** 同一阶段再次识别成功时刷新时间戳，让“沿用缓存/缺位重建”保持有效 */
    private touchStageCache(stageText: string): void {
        const normalized = normalizeStageText(stageText);
        if (!isValidStageFormat(normalized)) return;
        if (this.lastValidStageText && normalized === normalizeStageText(this.lastValidStageText)) {
            this.lastValidStageAt = Date.now();
        }
    }

    /** 解析上一次可信阶段，供缺位重建使用 */
    private getLastValidStageParts(): { stage: number; round: number } | null {
        const normalized = normalizeStageText(this.lastValidStageText);
        const match = normalized.match(/^(\d+)-(\d+)$/);
        if (!match) return null;
        const stage = parseInt(match[1], 10);
        const round = parseInt(match[2], 10);
        if (stage < 1 || stage > 7 || round < 1 || round > 10) return null;
        return { stage, round };
    }

    /**
     * 阶段 OCR 缺位重建
     * @description 只在最近一次可信阶段足够新时尝试，避免用过期回合乱猜
     */
    private repairMissingStagePart(rawText: string): string {
        const normalized = normalizeStageText(rawText);
        if (isValidStageFormat(normalized)) return normalized;
        if (this.lastValidStageAt <= 0 || Date.now() - this.lastValidStageAt > 6000) return normalized;

        const repaired = reconstructMissingStagePart(normalized, this.getLastValidStageParts());
        if (!repaired || !isValidStageFormat(repaired)) return normalized;

        logger.info(
            `[TftOperator] 阶段缺位重建: "${rawText}" -> ${repaired} ` +
            `(上一阶段 ${this.lastValidStageText})`
        );
        return repaired;
    }

    /**
     * 阶段 OCR 失败时的兜底：短时间内沿用上一次成功识别的阶段
     * @returns 是否使用了缓存结果
     */
    private useCachedStageOnFailure(): GameStageResult | null {
        const ageMs = Date.now() - this.lastValidStageAt;
        if (!this.lastValidStageText || this.lastValidStageAt <= 0 || ageMs > 2500) return null;

        const type = parseStageStringToEnum(this.lastValidStageText);
        if (type === GameStageType.UNKNOWN) return null;
        logger.debug(`[TftOperator] 阶段 OCR 暂时失败，沿用缓存阶段: ${this.lastValidStageText}`);
        return { type, stageText: this.lastValidStageText };
    }

    /**
     * 获取当前游戏阶段
     * @description 通过 OCR 识别游戏阶段 (如 "2-1", "3-5")
     *              根据用户设置的游戏模式，直接读取对应区域，避免逐个试错
     * @returns 游戏阶段结果，包含阶段类型和原始文本
     */
    public async getGameStage(): Promise<GameStageResult> {
        try {
            // 原生引擎：直接用 HUD 观察里的回合，省掉一次阶段 OCR
            if (this.shouldUseNative()) {
                const frame = await nativeVision.observe();
                if (frame?.round) {
                    const roundText = this.repairMissingStagePart(frame.round);
                    const stageType = parseStageStringToEnum(roundText);
                    if (stageType !== GameStageType.UNKNOWN) {
                        this.tftMode = TFTMode.CLASSIC;
                        this.touchStageCache(roundText);
                        return { type: stageType, stageText: roundText };
                    }
                }
                logger.debug('[TftOperator] 原生阶段帧不可用，回退原版 OCR');
            }

            /**
             * 阶段文字很小，统一用原图识别：
             * 海克斯出现时背景会整体变暗，二值化(threshold)会丢失大量细节，
             * 直接把 "2-1" 这类阶段文字"吃掉"；原图 OCR 能保留色彩/对比信息。
             */
            const recognizeStageText = async (region: Region): Promise<string> => {
                const rawPng = await screenCapture.captureRegionAsPng(region, false);
                const recognized = await ocrService.recognize(rawPng, OcrWorkerType.GAME_STAGE);
                // OCR 经常把 "2-3" 读成 "23"，或者只读到其中一位数字：
                // 先归一化/拆解，再结合上一可信阶段做缺位重建。
                // 发条鸟阶段是 x-10 制，不做缺位推断，避免把它猜成常规赛制。
                if (this.activeMode === TFTMode.CLOCKWORK_TRAILS) {
                    return normalizeStageText(recognized);
                }
                return this.repairMissingStagePart(recognized);
            };

            type StageReadSource = 'classic-1x' | 'classic-2x';
            const readStageText = async (): Promise<{text: string; source: StageReadSource}> => {
                // 经典/排位的阶段文字位置跟顶部回合图标数量有关：
                // 1-x 只有 4 局，文字靠右；2-x 起变成 7 局，文字靠左。
                // 优先按上一可信阶段选小区域；读不到合法阶段时才回退到另一块。
                const last = this.getLastValidStageParts();
                const primaryIsStageOne = !last || last.stage === 1;
                const readWith = async (isStageOne: boolean): Promise<{text: string; source: StageReadSource}> => {
                    const source: StageReadSource = isStageOne ? 'classic-1x' : 'classic-2x';
                    try {
                        return {text: await recognizeStageText(this.getStageAbsoluteRegion(isStageOne)), source};
                    } catch (error) {
                        logger.debug(
                            `[TftOperator] 阶段 OCR 尝试失败: ` +
                            `${error instanceof Error ? error.message : error}`
                        );
                        return {text: '', source};
                    }
                };
                const primary = await readWith(primaryIsStageOne);
                if (isValidStageFormat(primary.text)) return primary;
                const fallback = await readWith(!primaryIsStageOne);
                return isValidStageFormat(fallback.text) || fallback.text ? fallback : primary;
            };

            // 从设置中获取当前游戏模式，根据模式选择识别策略
            const currentMode = this.activeMode;

            // ============================================================
            // 发条鸟试炼模式：直接读取固定区域
            // ============================================================
            if (currentMode === TFTMode.CLOCKWORK_TRAILS) {
                const clockworkRegion = this.getClockworkTrialsRegion();
                const clockText = await recognizeStageText(clockworkRegion);

                if (clockText && clockText.length > 0) {
                    this.tftMode = TFTMode.CLOCKWORK_TRAILS;
                    const stageType = parseStageStringToEnum(clockText);
                    if (stageType !== GameStageType.UNKNOWN) {
                        this.touchStageCache(clockText);
                        return { type: stageType, stageText: clockText, source: 'clockwork' };
                    }
                    // 解析失败时，返回 PVP 类型（发条鸟模式全程都是战斗）
                    return { type: GameStageType.PVP, stageText: clockText, source: 'clockwork' };
                }

                // 发条鸟区域 OCR 识别失败，可能是过渡帧等临时情况
                // 对局结束由客户端日志判断（见 GameRunningState），这里不做处理
                const cached = this.useCachedStageOnFailure();
                if (cached) return {...cached, source: 'clockwork'};
                const now = Date.now();
                const message = `[TftOperator] 发条鸟模式阶段识别失败: "${clockText ?? "null"}"。请检查：1. 云顶之弈是否为窗口化；2. 挂机期间是否手动改过窗口大小；3. 游戏窗口是否被其他窗口遮挡。`;
                if (now - this.lastStageWarnAt > 10_000) {
                    this.lastStageWarnAt = now;
                    logger.warn(message);
                } else {
                    logger.debug(message);
                }
                return { type: GameStageType.UNKNOWN, stageText: "", source: 'clockwork' };
            }

            // ============================================================
            // 经典/排位模式：标准识别流程
            // ============================================================
            // 1. 按上一阶段选择 1-x / 2-x+ 小区域，并做缺位重建
            let stageRead = await readStageText();

            // 2. 仍然失败时稍等一帧再试一次：升级弹窗/动画经常只遮挡很短时间
            if (!isValidStageFormat(stageRead.text)) {
                await sleep(180);
                stageRead = await readStageText();
            }

            // 3. 仍然失败时尝试把游戏切回前台再读。
            //    截屏抓的是屏幕像素，游戏被其他窗口盖住时必然读不到；限流避免反复抢焦点。
            if (!isValidStageFormat(stageRead.text)) {
                const now = Date.now();
                if (now - this.lastForegroundRetryAt > 10_000) {
                    this.lastForegroundRetryAt = now;
                    try {
                        logger.warn("[TftOperator] 阶段识别失败，尝试把云顶之弈切回前台后重读");
                        await tftWindowLocator.ensureForeground();
                        await sleep(250);
                        stageRead = await readStageText();
                    } catch (error) {
                        logger.debug(
                            `[TftOperator] 切回游戏窗口失败: ${error instanceof Error ? error.message : error}`
                        );
                    }
                }
            }
            const stageText = stageRead.text;

            // 4. 解析阶段字符串
            const stageType = parseStageStringToEnum(stageText);

            if (stageType !== GameStageType.UNKNOWN) {
                // logger.info(`[TftOperator] 识别阶段: [${stageText}] -> ${stageType}`);
                this.tftMode = TFTMode.CLASSIC;
                this.touchStageCache(stageText);
            } else {
                // 短暂 OCR 失败（动画、弹窗、鼠标悬停）沿用上一阶段，避免阶段监视器漏帧
                const cached = this.useCachedStageOnFailure();
                if (cached) {
                    return {...cached, source: this.lastValidStageText.startsWith('1-') ? 'classic-1x' : 'classic-2x'};
                }

                // 真正识别失败时也限流，避免每秒刷屏
                const now = Date.now();
                const message = `[TftOperator] 无法识别当前阶段: "${stageText ?? "null"}。请检查：1. 云顶之弈是否为窗口化；2. 挂机期间是否手动改过窗口大小；3. 游戏窗口是否被其他窗口遮挡。`;
                if (now - this.lastStageWarnAt > 10_000) {
                    this.lastStageWarnAt = now;
                    logger.warn(message);
                    this.captureDiagnostic('recognition-stage');
                } else {
                    logger.debug(message);
                }
            }

            return { type: stageType, stageText: stageText || "", source: stageRead.source };
        } catch (e: any) {
            logger.error(`[TftOperator] 阶段识别异常: ${e.message}`);
            return {
                type: GameStageType.UNKNOWN, stageText: "",
                source: this.activeMode === TFTMode.CLOCKWORK_TRAILS
                    ? 'clockwork'
                    : this.lastValidStageText.startsWith('1-') ? 'classic-1x' : 'classic-2x',
            };
        }
    }

    /**
     * 获取当前商店的所有棋子信息
     * @description 扫描商店 5 个槽位，通过 OCR + 模板匹配识别棋子
     * @returns 商店中的棋子数组 (空槽位为 null)
     */
    public async getShopInfo(): Promise<(TFTUnit | null)[]> {
        if (this.shouldUseNative()) {
            const frame = await nativeVision.observe();
            if (frame) {
                const identified = frame.shop.filter(Boolean).length;
                // 原生商店认得足够多，或确认商店已关闭时才直接采用；
                // 认得太少时回退原版 OCR，避免漏掉可买的棋子。
                if (identified >= 4 || (frame.shopStatus === 'open' && identified >= 3) || frame.shopStatus === 'closed') {
                    logger.debug(`[TftOperator] 原生商店识别: ${identified}/5`);
                    return frame.shop;
                }
                logger.debug(`[TftOperator] 原生商店识别不足 (${identified}/5)，回退原版 OCR`);
            } else {
                logger.debug('[TftOperator] 原生商店帧不可用，回退原版 OCR');
            }
        }

        logger.info("[TftOperator] 正在扫描商店中的 5 个槽位...");
        const shopUnits: (TFTUnit | null)[] = [];
        // 获取当前赛季对应的棋子数据集
        const chessData = this.getActiveChessData();

        for (let i = 1; i <= 5; i++) {
            const slotKey = `SLOT_${i}` as keyof typeof shopSlotNameRegions;
            const region = screenCapture.toAbsoluteRegion(this.hud.shopSlotNameRegions[slotKey]);

            // 截图并 OCR 识别
            const processedPng = await screenCapture.captureRegionAsPng(region);
            const text = await ocrService.recognize(processedPng, OcrWorkerType.CHESS);
            let cleanName = text.replace(/\s/g, "");

            // 尝试从 OCR 结果中找到匹配的英雄
            let tftUnit: TFTUnit | null = chessData[cleanName] || null;

            // OCR 失败时使用模板匹配兜底
            if (!tftUnit) {
                logger.warn(`[商店槽位 ${i}] OCR 识别失败，尝试模板匹配...`, true);
                // 复用 processedPng (已经是 3x 放大后的了)
                const mat = await screenCapture.pngBufferToMat(processedPng);

                // 关键步骤：转为灰度图！
                // 因为我们的模板是灰度/单通道的，而 captureRegionAsPng 返回的是 RGB/RGBA。
                if (mat.channels() > 1) {
                    cv.cvtColor(mat, mat, cv.COLOR_RGBA2GRAY);
                }

                cleanName = templateMatcher.matchChampion(mat) || "";
                mat.delete();
            }

            // 从数据集中找到对应英雄
            tftUnit = chessData[cleanName] || null;

            if (tftUnit) {
                logger.debug(`[商店槽位 ${i}] 识别成功 -> ${tftUnit.displayName} (${tftUnit.price}费)`);
                shopUnits.push(tftUnit);
            } else {
                this.handleRecognitionFailure("shop", i, cleanName);
                shopUnits.push(null);
            }
        }

        return shopUnits;
    }

    /**
     * 获取当前装备栏信息
     * @description 扫描装备栏所有槽位，通过模板匹配识别装备
     * @returns 识别到的装备数组
     */
    public async getEquipInfo(): Promise<IdentifiedEquip[]> {
        if (!this.gameWindowRegion) {
            logger.error("[TftOperator] 尚未初始化游戏窗口位置");
            return [];
        }

        if (!templateLoader.isReady()) {
            logger.warn("[TftOperator] 模板未加载完成，跳过识别");
            return [];
        }

        const resultEquips: IdentifiedEquip[] = [];
        logger.info("[TftOperator] 开始扫描装备栏...");

        for (const [slotName, regionDef] of Object.entries(this.hud.equipmentRegion)) {
            // 按实际客户区缩放；+1 保持原版“包含右/下边界像素”的尺寸
            const scaled = screenCapture.toAbsoluteRegion(regionDef);
            const targetRegion = new Region(
                scaled.left,
                scaled.top,
                scaled.width + 1,
                scaled.height + 1
            );

            let targetMat: cv.Mat | null = null;

            try {
                targetMat = await screenCapture.captureRegionAsMat(targetRegion);
                const matchResult = templateMatcher.matchEquip(targetMat);

                if (!matchResult) {
                    logger.error(`[TftOperator] ${slotName} 槽位识别失败`);
                    this.captureDiagnostic(`recognition-equip-${slotName}`);

                    // 有装备但认不出来，用占位补上。装备栏是紧凑排列的，直接跳过会让后面的装备序号前移，
                    // 拖装备时就会拖到前一格。占位不在装备数据里，策略层会当成不可穿戴的道具跳过
                    resultEquips.push({
                        name: UNKNOWN_EQUIP_NAME,
                        englishName: "",
                        equipId: "-1",
                        formula: "",
                        slot: slotName,
                        confidence: 0,
                        category: "unknown",
                    });
                    continue;
                }

                // 空槽位不写入结果列表：让上层拿到的是"紧凑装备数组"，避免把 10 个空格当成 10 件装备。
                if (matchResult.name === "空槽位") {
                    logger.debug(`[TftOperator] ${slotName} 为空槽位`);
                    continue;
                }

                // 保留屏幕槽位，装备移动或识别漏槽时列表索引可能发生变化。
                matchResult.slot = slotName;

                logger.debug(
                    `[TftOperator] ${slotName} 识别成功: ${matchResult.name} ` +
                    `(相似度: ${(matchResult.confidence * 100).toFixed(1)}%)`
                );

                resultEquips.push(matchResult);
            } catch (e: any) {
                logger.error(`[TftOperator] ${slotName} 扫描异常: ${e.message}`);
            } finally {
                if (targetMat && !targetMat.isDeleted()) {
                    targetMat.delete();
                }
            }
        }


        return resultEquips;
    }

    /**
     * 右键一个格子，等详情面板打开后识别棋子或锻造器
     * @description 不固定等待：面板变了、画面稳定下来、认出棋子就立刻返回，锻造器则是认出浮窗就返回。
     *              看完一个棋子要调用 closeDetailPanel：
     *              右键锻造器不会关掉已经打开的面板，面板上留着上一个棋子的话，会把锻造器认成上一个棋子
     * @param point 格子坐标
     * @param label 日志里的格子名称
     * @param chessData 当前赛季的棋子数据
     * @param forgeSlotIndex 备战席槽位索引 (1-9)，没有血条的备战席格子才传，会检测锻造器
     */
    private async inspectUnit(
        point: SimplePoint,
        label: string,
        chessData: Record<string, TFTUnit>,
        forgeSlotIndex?: number,
        canContinue: () => boolean = () => true,
        requireStablePanel = false,
    ): Promise<InspectResult> {
        const unknown = (): InspectResult => ({tftUnit: null, forgeType: ItemForgeType.NONE, cleanName: '', namePng: Buffer.alloc(0)});
        const checkForge = async () => forgeSlotIndex === undefined
            ? ItemForgeType.NONE
            : this.checkItemForgeTooltip(point, forgeSlotIndex);

        const before = await this.captureDetailPanel();
        if (!canContinue()) return unknown();
        await mouseController.clickInFrames(point, MouseButtonType.RIGHT);

        const deadline = Date.now() + (forgeSlotIndex === undefined ? DETAIL_PANEL_TIMEOUT_MS : NO_BAR_TIMEOUT_MS);
        let previous = before;

        for (let polls = 1; Date.now() < deadline; polls++) {
            if (!canContinue()) return unknown();
            const current = await this.captureDetailPanel();

            // 变了，而且和上一次检查相比已经稳定（不在过渡动画里）
            if (this.isPanelDifferent(before, current) && !this.isPanelDifferent(previous, current)) {
                const result = await this.recognizeDetailPanelUnit(chessData);
                if (result.tftUnit) return { ...result, forgeType: ItemForgeType.NONE };
            }

            // 面板一直没打开，看一下是不是锻造器
            if (polls >= FORGE_CHECK_AFTER_POLLS) {
                const forgeType = await checkForge();
                if (forgeType !== ItemForgeType.NONE) {
                    return { tftUnit: null, forgeType, cleanName: '', namePng: Buffer.alloc(0) };
                }
            }

            previous = current;
            await sleep(DETAIL_PANEL_POLL_MS);
        }

        if (!canContinue()) return unknown();
        const forgeType = await checkForge();
        if (forgeType !== ItemForgeType.NONE) return {...unknown(), forgeType};
        // 普通扫描容许较慢的新面板在最后一帧读出；复核出售/换人则要求稳定的新面板。
        // 画面始终没变时绝不拿上一格残留面板的名字当成这格的识别结果。
        if (requireStablePanel || !canContinue() || !this.isPanelDifferent(before, await this.captureDetailPanel())) return unknown();
        const result = await this.recognizeDetailPanelUnit(chessData);

        if (!result.tftUnit) {
            logger.warn(`[${label}] 没有认出棋子`, true);
        }
        return { ...result, forgeType };
    }

    /**
     * 右键小小英雄的默认站位，关掉详情面板
     * @description 看完一个棋子后调用，这样右键下一个格子时，面板上不会留着上一个棋子。
     *              点完只等一帧就继续，不等面板消失：点下一个格子还要花几帧，面板会在这期间关掉
     */
    private async closeDetailPanel(): Promise<void> {
        await mouseController.clickInFrames(littleLegendDefaultPoint, MouseButtonType.RIGHT);
        await sleep(FRAME_MS);
    }

    /** 截取详情面板上会变化的部分 (RGB 像素) */
    private async captureDetailPanel(): Promise<Uint8Array> {
        const mat = await screenCapture.captureGameRegionAsMat(detailPanelRegion);
        try {
            return Uint8Array.from(mat.data);
        } finally {
            mat.delete();
        }
    }

    /** 两张详情面板截图是否不同 */
    private isPanelDifferent(a: Uint8Array, b: Uint8Array): boolean {
        let changedPixels = 0;
        for (let i = 0; i < a.length; i += 3) {
            if (
                Math.abs(a[i] - b[i]) > PANEL_PIXEL_DIFF_THRESHOLD ||
                Math.abs(a[i + 1] - b[i + 1]) > PANEL_PIXEL_DIFF_THRESHOLD ||
                Math.abs(a[i + 2] - b[i + 2]) > PANEL_PIXEL_DIFF_THRESHOLD
            ) {
                if (++changedPixels >= PANEL_CHANGED_PIXELS) return true;
            }
        }
        return false;
    }

    /**
     * 识别详情面板当前显示的棋子
     * @description 先 OCR 名字，失败时用名字模板兜底
     */
    private async recognizeDetailPanelUnit(chessData: Record<string, TFTUnit>): Promise<Omit<InspectResult, 'forgeType'>> {
        const nameRegion = screenCapture.toAbsoluteRegion(detailChampionNameRegion);
        const namePng = await screenCapture.captureRegionAsPng(nameRegion);
        const text = await ocrService.recognize(namePng, OcrWorkerType.CHESS);
        let cleanName = text.replace(/\s/g, "");

        // OCR 失败时使用模板匹配兜底
        if (!chessData[cleanName]) {
            // 复用 namePng (3x 放大后的图片)，模板是灰度的，所以转灰度
            const mat = await screenCapture.pngBufferToMat(namePng);
            if (mat.channels() > 1) {
                cv.cvtColor(mat, mat, cv.COLOR_RGBA2GRAY);
            }
            cleanName = templateMatcher.matchChampion(mat) || "";
            mat.delete();
        }

        return { tftUnit: chessData[cleanName] ?? null, cleanName, namePng };
    }

    /**
     * 识别详情面板中棋子的星级
     * @description 识别不出来时按 1 星处理。不能返回 -1：策略层用 -1 表示锻造器之类的特殊单位，
     *              会把正常棋子排除在上场、替换之外
     */
    private async getDetailPanelStarLevel(): Promise<BoardUnit['starLevel']> {
        const starRegion = screenCapture.toAbsoluteRegion(detailChampionStarRegion);
        const starPng = await screenCapture.captureRegionAsPng(starRegion, false);
        const starMat = await screenCapture.pngBufferToMat(starPng);
        const starLevel = templateMatcher.matchStarLevel(starMat);
        starMat.delete();

        return starLevel;
    }

    /**
     * 识别详情面板中棋子携带的装备
     * @description 当右键点击棋子后，会在右侧详情面板显示该棋子的装备（最多 3 件）
     *              此方法扫描详情面板的 3 个装备槽位，通过模板匹配识别装备
     *              复用了 templateMatcher.matchEquip 方法，与装备栏识别逻辑一致
     * @returns 识别到的装备数组（TFTEquip 类型，不包含槽位信息，空槽位会被过滤）
     */
    private async getDetailPanelEquips(): Promise<TFTEquip[]> {
        return (await this.readDetailPanelEquipSlots()).equips;
    }

    private async readDetailPanelEquipSlots(): Promise<{equips: TFTEquip[]; allSlotsKnown: boolean}> {
        const equips: TFTEquip[] = [];
        let allSlotsKnown = true;

        // 遍历详情面板的 3 个装备槽位 (SLOT_1, SLOT_2, SLOT_3)
        for (const [slotName, regionDef] of Object.entries(detailEquipRegion)) {
            // 将相对坐标转换为屏幕绝对坐标
            const targetRegion = screenCapture.toAbsoluteRegion(regionDef);

            let targetMat: cv.Mat | null = null;

            try {
                // 截取装备槽位区域的图像
                targetMat = await screenCapture.captureRegionAsMat(targetRegion);
                
                // 使用模板匹配识别装备（复用装备栏的识别逻辑）
                // matchEquip 内部会将图像缩放到 24x24 以匹配模板尺寸
                const matchResult = templateMatcher.matchEquip(targetMat);
                if (!matchResult) allSlotsKnown = false;

                // 过滤掉空槽位，只保留实际装备
                if (matchResult && matchResult.name !== "空槽位") {
                    logger.debug(
                        `[详情面板装备 ${slotName}] 识别成功: ${matchResult.name} ` +
                        `(相似度: ${(matchResult.confidence * 100).toFixed(1)}%)`
                    );
                    // 只保留 TFTEquip 的基础信息，不需要 slot/confidence 等额外字段
                    equips.push({
                        name: matchResult.name,
                        englishName: matchResult.englishName,
                        equipId: matchResult.equipId,
                        formula: matchResult.formula,
                    });
                }
                // 注意：如果槽位为空或识别失败，不添加到数组中（棋子可能没有装备或只有 1-2 件）
            } catch (e: any) {
                allSlotsKnown = false;
                logger.warn(`[详情面板装备 ${slotName}] 扫描异常: ${e.message}`);
            } finally {
                // 释放 OpenCV Mat 内存，防止内存泄漏
                if (targetMat && !targetMat.isDeleted()) {
                    targetMat.delete();
                }
            }
        }

        return {equips, allSlotsKnown};
    }

    /**
     * 检查指定商店槽位是否为空
     * @param slotIndex 槽位索引 (0-4)
     * @returns true 表示槽位为空（购买成功），false 表示还有棋子（购买失败）
     * @description 只检查名称区域是否为空，跳过整套英雄模板匹配
     */
    public async isShopSlotEmpty(slotIndex: ShopSlotIndex): Promise<boolean> {
        // 槽位索引 0-4 对应 SLOT_1 到 SLOT_5
        const slotKey = `SLOT_${slotIndex + 1}` as keyof typeof shopSlotNameRegions;
        const region = screenCapture.toAbsoluteRegion(this.hud.shopSlotNameRegions[slotKey]);

        // 截图并转为灰度图
        const processedPng = await screenCapture.captureRegionAsPng(region);
        const mat = await screenCapture.pngBufferToMat(processedPng);
        try {
            if (mat.channels() > 1) cv.cvtColor(mat, mat, cv.COLOR_RGBA2GRAY);
            return templateMatcher.isEmptySlot(mat);
        } finally {
            mat.delete();
        }
    }

    /**
     * 购买指定槽位的棋子
     * @param slot 槽位编号 (1-5)
     */
    public async buyAtSlot(slot: number): Promise<void> {
        const slotKey = `SHOP_SLOT_${slot}` as keyof typeof shopSlot;
        const targetPoint = this.hud.shopSlot[slotKey];

        if (!targetPoint) {
            logger.error(`[TftOperator] 无效的槽位: ${slot}，只接受 1-5`);
            return;
        }

        logger.info(`[TftOperator] 正在购买棋子，槽位: ${slot}...`);

        // 单击购买
        await mouseController.clickAt(targetPoint, MouseButtonType.LEFT);
        
        // 等待游戏 UI 响应，避免连续购买时漏买
        await sleep(10);
    }

    /**
     * 刷新商店 (D牌)
     */
    public async refreshShop(): Promise<void> {
        this.ensureInitialized();
        logger.info("[TftOperator] 刷新商店");
        await mouseController.clickAt(this.hud.refreshShopPoint, MouseButtonType.LEFT);
        // 刷新商店会解除锁定（游戏行为）
        this.shopLocked = false;
        // 刷新后需要一点时间让新棋子出现
        await sleep(20);
    }

    /**
     * 锁定/解锁商店
     * @description 备战席满时用锁定保留目标棋子。图标状态无法可靠读取，
     *              这里按本程序自己的记录切换；用户手动改过锁状态时可能不准确。
     */
    public async setShopLock(locked: boolean, force: boolean = false): Promise<void> {
        if (!force && this.shopLocked === locked) return;
        this.ensureInitialized();
        await mouseController.clickAt(this.hud.shopLockPoint, MouseButtonType.LEFT);
        this.shopLocked = locked;
        logger.info(`[TftOperator] 商店已${locked ? '锁定' : '解锁'}${force ? '（调试强制点击）' : ''}`);
        await sleep(50);
    }

    /** 本程序记录的商店锁定状态 */
    public get isShopLocked(): boolean {
        return this.shopLocked;
    }

    /**
     * 只重置本地记录的锁定状态，不点击游戏按钮
     * @description 商店已经刷新/已经不再需要锁定时调用，避免误把刚刷新的商店重新锁上
     */
    public resetShopLockState(): void {
        this.shopLocked = false;
    }

    /**
     * 购买经验值 (F键)
     */
    public async buyExperience(): Promise<void> {
        this.ensureInitialized();
        logger.info("[TftOperator] 购买经验值");
        await mouseController.clickAt(this.hud.buyExpPoint, MouseButtonType.LEFT);
        await sleep(10);
    }

    /**
     * 获取当前备战席的棋子信息
     * @description 通过右键点击棋子，识别详情面板中的英雄名和星级
     * @returns 备战席棋子数组 (空槽位为 null)
     */
    public async getBenchInfo(
        canContinue: () => boolean = () => true,
        knownOccupied?: ReadonlySet<BenchLocation>,
    ): Promise<(BenchUnit | null)[]> {
        const benchUnits: (BenchUnit | null)[] = [];
        // 获取当前赛季对应的棋子数据集
        const chessData = this.getActiveChessData();

        const occupiedSlots = await this.findSlotsWithUnit(benchSlotPoints, benchHealthBarRegion);
        this.lastBenchOccupiedSlots = new Set([...occupiedSlots] as BenchLocation[]);

        for (const benchSlot of Object.keys(benchSlotPoints)) {
            if (!canContinue()) break;
            // 有血条的一定是棋子；没有血条的可能是空格子，也可能是锻造器（没有血条）。
            // 和默认棋盘的空格模板一样就是空的，不用点；不一样再用左键拿起来试
            const hasUnit = occupiedSlots.has(benchSlot);
            const clickPoint = benchSlotPoints[benchSlot as keyof typeof benchSlotPoints];

            if (!hasUnit) {
                if (knownOccupied && !knownOccupied.has(benchSlot as BenchLocation)) {
                    benchUnits.push(null);
                    continue;
                }
                const benchRegion = screenCapture.toAbsoluteRegion(benchSlotRegion[benchSlot as keyof typeof benchSlotRegion]);
                const heldForgeType = await this.isBenchSlotEmpty(benchSlot, benchRegion)
                    ? null
                    : await this.identifyByPickingUp(clickPoint, benchSlot, canContinue);
                if (!canContinue()) break;

                if (heldForgeType === null) {
                    logger.info(`[备战席槽位 ${benchSlot.slice(-1)}] 检测为空，跳过点击`);
                    benchUnits.push(null);
                    continue;
                }
                this.lastBenchOccupiedSlots.add(benchSlot as BenchLocation);
                if (heldForgeType !== ItemForgeType.NONE) {
                    benchUnits.push(this.createForgeBenchUnit(benchSlot, heldForgeType, chessData));
                    continue;
                }
            }

            // 右键点击槽位显示详细信息
            const { tftUnit, forgeType, cleanName } = await this.inspectUnit(
                clickPoint,
                `备战席槽位 ${benchSlot.slice(-1)}`,
                chessData,
                // 只有没血条的才可能是锻造器。从槽位名称中提取槽位索引 (SLOT_1 -> 1, SLOT_9 -> 9)
                hasUnit ? undefined : parseInt(benchSlot.slice(-1)),
                canContinue,
            );
            if (!canContinue()) break;

            if (tftUnit) {
                // 识别星级
                const [starLevel, equips] = await Promise.all([
                    this.getDetailPanelStarLevel(),
                    this.getDetailPanelEquips(),
                ]);
                if (!canContinue()) break;
                await this.closeDetailPanel();

                logger.debug(
                    `[备战席槽位 ${benchSlot.slice(-1)}] 识别成功 -> ` +
                    `${tftUnit.displayName} (${tftUnit.price}费-${starLevel}星)` +
                    (equips.length > 0 ? ` [装备: ${equips.map(e => e.name).join(', ')}]` : '')
                );

                benchUnits.push({
                    location: benchSlot as BenchLocation,
                    tftUnit,
                    starLevel,
                    equips,
                });
            } else {
                if (forgeType !== ItemForgeType.NONE) {
                    // 再点同一格关闭锻造器提示。
                    await mouseController.clickInFrames(clickPoint, MouseButtonType.RIGHT);
                    await sleep(TOOLTIP_CLOSE_SETTLE_MS);
                    benchUnits.push(this.createForgeBenchUnit(benchSlot, forgeType, chessData));
                } else {
                    // 没识别出身份不等于空位；保留占位，不能出售或拖到这格。
                    this.handleRecognitionFailure("bench", benchSlot.slice(-1), cleanName);
                    benchUnits.push(null);
                    if (canContinue()) await this.closeDetailPanel();
                }
            }
        }

        return benchUnits;
    }

    /**
     * 把锻造器 / 时空核心转换成备战席单位
     * @returns chess.ts 里没有对应定义时为 null
     */
    private createForgeBenchUnit(benchSlot: string, forgeType: ItemForgeType, chessData: Record<string, TFTUnit>): BenchUnit | null {
        // 根据特殊单位类型选择对应的 chessData 中的单位定义
        // 注意：未来战士核心也走这个分支（它和锻造器一样都是"右键弹浮窗"特殊单位）
        const forgeUnit = this.resolveSpecialUnitByForgeType(forgeType, chessData);

        if (!forgeUnit) {
            // 理论不会到这里：除非 chess.ts 里没有对应的特殊单位定义
            logger.warn(`[备战席槽位 ${benchSlot.slice(-1)}] 识别为 ${forgeType} 但 chessData 中无对应定义`);
            return null;
        }

        logger.info(`[备战席槽位 ${benchSlot.slice(-1)}] 识别为${forgeUnit.displayName}`);
        // 锻造器/时空核心 作为特殊单位处理
        return {
            location: benchSlot as BenchLocation,
            tftUnit: forgeUnit,
            starLevel: -1,  // 特殊单位无星级
            equips: [],
        };
    }

    /** 卖牌前必须复核身份、星级和空装备，不能只按缓存坐标出售。 */
    public async confirmUnequippedBenchUnit(location: BenchLocation, expectedName: string,
                                            canContinue: () => boolean, expectedStars = 1): Promise<boolean> {
        this.ensureInitialized();
        if (!canContinue() || !(await this.getBenchOccupiedSlots()).has(location) || !canContinue()) return false;
        try {
            const {tftUnit} = await this.inspectUnit(benchSlotPoints[location], `复核备战席 ${location}`,
                this.getActiveChessData(), undefined, canContinue, true);
            if (tftUnit?.displayName !== expectedName || !canContinue()) return false;
            const [stars, {equips, allSlotsKnown}] = await Promise.all([
                this.getDetailPanelStarLevel(), this.readDetailPanelEquipSlots(),
            ]);
            return canContinue() && stars === expectedStars && allSlotsKnown && equips.length === 0;
        } finally {
            if (canContinue()) await this.closeDetailPanel();
        }
    }

    /**
     * 获取当前棋盘上的棋子信息
     * @description 通过右键点击棋子，识别详情面板中的英雄名和星级
     *              棋盘为 4 行 7 列，共 28 个槽位
     * @returns 棋盘棋子数组 (空槽位为 null)
     */
    public async getFightBoardInfo(canContinue: () => boolean = () => true): Promise<(BoardUnit | null)[]> {
        logger.info("[TftOperator] 正在扫描棋盘上的 28 个槽位...");
        const boardUnits: (BoardUnit | null)[] = [];
        // 获取当前赛季对应的棋子数据集
        const chessData = this.getActiveChessData();

        const occupiedSlots = await this.findSlotsWithUnit(fightBoardSlotPoint, boardHealthBarRegion);
        this.lastBoardOccupiedSlots = new Set([...occupiedSlots] as BoardLocation[]);

        // 遍历所有棋盘槽位 (R1_C1 ~ R4_C7)
        for (const boardSlot of Object.keys(fightBoardSlotPoint)) {
            if (!canContinue()) break;
            // 头顶没有血条的是空格子
            if (!occupiedSlots.has(boardSlot)) {
                logger.debug(`[棋盘槽位 ${boardSlot}] 检测为空，跳过点击`);
                boardUnits.push(null);
                continue;
            }

            // 右键点击槽位显示详细信息
            const clickPoint = fightBoardUnitPoint[boardSlot as keyof typeof fightBoardUnitPoint];
            const { tftUnit, cleanName } = await this.inspectUnit(
                clickPoint, `棋盘槽位 ${boardSlot}`, chessData, undefined, canContinue,
            );
            if (!canContinue()) break;

            if (tftUnit) {
                // 识别星级
                const [starLevel, equips] = await Promise.all([
                    this.getDetailPanelStarLevel(),
                    this.getDetailPanelEquips(),
                ]);
                if (!canContinue()) break;
                await this.closeDetailPanel();

                logger.debug(
                    `[棋盘槽位 ${boardSlot}] 识别成功 -> ` +
                    `${tftUnit.displayName} (${tftUnit.price}费-${starLevel}星)` +
                    (equips.length > 0 ? ` [装备: ${equips.map(e => e.name).join(', ')}]` : '')
                );

                boardUnits.push({
                    location: boardSlot as BoardLocation,
                    tftUnit,
                    starLevel,
                    equips,
                });
            } else {
                // 识别失败
                this.handleRecognitionFailure("board", boardSlot, cleanName);
                boardUnits.push(null);

                if (canContinue()) await this.closeDetailPanel();
            }
        }

        logger.info(`[TftOperator] 棋盘扫描完成，识别到 ${boardUnits.filter(u => u !== null).length} 个棋子`);
        return boardUnits;
    }

    /**
     * 读取单个棋盘槽位的棋子详情（右键详情面板）
     * @description 用于穿戴装备后确认目标棋子身上实际有哪些装备；比重扫 28 格快
     * @returns 槽位为空或识别失败时返回 null
     */
    public async getBoardUnitAt(location: BoardLocation): Promise<BoardUnit | null> {
        this.ensureInitialized();
        const clickPoint = fightBoardUnitPoint[location];
        if (!clickPoint) return null;

        const chessData = this.getActiveChessData();
        const {tftUnit} = await this.inspectUnit(clickPoint, `棋盘槽位 ${location}`, chessData);
        if (!tftUnit) {
            await this.closeDetailPanel();
            return null;
        }

        const [starLevel, equips] = await Promise.all([
            this.getDetailPanelStarLevel(),
            this.getDetailPanelEquips(),
        ]);
        await this.closeDetailPanel();
        return {location, tftUnit, starLevel, equips};
    }

    /**
     * 找出有棋子的格子
     * @description 看格子上方有没有己方棋子的血条，一次截图判断所有格子。
     *              不比对格子的画面，所以不受高大的棋子遮挡和棋盘皮肤影响。锻造器没有血条
     * @param points 格子的点位
     * @param region 能包住这些格子血条的区域
     * @returns 有棋子的格子 key，例如 R1_C1、SLOT_1
     */
    private async findSlotsWithUnit(points: Record<string, SimplePoint>, region: SimpleRegion): Promise<Set<string>> {
        const mat = await screenCapture.captureGameRegionAsMat(region);
        const occupied = new Set<string>();

        try {
            const { data, cols, rows } = mat;
            const channels = mat.channels();
            const { leftTop } = region;
            const { width, offsetYMin, offsetYMax, centerX, lean } = unitHealthBar;

            const isBarPixel = (x: number, y: number): boolean => {
                const i = ((y - leftTop.y) * cols + (x - leftTop.x)) * channels;
                return data[i] < 60 && data[i + 1] > 150 && data[i + 2] < 60;
            };

            for (const [slot, point] of Object.entries(points)) {
                const left = Math.round(point.x + (point.x - centerX) * lean) - width / 2;
                const top = Math.max(point.y + offsetYMin, leftTop.y);
                const bottom = Math.min(point.y + offsetYMax, leftTop.y + rows - 1);

                let matchedRows = 0;
                for (let y = top; y <= bottom; y++) {
                    let barPixels = 0;
                    for (let x = left; x < left + width; x++) {
                        if (isBarPixel(x, y)) barPixels++;
                    }

                    // 血条高 3 像素，连续两行都够才算，排除零星的绿色特效
                    matchedRows = barPixels >= HEALTH_BAR_MIN_PIXELS ? matchedRows + 1 : 0;
                    if (matchedRows === 2) {
                        occupied.add(slot);
                        break;
                    }
                }
            }
        } finally {
            mat.delete();
        }

        logger.debug(`[TftOperator] 有棋子的格子: ${[...occupied].join(', ') || '无'}`);
        return occupied;
    }

    /** 最近一次扫描得到的棋盘占位（不重新截图） */
    public getLastBoardOccupiedSlots(): Set<BoardLocation> {
        return new Set(this.lastBoardOccupiedSlots);
    }

    /** 最近一次扫描得到的备战席占位（不重新截图） */
    public getLastBenchOccupiedSlots(): Set<BenchLocation> {
        return new Set(this.lastBenchOccupiedSlots);
    }

    /** 重新扫描棋盘占位（用于移动后校验） */
    public async getBoardOccupiedSlots(): Promise<Set<BoardLocation>> {
        const occupied = await this.findSlotsWithUnit(fightBoardSlotPoint, boardHealthBarRegion);
        this.lastBoardOccupiedSlots = new Set([...occupied] as BoardLocation[]);
        return new Set(this.lastBoardOccupiedSlots);
    }

    /** 重新扫描备战席占位（用于移动后校验） */
    public async getBenchOccupiedSlots(): Promise<Set<BenchLocation>> {
        const occupied = await this.findSlotsWithUnit(benchSlotPoints, benchHealthBarRegion);
        this.lastBenchOccupiedSlots = new Set([...occupied] as BenchLocation[]);
        return new Set(this.lastBenchOccupiedSlots);
    }

    /** 同时读取棋盘和备战席占位 */
    private async readOccupancy(): Promise<{ board: Set<BoardLocation>; bench: Set<BenchLocation> }> {
        const board = await this.getBoardOccupiedSlots();
        const bench = await this.getBenchOccupiedSlots();
        return { board, bench };
    }

    /**
     * 保存备战席槽位截图到本地 (benchSlotRegion)
     * 用于采集空槽/有子样本，帮助后续做占用检测或模板生成
     */
    public async saveBenchSlotSnapshots(): Promise<void> {
        this.ensureInitialized();
        const saveDir = this.benchSlotSnapshotPath;
        fs.ensureDirSync(saveDir);

        for (const [slotKey, regionDef] of Object.entries(benchSlotRegion)) {
            try {
                const region = screenCapture.toAbsoluteRegion(regionDef);
                // 不放大，拿 1x 原图，便于做差异/模板
                const pngBuffer = await screenCapture.captureRegionAsPng(region, false);
                const filename = `${slotKey}.png`;
                fs.writeFileSync(path.join(saveDir, filename), pngBuffer);
                logger.info(`[TftOperator] 保存备战席槽位截图: ${slotKey} -> ${filename}`);
            } catch (e: any) {
                logger.error(`[TftOperator] 保存备战席槽位截图失败: ${slotKey}, ${e.message}`);
            }
        }
    }

    /**
     * 保存棋盘槽位截图到本地 (fightBoardSlotRegion)
     * 文件名直接使用对象 key (如 R1_C1.png)
     */
    public async saveFightBoardSlotSnapshots(): Promise<void> {
        this.ensureInitialized();
        const saveDir = this.fightBoardSlotSnapshotPath;
        fs.ensureDirSync(saveDir);

        for (const [slotKey, regionDef] of Object.entries(fightBoardSlotRegion)) {
            try {
                const region = screenCapture.toAbsoluteRegion(regionDef);
                // 不放大，使用 1x 原始截图，便于差异/占用检测
                const pngBuffer = await screenCapture.captureRegionAsPng(region, false);
                const filename = `${slotKey}.png`;
                fs.writeFileSync(path.join(saveDir, filename), pngBuffer);
                logger.info(`[TftOperator] 保存棋盘槽位截图: ${slotKey} -> ${filename}`);
            } catch (e: any) {
                logger.error(`[TftOperator] 保存棋盘槽位截图失败: ${slotKey}, ${e.message}`);
            }
        }
    }

    /**
     * 保存发条鸟模式"现在退出"按钮区域截图
     * @description 用于调试发条鸟模式下的退出按钮识别
     *              截图保存到 public/resources/assets/images/button 目录
     *              使用原图（不做 OCR 预处理），保留完整色彩信息
     */
    public async saveQuitButtonSnapshot(): Promise<void> {
        this.ensureInitialized();

        // 保存目录：public/resources/assets/images/button
        const saveDir = path.join(process.env.VITE_PUBLIC || ".", "resources/assets/images/button");
        fs.ensureDirSync(saveDir);

        try {
            // 将相对坐标转换为屏幕绝对坐标
            const region = screenCapture.toAbsoluteRegion(clockworkTrailsQuitNowButtonRegion);

            // 截图时 forOCR=false，保留原始色彩（不做灰度/二值化处理）
            const pngBuffer = await screenCapture.captureRegionAsPng(region, false);

            // 文件名带时间戳，方便多次截图对比
            const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
            const filename = `clockwork_quit_button_${timestamp}.png`;
            const savePath = path.join(saveDir, filename);

            fs.writeFileSync(savePath, pngBuffer);
            logger.info(`[TftOperator] 发条鸟退出按钮截图已保存: ${filename}`);
        } catch (e: any) {
            logger.error(`[TftOperator] 保存发条鸟退出按钮截图失败: ${e.message}`);
        }
    }

    /**
     * 保存所有阶段识别区域的截图
     * @description 用于调试阶段 OCR 识别问题，会保存三种区域的截图：
     *              1. 发条鸟模式区域 (clockwork_stage_xxx.png)
     *              2. 标准阶段区域 (normal_stage_xxx.png) - 用于 2-1, 3-5 等
     *              3. 第一阶段区域 (stage1_stage_xxx.png) - 第一阶段 UI 位置不同
     *              截图保存到 public/resources/debug/stage_snapshots 目录
     * @returns 保存结果信息，包含成功/失败的文件名
     */
    public async saveStageSnapshots(): Promise<{
        success: string[];
        failed: string[];
        saveDir: string;
    }> {
        this.ensureInitialized();

        // 保存目录
        const saveDir = path.join(process.env.VITE_PUBLIC || ".", "resources/debug/stage_snapshots");
        fs.ensureDirSync(saveDir);

        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const success: string[] = [];
        const failed: string[] = [];

        // 定义三种区域的截图任务
        const tasks = [
            {
                name: "clockwork_stage",      // 发条鸟模式区域
                getRegion: () => this.getClockworkTrialsRegion(),
                description: "发条鸟阶段（识别实际使用）",
            },
            {
                name: "normal_stage",         // 2-x 起，7 局，文字靠左
                getRegion: () => this.getStageAbsoluteRegion(false),
                description: "2-x 起阶段（7局，文字靠左，识别实际使用）",
            },
            {
                name: "stage1_stage",         // 1-x，4 局，文字靠右
                getRegion: () => this.getStageAbsoluteRegion(true),
                description: "1-x 阶段（4局，文字靠右，识别实际使用）",
            },
        ];

        for (const task of tasks) {
            try {
                const region = task.getRegion();
                // 使用 forOCR=false，保留原始色彩（不做灰度/二值化处理）
                const pngBuffer = await screenCapture.captureRegionAsPng(region, false);
                const filename = `${task.name}_${timestamp}.png`;
                const savePath = path.join(saveDir, filename);

                fs.writeFileSync(savePath, pngBuffer);
                logger.info(`[TftOperator] ${task.description}阶段截图已保存: ${filename}`);
                success.push(filename);
            } catch (e: any) {
                const filename = `${task.name}_${timestamp}.png`;
                logger.error(`[TftOperator] 保存${task.description}阶段截图失败: ${e.message}`);
                failed.push(filename);
            }
        }

        logger.info(`[TftOperator] 阶段截图保存完成: 成功 ${success.length} 个, 失败 ${failed.length} 个`);
        return { success, failed, saveDir };
    }

    // ============================================================================
    // 私有方法 (Private Methods)
    // ============================================================================

    /**
     * 比较截图与模板的 RGBA 均值差异，判断槽位是否为空
     * @description 通用的空槽检测方法，供备战席和棋盘槽位复用
     * @param region 槽位的绝对坐标区域
     * @param tmpl 空槽模板 (RGBA 格式的 cv.Mat)
     * @returns 平均像素差值 (RGB 三通道均值)
     */
    private async calculateSlotDifference(region: Region, tmpl: cv.Mat): Promise<number> {
        // 截取当前槽位 1x 原图 (RGBA)
        const pngBuffer = await screenCapture.captureRegionAsPng(region, false);
        let mat = await screenCapture.pngBufferToMat(pngBuffer);

        // 确保通道数一致：都转为 RGBA
        if (mat.channels() === 3) {
            cv.cvtColor(mat, mat, cv.COLOR_RGB2RGBA);
        }

        // 尺寸对齐：如果当前图尺寸与模板不同，按模板尺寸缩放
        if (mat.cols !== tmpl.cols || mat.rows !== tmpl.rows) {
            const resized = new cv.Mat();
            cv.resize(mat, resized, new cv.Size(tmpl.cols, tmpl.rows), 0, 0, cv.INTER_AREA);
            mat.delete();
            mat = resized;
        }

        // 计算绝对差值并求均值 (RGBA 四通道取平均)
        const diff = new cv.Mat();
        cv.absdiff(mat, tmpl, diff);
        const meanScalar = cv.mean(diff); // [R_mean, G_mean, B_mean, A_mean]
        // 取 RGB 三通道的平均值（忽略 Alpha）
        const meanDiff = (meanScalar[0] + meanScalar[1] + meanScalar[2]) / 3;

        // 释放资源
        diff.delete();
        mat.delete();

        return meanDiff;
    }

    /**
     * 判断备战席槽位是否为空
     * @description 通过 templateLoader 获取空槽模板，比较当前截图的 RGBA 均值差异
     * @param slotKey 槽位 key，例如 SLOT_1
     * @param region nut-js Region (绝对坐标)
     */
    private async isBenchSlotEmpty(slotKey: string, region: Region): Promise<boolean> {
        if (!templateLoader.isReady()) {
            logger.warn("[TftOperator] 模板未加载完成，空槽检测暂时跳过");
            return false; // 无法判断时，默认继续点击以保证功能
        }

        // 从 templateLoader 获取槽位模板 (RGBA)
        const tmpl = templateLoader.getBenchSlotTemplate(slotKey);
        if (!tmpl) {
            logger.warn(`[TftOperator] 未找到槽位模板: ${slotKey}，跳过空槽检测`);
            return false;
        }

        // 计算与模板的差异
        const meanDiff = await this.calculateSlotDifference(region, tmpl);

        // 平均差值大于阈值 -> 判定"有棋子占用"
        const isEmpty = meanDiff < this.benchEmptyDiffThreshold;

        if (!isEmpty) {
            logger.debug(`[TftOperator] 槽位 ${slotKey} 判定为占用, meanDiff=${meanDiff.toFixed(2)}`);
        }

        return isEmpty;
    }

    /**
     * 用左键拿起备战席格子上的东西，看有没有、是哪种锻造器，然后放回去。给没有血条的格子用（空格子或锻造器）
     * @description 左键拿起格子上的东西时，商店会变成出售 / 开启武器库的提示，"购买经验值"的箭头会消失；
     *              点到空格子则没有反应。不看格子的画面，所以和棋盘皮肤、画质无关
     * @param point 格子坐标
     * @param slotKey 槽位 key，用于日志
     * @returns 空格子为 null；有东西但不知道是什么为 NONE，需要再右键看
     */
    private async identifyByPickingUp(point: SimplePoint, slotKey: string, canContinue: () => boolean): Promise<ItemForgeType | null> {
        // 商店本来就没显示，没法判断，交给右键去看
        if (!canContinue() || !await this.isBuyExpIconVisible() || !canContinue()) return ItemForgeType.NONE;

        const startedAt = Date.now();
        const identifyHeld = async (timeoutMs: number): Promise<ItemForgeType | null> => {
            if (!await this.waitForBuyExpIcon(false, timeoutMs)) return null;
            logger.debug(`[TftOperator] 槽位 ${slotKey} 左键拿起了东西，用时 ${Date.now() - startedAt}ms`);
            return this.recognizeHeldForge();
        };

        const forgeType =
            await mouseController.holdAt(point, MouseButtonType.LEFT, () => identifyHeld(PICK_UP_HOLD_MS))
            // 也可能松开后才拿起来
            ?? await identifyHeld(PICK_UP_AFTER_RELEASE_MS);

        if (forgeType === null) {
            logger.debug(`[TftOperator] 槽位 ${slotKey} 左键没有拿起东西，是空格子`);
            return null;
        }

        // 松开后会放回原位；如果还拿着，原地再点一下放下
        for (let attempt = 1; attempt <= 3 && canContinue(); attempt++) {
            if (await this.waitForBuyExpIcon(true, PUT_DOWN_TIMEOUT_MS)) return forgeType;
            if (canContinue()) await mouseController.clickInFrames(point, MouseButtonType.LEFT);
        }
        logger.warn(`[TftOperator] 槽位 ${slotKey} 拿起的东西没有放下`);
        return forgeType;
    }

    /**
     * 拿着锻造器时，从商店的提示文字识别是哪种锻造器
     * @returns 不是锻造器或认不出来为 NONE
     */
    private async recognizeHeldForge(): Promise<ItemForgeType> {
        const hintRegion = screenCapture.toAbsoluteRegion(this.hud.heldHintRegion);

        // 提示文字可能比箭头消失晚一点出来，认不出来再试一次
        for (let attempt = 1; attempt <= 2; attempt++) {
            const pngBuffer = await screenCapture.captureRegionAsPng(hintRegion, true, FORGE_TOOLTIP_OCR_OPTIONS);
            const text = (await ocrService.recognize(pngBuffer, OcrWorkerType.CHESS)).replace(/\s/g, "");
            logger.debug(`[TftOperator] 拿起时的提示 OCR 结果: "${text}"`);

            const forgeType = this.parseForgeType(text);
            if (forgeType !== ItemForgeType.NONE) return forgeType;
        }
        return ItemForgeType.NONE;
    }

    /** "购买经验值"的箭头是否显示着（被出售提示盖住时是纯色底） */
    private async isBuyExpIconVisible(): Promise<boolean> {
        const mat = await screenCapture.captureGameRegionAsMat(this.hud.buyExpIconRegion);
        try {
            return !templateMatcher.isEmptySlot(mat);
        } finally {
            mat.delete();
        }
    }

    /**
     * 等"购买经验值"的箭头出现或消失
     * @returns 超时前有没有等到
     */
    private async waitForBuyExpIcon(visible: boolean, timeoutMs: number): Promise<boolean> {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            if (await this.isBuyExpIconVisible() === visible) return true;
            if (Date.now() >= deadline) return false;
            await sleep(DETAIL_PANEL_POLL_MS);
        }
    }

    /**
     * 检测当前是否显示锻造器的浮窗，并识别锻造器类型
     * @description 锻造器右键后不显示右侧详情面板，而是在格子右侧弹出浮窗，
     *              浮窗相对格子的位置固定（老客户端是跟随鼠标，且靠右的格子会向左弹出）
     *              支持识别：基础装备锻造器、成装锻造器、神器装备锻造器、辅助装锻造器
     * @param slotPoint 备战席格子中心 (游戏内相对坐标)
     * @param slotIndex 备战席槽位索引 (1-9)，用于日志
     * @returns 锻造器类型 (NONE 表示不是锻造器)
     */
    private async checkItemForgeTooltip(slotPoint: SimplePoint, slotIndex: number): Promise<ItemForgeType> {
        this.ensureInitialized();

        const absoluteRegion = screenCapture.toAbsoluteRegion({
            leftTop: {
                x: slotPoint.x + itemForgeTooltipRegion.leftTop.x,
                y: slotPoint.y + itemForgeTooltipRegion.leftTop.y,
            },
            rightBottom: {
                x: slotPoint.x + itemForgeTooltipRegion.rightBottom.x,
                y: slotPoint.y + itemForgeTooltipRegion.rightBottom.y,
            },
        });

        const pngBuffer = await screenCapture.captureRegionAsPng(absoluteRegion, true, FORGE_TOOLTIP_OCR_OPTIONS);
        const text = await ocrService.recognize(pngBuffer, OcrWorkerType.CHESS);
        const cleanText = text.replace(/\s/g, "");

        logger.debug(`[TftOperator] 锻造器浮窗 OCR 结果: "${cleanText}"`);

        const forgeType = this.parseForgeType(cleanText);
        if (forgeType === ItemForgeType.NONE) {
            logger.debug(`[TftOperator] 槽位${slotIndex} 没有锻造器浮窗`);
        }
        return forgeType;
    }

    /**
     * 从文字判断锻造器类型（右键浮窗的名称，或拿起时商店的提示）
     * @returns 不是锻造器为 NONE
     */
    private parseForgeType(cleanText: string): ItemForgeType {
        // 判断特殊单位类型
        // 注意：判断顺序很重要，更具体的关键词要放在前面
        // 使用模糊匹配，因为 OCR 可能有误差

        // 0. 【S17】时空核心（未来战士核心）判断
        //    "时空"是独特关键词，且在所有特殊单位中最特殊（不是锻造器）
        //    放最前面是为了在 OCR 部分误识别时（如把"时空"识别成"成空"）也能优先命中
        const isTimebreakerCore = cleanText.includes("时空核心") ||
                                  cleanText.includes("时空");

        if (isTimebreakerCore) {
            logger.debug(`[TftOperator] 识别为时空核心（未来战士核心）`);
            return ItemForgeType.TIMEBREAKER_CORE;
        }

        // 1. 成装锻造器判断（"成装"是独特关键词）
        const isCompletedForge = cleanText.includes("成装锻造器") ||
                                 cleanText.includes("成装锻造") ||
                                 cleanText.includes("成装");
        
        if (isCompletedForge) {
            logger.debug(`[TftOperator] 识别为成装锻造器`);
            return ItemForgeType.COMPLETED;
        }

        // 2. 神器装备锻造器判断（"神器"是独特关键词）
        const isArtifactForge = cleanText.includes("神器装备锻造器") ||
                                cleanText.includes("神器装备") ||
                                cleanText.includes("神器");
        
        if (isArtifactForge) {
            logger.debug(`[TftOperator] 识别为神器装备锻造器`);
            return ItemForgeType.ARTIFACT;
        }

        // 3. 辅助装锻造器判断（"辅助装"是独特关键词）
        const isSupportForge = cleanText.includes("辅助装锻造器") ||
                               cleanText.includes("辅助装锻造") ||
                               cleanText.includes("辅助装");
        
        if (isSupportForge) {
            logger.debug(`[TftOperator] 识别为辅助装锻造器`);
            return ItemForgeType.SUPPORT;
        }
        
        // 4. 基础装备锻造器判断（放最后，因为"锻造器"是通用关键词）
        const isBasicForge = cleanText.includes("基础装备锻造器") ||
                            cleanText.includes("基础装备") ||
                            cleanText.includes("基础") ||
                            cleanText.includes("锻造器");
        
        if (isBasicForge) {
            logger.debug(`[TftOperator] 识别为基础装备锻造器`);
            return ItemForgeType.BASIC;
        }

        return ItemForgeType.NONE;
    }

    /**
     * 根据 ItemForgeType 把识别结果映射为 chessData 中的 TFTUnit 实例
     * @param forgeType 浮窗 OCR 识别出的类型（必须是非 NONE）
     * @param chessData 当前赛季的棋子数据集（一般是 getActiveChessData() 的返回）
     * @returns 匹配到的 TFTUnit；若 chessData 中找不到对应键则返回 null
     *
     * @description
     * 设计意图：
     *   - 把"枚举类型 → chessData 字段名"的映射集中到一处
     *   - 上层调用代码不需要再写 if/switch，只关心"拿到一个 TFTUnit"
     *   - 未来要新增"右键弹浮窗"的特殊单位（比如某个赛季又出新核心），
     *     只需在这张映射表里加一行，OCR 关键词加一段，上层完全不用动
     *
     * 注意 chessData[字段名] 的写法：
     *   chessData 的类型是 Record<string, TFTUnit>，所以下标访问总能编译通过；
     *   但运行时若 chess.ts 里漏定义了对应中文键，会拿到 undefined。
     *   所以这里返回 TFTUnit | null，让调用方做兜底处理。
     */
    private resolveSpecialUnitByForgeType(
        forgeType: ItemForgeType,
        chessData: Record<string, TFTUnit>
    ): TFTUnit | null {
        // 映射表：枚举值 → chess.ts 里 TFT_SPECIAL_CHESS 对应的中文键名
        // 用 Record<ItemForgeType, ...> 让 TS 帮我们检查"枚举是否穷尽覆盖"
        // 这样以后 enum 加新成员，这张表会立即报错提醒
        const FORGE_TYPE_TO_CHESS_KEY: Record<ItemForgeType, string | null> = {
            [ItemForgeType.NONE]: null,                        // 占位：上层不应传 NONE 进来
            [ItemForgeType.BASIC]: "基础装备锻造器",
            [ItemForgeType.COMPLETED]: "成装锻造器",
            [ItemForgeType.ARTIFACT]: "神器装备锻造器",
            [ItemForgeType.SUPPORT]: "辅助装锻造器",
            [ItemForgeType.TIMEBREAKER_CORE]: "未来战士核心",  // 备战席显示"时空核心"
        };

        const chessKey = FORGE_TYPE_TO_CHESS_KEY[forgeType];
        if (!chessKey) return null;

        return chessData[chessKey] ?? null;
    }

    /**
     * 识别锻造器选择界面中的装备类型
     * @description 当玩家点击锻造器后，会弹出装备选择界面。
     *              此方法用于识别选择界面中各个槽位的装备。
     * 
     * 界面布局说明：
     * - 成装锻造器：5 选 1（5 个装备槽位）
     * - 其他锻造器（基础/神器/辅助）：4 选 1（4 个装备槽位）
     * 
     * @param slotNum 装备槽位数量，默认为 4（只有成装锻造器是 5）
     * @returns 识别到的装备数组（TFTEquip 类型）
     * 
     * @example
     * // 基础装备锻造器（4选1）
     * const equips = await operator.identifyForgeEquipments(4);
     * 
     * // 成装锻造器（5选1）
     * const equips = await operator.identifyForgeEquipments(5);
     * 
     * TODO: 实现装备识别逻辑
     * 1. 根据 slotNum 计算各个装备槽位的 region
     *    - 4 槽位和 5 槽位的布局不同，需要分别定义坐标
     * 2. 截取每个槽位的图像
     * 3. 使用 templateMatcher.matchEquip() 进行模板匹配
     * 4. 返回识别结果数组
     */
    public async identifyForgeEquipments(slotNum: number = 4): Promise<TFTEquip[]> {
        this.ensureInitialized();

        logger.info(`[TftOperator] 识别锻造器装备选择界面 (${slotNum} 槽位)...`);

        // TODO: 定义锻造器选择界面的装备槽位 region
        // 需要在 TFTProtocol.ts 中添加对应的坐标定义：
        // - forgeEquipSlotRegion4: 4 槽位布局的各个装备位置
        // - forgeEquipSlotRegion5: 5 槽位布局的各个装备位置

        // TODO: 根据 slotNum 选择对应的 region 配置
        // const slotRegions = slotNum === 5 
        //     ? forgeEquipSlotRegion5 
        //     : forgeEquipSlotRegion4;

        // TODO: 遍历各个槽位，截图并识别装备
        // const equips: TFTEquip[] = [];
        // for (const [slotKey, regionDef] of Object.entries(slotRegions)) {
        //     const targetRegion = screenCapture.toAbsoluteRegion(regionDef);
        //     const targetMat = await screenCapture.captureRegionAsMat(targetRegion);
        //     const matchResult = templateMatcher.matchEquip(targetMat);
        //     
        //     if (matchResult && matchResult.name !== "空槽位") {
        //         equips.push({
        //             name: matchResult.name,
        //             englishName: matchResult.englishName,
        //             equipId: matchResult.equipId,
        //             formula: matchResult.formula,
        //         });
        //     }
        //     targetMat.delete();
        // }
        // return equips;

        logger.warn(`[TftOperator] identifyForgeEquipments() 尚未实现`);
        return [];
    }

    /**
     * 获取游戏阶段显示区域
     * @param isStageOne 是否为第一阶段 (UI 位置不同)
     */

    private getStageAbsoluteRegion(isStageOne: boolean = false): Region {
        this.ensureInitialized();

        const display = isStageOne ? gameStageDisplayStageOne : gameStageDisplayNormal;
        return screenCapture.toAbsoluteRegion(display);
    }

    /**
     * 获取发条鸟试炼模式的阶段显示区域
     */
    private getClockworkTrialsRegion(): Region {
        return screenCapture.toAbsoluteRegion(gameStageDisplayTheClockworkTrails);
    }

    /**
     * 点击发条鸟模式的退出游戏按钮（固定坐标）
     * @description 由 GameStageMonitor 的 clockworkDead 事件触发，
     *              当 InGame API 检测到玩家 isDead=true 时，
     *              直接点击固定区域退出按钮，无需模板匹配。
     */
    public async clickClockworkQuitButton(): Promise<void> {
        this.ensureInitialized();

        try {
            logger.info("[TftOperator] 发条鸟模式：玩家已死亡，点击退出按钮坐标");
            await mouseController.clickAt(clockworkTrailsQuitNowButtonPoint, MouseButtonType.LEFT);

        } catch (e: any) {
            logger.error(`[TftOperator] 点击发条鸟退出按钮异常: ${e.message}`);
        }
    }

    /**
     * 阵亡后的结算界面（"你获得了 第 x 名"）是否正在显示
     * @description 检测"现在退出"按钮的文字；窗口未初始化或截图失败时视为没有显示
     */
    public async isExitGameButtonVisible(): Promise<boolean> {
        if (!this.gameWindowRegion || !templateLoader.isReady()) return false;

        const mat = await screenCapture.captureGameRegionAsMat(exitGameButtonRegion);
        try {
            // 这个检查每 5 秒轮询一次，成功/失败日志都太吵；由调用方只在状态变化时记录
            return templateMatcher.matchButton(mat, "exit_game_button", undefined, {logFailure: false, logSuccess: false}).matched;
        } finally {
            mat.delete();
        }
    }

    /**
     * 点击阵亡后结算界面的"现在退出"
     */
    public async clickExitGameButton(): Promise<void> {
        this.ensureInitialized();
        await mouseController.clickAt(exitGameButtonPoint, MouseButtonType.LEFT);
    }

    /**
     * 对局结束后结算界面的"再玩一次"是否正在显示
     * @description 还没定位过游戏窗口时（比如停在结算界面时才开启挂机）先定位；找不到窗口、截图失败时视为没有显示
     */
    public async isPlayAgainButtonVisible(): Promise<boolean> {
        if (!templateLoader.isReady()) return false;

        try {
            if (!this.gameWindowRegion) await this.syncWindowOrigin();

            const mat = await screenCapture.captureGameRegionAsMat(playAgainButtonRegion);
            try {
                return templateMatcher.matchPlayAgainButton(mat);
            } finally {
                mat.delete();
            }
        } catch (error: any) {
            logger.debug(`[TftOperator] 检查"再玩一次"失败: ${error?.message ?? error}`);
            return false;
        }
    }

    /**
     * 把游戏窗口切到前台，并更新窗口位置
     * @description 截图截的是屏幕像素，游戏窗口被挡住时识别不到界面
     */
    public async bringGameWindowToFront(): Promise<void> {
        await this.syncWindowOrigin();
        await tftWindowLocator.ensureForeground();
    }

    /**
     * 点击结算界面的"再玩一次"
     */
    public async clickPlayAgainButton(): Promise<void> {
        this.ensureInitialized();
        await mouseController.clickAt(playAgainButtonPoint, MouseButtonType.LEFT);
    }

    /**
     * 投降：打开设置 → 点"发起投降" → 点确认框里的"✓"
     * @description 每一步都等对应的按钮出现在屏幕上再点。中途没等到按钮就关掉设置界面并返回 false，
     *              不会盲点（确认框的位置上平时是棋盘）
     * @returns 有没有点到确认。点了之后对局是否结束由客户端日志判断
     */
    public async surrender(): Promise<boolean> {
        this.ensureInitialized();
        if (!templateLoader.isReady()) return false;

        const waitForButton = async (region: SimpleRegion, name: string): Promise<boolean> => {
            const deadline = Date.now() + SURRENDER_STEP_TIMEOUT_MS;
            for (;;) {
                const mat = await screenCapture.captureGameRegionAsMat(region);
                try {
                    if (templateMatcher.matchButton(mat, name).matched) return true;
                } finally {
                    mat.delete();
                }
                if (Date.now() >= deadline) return false;
                await sleep(100);
            }
        };

        await mouseController.clickAt(settingsButtonPoint, MouseButtonType.LEFT);
        if (!await waitForButton(surrenderButtonRegion, "surrender_button")) {
            logger.warn("[TftOperator] 投降失败：没有看到设置界面的【发起投降】");
            await mouseController.clickAt(settingsCloseButtonPoint, MouseButtonType.LEFT);
            return false;
        }

        await mouseController.clickAt(surrenderButtonPoint, MouseButtonType.LEFT);
        if (!await waitForButton(surrenderConfirmButtonRegion, "surrender_confirm_button")) {
            logger.warn("[TftOperator] 投降失败：点了【发起投降】但没有出现确认框（可能还没到可以投降的回合）");
            await mouseController.clickAt(settingsCloseButtonPoint, MouseButtonType.LEFT);
            return false;
        }

        await mouseController.clickAt(surrenderConfirmButtonPoint, MouseButtonType.LEFT);
        logger.info("[TftOperator] 已确认投降");
        return true;
    }

    /**
     * 确保操作器已初始化
     * @throws 如果未初始化
     */
    private ensureInitialized(): void {
        if (!this.gameWindowRegion) {
            logger.error("[TftOperator] 尝试在 init() 之前操作");
            if (!this.init()) {
                throw new Error("[TftOperator] 未初始化，请先调用 init()");
            }
        }
    }

    /** 被动复核期间前台窗口必须还是原游戏窗口，坐标也必须仍有效。 */
    private async bindCurrentGameView(): ReturnType<typeof tftWindowLocator.bindForegroundClient> {
        const view = await tftWindowLocator.bindForegroundClient();
        const expected = gameGeometry.clientRect;
        return view && expected && view.rect.left === expected.left && view.rect.top === expected.top &&
            view.rect.width === expected.width && view.rect.height === expected.height ? view : null;
    }

    /** 仅 Debug 对局生效；不抢焦点，不截整个桌面。 */
    public captureDiagnostic(reason: string): void {
        const debugPage = settingsStore.get('showDebugPage') === true;
        const screenshots = settingsStore.get('debugGameScreenshotsEnabled') === true;
        if (!debugPage || !screenshots) {
            logger.debug(
                `[对局调试] 跳过截图 (${reason}): ` +
                `显示调试页面=${debugPage ? '开' : '关'}，对局异常自动截图=${screenshots ? '开' : '关'}`
            );
            return;
        }
        logger.captureGameDiagnostic(reason, async () => {
            const view = await tftWindowLocator.bindForegroundClient();
            if (!view) {
                logger.debug(`[对局调试] 截图跳过 (${reason}): 游戏窗口不在前台或坐标不一致`);
                return null;
            }
            const {left, top, width, height} = view.rect;
            const png = await screenCapture.captureRegionAsPng(new Region(left, top, width, height), false);
            if (!await view.isCurrent()) {
                logger.debug(`[对局调试] 截图丢弃 (${reason}): 截图期间游戏窗口发生变化`);
                return null;
            }
            return settingsStore.get('showDebugPage') &&
                settingsStore.get('debugGameScreenshotsEnabled') ? png : null;
        });
    }

    private handleRecognitionFailure(type: "shop" | "bench" | "board", slot: string | number, recognizedName: string | null): void {
        if (recognizedName === "empty") {
            logger.debug(`[${type}槽位 ${slot}] 识别为空槽位`);
            return;
        }
        logger.warn(`[${type}槽位 ${slot}] 识别失败${recognizedName ? `: ${recognizedName}` : ''}`, true);
        this.captureDiagnostic(`recognition-${type}-${slot}`);
    }

    /**
     * 获取当前等级信息
     * @description 通过 OCR 识别左下角等级区域，解析等级和经验值
     * @returns 等级信息对象，包含当前等级、当前经验值、升级所需总经验值
     * 
     * @example
     * // 扫描区域内容示例: "4级  4/6"
     * const levelInfo = await operator.getLevelInfo();
     * // 返回: { level: 4, currentXp: 4, totalXp: 6 }
     */
    public async getLevelInfo(previous: LevelReading | null = null): Promise<LevelReading | null> {
        this.ensureInitialized();
        const season = getSeasonIdByMode(this.activeMode);
        const accepts = (reading: LevelReading) => {
            const expected = expectedLevelXp(season, reading.level);
            return isUsableLevelXp(reading, previous) && (expected === undefined || reading.totalXp === expected);
        };

        if (this.shouldUseNative()) {
            const frame = await nativeVision.observe();
            if (frame?.level && accepts(frame.level)) {
                logger.debug(`[TftOperator] 原生等级识别: ${frame.level.level} 级 ${frame.level.currentXp}/${frame.level.totalXp}`);
                return frame.level;
            }
            logger.debug('[TftOperator] 原生等级不可用，回退原版 OCR');
        }

        try {
            // 1. 计算等级区域的绝对坐标
            const levelRegion = this.hud.levelRegion;
            const absoluteRegion = screenCapture.toAbsoluteRegion(levelRegion);

            // 2. 截图并 OCR 识别
            // S18 的经验值（"4/20"）字小且偏暗，默认阈值 160 会把笔画抹掉，调低到 120。
            // 解析失败时再换一档预处理重试，避免一帧识别失败就丢掉本回合的等级。
            const attempts = [LEVEL_OCR_OPTIONS, ...LEVEL_OCR_FALLBACK_OPTIONS];
            const recognizedTexts: string[] = [];

            // 3. 先对每一档预处理做严格解析：只要有一个阈值能读出完整的 "N级 X/Y"，
            //    就使用真实读数，避免容错修复把本来就正确的数字“修”成别的值。
            for (const options of attempts) {
                const pngBuffer = await screenCapture.captureRegionAsPng(absoluteRegion, true, options);
                const text = await ocrService.recognize(pngBuffer, OcrWorkerType.LEVEL);
                recognizedTexts.push(text);

                const parsed = this.parseLevelOcrText(text, false);
                if (parsed && accepts(parsed)) {
                    logger.info(
                        `[TftOperator] 等级解析成功: Lv.${parsed.level}, ` +
                        `经验 ${parsed.currentXp}/${parsed.totalXp}`
                    );
                    return parsed;
                }
            }

            // 比较不同预处理的修复代价，例如「2760」比「2560」更像带斜杠的 2/60。
            const repaired = recognizedTexts
                .map(text => this.parseLevelOcrText(text))
                .filter(result => result !== null)
                .filter(accepts)
                .sort((a, b) => (a.repairCost ?? 0) - (b.repairCost ?? 0))[0];
            if (repaired) {
                const {level, currentXp, totalXp} = repaired;
                logger.info(`[TftOperator] 等级解析成功(容错修复): Lv.${level}, 经验 ${currentXp}/${totalXp}`);
                return {level, currentXp, totalXp};
            }

            const visibleLevels = new Set(recognizedTexts
                .map(text => Number(this.normalizeLevelOcrText(text).match(/^(10|[1-9])\s*级/)?.[1]))
                .filter(Number.isFinite));
            if (visibleLevels.size === 1) {
                const [level] = visibleLevels;
                logger.debug(`[TftOperator] 已识别 Lv.${level}，经验值无法校验，OCR: ${JSON.stringify(recognizedTexts)}`);
                this.captureDiagnostic('recognition-xp');
                return {level, currentXp: 0, totalXp: 0};
            }
            logger.warn(
                `[TftOperator] 等级解析失败，OCR 结果: ${recognizedTexts.map(text => `"${text}"`).join(' / ')}`
            );
            this.captureDiagnostic('recognition-level');
            return null;
        } catch (error) {
            logger.error(`[TftOperator] 获取等级信息异常: ${error}`);
            this.captureDiagnostic('recognition-level');
            return null;
        }
    }

    /**
     * 解析等级区域 OCR 文本
     * @param rawText OCR 识别的原始文本，例如 "5级 4/20"、"5级 0718"
     * @param allowFuzzy 严格匹配失败后是否尝试容错修复
     * @returns 等级信息，无法解析返回 null
     *
     * @description 解析分两层：
     * 1. 严格匹配 "N级 X/Y"；
     * 2. allowFuzzy 时，把 "级" 之后的数字串交给 parseMisrecognizedXp，
     *    兼容 "/" 被识别成 1/7/0、末尾数字被识别成 8/6 等情况。
     */
    private parseLevelOcrText(
        rawText: string,
        allowFuzzy: boolean = true,
    ): {level: number; currentXp: number; totalXp: number; repairCost?: number} | null {
        const text = this.normalizeLevelOcrText(rawText);
        if (!text) return null;

        const levelMatch = text.match(/(\d{1,2})\s*级/);
        let level: number | null = levelMatch ? parseInt(levelMatch[1], 10) : null;

        // "级" 偶尔会被漏识别：如果文本以 1-2 位数字开头，先把第一段当作等级
        if (level === null) {
            const leading = text.match(/^(\d{1,2})/);
            if (leading) level = parseInt(leading[1], 10);
        }

        // TFT 人口等级范围 1-10；超出范围说明整段文本识别错误，不要猜
        if (level === null || !Number.isInteger(level) || level < 1 || level > 10) return null;

        // 第一层：严格匹配 "N级 X/Y"
        const direct = text.match(/级\s*(\d{1,2})\s*\/\s*(\d{1,3})$/);
        const expectedTotal = expectedLevelXp(getSeasonIdByMode(this.activeMode), level);
        if (direct) {
            const currentXp = parseInt(direct[1], 10);
            const totalXp = parseInt(direct[2], 10);
            if (this.isPlausibleXp(currentXp, totalXp) && (expectedTotal === undefined || totalXp === expectedTotal)) {
                return { level, currentXp, totalXp };
            }
            if (allowFuzzy && expectedTotal !== undefined && currentXp < expectedTotal &&
                hasDuplicatedXpSeparator(direct[2], expectedTotal)) {
                return {level, currentXp, totalXp: expectedTotal, repairCost: 0.5};
            }
        }

        // 第二层：取 "级" 之后的数字串做容错切分
        if (!allowFuzzy) return null;

        const levelIndex = text.indexOf('级');
        const levelPrefixLength = levelMatch
            ? levelMatch[0].length
            : (text.match(/^\d{1,2}/)?.[0].length ?? 0);
        const tail = levelIndex >= 0
            ? text.slice(levelIndex + 1)
            : text.slice(levelPrefixLength);
        const digits = tail.replace(/\D/g, '');
        if (!digits) return null;

        return this.parseMisrecognizedXp(digits, level, expectedTotal);
    }

    /**
     * 归一化等级 OCR 文本
     * @description 全角数字/斜杠、常见字母误识别（O→0、l→1 等）统一成 ASCII，
     *              避免 Tesseract 在个别画质下返回看起来正常、但正则匹配不上的字符。
     */
    private normalizeLevelOcrText(text: string): string {
        return text
            .replace(/[０-９]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xFEE0))
            .replace(/[／⁄∕丨¦∣]/g, '/')
            .replace(/級/g, '级')
            // 字符白名单里没有字母，但某些模型/语言包仍可能吐出形状相近的字母
            .replace(/[Oo]/g, '0')
            .replace(/[Il|!]/g, '1')
            .replace(/[Ss]/g, '5')
            .replace(/[Bb]/g, '8')
            .replace(/[Zz]/g, '2')
            .replace(/[Gg]/g, '6')
            .replace(/\s+/g, ' ')
            .trim();
    }

    /** 经验值是否合理：0 <= current < total，且 total 在一个可解释的范围内 */
    private isPlausibleXp(currentXp: number, totalXp: number): boolean {
        return Number.isInteger(currentXp) && Number.isInteger(totalXp) &&
            currentXp >= 0 && totalXp >= 2 && totalXp <= 200 && currentXp < totalXp;
    }

    /**
     * 修复被误识别的经验值
     * @param digits "级" 之后的纯数字串，例如 "416"、"0718"
     * @param level 当前等级（用于缩小 totalXp 的候选范围）
     * @returns 修复后的等级信息，无法修复返回 null
     *
     * @description 常见误识别：
     * - "/" → "1" / "7" / "0"： "4/6" → "416"、"0/10" → "0718"
     * - 末尾数字 → "8" / "6"：  "0/10" 的 "10" 可能被读成 "18"
     * - "/" 整个丢失：          "0/10" → "010"
     *
     * 修复时同时尝试“把某个字符当成斜杠”和“在某个位置补上斜杠”，
     * 并用该等级可能的 totalXp 做一次一位数字容错匹配，避免严格相等导致修复失败。
     */
    private parseMisrecognizedXp(
        digits: string,
        level: number,
        expectedTotal?: number,
    ): {level: number; currentXp: number; totalXp: number; repairCost: number} | null {
        const candidates = expectedTotal !== undefined ? [expectedTotal] : LEVEL_XP_TOTAL_CANDIDATES[level] ?? [];
        const primaryTotal = candidates[0];
        // 斜杠可能被识别成的字符（形状接近 1/7/0 或竖线）
        const slashLike = new Set(['1', '7', '0', '/', '\\', '|', '!', 'l', 'I']);

        // 用对象包一层：TypeScript 不会追踪闭包内的赋值，直接写 let 在 if 分支里可能被收窄成 null
        const best: { value: { currentXp: number; totalXp: number; cost: number } | null } = { value: null };

        const consider = (currentStr: string, totalStr: string, slashRestored: boolean) => {
            if (!/^\d{1,2}$/.test(currentStr) || !/^\d{1,3}$/.test(totalStr)) return;
            // 跳过 "06" 这类以 0 开头的多位数
            if (currentStr.length > 1 && currentStr[0] === '0') return;
            if (totalStr.length > 1 && totalStr[0] === '0') return;

            const currentXp = parseInt(currentStr, 10);
            for (const expectedTotal of candidates) {
                const distance = this.digitDistance(totalStr, String(expectedTotal));
                if (distance > 1) continue;
                if (currentXp >= expectedTotal) continue;

                // 斜杠还原成功最可信；偏离该等级首选 XP 曲线只作为很轻的惩罚
                const cost = distance + (slashRestored ? 0 : 1) + (expectedTotal === primaryTotal ? 0 : 0.25);
                if (!best.value || cost < best.value.cost) {
                    best.value = { currentXp, totalXp: expectedTotal, cost };
                }
            }
        };

        for (let i = 1; i < digits.length; i++) {
            // 情况 1：digits[i] 就是被误识别的 "/"
            if (slashLike.has(digits[i])) {
                consider(digits.slice(0, i), digits.slice(i + 1), true);
            }
            // 情况 2："/" 整个丢失，在第 i 位补上
            consider(digits.slice(0, i), digits.slice(i), false);
        }

        if (best.value) {
            const {currentXp, totalXp, cost} = best.value;
            return {level, currentXp, totalXp, repairCost: cost};
        }

        return null;
    }

    /**
     * 两位数字串的“一位容错”距离
     * @description 长度相同按逐位比较；长度不同时直接视为不匹配（距离 > 1），
     *              避免把 "8" 和 "10" 这种长度不同的结果误判成高置信度修复。
     */
    private digitDistance(a: string, b: string): number {
        if (a.length !== b.length) return Math.abs(a.length - b.length) + 1;
        let distance = 0;
        for (let i = 0; i < a.length; i++) {
            if (a[i] !== b[i]) distance++;
        }
        return distance;
    }

    /**
     * 获取当前持有的金币数量
     * @description 通过 OCR 识别左下角金币区域，解析当前金币数
     *              金币显示区域只会出现 0-9 的数字，复用 GAME_STAGE worker
     * @returns 金币数量，识别失败返回 null
     * 
     * @example
     * const coins = await operator.getCoinCount();
     * // 返回: 50 (当前持有 50 金币)
     */
    public async getCoinCount(reference: number | null = null): Promise<number | null> {
        this.ensureInitialized();

        if (this.shouldUseNative()) {
            const frame = await nativeVision.observe();
            if (frame?.gold !== null && frame?.gold !== undefined && readGoldDigits(String(frame.gold)) !== null &&
                !goldReadingNeedsConfirmation(frame.gold, reference)) {
                logger.debug(`[TftOperator] 原生金币识别: ${frame.gold}`);
                return frame.gold;
            }
        }

        try {
            const region = screenCapture.toAbsoluteRegion(this.hud.coinRegion);
            const read = async (options: OcrPreprocessOptions) => {
                const png = await screenCapture.captureRegionAsPng(region, true, options);
                return ocrService.recognize(png, OcrWorkerType.GAME_STAGE);
            };
            const firstText = await read(COIN_OCR_OPTIONS);
            const first = readGoldDigits(firstText);
            if (first !== null && !goldReadingNeedsConfirmation(first, reference)) {
                logger.info(`[TftOperator] 金币识别成功: ${first}`);
                return first;
            }

            await sleep(120);
            const retryText = await read({grayscale: 'luminance', threshold: 130});
            const second = readGoldDigits(retryText);
            if (second !== null && (first === second || !goldReadingNeedsConfirmation(second, reference))) {
                logger.info(`[TftOperator] 金币重试识别成功: ${second}`);
                return second;
            }
            logger.warn(`[TftOperator] 金币无法确认，参考 ${reference ?? '未知'}，OCR: ${JSON.stringify([firstText, retryText])}`);
            this.captureDiagnostic('recognition-gold');
            return null;
        } catch (error) {
            logger.error(`[TftOperator] 获取金币数量异常: ${error}`);
            return null;
        }
    }

    /**
     * 检测当前画面中的战利品球
     * @description 扫描战利品掉落区域，通过模板匹配识别所有战利品球
     *              支持识别普通(银色)、蓝色、金色三种等级的战利品球
     * @returns 检测到的战利品球数组，包含位置、类型和置信度
     * 
     * @example
     * const lootOrbs = await operator.getLootOrbs();
     * // 返回: [{ x: 450, y: 300, type: 'gold', confidence: 0.92 }, ...]
     */
    public async getLootOrbs(): Promise<LootOrb[]> {
        return await this.readLootOrbs() ?? [];
    }

    /** null 表示没有有效画面，不能用来判定法球消失。 */
    public async readLootOrbs(): Promise<LootOrb[] | null> {
        this.ensureInitialized();

        if (!templateLoader.isReady() || templateLoader.getLootOrbTemplates().size === 0) {
            logger.debug("[TftOperator] 战利品球模板未就绪");
            return null;
        }

        try {
            const view = await this.bindCurrentGameView();
            if (!view) return null;
            // 1. 计算战利品掉落区域的绝对坐标
            const absoluteRegion = screenCapture.toAbsoluteRegion(lootRegion);

            // 2. 截取区域图像 (captureRegionAsMat 返回 RGB 3 通道，正好用于模板匹配)
            const targetMat = await screenCapture.captureRegionAsMat(absoluteRegion);

            // 3. 执行多目标模板匹配
            const relativeOrbs = (() => {
                try { return templateMatcher.matchLootOrbs(targetMat, y => lootOrbScaleAt(y + lootRegion.leftTop.y)); }
                finally { targetMat.delete(); }
            })();

            if (!await view.isCurrent()) return null;

            // 4. 将相对坐标转换为游戏窗口内的坐标
            const absoluteOrbs: LootOrb[] = relativeOrbs.map((orb) => {
                const absX = orb.x + lootRegion.leftTop.x;
                const absY = orb.y + lootRegion.leftTop.y;
                logger.debug(
                    `[TftOperator] 检测到战利品球: ${orb.type} ` +
                    `位置 (${absX}, ${absY}), 置信度 ${(orb.confidence * 100).toFixed(1)}%`
                );
                return { ...orb, x: absX, y: absY };
            });

            logger.info(
                `[TftOperator] 战利品球检测完成: ` +
                `普通 ${absoluteOrbs.filter(o => o.type === 'normal').length} 个, ` +
                `蓝色 ${absoluteOrbs.filter(o => o.type === 'blue').length} 个, ` +
                `金色 ${absoluteOrbs.filter(o => o.type === 'gold').length} 个, ` +
                `彩色 ${absoluteOrbs.filter(o => o.type === 'rainbow').length} 个`
            );

            return absoluteOrbs;
        } catch (error) {
            logger.error(`[TftOperator] 战利品球检测异常: ${error}`);
            this.captureDiagnostic('recognition-orbs');
            return null;
        }
    }

    /**
     * 让小小英雄归位到默认站位
     * @description 通过右键点击两次默认站位坐标，让小小英雄移动回棋盘左下角
     *              用于：
     *              - 战斗结束后归位，避免遮挡棋盘
     *              - 拾取战利品前归位，确保路径规划的起点一致
     *              - 防挂机时的随机移动起点
     * 
     * 为什么点击两次？
     * - 第一次点击：发出移动指令
     * - 第二次点击：确保小小英雄确实开始移动（有时候单次点击可能被忽略）
     * 
     * @example
     * // 战斗结束后归位
     * await tftOperator.selfResetPosition();
     */
    public async selfResetPosition(): Promise<void> {
        this.ensureInitialized();

        logger.debug(`[TftOperator] 小小英雄归位中... 目标坐标: (${littleLegendDefaultPoint.x}, ${littleLegendDefaultPoint.y})`);

        // 右键点击默认站位，让小小英雄移动到目标位置
        await mouseController.clickAt(littleLegendDefaultPoint, MouseButtonType.RIGHT);
    }

    /**
     * 让小小英雄随机走动（防挂机）
     * @description 在战斗阶段让小小英雄随机移动，避免被系统判定为挂机
     *              用于：
     *              - PVP 战斗阶段的防挂机
     *              - 等待时的随机移动
     * 
     * 走位逻辑：
     * - 每次调用时，走向与上一次相反的方向（左右交替）
     * - 从对应方向的点位数组中随机选择一个点
     * - 这样小小英雄会在棋盘两侧来回走动，更像真人操作
     * 
     * @example
     * // PVP 战斗阶段防挂机
     * await tftOperator.selfWalkAround();
     */
    public async selfWalkAround(): Promise<void> {
        this.ensureInitialized();

        // 决定这次走哪边（与上次相反）
        const targetSide: 'left' | 'right' = this.lastWalkSide === 'left' ? 'right' : 'left';
        
        // 获取目标方向的点位数组
        const targetPoints = selfWalkAroundPoints[targetSide];
        
        // 从数组中随机选择一个点位
        const randomIndex = Math.floor(Math.random() * targetPoints.length);
        const targetPoint = targetPoints[randomIndex];

        logger.info(
            `[TftOperator] 小小英雄随机走动: ${this.lastWalkSide} → ${targetSide}，` +
            `目标坐标: (${targetPoint.x}, ${targetPoint.y})`
        );

        // 右键点击目标位置，小小英雄会自动走过去
        await mouseController.clickAt(targetPoint, MouseButtonType.RIGHT);

        // 更新上次走位方向
        this.lastWalkSide = targetSide;
    }

    // ========================================================================
    // 棋子移动操作
    // ========================================================================

    /**
     * 重试拖拽时给目标点加一点随机偏移
     * @description 第一次拖拽失败后，如果原样再拖一次，可能仍然落在同一个位置失败；
     *              在目标点周围偏移 ±3~6 参考像素，仍落在目标格/目标区域内。
     */
    private jitterPoint(point: SimplePoint, min = 3, max = 6): SimplePoint {
        const offset = (): number => {
            const distance = min + Math.random() * (max - min);
            return Math.round((Math.random() < 0.5 ? -1 : 1) * distance);
        };
        return { x: point.x + offset(), y: point.y + offset() };
    }

    /**
     * 出售指定位置的棋子
     * @param location 棋子当前位置 (备战席 "SLOT_x" 或 棋盘 "Rx_Cx")
     * @description 操作流程：
     *              1. 鼠标移动到棋子位置
     *              2. 左键拖拽（拿起）
     *              3. 移动到商店区域 (使用 SHOP_SLOT_3 作为卖出点，因为它在中间)
     *              4. 释放左键（卖出）
     */
    public async sellUnit(location: string, canContinue: () => boolean = () => true,
                          options: {verifiedBenchSale?: boolean; specialBenchUnit?: boolean} = {}): Promise<boolean> {
        if (!canContinue()) return false;
        this.ensureInitialized();

        let fromPoint: SimplePoint | undefined;
        const isBench = location.startsWith('SLOT_');

        // 判断是备战席还是棋盘
        if (isBench) {
            fromPoint = benchSlotPoints[location as keyof typeof benchSlotPoints];
        } else if (location.startsWith('R')) {
            fromPoint = fightBoardUnitPoint[location as keyof typeof fightBoardUnitPoint];
        }

        if (!fromPoint) {
            logger.error(`[TftOperator] 卖出失败，无效的位置: ${location}`);
            return false;
        }

        // 卖出点：商店中间位置 (SLOT_3)
        // 也可以是屏幕左右下角的卖出区域，但拖到商店最通用
        const sellPoint = this.hud.shopSlot.SHOP_SLOT_3;

        logger.info(`[TftOperator] 卖出棋子: ${location}`);

        const isGone = async (): Promise<boolean> => {
            const occupied = isBench ? await this.getBenchOccupiedSlots() : await this.getBoardOccupiedSlots();
            return !(occupied as Set<string>).has(location);
        };

        if (isBench && (options.verifiedBenchSale || options.specialBenchUnit)) {
            const view = await this.bindCurrentGameView();
            if (!view || !canContinue() || !await mouseController.drag(fromPoint, sellPoint)) return false;
            if (options.specialBenchUnit) return await this.confirmSpecialBenchSlotEmpty(location as BenchLocation, canContinue);
            let missing = 0;
            for (let attempt = 0; attempt < 4; attempt++) {
                await sleep(attempt === 0 ? 250 : 150);
                if (!canContinue() || !await view.isCurrent()) return false;
                missing = await isGone() ? missing + 1 : 0;
                if (missing >= 2) return canContinue() && await view.isCurrent();
            }
            // 没有再次复核身份，不能再拖同一个坐标。
            return false;
        }

        await mouseController.drag(fromPoint, sellPoint);
        for (let attempt = 0; attempt < 3; attempt++) {
            await sleep(attempt === 0 ? 250 : 150);
            if (!canContinue()) return false;
            if (await isGone()) return true;
        }

        // 旧调试路径没有身份复核，仅在未确认离开该槽时重试一次。
        logger.warn(`[TftOperator] 卖出未确认，重试一次: ${location}`);
        if (!canContinue()) return false;
        await mouseController.drag(fromPoint, this.jitterPoint(sellPoint));
        for (let attempt = 0; attempt < 2; attempt++) {
            await sleep(200);
            if (!canContinue()) return false;
            if (await isGone()) return true;
        }

        logger.warn(`[TftOperator] 卖出失败或无法确认: ${location}`);
        return false;
    }

    /**
     * 将备战席的棋子移动到棋盘指定位置
     * @param benchLocation 备战席位置 (如 "SLOT_1")
     * @param boardLocation 棋盘目标位置 (如 "R1_C1")
     * @description 通过拖拽操作将棋子从备战席移动到棋盘上
     *              这是上场棋子的核心操作
     * 
     * @example
     * // 将备战席 SLOT_1 的棋子移动到棋盘 R1_C1 位置
     * await tftOperator.moveBenchToBoard("SLOT_1", "R1_C1");
     */
    public async moveBenchToBoard(
        benchLocation: BenchLocation,
        boardLocation: BoardLocation,
        canContinue: () => boolean = () => true,
    ): Promise<boolean> {
        if (!canContinue()) return false;
        this.ensureInitialized();

        // 获取备战席槽位坐标
        const fromPoint = benchSlotPoints[benchLocation];

        if (!fromPoint) {
            logger.error(`[TftOperator] 无效的备战席位置: ${benchLocation}`);
            return false;
        }

        // 获取棋盘目标位置坐标
        const toPoint = fightBoardSlotPoint[boardLocation];

        if (!toPoint) {
            logger.error(`[TftOperator] 无效的棋盘位置: ${boardLocation}`);
            return false;
        }

        logger.info(`[TftOperator] 移动棋子: ${benchLocation} -> ${boardLocation}`);

        const drag = (retry = false) =>
            mouseController.drag(fromPoint, retry ? this.jitterPoint(toPoint) : toPoint);
        await drag();

        // 校验：目标格有棋子、来源备战席变空。游戏偶尔会漏掉一次拖拽，允许重试一次。
        let retried = false;
        for (let attempt = 0; attempt < 4; attempt++) {
            await sleep(attempt === 0 ? 250 : 150);
            if (!canContinue()) return false;
            const {board, bench} = await this.readOccupancy();
            if (board.has(boardLocation) && !bench.has(benchLocation)) {
                logger.debug(`[TftOperator] 上场校验通过: ${benchLocation} -> ${boardLocation}`);
                return true;
            }
            if (!retried && !board.has(boardLocation) && bench.has(benchLocation) && canContinue()) {
                retried = true;
                logger.debug(`[TftOperator] 上场未生效，重试拖拽: ${benchLocation} -> ${boardLocation}`);
                await drag(true);
            }
        }

        logger.warn(`[TftOperator] 上场失败或无法确认: ${benchLocation} -> ${boardLocation}`);
        this.captureDiagnostic(`field-${benchLocation}-${boardLocation}`);
        return false;
    }

    /** 满席时尝试用备战棋直换场上棋；占位不变，必须重新读出两个槽位的身份和星级。 */
    public async swapBenchWithBoard(incoming: BenchUnit, outgoing: BoardUnit, canContinue: () => boolean):
        Promise<{bench: BenchUnit; board: BoardUnit} | null> {
        const {board, bench} = await this.readOccupancy();
        if (!canContinue() || !bench.has(incoming.location) || !board.has(outgoing.location)) return null;
        if (!await mouseController.drag(benchSlotPoints[incoming.location], fightBoardSlotPoint[outgoing.location])) return null;
        await sleep(260);
        if (!canContinue()) return null;
        const read = async (point: SimplePoint) => {
            try {
                const {tftUnit} = await this.inspectUnit(point, '换人确认', this.getActiveChessData(), undefined, canContinue, true);
                if (!tftUnit || !canContinue()) return null;
                const [starLevel, {equips, allSlotsKnown}] = await Promise.all([this.getDetailPanelStarLevel(), this.readDetailPanelEquipSlots()]);
                return canContinue() && allSlotsKnown ? {tftUnit, starLevel, equips} : null;
            } finally {
                if (canContinue()) await this.closeDetailPanel();
            }
        };
        const boardUnit = await read(fightBoardUnitPoint[outgoing.location]);
        const benchUnit = canContinue() ? await read(benchSlotPoints[incoming.location]) : null;
        if (!canContinue() || !boardUnit || !benchUnit ||
            boardUnit.tftUnit.displayName !== incoming.tftUnit.displayName || boardUnit.starLevel !== incoming.starLevel ||
            benchUnit.tftUnit.displayName !== outgoing.tftUnit.displayName || benchUnit.starLevel !== outgoing.starLevel) {
            this.captureDiagnostic(`swap-${incoming.location}-${outgoing.location}`);
            return null;
        }
        return {bench: {...benchUnit, location: incoming.location}, board: {...boardUnit, location: outgoing.location}};
    }

    /**
     * 将棋盘上的棋子移动到另一个棋盘位置
     * @param fromLocation 起始位置 (如 "R1_C1")
     * @param toLocation 目标位置 (如 "R4_C4")
     * @description 用于调整棋子站位，前后排调整等
     * 
     * @example
     * // 将 R1_C1 的棋子移动到 R4_C4
     * await tftOperator.moveBoardToBoard("R1_C1", "R4_C4");
     */
    public async moveBoardToBoard(
        fromLocation: keyof typeof fightBoardSlotPoint,
        toLocation: keyof typeof fightBoardSlotPoint,
        canContinue: () => boolean = () => true,
    ): Promise<boolean> {
        if (!canContinue()) return false;
        this.ensureInitialized();

        const fromPoint = fightBoardUnitPoint[fromLocation];
        const toPoint = fightBoardSlotPoint[toLocation];

        if (!fromPoint || !toPoint) {
            logger.error(`[TftOperator] 无效的棋盘位置: ${fromLocation} -> ${toLocation}`);
            return false;
        }

        logger.info(`[TftOperator] 调整站位: ${fromLocation} -> ${toLocation}`);

        const drag = (retry = false) =>
            mouseController.drag(fromPoint, retry ? this.jitterPoint(toPoint) : toPoint);
        await drag();

        let retried = false;
        for (let attempt = 0; attempt < 4; attempt++) {
            await sleep(attempt === 0 ? 250 : 150);
            if (!canContinue()) return false;
            const board = await this.getBoardOccupiedSlots();
            if (!board.has(fromLocation as BoardLocation) && board.has(toLocation as BoardLocation)) {
                return true;
            }
            if (!retried && board.has(fromLocation as BoardLocation) && !board.has(toLocation as BoardLocation) && canContinue()) {
                retried = true;
                await drag(true);
            }
        }

        logger.warn(`[TftOperator] 调整站位失败或无法确认: ${fromLocation} -> ${toLocation}`);
        return false;
    }

    /**
     * 将棋盘上的棋子移回备战席
     * @param boardLocation 棋盘位置 (如 "R1_C1")
     * @param benchSlotIndex 备战席目标槽位索引 (0-8)，如果不指定则移到第一个空位
     * @description 用于下场棋子，腾出人口等
     * 
     * @example
     * // 将 R1_C1 的棋子移回备战席第一个槽位
     * await tftOperator.moveBoardToBench("R1_C1", 0);
     */
    public async moveBoardToBench(
        boardLocation: keyof typeof fightBoardSlotPoint,
        benchSlotIndex: number = 0,
        canContinue: () => boolean = () => true,
    ): Promise<boolean> {
        if (!canContinue()) return false;
        this.ensureInitialized();

        const fromPoint = fightBoardUnitPoint[boardLocation];
        const benchSlotKey = `SLOT_${benchSlotIndex + 1}` as keyof typeof benchSlotPoints;
        const toPoint = benchSlotPoints[benchSlotKey];

        if (!fromPoint || !toPoint) {
            logger.error(
                `[TftOperator] 无效的位置: 棋盘 ${boardLocation} -> 备战席 SLOT_${benchSlotIndex + 1}`
            );
            return false;
        }

        logger.info(
            `[TftOperator] 下场棋子: 棋盘 ${boardLocation} -> 备战席 SLOT_${benchSlotIndex + 1}`
        );

        const drag = (retry = false) =>
            mouseController.drag(fromPoint, retry ? this.jitterPoint(toPoint) : toPoint);
        await drag();

        let retried = false;
        for (let attempt = 0; attempt < 4; attempt++) {
            await sleep(attempt === 0 ? 250 : 150);
            if (!canContinue()) return false;
            const {board, bench} = await this.readOccupancy();
            if (!board.has(boardLocation as BoardLocation) && bench.has(benchSlotKey as BenchLocation)) {
                return true;
            }
            if (!retried && board.has(boardLocation as BoardLocation) && !bench.has(benchSlotKey as BenchLocation) && canContinue()) {
                retried = true;
                await drag(true);
            }
        }

        logger.warn(`[TftOperator] 下场失败或无法确认: ${boardLocation} -> SLOT_${benchSlotIndex + 1}`);
        return false;
    }

    /**
     * 打开锻造器并选择装备
     * @param benchUnit 备战席上的锻造器单位
     * @description 锻造器打开后会弹出装备选择界面（4选1 或 5选1）
     *              当前实现：固定选择中间的装备
     *              - 4选1 时选择第2个（索引1，从左数第二个）
     *              - 5选1 时选择第3个（索引2，正中间）
     * 
     *              操作流程：
     *              1. 校验传入的单位是否为锻造器
     *              2. 将锻造器从备战席拖拽到商店位置（SHOP_SLOT_3）
     *              3. 松开鼠标后，再左键点击商店位置打开选择界面
     *              4. 等待界面出现（约 300ms）
     *              5. 点击中间位置的装备完成选择
     * 
     * @example
     * // 打开备战席上的锻造器
     * const forges = gameStateManager.findItemForges();
     * if (forges.length > 0) {
     *     await tftOperator.openItemForge(forges[0]);
     * }
     * 
     * TODO: 识别装备并精准选择（根据阵容需求选择最优装备）
     */
    public async openItemForge(benchUnit: BenchUnit, canContinue: () => boolean = () => true): Promise<boolean> {
        this.ensureInitialized();

        // 1. 校验是否为锻造器
        const unitName = benchUnit.tftUnit.displayName;
        if (!unitName.includes('锻造器')) {
            logger.error(`[TftOperator] openItemForge 传入的不是锻造器: ${unitName}`);
            return false;
        }

        // 2. 获取备战席槽位坐标
        const forgePoint = benchSlotPoints[benchUnit.location];

        if (!forgePoint) {
            logger.error(`[TftOperator] 无效的备战席位置: ${benchUnit.location}`);
            return false;
        }

        logger.info(`[TftOperator] 打开锻造器: ${unitName} (${benchUnit.location})`);

        // 3. 将锻造器拖拽到商店位置（SHOP_SLOT_3，商店中间位置）
        //    锻造器不能像普通棋子那样双击打开，需要先拖到商店再点击
        const shopPoint = this.hud.shopSlot.SHOP_SLOT_3;
        if (!canContinue()) return false;
        let submitted = await mouseController.drag(forgePoint, shopPoint);
        if (!submitted) {
            // 拖拽没有完整提交（窗口失焦/移动）时，换一个落点再试一次
            logger.warn(`[TftOperator] 锻造器拖拽未提交，重试一次: ${benchUnit.location}`);
            await sleep(150);
            if (!canContinue()) return false;
            submitted = await mouseController.drag(forgePoint, this.jitterPoint(shopPoint));
        }
        if (!submitted) {
            logger.warn(`[TftOperator] 锻造器拖拽失败，跳过点击: ${unitName} (${benchUnit.location})`);
            return false;
        }

        // 4. 等待锻造器选择页面刷新
        await sleep(500);
        // 5. 选择装备，先固定选中间的装备（选择界面在屏幕中间，不再和商店卡片重合）
        if (!canContinue()) return false;
        await mouseController.clickAt(forgePickPoint, MouseButtonType.LEFT);
        // TODO: 识别装备并精准选择（根据阵容需求选择最优装备）
        return await this.confirmSpecialBenchSlotEmpty(benchUnit.location, canContinue);
    }

    /** 没有血条的道具必须确认空槽模板，且商店已回到常态。 */
    private async confirmSpecialBenchSlotEmpty(location: BenchLocation, canContinue: () => boolean): Promise<boolean> {
        const view = await this.bindCurrentGameView();
        if (!view) return false;
        const region = screenCapture.toAbsoluteRegion(benchSlotRegion[location]);
        let empty = 0;
        for (let attempt = 0; attempt < 4 && canContinue(); attempt++) {
            await sleep(180);
            if (!canContinue() || !await view.isCurrent()) return false;
            empty = await this.isBuyExpIconVisible() && await this.isBenchSlotEmpty(location, region) ? empty + 1 : 0;
            if (empty >= 2) return canContinue() && await view.isCurrent();
        }
        this.captureDiagnostic(`special-bench-${location}`);
        return false;
    }

    /**
     * 识别当前的连胜 / 连败
     * @description 看金币右边火焰图标的颜色（蓝色连败、橙色连胜、灰色没有），再识别旁边的次数
     * @returns 认不出来为 null
     */
    public async getStreak(): Promise<StreakInfo | null> {
        this.ensureInitialized();

        const mat = await screenCapture.captureGameRegionAsMat(this.hud.streakIconRegion);
        let bluePixels = 0;
        let orangePixels = 0;
        try {
            const channels = mat.channels();
            for (let i = 0; i < mat.data.length; i += channels) {
                const redMinusBlue = mat.data[i] - mat.data[i + 2];
                if (redMinusBlue < -STREAK_COLOR_DIFF) bluePixels++;
                if (redMinusBlue > STREAK_COLOR_DIFF) orangePixels++;
            }
        } finally {
            mat.delete();
        }

        if (Math.max(bluePixels, orangePixels) < STREAK_MIN_COLORED_PIXELS) {
            return { type: 'none', count: 0 };
        }

        const countRegion = screenCapture.toAbsoluteRegion(this.hud.streakCountRegion);
        const text = await ocrService.recognize(await screenCapture.captureRegionAsPng(countRegion, true), OcrWorkerType.GAME_STAGE);
        const count = parseInt(text.replace(/\D/g, ""), 10);

        if (Number.isNaN(count)) {
            logger.warn(`[TftOperator] 连胜 / 连败次数识别失败: "${text.trim()}"`, true);
            return null;
        }
        return { type: bluePixels > orangePixels ? 'loss' : 'win', count };
    }

    /**
     * 将装备穿戴给棋盘上的单位
     * @param equipSlotIndex 装备栏索引 (0-9)
     * @param boardLocation 棋盘目标位置 (如 "R1_C1")
     * @param jitterTarget 是否为失败后的重试；重试时给目标点加一点偏移
     * @description 将指定装备槽位的装备拖拽到棋盘上的指定位置。
     *              返回值只表示鼠标输入是否完整提交，装备是否真的穿上由调用方通过装备栏/棋子详情确认。
     * @returns 拖拽是否完整提交
     */
    public async equipToBoardUnit(
        equipSlotIndex: number,
        boardLocation: BoardLocation,
        jitterTarget = false
    ): Promise<boolean> {
        this.ensureInitialized();

        // 1. 获取装备槽位坐标
        // 装备索引 0-9 -> EQ_SLOT_1 ~ EQ_SLOT_10
        if (equipSlotIndex < 0 || equipSlotIndex > 9) {
            logger.error(`[TftOperator] 无效的装备槽位索引: ${equipSlotIndex} (只接受 0-9)`);
            return false;
        }

        const equipSlotKey = `EQ_SLOT_${equipSlotIndex + 1}` as keyof typeof equipmentSlot;
        const fromPoint = equipmentSlot[equipSlotKey];


        if (!fromPoint) {
            logger.error(`[TftOperator] 无效的装备槽位索引: ${equipSlotIndex}`);
            return false;
        }

        // 2. 获取棋盘目标位置坐标
        const targetPoint = fightBoardUnitPoint[boardLocation];

        if (!targetPoint) {
            logger.error(`[TftOperator] 无效的棋盘位置: ${boardLocation}`);
            return false;
        }

        logger.info(`[TftOperator] 穿装备: 槽位${equipSlotIndex}(${equipSlotKey}) -> ${boardLocation}`);

        // 3. 执行拖拽操作
        const toPoint = jitterTarget ? this.jitterPoint(targetPoint) : targetPoint;
        return mouseController.drag(fromPoint, toPoint, EQUIP_DRAG_OPTIONS);
    }

    /**
     * 【调试用】扫描棋盘和装备栏，随机挑一件装备穿给一个随机棋子，并检查有没有穿上
     * @description 装备穿上后拿不下来，所以一次只穿一件
     */
    public async equipRandomForDebug(): Promise<DebugEquipResult> {
        const units = (await this.getFightBoardInfo()).filter((unit): unit is BoardUnit => unit !== null);
        const candidates = units.filter(unit => unit.equips.length < 3);
        if (candidates.length === 0) {
            throw new Error(units.length === 0 ? "棋盘上没有识别到棋子" : "棋盘上的棋子都已经有 3 件装备");
        }

        const equips = await this.getEquipInfo();
        if (equips.length > 0 && equips.every(e => e.name === UNKNOWN_EQUIP_NAME)) {
            throw new Error("装备栏全部没认出来，请检查「发条鸟模式」开关和当前对局是否一致");
        }
        // equipId 为 "-1" 的是拆卸器、重铸器等道具，以及没认出来的装备，不能穿
        const wearable = equips.filter(equip => equip.equipId !== "-1");
        if (wearable.length === 0) {
            throw new Error(equips.length === 0 ? "装备栏为空" : `装备栏里没有能穿的装备：${equips.map(e => e.name).join("、")}`);
        }

        const pick = <T>(list: T[]): T => list[Math.floor(Math.random() * list.length)];
        const target = pick(candidates);
        const equip = pick(wearable);
        const equipIndex = Number(equip.slot.slice('SLOT_'.length)) - 1;

        logger.info(`[TftOperator] 随机穿装备: ${equip.name}(${equip.slot}) -> ${target.location} ${target.tftUnit.displayName}`);
        await this.equipToBoardUnit(equipIndex, target.location);

        // 等装备飞到棋子身上、装备栏重新排列
        await sleep(800);
        const countOf = (list: IdentifiedEquip[]) => list.filter(e => e.name === equip.name).length;
        const success = countOf(await this.getEquipInfo()) < countOf(equips);

        logger.info(`[TftOperator] 随机穿装备: ${success ? "已穿上" : "没有穿上，装备栏没有变化"}`);
        return { units, equips, equip, target, success };
    }
}

// ============================================================================
// 导出
// ============================================================================

/** TftOperator 单例实例 */
export const tftOperator = TftOperator.getInstance();
