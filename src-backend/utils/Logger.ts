/**
 * 日志服务
 * @module Logger
 * @description 统一的日志管理器，支持前后端同步输出
 *
 * 功能特性：
 * - 多级别日志 (debug, info, warn, error)
 * - 时间戳支持
 * - 前端实时推送
 * - 后端控制台输出
 */

import { BrowserWindow, app } from "electron";
import * as fs from "fs";
import * as path from "path";

/**
 * 日志级别枚举
 */
export type LogLevel = "debug" | "info" | "warn" | "error";

/**
 * 日志级别优先级映射
 * @description 数值越大，级别越高
 */
const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
    debug: 0,
    info: 1,
    warn: 2,
    error: 3,
};

/**
 * 日志级别对应的控制台颜色
 */
const LOG_LEVEL_COLORS: Record<LogLevel, string> = {
    debug: "\x1b[36m", // 青色
    info: "\x1b[32m",  // 绿色
    warn: "\x1b[33m",  // 黄色
    error: "\x1b[31m", // 红色
};

/** 颜色重置码 */
const COLOR_RESET = "\x1b[0m";

/**
 * Logger 类
 * @description 单例模式的日志管理器
 */
class Logger {
    private static instance: Logger | null = null;
    private window: BrowserWindow | undefined;

    /** 当前日志级别，低于此级别的日志不会输出 */
    private minLevel: LogLevel = "debug";

    /** 是否启用时间戳 */
    private enableTimestamp: boolean = true;

    /** 当前对局日志文件的写入流；null 表示没有开启每局日志导出 */
    private gameLogStream: fs.WriteStream | null = null;

    /** 当前对局日志文件路径（用于设置页展示/打开目录） */
    private gameLogFilePath: string | null = null;

    /** 当前对局日志开始时间（用于页脚统计） */
    private gameLogStartedAt: number | null = null;
    private gameDiagnostics: { count: number; lastAt: number; busy: boolean } | null = null;

    /** 每局日志目录名（放在 Electron userData 下） */
    private static readonly GAME_LOG_DIR_NAME = "game-logs";

    private static readonly MAX_GAME_SCREENSHOTS = 40;
    private static readonly GAME_SCREENSHOT_INTERVAL_MS = 2_000;
    /** 最多保留的对局档案数（包括旧版平铺日志） */
    private static readonly MAX_GAME_LOG_FILES = 50;

    /**
     * 获取 Logger 单例
     */
    public static getInstance(): Logger {
        if (!Logger.instance) {
            Logger.instance = new Logger();
        }
        return Logger.instance;
    }

    private constructor() {}

    /**
     * 初始化 Logger
     * @param window Electron BrowserWindow 实例，用于向前端推送日志
     */
    public init(window: BrowserWindow): void {
        this.window = window;
    }

    /**
     * 设置最低日志级别
     * @param level 日志级别
     */
    public setMinLevel(level: LogLevel): void {
        this.minLevel = level;
    }

    /**
     * 设置是否启用时间戳
     * @param enable 是否启用
     */
    public setTimestampEnabled(enable: boolean): void {
        this.enableTimestamp = enable;
    }

    /**
     * 格式化时间戳
     * @returns 格式化的时间字符串 [HH:MM:SS.mmm]
     */
    private getTimestamp(now: Date = new Date()): string {
        if (!this.enableTimestamp) return "";
        return `[${this.formatClock(now)}]`;
    }

    /** 格式化时分秒毫秒（不带方括号） */
    private formatClock(now: Date): string {
        const hours = now.getHours().toString().padStart(2, "0");
        const minutes = now.getMinutes().toString().padStart(2, "0");
        const seconds = now.getSeconds().toString().padStart(2, "0");
        const ms = now.getMilliseconds().toString().padStart(3, "0");
        return `${hours}:${minutes}:${seconds}.${ms}`;
    }

