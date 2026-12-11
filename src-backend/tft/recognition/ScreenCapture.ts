/**
 * @file 截图服务
 * @description 封装屏幕截图和图像预处理功能
 * @author TFT-ChuYing
 */

import { Region, screen as nutScreen } from "@nut-tree-fork/nut-js";
import sharp from "sharp";
import cv from "@techstark/opencv-js";
import { SimpleRegion } from "../types";
import { SimplePoint } from "../../TFTProtocol";
import { gameGeometry } from "./GameGeometry";

/**
 * OCR 预处理选项
 * @description 不传时使用默认流程：亮度灰度 + 阈值 160
 */
export interface OcrPreprocessOptions {
    /**
     * 灰度方式
     * - luminance：普通亮度灰度（默认）
     * - minChannel：取 RGB 三个通道的最小值。白色文字保持亮，彩色图标 / 背景会变暗，
     *   用于去掉紧挨着数字的彩色图标（如 S18 金币数字左边的金币图标，会被识别成 "7"）
     */
    grayscale?: 'luminance' | 'minChannel';
    /** 二值化阈值，默认 160；文字较暗时（如 S18 的经验值 "4/20"）需要调低 */
    threshold?: number;
}

/** 默认二值化阈值 */
const DEFAULT_OCR_THRESHOLD = 160;

/**
 * 截图服务
 * @description 单例模式，提供屏幕截图和图像处理功能
 * 
 * 功能：
 * - 区域截图并转换为 PNG Buffer
 * - 针对 OCR 的图像预处理 (放大、灰度、二值化)
 * - 截图转换为 OpenCV Mat
 * - 游戏坐标到屏幕坐标的转换
 */
export class ScreenCapture {
    private static instance: ScreenCapture;

    /** 游戏窗口基准点 (左上角坐标) */
    private gameWindowOrigin: SimplePoint | null = null;

    private constructor() {}

    /**
     * 获取 ScreenCapture 单例
     */
    public static getInstance(): ScreenCapture {
        if (!ScreenCapture.instance) {
            ScreenCapture.instance = new ScreenCapture();
        }
        return ScreenCapture.instance;
    }

