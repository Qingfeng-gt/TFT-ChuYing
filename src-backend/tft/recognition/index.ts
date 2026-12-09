/**
 * @file 识别模块统一导出
 * @description 导出所有识别相关的服务和工具
 */

export { OcrService, ocrService, OcrWorkerType } from "./OcrService";
export { TemplateLoader, templateLoader } from "./TemplateLoader";
export { TemplateMatcher, templateMatcher } from "./TemplateMatcher";
export { ScreenCapture, screenCapture } from "./ScreenCapture";
export { gameGeometry, REFERENCE_CLIENT_SIZE } from "./GameGeometry";
export type { ClientRect } from "./GameGeometry";
export { nativeVision } from "./NativeVision";
export type { NativeFrame, NativePhase, NativeModalStatus, NativeShopStatus } from "./NativeVision";
