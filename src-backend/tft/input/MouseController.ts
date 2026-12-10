/**
 * @file 鼠标控制器
 * @description 封装 nut-js 的鼠标操作，提供游戏内点击功能
 * @author TFT-ChuYing
 */

import { Button, getActiveWindow, mouse, Point, providerRegistry } from "@nut-tree-fork/nut-js";
import { logger } from "../../utils/Logger";
import { sleep } from "../../utils/HelperTools";
import { SimplePoint } from "../../TFTProtocol";
import { gameGeometry, REFERENCE_CLIENT_SIZE } from "../recognition/GameGeometry";
import { type ScreenRect, TFT_WINDOW_TITLE, tftWindowLocator } from "../../utils/TftWindowLocator";

/**
 * 鼠标按键类型枚举
 * @description 对外暴露的按键类型，避免上层模块直接依赖 nut-js 的 Button 枚举
 *              使用枚举而非字符串字面量，提供更好的 IDE 智能提示和类型安全
 */
export enum MouseButtonType {
    /** 鼠标左键 */
    LEFT = 'left',
    /** 鼠标右键 */
    RIGHT = 'right',
}

/**
 * 将 MouseButtonType 枚举映射为 nut-js 的 Button 枚举
 * @param button 鼠标按键枚举值
 * @returns nut-js Button 枚举值
 */
function toNutButton(button: MouseButtonType): Button {
    return button === MouseButtonType.RIGHT ? Button.RIGHT : Button.LEFT;
}

/**
 * 鼠标操作配置
 */
const MOUSE_CONFIG = {
    /** 移动后等待时间 (ms) */
    MOVE_DELAY: 10,
    /** 点击后等待时间 (ms) */
    CLICK_DELAY: 20,
    /** 拖拽前等待时间 (ms) - 确保游戏识别到鼠标在棋子上，游戏25帧约40ms/帧 */
    PRE_DRAG_DELAY: 100,
} as const;

/** 游戏的一帧 (ms)，按 30 帧算 */
export const FRAME_MS = 34;

/**
 * 棋子拖拽的默认节奏
 * @description 按下后至少按住 3 帧，再分 5 步移动（约 100ms），避免一次瞬移被客户端漏掉
 */
const DEFAULT_DRAG_OPTIONS: Required<DragOptions> = {
    hoverDelay: MOUSE_CONFIG.PRE_DRAG_DELAY,
    holdDelay: FRAME_MS * 3,
    moveSteps: 5,
    stepDelay: 20,
    moveDelay: 100,
};

/** 拖拽的节奏 */
export interface DragOptions {
    /** 按下之前在起点悬停的时间 (ms) */
    hoverDelay?: number;
    /** 按下之后、开始移动之前按住的时间 (ms)，确保游戏识别到拖拽开始 */
    holdDelay?: number;
    /** 从起点移动到终点分成几步；1 表示直接跳过去 */
    moveSteps?: number;
    /** 每一步之间等待的时间 (ms)，总移动时间约 moveSteps * stepDelay */
    stepDelay?: number;
    /** 到达终点之后、松开之前等待的时间 (ms) */
    moveDelay?: number;
}

/**
 * 拖装备用的节奏
 * @description 虚幻客户端的装备要悬停、按住一会儿才会被拿起来
 */
export const EQUIP_DRAG_OPTIONS: DragOptions = {
    hoverDelay: 300,
    holdDelay: 300,
    moveSteps: 10,
    stepDelay: 15,
    moveDelay: 150,
};

/**
 * 鼠标控制器
 * @description 单例模式，封装所有鼠标操作
 * 
 * 功能：
 * - 移动鼠标到指定位置
 * - 执行左键/右键点击
 * - 支持游戏窗口坐标偏移计算
 */
export class MouseController {
    private static instance: MouseController;

    /** 游戏窗口基准点 (左上角坐标) */
    private gameWindowOrigin: SimplePoint | null = null;

    private constructor() {}

    /**
     * 获取 MouseController 单例
     */
    public static getInstance(): MouseController {
        if (!MouseController.instance) {
            MouseController.instance = new MouseController();
        }
        return MouseController.instance;
    }

    /**
     * 设置游戏窗口基准点
     * @param origin 游戏窗口左上角坐标
     */
    public setGameWindowOrigin(origin: SimplePoint): void {
        this.gameWindowOrigin = origin;
        logger.info(`[MouseController] 游戏窗口基准点已设置: (${origin.x}, ${origin.y})`);
    }

    /**
     * 获取游戏窗口基准点
     */
    public getGameWindowOrigin(): SimplePoint | null {
        return this.gameWindowOrigin;
    }