    /**
     * 设置游戏窗口基准点
     * @param origin 游戏窗口左上角坐标
     */
    public setGameWindowOrigin(origin: SimplePoint): void {
        this.gameWindowOrigin = origin;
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

    // ========== 坐标转换 ==========

    /**
     * 将游戏内相对区域转换为屏幕绝对区域
     * @description 按实际客户区 / 1280×720 的比例缩放；未设置几何信息时退回旧的原点偏移
     * @param simpleRegion 游戏内相对区域定义
     * @returns nut-js Region 对象
     * @throws 如果未初始化游戏窗口基准点
     */
    public toAbsoluteRegion(simpleRegion: SimpleRegion): Region {
        if (gameGeometry.isReady) {
            const rect = gameGeometry.toScreenRegion(simpleRegion);
            return new Region(rect.left, rect.top, rect.width, rect.height);
        }
        if (!this.gameWindowOrigin) {
            throw new Error("[ScreenCapture] 尚未设置游戏窗口基准点");
        }

        return new Region(
            this.gameWindowOrigin.x + simpleRegion.leftTop.x,
            this.gameWindowOrigin.y + simpleRegion.leftTop.y,
            simpleRegion.rightBottom.x - simpleRegion.leftTop.x,
            simpleRegion.rightBottom.y - simpleRegion.leftTop.y
        );
    }

    // ========== 截图方法 ==========

    /**
     * 截取指定区域并输出为 PNG Buffer
     * @param region nut-js Region 对象 (屏幕绝对坐标)
     * @param forOCR 是否针对 OCR 进行预处理
     * @param ocrOptions OCR 预处理选项（仅 forOCR=true 时生效），不传时与原流程一致
     * @returns PNG 格式的 Buffer
     */
    public async captureRegionAsPng(region: Region, forOCR: boolean = true, ocrOptions: OcrPreprocessOptions = {}): Promise<Buffer> {
        const screenshot = await nutScreen.grabRegion(region);

        // nut-js 返回 BGRA，需要先转换为 RGBA，否则颜色会偏/颠倒
        const mat = new cv.Mat(screenshot.height, screenshot.width, cv.CV_8UC4);
        mat.data.set(new Uint8Array(screenshot.data));
        cv.cvtColor(mat, mat, cv.COLOR_BGRA2RGBA);

        try {
            // 拷贝一份 RGBA Buffer 供 sharp 使用，避免 mat.delete() 释放内存后被引用
            let rgbaBuffer: Buffer = Buffer.from(mat.data);
            let width = screenshot.width;
            let height = screenshot.height;

            // 任意分辨率支持：先把截图归一化回 1280×720 参考尺寸，
            // 后面的 OCR/模板匹配坐标就仍然按参考尺寸计算。
            const reference = gameGeometry.referenceSizeFor(width, height);
            if (reference && (reference.width !== width || reference.height !== height)) {
                rgbaBuffer = await sharp(rgbaBuffer, {
                    raw: { width, height, channels: 4 },
                }).resize({
                    width: reference.width,
                    height: reference.height,
                    kernel: "lanczos3",
                }).raw().toBuffer();
                width = reference.width;
                height = reference.height;
            }

            let pipeline = sharp(rgbaBuffer, {
                raw: {
                    width,
                    height,
                    channels: 4, // RGBA
                },
            });

            if (forOCR) {
                // OCR 专用流程：放大 + 灰度 + 二值化 + 锐化
                const threshold = ocrOptions.threshold ?? DEFAULT_OCR_THRESHOLD;

                if (ocrOptions.grayscale === 'minChannel') {
                    // 先按 RGB 最小值转成单通道，再走同样的放大和二值化
                    const pixelCount = width * height;
                    const minChannel = Buffer.alloc(pixelCount);
                    for (let i = 0; i < pixelCount; i++) {
                        const offset = i * 4;
                        minChannel[i] = Math.min(rgbaBuffer[offset], rgbaBuffer[offset + 1], rgbaBuffer[offset + 2]);
                    }
                    pipeline = sharp(minChannel, {
                        raw: { width, height, channels: 1 },
                    });
                }

                pipeline = pipeline.resize({
                    width: Math.round(width * 3),
                    height: Math.round(height * 3),
                    kernel: "lanczos3",
                });
                if (ocrOptions.grayscale !== 'minChannel') {
                    pipeline = pipeline.grayscale();
                }
                pipeline = pipeline
                    .normalize()
                    .threshold(threshold)
                    .sharpen();
            }
            // 非 OCR 场景保持原图，不做任何处理

            return await pipeline.toFormat("png").toBuffer();
        } finally {
            mat.delete();
        }
    }


    /**
     * 截取游戏内相对区域并输出为 PNG Buffer
     * @param simpleRegion 游戏内相对区域定义
     * @param forOCR 是否针对 OCR 进行预处理
     * @param ocrOptions OCR 预处理选项（仅 forOCR=true 时生效）
     * @returns PNG 格式的 Buffer
     */
    public async captureGameRegionAsPng(simpleRegion: SimpleRegion, forOCR: boolean = true, ocrOptions: OcrPreprocessOptions = {}): Promise<Buffer> {
        const absoluteRegion = this.toAbsoluteRegion(simpleRegion);
        return this.captureRegionAsPng(absoluteRegion, forOCR, ocrOptions);
    }

    /**
     * 截取指定区域并归一化为 1280×720 的 PNG
     * @description 数据采集专用：不依赖 gameGeometry 是否已初始化，也不做 OCR 预处理，
     *              固定输出参考坐标系尺寸，供 board-pilot 等原生程序读取。
     */
    public async captureRegionAsReferencePng(
        region: Region,
        width = 1280,
        height = 720,
    ): Promise<Buffer> {
        const screenshot = await nutScreen.grabRegion(region);
        const mat = new cv.Mat(screenshot.height, screenshot.width, cv.CV_8UC4);
        mat.data.set(new Uint8Array(screenshot.data));

        try {
            cv.cvtColor(mat, mat, cv.COLOR_BGRA2RGBA);
            const rgbaBuffer = Buffer.from(mat.data);
            let pipeline = sharp(rgbaBuffer, {
                raw: { width: screenshot.width, height: screenshot.height, channels: 4 },
            });
            if (screenshot.width !== width || screenshot.height !== height) {
                pipeline = pipeline.resize({
                    width,
                    height,
                    fit: 'fill',
                    kernel: 'lanczos3',
                });
            }
            return await pipeline.png().toBuffer();
        } finally {
            mat.delete();
        }
    }

    /**
     * 截取指定区域并转换为 OpenCV Mat
     * @description 用于模板匹配，自动进行 BGRA -> RGB 颜色转换
     * @param region nut-js Region 对象 (屏幕绝对坐标)
     * @returns OpenCV Mat 对象 (RGB 3 通道)
     */
    public async captureRegionAsMat(region: Region): Promise<cv.Mat> {
        const screenshot = await nutScreen.grabRegion(region);

        // 创建 4 通道 Mat
        const mat = new cv.Mat(screenshot.height, screenshot.width, cv.CV_8UC4);
        mat.data.set(new Uint8Array(screenshot.data));

        // BGRA -> RGB 颜色转换 (nut-js 返回的是 BGRA 格式)
        cv.cvtColor(mat, mat, cv.COLOR_BGRA2RGB);

        // 任意分辨率支持：归一化回 1280×720 参考尺寸，模板匹配才能继续用原模板
        const reference = gameGeometry.referenceSizeFor(mat.cols, mat.rows);
        if (reference && (reference.width !== mat.cols || reference.height !== mat.rows)) {
            const resized = new cv.Mat();
            try {
                cv.resize(mat, resized, new cv.Size(reference.width, reference.height), 0, 0, cv.INTER_LINEAR);
                return resized;
            } finally {
                mat.delete();
            }
        }

        return mat;
    }

    /**
     * 截取游戏内相对区域并转换为 OpenCV Mat
     * @param simpleRegion 游戏内相对区域定义
     * @returns OpenCV Mat 对象 (RGB 3 通道)
     */
    public async captureGameRegionAsMat(simpleRegion: SimpleRegion): Promise<cv.Mat> {
        const absoluteRegion = this.toAbsoluteRegion(simpleRegion);
        return this.captureRegionAsMat(absoluteRegion);
    }

    // ========== 图像转换工具 ==========

    /**
     * 将 PNG Buffer 转换为 OpenCV Mat (RGBA 4 通道)
     * @param pngBuffer PNG 格式的 Buffer
     * @returns OpenCV Mat 对象 (RGBA 4 通道)
     */
    public async pngBufferToMat(pngBuffer: Buffer): Promise<cv.Mat> {
        const { data, info } = await sharp(pngBuffer)
            .ensureAlpha()
            .raw()
            .toBuffer({ resolveWithObject: true });

        const mat = cv.matFromImageData({
            data: new Uint8Array(data),
            width: info.width,
            height: info.height,
        });

        return mat;
    }

    /**
     * 将 OpenCV Mat 转换为 PNG Buffer
     * @param mat OpenCV Mat 对象
     * @param channels 通道数 (3 或 4)
     * @returns PNG 格式的 Buffer
     */
    public async matToPngBuffer(mat: cv.Mat, channels: 3 | 4 = 4): Promise<Buffer> {
        return await sharp(mat.data, {
            raw: {
                width: mat.cols,
                height: mat.rows,
                channels,
            },
        })
            .png()
            .toBuffer();
    }
}

/** ScreenCapture 单例导出 */
export const screenCapture = ScreenCapture.getInstance();
