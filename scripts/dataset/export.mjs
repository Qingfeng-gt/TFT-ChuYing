#!/usr/bin/env node
/**
 * 把数据采集会话整理成分类 / 检测素材目录。
 *
 * 用法：
 *   node scripts/dataset/export.mjs [采集根目录] [输出目录]
 *
 * 默认读取 ./collected/，输出到 ./dataset-export。
 *
 * 输出：
 *   units/<championId>/...   原版识别确认过身份且新鲜的槽位裁图（弱标签）
 *   units/_stale/<id>/...    身份来自历史缓存，建议人工复核
 *   units/_unknown/...       有棋子但身份未知的裁图
 *   items/<装备名>/...       装备栏图标裁图
 *   index.jsonl              每张裁图的来源、帧、槽位、身份、星级
 *
 * 注意：这里的标签来自原版识别或文件命名，仍然是弱标签；
 * 训练前建议抽样人工复核。整帧和 YOLO 预测框保留在采集目录的 manifest 里，
 * 不要直接把预测框当作检测训练标签。
 */

import {copyFile, mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..', '..');

function safeName(value) {
    return String(value).replace(/[^\w一-龥.-]+/g, '_').slice(0, 80) || 'unknown';
}

async function directories(path) {
    try {
        return (await readdir(path, {withFileTypes: true}))
            .filter(entry => entry.isDirectory())
            .map(entry => entry.name);
    } catch {
        return [];
    }
}

async function readManifest(path) {
    const text = await readFile(path, 'utf8');
    return text.split(/\r?\n/).filter(Boolean).flatMap(line => {
        try { return [JSON.parse(line)]; } catch { return []; }
    });
}

async function main() {
    const defaultInput = join(projectRoot, 'collected');
    const input = resolve(process.argv[2] ?? defaultInput);
    const output = resolve(process.argv[3] ?? join(projectRoot, 'dataset-export'));

    if (!existsSync(input)) throw new Error(`采集目录不存在: ${input}`);

    const sessions = (await directories(input)).filter(name => name.startsWith('session-'));
    if (sessions.length === 0) throw new Error(`没有找到 session-* 采集目录: ${input}`);

    let units = 0;
    let stale = 0;
    let unknown = 0;
    let items = 0;
    const index = [];

    for (const session of sessions) {
        const sessionDir = join(input, session);
        for (const match of await directories(sessionDir)) {
            const matchDir = join(sessionDir, match);
            const manifestPath = join(matchDir, 'manifest.jsonl');
            if (!existsSync(manifestPath)) continue;

            for (const record of await readManifest(manifestPath)) {
                for (const slot of record.slots ?? []) {
                    if (!slot.occupied) continue;
                    const championId = slot.identity?.championId ?? 'unknown';
                    const star = slot.identity?.star ?? 0;
                    const crop = join(matchDir, 'crops', 'units', slot.zone,
                        `${record.frameId}__${slot.zone}__${slot.slot}__${championId}__s${star}.png`);
                    if (!existsSync(crop)) continue;

                    const group = championId === 'unknown'
                        ? '_unknown'
                        : slot.identity?.fresh ? safeName(championId) : `_stale/${safeName(championId)}`;
                    const targetDir = join(output, 'units', group);
                    await mkdir(targetDir, {recursive: true});
                    const target = join(targetDir, `${safeName(`${session}-${match}-${record.frameId}-${slot.slot}`)}.png`);
                    await copyFile(crop, target);
                    index.push({
                        kind: 'unit', path: target, session, match, frameId: record.frameId,
                        zone: slot.zone, slot: slot.slot, championId,
                        championName: slot.identity?.name ?? null, star,
                        fresh: slot.identity?.fresh ?? false, occupied: true,
                        healthBar: slot.healthBar ?? false,
                        yoloScore: slot.yolo?.score ?? null,
                    });
                    if (championId === 'unknown') unknown++;
                    else if (slot.identity?.fresh) units++;
                    else stale++;
                }

                const itemCrops = Array.isArray(record.inventoryCrops)
                    ? record.inventoryCrops
                    : (record.inventory ?? []).map(item => ({
                        ...item,
                        crop: `crops/items/${record.frameId}__${item.slot}__${safeName(item.name)}.png`,
                        name: item.name,
                    }));
                for (const item of itemCrops) {
                    const crop = join(matchDir, item.crop);
                    if (!existsSync(crop)) continue;
                    const group = item.name ? safeName(item.name) : '_unknown';
                    const targetDir = join(output, 'items', group);
                    await mkdir(targetDir, {recursive: true});
                    const target = join(targetDir, `${safeName(`${session}-${match}-${record.frameId}-${item.slot}`)}.png`);
                    await copyFile(crop, target);
                    index.push({
                        kind: 'item', path: target, session, match, frameId: record.frameId,
                        slot: item.slot, equipId: item.equipId ?? null, name: item.name ?? null,
                        category: item.category ?? null,
                    });
                    items++;
                }
            }
        }
    }

    // 录像不在 collected/ 会话中。仅恢复已入库的索引，绝不自动导入待复核图片。
    const reviewed = join(output, 's19-confirmed.jsonl');
    const hashes = new Set();
    if (existsSync(reviewed)) {
        const lines = (await readFile(reviewed, 'utf8')).split(/\r?\n/).filter(Boolean);
        for (const line of lines) {
            const row = JSON.parse(line);
            const unit = row.kind === 'unit';
            const category = unit ? row.championId : row.name;
            if (row.status !== 'confirmed' || row.season !== 'S19' || row.source !== 'video_confirmed'
                || (!unit && row.kind !== 'item') || !category || ['.', '..'].includes(category)) {
                throw new Error('S19 录像索引包含未确认或无效记录');
            }
            const target = join(output, unit ? 'units' : 'items', safeName(category), basename(row.path));
            const sha = createHash('sha256').update(await readFile(target)).digest('hex');
            if (sha !== row.sha256) throw new Error(`录像样本校验失败: ${target}`);
            if (hashes.has(sha)) continue;
            hashes.add(sha);
            index.push({...row, path: target});
        }
    }
    await writeFile(join(output, 'index.jsonl'), index.map(row => JSON.stringify(row)).join('\n') + (index.length ? '\n' : ''), 'utf8');
    await writeFile(join(output, 'README.md'),
        `# 采集素材导出\n\n` +
        `来源：${input}\n\n` +
        `- 棋子裁图：${units} 张（新鲜身份）+ ${stale} 张（历史身份）+ ${unknown} 张（身份未知）\n` +
        `- 装备裁图：${items} 张\n` +
        `- 另有 S19 已确认录像裁图 ${hashes.size} 张，见 s19-confirmed.jsonl\n\n` +
        `\`units/<championId>/\` 可作为棋子分类模型训练集；\`units/_stale/\` 和 \`units/_unknown/\` 需要人工复核。\n` +
        `更详细的信息见 \`index.jsonl\`。\n`, 'utf8');
    console.log(`导出完成: ${output}`);
    console.log(`棋子 ${units}（新鲜）+ ${stale}（历史）+ ${unknown}（未知），装备 ${items}`);
}

main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
