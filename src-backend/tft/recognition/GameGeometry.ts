/**
 * 游戏画面坐标空间
 *
 * 所有识别点位、模板区域和鼠标操作都按 1280×720 的参考坐标书写。
 * 实际游戏窗口可能是 1920×1080 等 16:9 尺寸：
 *   - 截图时把屏幕区域按参考坐标缩放后截取，再把结果归一化回参考尺寸做识别；
 *   - 鼠标操作时把参考坐标缩放到实际客户区。
 *
 * 这样原版识别代码不用改坐标，也能在任意 16:9 分辨率下工作。
 */

import type { SimplePoint } from '../../TFTProtocol';
import type { SimpleRegion } from '../types';

/** 参考客户区尺寸（所有点位和模板的坐标系） */
export const REFERENCE_CLIENT_SIZE = { width: 1280, height: 720 } as const;

/** 屏幕上的客户区矩形（物理像素） */
export interface ClientRect {
    left: number;
    top: number;
    width: number;
    height: number;
}

class GameGeometry {
    private rect: ClientRect | null = null;

    /** 更新游戏客户区；每次定位窗口时调用 */
    setClientRect(rect: ClientRect): void {
        if (!Number.isFinite(rect.left) || !Number.isFinite(rect.top) ||
            !(rect.width > 0) || !(rect.height > 0)) {
            throw new Error(`无效的游戏客户区: ${JSON.stringify(rect)}`);
        }
        this.rect = {left: rect.left, top: rect.top, width: rect.width, height: rect.height};
    }

    reset(): void {
        this.rect = null;
    }

    get isReady(): boolean {
        return this.rect !== null;
    }

    get clientRect(): ClientRect | null {
        return this.rect ? {...this.rect} : null;
    }

    /** 实际客户区 / 参考客户区的横向比例 */
    get scaleX(): number {
        return this.rect ? this.rect.width / REFERENCE_CLIENT_SIZE.width : 1;
    }

    /** 实际客户区 / 参考客户区的纵向比例 */
    get scaleY(): number {
        return this.rect ? this.rect.height / REFERENCE_CLIENT_SIZE.height : 1;
    }

    /** 参考坐标 → 屏幕绝对坐标 */
    toScreenPoint(point: SimplePoint): SimplePoint {
        if (!this.rect) throw new Error('尚未设置游戏客户区');
        return {
            x: this.rect.left + Math.round(point.x * this.scaleX),
            y: this.rect.top + Math.round(point.y * this.scaleY),
        };
    }

    /** 参考区域 → 屏幕绝对区域 */
    toScreenRegion(region: SimpleRegion): ClientRect {
        if (!this.rect) throw new Error('尚未设置游戏客户区');
        const left = this.rect.left + Math.round(region.leftTop.x * this.scaleX);
        const top = this.rect.top + Math.round(region.leftTop.y * this.scaleY);
        const right = this.rect.left + Math.round(region.rightBottom.x * this.scaleX);
        const bottom = this.rect.top + Math.round(region.rightBottom.y * this.scaleY);
        return {
            left,
            top,
            width: Math.max(1, right - left),
            height: Math.max(1, bottom - top),
        };
    }

    /** 屏幕绝对坐标 → 参考坐标（例如调试或输入校验时） */
    toReferencePoint(point: SimplePoint): SimplePoint {
        if (!this.rect) throw new Error('尚未设置游戏客户区');
        return {
            x: Math.round((point.x - this.rect.left) / this.scaleX),
            y: Math.round((point.y - this.rect.top) / this.scaleY),
        };
    }

    /**
     * 把屏幕上实际截到的区域换算回参考尺寸
     * @returns 参考尺寸；未初始化时返回 null
     */
    referenceSizeFor(screenWidth: number, screenHeight: number): {width: number; height: number} | null {
        if (!this.rect || screenWidth <= 0 || screenHeight <= 0) return null;
        return {
            width: Math.max(1, Math.round(screenWidth / this.scaleX)),
            height: Math.max(1, Math.round(screenHeight / this.scaleY)),
        };
    }

    /** 客户区是否接近 16:9（原生引擎要求 16:9 标准布局） */
    matches16x9(tolerance = 32): boolean {
        if (!this.rect) return false;
        return Math.abs(this.rect.width * 9 - this.rect.height * 16) <= tolerance;
    }

    /** 原生引擎要求的最小画面宽度 */
    hasNativeMinimumSize(): boolean {
        return !!this.rect && this.rect.width >= 960;
    }
}

/** 全局坐标空间单例 */
export const gameGeometry = new GameGeometry();