    /**
     * 检查是否已初始化
     */
    public isInitialized(): boolean {
        return gameGeometry.isReady || this.gameWindowOrigin !== null;
    }

    /**
     * 参考坐标 → 屏幕绝对坐标
     * @description 优先使用 GameGeometry 按实际客户区缩放；未初始化几何信息时退回旧的原点偏移
     */
    private toScreenPoint(offset: SimplePoint): SimplePoint {
        if (gameGeometry.isReady) return gameGeometry.toScreenPoint(offset);
        if (!this.gameWindowOrigin) {
            throw new Error("[MouseController] 尚未设置游戏窗口基准点，请先调用 setGameWindowOrigin()");
        }
        return { x: this.gameWindowOrigin.x + offset.x, y: this.gameWindowOrigin.y + offset.y };
    }

    /** 按指定客户区把参考坐标换算成屏幕绝对坐标（拖拽时用实时矩形，避免窗口刚移动后坐标过期） */
    private toScreenPointInRect(offset: SimplePoint, rect: ScreenRect): SimplePoint {
        const scaleX = rect.width / REFERENCE_CLIENT_SIZE.width;
        const scaleY = rect.height / REFERENCE_CLIENT_SIZE.height;
        return {
            x: rect.left + Math.round(offset.x * scaleX),
            y: rect.top + Math.round(offset.y * scaleY),
        };
    }

    /**
     * 拖拽前记录游戏窗口状态
     * @description 只有 TFT 在前台时才允许注入输入；返回的快照可以在按下前、松开前再次校验，
     *              避免窗口被抢焦点或中途移动时把鼠标事件送到别的窗口上。
     * @returns 窗口快照；游戏不在前台或读取失败时返回 null
     */
    private async captureDragGuard(): Promise<{
        clientRect: ScreenRect;
        isCurrent: () => Promise<boolean>;
    } | null> {
        try {
            const active = await getActiveWindow();
            // nut-js 的 Window.title 是异步属性，必须 await 后再 trim
            const title = (await active.title).trim();
            if (title !== TFT_WINDOW_TITLE) {
                logger.warn(`[MouseController] 拖拽已取消：前台窗口不是云顶之弈（${title || '未知'}）`);
                return null;
            }

            const clientRect = await tftWindowLocator.getClientRect();
            const isCurrent = async (): Promise<boolean> => {
                try {
                    const current = await getActiveWindow();
                    if ((await current.title).trim() !== TFT_WINDOW_TITLE) return false;
                    const currentRect = await tftWindowLocator.getClientRect();
                    return currentRect.left === clientRect.left &&
                        currentRect.top === clientRect.top &&
                        currentRect.width === clientRect.width &&
                        currentRect.height === clientRect.height;
                } catch {
                    return false;
                }
            };

            return { clientRect, isCurrent };
        } catch (e: any) {
            logger.warn(`[MouseController] 无法确认游戏窗口状态，拖拽已取消: ${e?.message ?? e}`);
            return null;
        }
    }

    /**
     * 沿起点到终点分步移动鼠标
     * @description 用 smoothstep 缓动，靠近终点时步子更密，落点更准；每步之间显式等待，
     *              保证客户端能收到多次 mousemove，而不是按下后一次瞬移。
     */
    private async moveDragPath(from: Point, to: Point, steps: number, stepDelay: number): Promise<void> {
        const totalSteps = Math.max(1, Math.floor(steps));
        const delay = Math.max(0, Math.round(stepDelay));
        for (let i = 1; i <= totalSteps; i++) {
            const t = i / totalSteps;
            const eased = t * t * (3 - 2 * t);
            await mouse.setPosition(new Point(
                Math.round(from.x + (to.x - from.x) * eased),
                Math.round(from.y + (to.y - from.y) * eased),
            ));
            if (i < totalSteps && delay > 0) await sleep(delay);
        }
    }

    /**
     * 在游戏窗口内点击指定位置
     * @description 自动将游戏内相对坐标转换为屏幕绝对坐标
     * @param offset 相对于游戏窗口左上角的偏移坐标
     * @param button 鼠标按键类型 (默认 MouseButtonType.LEFT)
     * @throws 如果未初始化游戏窗口基准点
     */
    public async clickAt(offset: SimplePoint, button: MouseButtonType = MouseButtonType.LEFT): Promise<void> {
        const screenPoint = this.toScreenPoint(offset);

        // 计算屏幕绝对坐标
        const target = new Point(screenPoint.x, screenPoint.y);

        logger.debug(
            `[MouseController] 点击: (Origin: ${this.gameWindowOrigin?.x ?? 0},${this.gameWindowOrigin?.y ?? 0}) + ` +
            `(Offset: ${offset.x},${offset.y}) -> (Target: ${target.x},${target.y})`
        );

        try {
            await mouse.move([target]);

            await sleep(MOUSE_CONFIG.MOVE_DELAY);
            await this.pressAndRelease(toNutButton(button));
            await sleep(MOUSE_CONFIG.CLICK_DELAY);
        } catch (e: any) {
            logger.error(`[MouseController] 鼠标点击失败: ${e.message}`);
            throw e;
        }
    }