    /** 格式化本地日期 YYYY-MM-DD */
    private formatDate(now: Date): string {
        return now.getFullYear() +
            "-" + String(now.getMonth() + 1).padStart(2, "0") +
            "-" + String(now.getDate()).padStart(2, "0");
    }

    // ============================================================================
    // 每局日志文件
    // ============================================================================

    /** 获取每局日志目录（不保证目录已创建） */
    public getGameLogDir(): string {
        try {
            return path.join(app.getPath("userData"), Logger.GAME_LOG_DIR_NAME);
        } catch {
            // app 尚未初始化时退回到当前工作目录，保证设置页仍能显示一个路径
            return path.join(process.cwd(), Logger.GAME_LOG_DIR_NAME);
        }
    }

    /** 获取当前正在写入的每局日志文件路径；没有开启时返回 null */
    public getActiveGameLogPath(): string | null {
        return this.gameLogFilePath;
    }

    /**
     * 开始记录一局游戏的日志文件
     * @param meta 额外写入文件头部的信息（模式、阵容、版本等）
     * @description 写入的文件包含所有级别（debug/info/warn/error）的日志，
     *              不受界面“简略/详细”日志模式影响；文件写入失败不会影响正常挂机。
     */
    public startGameLog(meta: Record<string, unknown> = {}, diagnostics = false): void {
        // 上一局没有正常关闭时，先收尾，避免文件句柄泄漏
        this.endGameLog();

        try {
            const dir = this.getGameLogDir();
            fs.mkdirSync(dir, {recursive: true});
            const now = new Date();
            const matchDir = fs.mkdtempSync(path.join(dir, `game-${this.fileTimestamp(now)}-`));
            const filePath = path.join(matchDir, 'match.log');
            this.cleanupOldGameLogs(dir, matchDir);

            const stream = fs.createWriteStream(filePath, {flags: "a", encoding: "utf8"});
            stream.on("error", error => {
                // 磁盘满/权限不足等：关闭文件，但不把错误抛给挂机流程
                console.error("[Logger] 每局日志写入失败:", error);
                if (this.gameLogStream === stream) this.closeGameLogStream();
            });

            this.gameLogStream = stream;
            this.gameLogFilePath = filePath;
            this.gameLogStartedAt = now.getTime();
            this.gameDiagnostics = diagnostics ? {count: 0, lastAt: -Infinity, busy: false} : null;

            const version = (() => {
                try { return app.getVersion(); } catch { return "unknown"; }
            })();
            this.writeToGameLog("=".repeat(80) + "\n");
            this.writeToGameLog(
                `[${this.formatDate(now)} ${this.formatClock(now)}] 对局日志开始 ` +
                `(版本 ${version})\n`
            );
            if (Object.keys(meta).length > 0) {
                this.writeToGameLog(`[对局信息] ${JSON.stringify(meta)}\n`);
            }
            this.writeToGameLog("=".repeat(80) + "\n");
        } catch (error) {
            console.error("[Logger] 无法创建每局日志文件:", error);
            this.closeGameLogStream();
        }
    }

