/**
 * 应用改名（TFT-AI-Helper → TFT-ChuYing）后的用户数据迁移。
 *
 * Electron 的 userData 目录由应用名决定，改名后旧配置（设置、API Key、阵容选择等）
 * 会落在旧目录里。这个模块需要在任何 electron-store 实例化之前执行，
 * 因此作为 main.ts 的第一个 import。
 *
 * 只在新目录为空时，把旧目录根部的 JSON 配置复制过来，不覆盖已有配置。
 */
import {app} from 'electron';
import fs from 'fs';
import path from 'path';

// 打包版应用名来自 electron-builder 的 productName；开发版来自 package.json 的 name
const OLD_DIRS_PACKAGED = ['ChuYing', 'TFT-AI-Helper', 'TFT-Hextech-Helper'];
const OLD_DIRS_DEV = ['chuying', 'tft-ai-helper', 'tft-hextech-helper'];

function isNonEmptyDir(dir: string): boolean {
    try {
        return fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length > 0;
    } catch {
        return false;
    }
}

function migrateUserData(): void {
    try {
        const target = app.getPath('userData');
        if (isNonEmptyDir(target)) return; // 新目录已有数据，不迁移，避免覆盖

        const appData = app.getPath('appData');
        const oldDirs = app.isPackaged ? OLD_DIRS_PACKAGED : OLD_DIRS_DEV;

        for (const name of oldDirs) {
            const source = path.join(appData, name);
            if (!isNonEmptyDir(source)) continue;

            fs.mkdirSync(target, {recursive: true});
            let copied = 0;
            for (const entry of fs.readdirSync(source, {withFileTypes: true})) {
                // electron-store 的配置都在 userData 根目录下，缓存目录不需要迁移
                if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
                fs.copyFileSync(path.join(source, entry.name), path.join(target, entry.name));
                copied++;
            }
            if (copied > 0) {
                console.log(`[启动] 已从旧版本迁移 ${copied} 个配置文件: ${source} -> ${target}`);
            }
            return;
        }
    } catch (error) {
        // 迁移失败不应该阻塞启动，用户仍可手动复制旧目录
        console.warn('[启动] 旧配置迁移失败:', error);
    }
}

migrateUserData();