    /**
     * 在游戏窗口内快速点击指定位置，按游戏的帧来计时
     * @description 悬停 1 帧、按住 2 帧就抬起，抬起后不等待，适合连续点很多个位置。
     *              直接用底层的按键接口，跳过 nut-js 每次按下、抬起前的 autoDelayMs（默认 100ms）
     * @param offset 相对于游戏窗口左上角的偏移坐标
     * @param button 鼠标按键类型
     */
    public async clickInFrames(offset: SimplePoint, button: MouseButtonType): Promise<void> {
        await this.holdAt(offset, button, () => sleep(FRAME_MS * 2));
    }

    /**
     * 在游戏窗口内指定位置按住鼠标，做完 action 再抬起
     * @param offset 相对于游戏窗口左上角的偏移坐标
     * @param button 鼠标按键类型
     * @param action 按住期间要做的事
     * @returns action 的结果
     */
    public async holdAt<T>(offset: SimplePoint, button: MouseButtonType, action: () => Promise<T>): Promise<T> {
        const nutButton = toNutButton(button);
        const mouseProvider = providerRegistry.getMouse();
        const screenPoint = this.toScreenPoint(offset);
        const target = new Point(screenPoint.x, screenPoint.y);

        try {
            await mouse.move([target]);
            await sleep(FRAME_MS);

            await mouseProvider.pressButton(nutButton);
            try {
                return await action();
            } finally {
                // 抬起失败再试一次，避免按键一直卡在按下状态
                await mouseProvider.releaseButton(nutButton).catch(() => mouseProvider.releaseButton(nutButton));
            }
        } catch (e: any) {
            logger.error(`[MouseController] 鼠标点击失败: ${e.message}`);
            throw e;
        }
    }

    /**
     * 按下并抬起鼠标按键
     * @description 不用 mouse.click()：它把按下和抬起连着发出去，中间没有间隔。虚幻客户端的界面按钮能响应，
     *              但场景里的操作（右键查看棋子、右键移动小小英雄）要在某一帧看到键是按着的，
     *              两个事件落在同一帧里就会被漏掉。
     *              nut-js 的 pressButton / releaseButton 各自会先等 autoDelayMs（默认 100ms），
     *              所以按住的时间约 100ms，不需要再额外等待
     */
    private async pressAndRelease(button: Button): Promise<void> {
        await mouse.pressButton(button);
        try {
            await mouse.releaseButton(button);
        } catch (e) {
            // 抬起失败再试一次，避免按键一直卡在按下状态
            await mouse.releaseButton(button);
            throw e;
        }
    }

    /**
     * 在游戏窗口内双击指定位置
     * @description 用于需要双击的操作 (如购买棋子时为了确保成功)
     * @param offset 相对于游戏窗口左上角的偏移坐标
     * @param button 鼠标按键类型 (默认 MouseButtonType.LEFT)
     * @param interval 两次点击之间的间隔 (ms)
     */
    public async doubleClickAt(
        offset: SimplePoint,
        button: MouseButtonType = MouseButtonType.LEFT,
        interval: number = 50
    ): Promise<void> {
        await this.clickAt(offset, button);
        await sleep(interval);
        await this.clickAt(offset, button);
    }

    /**
     * 移动鼠标到指定位置 (不点击)
     * @param offset 相对于游戏窗口左上角的偏移坐标
     */
    public async moveTo(offset: SimplePoint): Promise<void> {
        const screenPoint = this.toScreenPoint(offset);
        const target = new Point(screenPoint.x, screenPoint.y);

        try {
            await mouse.move([target]);
            await sleep(MOUSE_CONFIG.MOVE_DELAY);
        } catch (e: any) {
            logger.error(`[MouseController] 鼠标移动失败: ${e.message}`);
            throw e;
        }
    }

    /**
     * 在屏幕绝对坐标点击
     * @description 用于不需要游戏窗口偏移的场景
     * @param position 屏幕绝对坐标
     * @param button 鼠标按键类型 (默认 MouseButtonType.LEFT)
     */
    public async clickAtAbsolute(position: SimplePoint, button: MouseButtonType = MouseButtonType.LEFT): Promise<void> {
        try {
            // nut-js mouse.move expects Point[]
            const target = new Point(position.x, position.y);

            await mouse.move([target]);

            await sleep(MOUSE_CONFIG.MOVE_DELAY);
            await this.pressAndRelease(toNutButton(button));
            await sleep(MOUSE_CONFIG.CLICK_DELAY);
        } catch (e: any) {
            logger.error(`[MouseController] 鼠标点击失败: ${e.message}`);
            throw e;
        }
    }