    /** 只在显式开启调试的本局截图；异步截图结果不会写到下一局。 */
    public captureGameDiagnostic(reason: string, capture: () => Promise<Buffer | null>): void {
        const diagnostics = this.gameDiagnostics;
        const file = this.gameLogFilePath;
        const now = new Date();
        if (!file || !diagnostics) {
            this.debug(`[对局调试] 跳过截图 (${reason}): 本局没有开启异常截图诊断`);
            return;
        }
        if (diagnostics.busy) {
            this.debug(`[对局调试] 跳过截图 (${reason}): 上一张截图仍在保存`);
            return;
        }
        if (diagnostics.count >= Logger.MAX_GAME_SCREENSHOTS) {
            this.debug(`[对局调试] 跳过截图 (${reason}): 本局已达到 ${Logger.MAX_GAME_SCREENSHOTS} 张上限`);
            return;
        }
        if (now.getTime() - diagnostics.lastAt < Logger.GAME_SCREENSHOT_INTERVAL_MS) {
            this.debug(`[对局调试] 跳过截图 (${reason}): 距上一张不足 ${Logger.GAME_SCREENSHOT_INTERVAL_MS}ms`);
            return;
        }
        diagnostics.lastAt = now.getTime();
        diagnostics.busy = true;
        const slug = reason.replace(/[^\w-]/g, '-').slice(0, 60) || 'failure';
        const name = `${this.fileTimestamp(now)}_${slug}.png`;
        const folder = path.join(path.dirname(file), 'screenshots');
        void (async () => {
            try {
                const png = await capture();
                if (!png?.length || this.gameDiagnostics !== diagnostics) return;
                await fs.promises.mkdir(folder, {recursive: true});
                if (this.gameDiagnostics !== diagnostics) return;
                await fs.promises.writeFile(path.join(folder, name), png, {flag: 'wx'});
                diagnostics.count++;
                if (this.gameDiagnostics === diagnostics) this.info(`[对局调试] ${reason}: screenshots/${name}`);
            } catch (error) {
                if (this.gameDiagnostics === diagnostics) this.debug(`[对局调试] 截图未保存 (${reason}): ${String(error)}`);
            } finally {
                diagnostics.busy = false;
            }
        })();
    }

    private fileTimestamp(now: Date): string {
        return `${this.formatDate(now)}_${this.formatClock(now).replace(/[:.]/g, '-')}`;
    }

    /** 结束当前对局日志文件 */
    public endGameLog(): void {
        if (!this.gameLogStream) return;

        try {
            const now = new Date();
            const duration = this.gameLogStartedAt === null ? null : now.getTime() - this.gameLogStartedAt;
            this.writeToGameLog("=".repeat(80) + "\n");
            this.writeToGameLog(
                `[${this.formatDate(now)} ${this.formatClock(now)}] 对局日志结束` +
                (duration === null ? "" : `，本局日志时长 ${Math.round(duration / 1000)} 秒`) + "\n"
            );
            this.writeToGameLog("=".repeat(80) + "\n");
        } catch (error) {
            console.error("[Logger] 写入对局日志页脚失败:", error);
        } finally {
            this.closeGameLogStream();
        }
    }

    /** 关闭写入流并清空当前文件状态 */
    private closeGameLogStream(): void {
        const stream = this.gameLogStream;
        this.gameLogStream = null;
        this.gameLogFilePath = null;
        this.gameLogStartedAt = null;
        this.gameDiagnostics = null;
        if (stream) {
            try { stream.end(); } catch { /* 忽略重复关闭 */ }
        }
    }

    /** 把一行日志写入当前对局日志文件（没有开启时直接忽略） */
    private writeToGameLog(line: string): void {
        if (!this.gameLogStream || !this.gameLogStream.writable) return;
        try {
            this.gameLogStream.write(line);
        } catch {
            // 写入失败时不影响控制台/前端日志
        }
    }

    /** 只清理软件生成的归档，不跟随链接、不递归删除。 */
    private cleanupOldGameLogs(dir: string, current: string): void {
        const stamp = /^game-\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d-\d{3}(?:\.log|-[A-Za-z0-9]{6})$/;
        try {
            const files = fs.readdirSync(dir, {withFileTypes: true})
                .filter(entry => stamp.test(entry.name) && (entry.isFile() || entry.isDirectory()))
                .map(entry => ({entry, filePath: path.join(dir, entry.name)}))
                .filter(({filePath}) => filePath !== current)
                .map(file => ({...file, mtime: fs.lstatSync(file.filePath).mtimeMs}))
                .sort((a, b) => b.mtime - a.mtime);

            for (const {entry, filePath} of files.slice(Logger.MAX_GAME_LOG_FILES - 1)) {
                try {
                    if (entry.isFile() && entry.name.endsWith('.log')) fs.unlinkSync(filePath);
                    else if (entry.isDirectory() && !entry.name.endsWith('.log')) this.removeGameArchive(filePath);
                } catch { /* 忽略单局清理失败 */ }
            }
        } catch { /* 清理失败不影响对局 */ }
    }