    /**
     * 拖拽操作：从起点拖动到终点
     * @description 用于移动棋子（从备战席到棋盘、棋盘内调整位置等）
     *              TFT 中拖拽棋子的操作流程：
     *              1. 移动鼠标到起点
     *              2. 按下左键
     *              3. 分多步移动到终点
     *              4. 释放左键
     *
     *              按下前和松开前都会校验 TFT 仍在前台、客户区没有移动；
     *              校验失败时不会继续注入输入，并会确保释放左键，避免鼠标卡在按下状态。
     *
     * @param from 起点坐标（相对于游戏窗口）
     * @param to 终点坐标（相对于游戏窗口）
     * @param options 拖拽的节奏，默认适合拖棋子
     * @returns 是否完整提交了这次拖拽（窗口失焦/移动或校验失败时为 false）
     */
    public async drag(
        from: SimplePoint,
        to: SimplePoint,
        options: DragOptions = {}
    ): Promise<boolean> {
        const hoverDelay = options.hoverDelay ?? DEFAULT_DRAG_OPTIONS.hoverDelay;
        const holdDelay = options.holdDelay ?? DEFAULT_DRAG_OPTIONS.holdDelay;
        const moveSteps = options.moveSteps ?? DEFAULT_DRAG_OPTIONS.moveSteps;
        const stepDelay = options.stepDelay ?? DEFAULT_DRAG_OPTIONS.stepDelay;
        const moveDelay = options.moveDelay ?? DEFAULT_DRAG_OPTIONS.moveDelay;

        // 先确认游戏在前台，再移动鼠标，避免把光标移到别的窗口上
        const guard = await this.captureDragGuard();
        if (!guard) return false;

        // 用实时客户区换算坐标：窗口刚移动过时，缓存的 GameGeometry 可能还没同步
        const fromScreen = this.toScreenPointInRect(from, guard.clientRect);
        const toScreen = this.toScreenPointInRect(to, guard.clientRect);

        // 计算屏幕绝对坐标
        const fromAbs = new Point(fromScreen.x, fromScreen.y);
        const toAbs = new Point(toScreen.x, toScreen.y);

        logger.info(
            `[MouseController] 拖拽: (${from.x},${from.y}) -> (${to.x},${to.y})` +
            `，${moveSteps} 步 / 每步 ${stepDelay}ms`
        );

        const provider = providerRegistry.getMouse();
        let pressed = false;
        try {
            await mouse.move([fromAbs]);
            // 等待游戏识别鼠标位置（游戏25帧，需要足够时间识别棋子悬停）
            await sleep(hoverDelay);

            // 悬停期间可能被用户切走窗口，按下前再确认一次
            if (!(await guard.isCurrent())) {
                logger.warn("[MouseController] 拖拽已取消：等待拾取期间游戏窗口失去前台或发生移动");
                return false;
            }

            // 2. 按下左键（不释放）
            pressed = true;
            await provider.pressButton(Button.LEFT);
            await sleep(holdDelay);

            // 3. 分步移动到终点，确保客户端收到多次 mousemove
            if (!(await guard.isCurrent())) {
                logger.warn("[MouseController] 拖拽已取消：按住期间游戏窗口失去前台或发生移动");
                return false;
            }
            await this.moveDragPath(fromAbs, toAbs, moveSteps, stepDelay);
            await sleep(moveDelay);

            // 4. 松开前再确认一次；即使窗口已变化也会在 finally 里释放左键
            const submitted = await guard.isCurrent();
            if (!submitted) {
                logger.warn("[MouseController] 拖拽期间游戏窗口失去前台或发生移动，结果可能无效");
            }
            logger.debug("[MouseController] 拖拽完成");
            return submitted;
        } catch (e: any) {
            logger.error(`[MouseController] 拖拽失败: ${e.message}`);
            throw e;
        } finally {
            // 无论成功、取消还是异常，都确保左键被释放
            if (pressed) {
                try {
                    await provider.releaseButton(Button.LEFT);
                } catch {
                    // 抬起失败再试一次，避免按键一直卡在按下状态
                    try { await provider.releaseButton(Button.LEFT); } catch { /* 忽略 */ }
                }
            }
        }
    }
}

/** MouseController 单例导出 */
export const mouseController = MouseController.getInstance();