    private removeGameArchive(dir: string): void {
        if (!fs.lstatSync(dir).isDirectory()) return;
        const shots = path.join(dir, 'screenshots');
        if (fs.existsSync(shots) && fs.lstatSync(shots).isDirectory()) {
            for (const entry of fs.readdirSync(shots, {withFileTypes: true})) {
                if (entry.isFile() && /^\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d-\d{3}_[\w-]+\.png$/.test(entry.name)) {
                    fs.unlinkSync(path.join(shots, entry.name));
                }
            }
            fs.rmdirSync(shots);
        }
        fs.unlinkSync(path.join(dir, 'match.log'));
        fs.rmdirSync(dir);
    }

    /**
     * 检查日志级别是否应该输出
     * @param level 要检查的日志级别
     */
    private shouldLog(level: LogLevel): boolean {
        return LOG_LEVEL_PRIORITY[level] >= LOG_LEVEL_PRIORITY[this.minLevel];
    }

    /**
     * 输出 debug 级别日志
     * @param message 日志消息
     */
    public debug(message: string): void {
        this.log(message, "debug");
    }

    /**
     * 输出 info 级别日志
     * @param message 日志消息
     */
    public info(message: string): void {
        this.log(message, "info");
    }

    /**
     * 输出 warn 级别日志
     * @param message 日志消息
     * @param verboseOnly 是否仅在详细模式（debug 级别）下显示，默认 false
     *                    设为 true 时，只有当 minLevel 为 debug 时才会输出
     *                    用于那些"技术上是警告，但频繁出现会刷屏"的日志
     */
    public warn(message: string, verboseOnly: boolean = false): void {
        // 如果设置了 verboseOnly，只有在 debug 模式下才输出
        if (verboseOnly && this.minLevel !== "debug") {
            return;
        }
        this.log(message, "warn");
    }

    /**
     * 输出 error 级别日志
     * @param message 日志消息或 Error 对象
     */
    public error(message: string | Error): void {
        const msg = message instanceof Error ? message.message : message;
        this.log(msg, "error");

        // Error 对象额外打印堆栈
        if (message instanceof Error && message.stack) {
            console.error(message.stack);
            const now = new Date();
            this.writeToGameLog(
                `[${this.formatDate(now)} ${this.formatClock(now)}][ERROR] ${message.stack}\n`
            );
        }
    }

    /**
     * 核心日志方法
     * @param message 日志消息
     * @param level 日志级别
     */
    private log(message: string, level: LogLevel): void {
        const now = new Date();
        const timestamp = this.getTimestamp(now);
        const levelTag = `[${level.toUpperCase()}]`.padEnd(7);

        // 每局日志文件：包含所有级别（debug/info/warn/error），不受界面日志模式限制
        this.writeToGameLog(
            `[${this.formatDate(now)} ${this.formatClock(now)}]${levelTag} ${message}\n`
        );

        // 控制台 / 前端日志：仍受“简略/详细”模式控制
        if (!this.shouldLog(level)) return;

        const color = LOG_LEVEL_COLORS[level];

        // 后端控制台输出 (带颜色)
        console.log(`${color}${timestamp}${levelTag}${COLOR_RESET} ${message}`);

        // 前端推送 (不带颜色码)
        this.sendLogToFrontend(`${timestamp}${levelTag} ${message}`, level);
    }

    /**
     * 向前端发送日志
     * @param message 日志消息
     * @param level 日志级别
     */
    private sendLogToFrontend(message: string, level: LogLevel): void {
        if (this.window) {
            this.window.webContents.send("log-message", { message, level });
        }
        // 注意：不再打印 "window未初始化" 的警告，避免日志污染
    }
}

/** 导出 Logger 单例 */
export const logger = Logger.getInstance();
