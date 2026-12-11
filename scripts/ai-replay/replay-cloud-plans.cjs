// 默认离线重放。只有 --ab 才向显式配置的平台发送同一份历史观察。
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const root = path.resolve(__dirname, '../..');
const modules = new Map();

// 只加载决策、预算和真实赛季数据；不启动 Electron，也不加载应用设置/密钥库。
function loadTs(file) {
    if (modules.has(file)) return modules.get(file).exports;
    const module = {exports: {}};
    modules.set(file, module);
    const {outputText} = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
        fileName: file,
        compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS},
    });
    const localRequire = name => {
        const target = path.resolve(path.dirname(file), name);
        if (!name.startsWith('.') || !target.startsWith(path.join(root, 'src-backend') + path.sep)) {
            throw new Error(`回放不能加载外部依赖: ${name}`);
        }
        return loadTs(target.endsWith('.ts') ? target : `${target}.ts`);
    };
    new Function('require', 'module', 'exports', outputText)(localRequire, module, module.exports);
    return module.exports;
}

const brain = loadTs(path.join(root, 'src-backend/ai/cloud-brain.ts'));
const policy = loadTs(path.join(root, 'src-backend/ai/cloud-policy.ts'));
const {DEEPSEEK_DEFAULTS} = loadTs(path.join(root, 'src-backend/ai/cloud-types.ts'));
const {estimatedPlanningDurationMs} = loadTs(path.join(root, 'src-backend/services/RoundActionBudget.ts'));
const baseline = fs.readFileSync(path.join(__dirname, 'baseline-cloud-prompt.txt'), 'utf8').trimEnd();

function baselinePrompt(observation) {
    const {round, gold, level, lineups, currentLineupId} = observation;
    const upgrade = level === null || gold === null || level >= 9
        ? '本回合 targetLevel 填 null。'
        : `本回合 targetLevel 填大于 ${level}、不超过 9 的整数（常规 ${level + 1}，转九五可填 9），或 null。`;
    const roll = gold === null ? '金币未知，rollGoldFloor 填 null，maxRolls 填 0。' : '';
    const lineup = lineups.length === 0 ? '没有候选阵容，lineupId 填 null。'
        : currentLineupId === null ? '当前还没有阵容，lineupId 必须填 lineups 中一个 id。'
            : 'lineupId 填 lineups 中任一 id，或 null 表示沿用当前阵容。';
    const example = {round, lineupId: null, targetLevel: null, levelGoldFloor: 50, rollGoldFloor: null,
        maxRolls: 0, highCostRoll: false, buyPriority: [], positioning: [], fieldPriority: [], equipFor: [], reason: '暂时保留经济'};
    return `${baseline}\n${upgrade}${roll}${lineup}${brain.highCostChampionHint()}\n` +
        'buyPriority 只使用当前赛季真实存在的棋子名；positioning/equipFor 只能使用输入里出现过的名字，fieldPriority 只能使用棋盘/备战席里的名字，不确定就返回空数组。\n' +
        `示例 JSON（仅示范格式，请根据本回合局势填写）：${JSON.stringify(example)}`;
}

function parseArgs(args) {
    const options = {ab: false, json: false, limit: 6, timeoutMs: 4500, rounds: new Set(), files: []};
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--ab') options.ab = true;
        else if (arg === '--json') options.json = true;
        else if (arg === '--round' || arg === '--limit' || arg === '--timeout-ms') {
            const value = args[++i];
            if (arg === '--round') {
                if (!/^\d+-\d+$/.test(value ?? '')) throw new Error('--round 需要回合号，例如 5-5');
                options.rounds.add(value);
            } else {
                const [field, max] = arg === '--limit' ? ['limit', 50] : ['timeoutMs', 60_000];
                const number = Number(value);
                if (!Number.isInteger(number) || number < 1 || number > max) throw new Error(`${arg} 需要 1–${max} 的整数`);
                options[field] = number;
            }
        } else if (arg.startsWith('-')) throw new Error(`未知参数：${arg}`);
        else options.files.push(arg);
    }
    return options;
}

function fileList(explicit) {
    const matchFile = directory => path.join(directory, 'match.log');
    if (explicit.length) return explicit.map(name => {
        const resolved = path.resolve(name);
        return fs.statSync(resolved, {throwIfNoEntry: false})?.isDirectory() ? matchFile(resolved) : resolved;
    });
    if (!process.env.APPDATA) return [];
    const directory = path.join(process.env.APPDATA, 'tft-chuying', 'game-logs');
    return fs.existsSync(directory) ? fs.readdirSync(directory, {withFileTypes: true})
        .filter(entry => /^game-/.test(entry.name))
        .flatMap(entry => {
            const resolved = path.join(directory, entry.name);
            if (entry.isFile() && entry.name.endsWith('.log')) return [{name: entry.name, file: resolved}];
            if (entry.isDirectory() && fs.lstatSync(matchFile(resolved), {throwIfNoEntry: false})?.isFile()) {
                return [{name: entry.name, file: matchFile(resolved)}];
            }
            return [];
        }).sort((a, b) => b.name.localeCompare(a.name)).slice(0, 2).map(entry => entry.file) : [];
}

function timestamp(line) {
    const match = /^\[(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d\.\d{3})\]/.exec(line);
    // 都来自同一个本地日志，只取差值，不解释当地时区。
    return match ? Date.parse(`${match[1]}T${match[2]}Z`) : NaN;
}

function list(text = '') {
    return text === '无' ? [] : text.split('、').map(entry => entry.trim()).filter(Boolean);
}

function pairs(text, delimiter) {
    return list(text).map(entry => entry.split(delimiter)).filter(parts => parts.length === 2 && parts.every(Boolean));
}

function legacyPlan(text, round) {
    const close = text.lastIndexOf('）；留金: ');
    const open = text.lastIndexOf('（', close);
    if (open < 0 || close < 0) return null;
    const sections = /^升级 ([^，；]+)，搜牌 ([^；]+)；买牌优先: ([^；]*)；站位: ([^；]*)；优先保留: ([^；]*)(?:；卖牌意图: ([^；]*))?；装备: (.*)$/.exec(text.slice(close + '）；留金: '.length));
    if (!sections) return null;
    const actions = text.slice(open + 1, close);
    const [, levelFloor, rollFloor, buy, position, field, sell, equipment] = sections;
    const primaryAction = /^(level|roll|economy|stabilize|pivot)，/.exec(actions)?.[1];
    // 旧摘要不记录模型想换到哪一套阵容。不要从理由猜，也不要把后续动作倒灌给模型。
    return {round, primaryAction, lineupId: null,
        targetLevel: Number(/升到 (\d+) 级/.exec(actions)?.[1]) || null,
        levelGoldFloor: Number(levelFloor), rollGoldFloor: rollFloor === '未安排' ? null : Number(rollFloor),
        maxRolls: Number(/最多搜 (\d+) 次/.exec(actions)?.[1]) || 0, highCostRoll: actions.includes('梭哈高费'),
        reason: text.slice(0, open).trim(), buyPriority: list(buy), fieldPriority: list(field),
        positioning: pairs(position, '=').map(([champion, role]) => ({champion, role})),
        sellPriority: pairs(sell, '@').map(([champion, benchSlot]) => ({champion, benchSlot: Number(benchSlot)})),
        equipFor: pairs(equipment, '→').map(([item, champion]) => ({item, champion}))};
}

function failureKind(message) {
    if (/备战余量不足，未发起请求/.test(message)) return 'budget-skip';
    if (/不是有效 JSON|JSON.*截断|未返回 JSON 策略正文/.test(message)) return 'json';
    if (/^云端策略(?!响应|不可用)|必须是数组|只能包含字符串|条目必须包含/.test(message)) return 'validation';
    return 'request';
}

function partialOccupancy(identified, count) {
    const slots = [...new Set(identified)];
    return {identified: slots, occupied: slots, empty: [], unidentified: [], complete: false,
        occupiedCount: count, unidentifiedCount: Math.max(0, count - slots.length)};
}

function observationFromLog(raw, stage, snapshot, at, augments) {
    const observation = {...raw};
    if (raw.timeLeftMs == null) {
        const duration = estimatedPlanningDurationMs(stage?.type ?? '');
        const elapsed = at - (stage?.at ?? NaN);
        const estimate = raw.timeLeftSource !== 'unknown' && duration !== null && elapsed >= 0;
        observation.timeLeftMs = estimate ? Math.max(0, duration - elapsed) : null;
        observation.timeLeftSource = estimate ? 'estimated' : 'unknown';
    } else if (!raw.timeLeftSource) {
        // 旧版应用的 timeLeftMs 也是估算，并非倒计时 OCR。
        observation.timeLeftSource = 'estimated';
    }
    if (!raw.occupancy && snapshot) observation.occupancy = {
        board: partialOccupancy(raw.board.map(unit => unit.position).filter(Boolean), snapshot.board),
        bench: partialOccupancy(raw.bench.map(unit => unit.benchSlot).filter(Number.isInteger), snapshot.bench),
    };
    if (!raw.selectedAugments && augments.size) observation.selectedAugments = [...augments.values()];
    if (!raw.actionBudget) {
        const occupied = side => side ? side.occupiedCount ?? side.occupied.length : null;
        observation.actionBudget = policy.buildCloudActionBudget({
            ...observation, boardCapacity: null, // 旧日志没有当时的人口上限；等级不是含额外人口的上限
            boardOccupied: occupied(observation.occupancy?.board), benchOccupied: occupied(observation.occupancy?.bench),
            desperate: raw.survivalRisk?.desperate === true, canFieldAnotherUnit: null,
            canImproveBoard: raw.bench.some(unit => policy.isNormalCloudChampion(unit.name)),
            // 旧日志不能确认能穿几件，用已识别的装备栏数量作为保守时间预留。
            equipCount: raw.items.length,
        });
    }
    return observation;
}

function readReplayFile(file) {
    const rows = [];
    const selectedAugments = new Map();
    let snapshot = null;
    let stage = null;
    let row = null;
    let invalidObservations = 0;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const change = /\[GameStageMonitor\] 阶段变化: (\d+-\d+).*?类型: ([A-Z_]+)/.exec(line);
        if (change) {
            stage = {round: change[1], type: change[2], at: timestamp(line)};
            snapshot = null;
            row = null;
            continue;
        }
        const counts = /\[GameStateManager\] 快照更新完成: 备战席 (\d+)\/9 \(识别 (\d+)\), 棋盘 (\d+)\/28 \(识别 (\d+)\)/.exec(line);
        if (counts) {
            const [bench, knownBench, board, knownBoard] = counts.slice(1).map(Number);
            snapshot = {bench, knownBench, board, knownBoard};
        }
        const augment = /记录已选海克斯: (\d+-\d+) (.+) \(SLOT_(\d)\)$/.exec(line);
        if (augment) selectedAugments.set(augment[1], {round: augment[1], name: augment[2], slot: Number(augment[3])});
        const event = /\[AI接管\] (\d+-\d+) (观察|计划记录|云端计划|云端策略不可用[^:]*): (.*)$/.exec(line);
        if (!event) continue;
        const [, round, kind, body] = event;
        const at = timestamp(line);
        if (kind === '观察') {
            row = null;
            let raw;
            try { raw = JSON.parse(body); } catch { invalidObservations++; continue; }
            if (raw?.phase !== 'planning') continue;
            if (raw.round !== round || !['board', 'bench', 'shop', 'items', 'lineups'].every(key => Array.isArray(raw[key]))) {
                invalidObservations++;
                continue;
            }
            const sameStage = stage?.round === round;
            const matchingSnapshot = sameStage && snapshot?.knownBoard === raw.board.length && snapshot.knownBench === raw.bench.length;
            const observation = observationFromLog(raw, sameStage ? stage : null, matchingSnapshot ? snapshot : null, at, selectedAugments);
            const name = path.basename(file);
            const label = name === 'match.log' ? `${path.basename(path.dirname(file))}/match.log` : name;
            row = {file: label, round, at, observation, status: 'missing-log'};
            rows.push(row);
        } else if (row?.round === round) {
            if (kind === '计划记录') {
                try {
                    const record = JSON.parse(body);
                    if (!record || !('draft' in record) || !('plan' in record)) throw new Error('missing draft/plan');
                    row.status = record.draft ? 'recorded-draft' : row.status === 'missing-log' ? 'no-plan' : row.status;
                    row.draft = record.draft;
                    row.applied = record.plan;
                    row.planTimeLeftMs = record.timeLeftMs;
                    row.runtimeIssues = record.issues;
                } catch { row.status = 'invalid-log'; }
            } else if (kind === '云端计划' && row.status === 'missing-log') {
                row.draft = legacyPlan(body, round);
                row.status = row.draft ? 'legacy-summary' : 'invalid-log';
                if (row.observation.timeLeftMs !== null && at >= row.at) {
                    row.planTimeLeftMs = Math.max(0, row.observation.timeLeftMs - (at - row.at));
                }
            } else if (kind.startsWith('云端策略不可用') && row.status === 'missing-log') {
                row.status = failureKind(body);
                row.failure = body;
            }
        }
    }
    return {rows, invalidObservations};
}

// 统一对历史草案、经过校验的计划与两组模型输出评分。不是对局模拟器。
function evaluate(plan, observation) {
    const {issues} = policy.reviewCloudPlan(plan, observation);
    const owned = [...observation.board, ...observation.bench];
    const onBoard = new Set(observation.board.map(unit => unit.name));
    const budget = observation.actionBudget;
    const gold = observation.gold;
    const levelCost = plan.targetLevel !== null ? budget.levelUp?.cost : 0;
    const expired = observation.timeLeftMs !== null && observation.timeLeftMs < 2000;
    const floor = policy.cloudShopGoldFloor(plan, gold ?? 0);
    const spendable = gold == null || levelCost == null || expired ? null : Math.max(0, gold - levelCost - floor);
    // A/B 的机会分母来自观察，不依赖草案自己的留金/升级声明。
    const mergeTargets = new Set(observation.shop.filter(unit => policy.isNormalCloudChampion(unit.name) &&
        gold !== null && !expired && unit.cost <= gold && observation.board.some(fielded => fielded.name === unit.name && fielded.stars === 1) &&
        !owned.some(copy => copy.name === unit.name && copy.stars === 3) &&
        (unit.mergesOnBuy ?? owned.filter(copy => copy.name === unit.name && copy.stars === 1).length >= 2)).map(unit => unit.name));
    const benchNames = new Set(observation.bench.filter(unit => policy.isNormalCloudChampion(unit.name) && !onBoard.has(unit.name)).map(unit => unit.name));
    const canFill = (budget.board.free ?? 0) > 0 && benchNames.size > 0 && (observation.timeLeftMs ?? Infinity) >= 1800;
    const affordableVisibleBuy = spendable === null ? null : plan.buyPriority.find(name => observation.shop.some(unit =>
        unit.name === name && unit.cost <= spendable && !owned.some(copy => copy.name === name && copy.stars === 3) &&
        ((budget.bench.free ?? 0) > 0 || (unit.mergesOnBuy ?? owned.filter(copy => copy.name === name && copy.stars === 1).length >= 2)))) ?? null;
    return {issues, firstAffordableVisibleBuy: affordableVisibleBuy,
        onBoardMergeOpportunity: mergeTargets.size > 0, prioritizesOnBoardMerge: mergeTargets.has(affordableVisibleBuy),
        canFillFromBench: canFill, requestsFillFromBench: canFill && plan.fieldPriority.some(name => benchNames.has(name))};
}

function audit(row) {
    const {file, round, status, failure, observation} = row;
    const timeLeftMs = Number.isInteger(row.planTimeLeftMs) ? row.planTimeLeftMs : observation.timeLeftMs;
    const atExecution = {...observation, timeLeftMs, actionBudget: timeLeftMs === null ? observation.actionBudget
        : policy.cloudBudgetAtTime(observation.actionBudget, timeLeftMs)};
    const detail = {file, round, status, failure, hp: observation.playerHp, gold: observation.gold,
        timeLeftMs, timeLeftSource: observation.timeLeftSource, board: atExecution.actionBudget.board, bench: atExecution.actionBudget.bench};
    if (!row.draft) return detail;
    let draft;
    try { draft = brain.readCloudPlan(row.draft, atExecution); }
    catch (error) { return {...detail, status: 'invalid-log', failure: error.message}; }
    const checked = policy.reviewCloudPlan(draft, atExecution);
    const plan = 'applied' in row ? row.applied : checked.plan;
    // 新日志以实际下发的计划为准；旧日志只有摘要，重放静态约束，不推断真实操作。
    return {...detail, draft, plan, runtimeIssues: row.runtimeIssues,
        before: evaluate(draft, atExecution), after: plan ? evaluate(plan, atExecution) : null};
}

function countBy(values) {
    const counts = {};
    for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
    return counts;
}

function summarizeMetrics(metrics) {
    const present = metrics.filter(Boolean);
    const count = key => present.filter(metric => metric[key]).length;
    return {plans: present.length, clean: present.filter(metric => metric.issues.length === 0).length,
        issues: countBy(present.flatMap(metric => metric.issues)),
        affordableVisibleBuys: count('firstAffordableVisibleBuy'),
        onBoardMerge: {prioritized: count('prioritizesOnBoardMerge'), opportunities: count('onBoardMergeOpportunity')},
        benchFill: {requested: count('requestsFillFromBench'), opportunities: count('canFillFromBench')}};
}

async function runAb(rows, {limit, timeoutMs}) {
    const apiKey = process.env.AI_REPLAY_API_KEY?.trim();
    if (!apiKey) throw new Error('--ab 需要显式设置 AI_REPLAY_API_KEY；不读取应用内密钥。');
    const platform = process.env.AI_REPLAY_PLATFORM || DEEPSEEK_DEFAULTS.platform;
    if (platform === 'compatible' && !process.env.AI_REPLAY_BASE_URL) throw new Error('compatible 平台需要 AI_REPLAY_BASE_URL');
    const settings = brain.readCloudSettings({platform, baseUrl: process.env.AI_REPLAY_BASE_URL || DEEPSEEK_DEFAULTS.baseUrl,
        model: process.env.AI_REPLAY_MODEL || DEEPSEEK_DEFAULTS.model});
    const selected = rows.slice(0, limit);
    const results = [];
    for (const [index, {file, round, observation}] of selected.entries()) {
        // 交替先后顺序，降低缓存/限流对固定一组的影响；每组对同一输入只请求一次。
        const variants = index % 2 === 0 ? ['old', 'new'] : ['new', 'old'];
        for (const variant of variants) {
            const started = Date.now();
            const system = variant === 'old' ? baselinePrompt(observation) : brain.cloudPlanPrompt(observation);
            try {
                const draft = await brain.requestCloudPlan(settings, apiKey, observation, new AbortController().signal, timeoutMs, system);
                results.push({variant, file, round, status: 'parsed', durationMs: Date.now() - started, draft, metrics: evaluate(draft, observation)});
            } catch (error) {
                const message = (error instanceof Error ? error.message : String(error)).replaceAll(apiKey, '[已隐藏]');
                results.push({variant, file, round, status: failureKind(message), durationMs: Date.now() - started, error: message});
            }
        }
    }
    const paired = {bothParsed: 0, oldOnly: 0, newOnly: 0, neither: 0, fewerIssues: 0, sameIssues: 0, moreIssues: 0};
    for (let i = 0; i < results.length; i += 2) {
        const [old, updated] = results[i].variant === 'old' ? [results[i], results[i + 1]] : [results[i + 1], results[i]];
        if (old.metrics && updated.metrics) {
            paired.bothParsed++;
            const delta = updated.metrics.issues.length - old.metrics.issues.length;
            paired[delta === 0 ? 'sameIssues' : delta < 0 ? 'fewerIssues' : 'moreIssues']++;
        } else paired[old.metrics ? 'oldOnly' : updated.metrics ? 'newOnly' : 'neither']++;
    }
    return {model: settings.model, platform, timeoutMs, pairs: selected.length, paired, requests: results.length, results,
        variants: Object.fromEntries(['old', 'new'].map(variant => {
            const group = results.filter(result => result.variant === variant);
            return [variant, {statuses: countBy(group.map(result => result.status)), ...summarizeMetrics(group.map(result => result.metrics))}];
        }))};
}

function formatMetrics(label, value) {
    const issues = Object.entries(value.issues).map(([key, count]) => `${key}×${count}`).join('、') || '无';
    return `${label}: ${value.plans} 份计划，零约束问题 ${value.clean}；问题: ${issues}；` +
        `点名且首个可买为场上即时合星 ${value.onBoardMerge.prioritized}/${value.onBoardMerge.opportunities}，` +
        `有空人口时点名可上替补 ${value.benchFill.requested}/${value.benchFill.opportunities}`;
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    const files = [...new Set(fileList(options.files))];
    if (!files.length) throw new Error('未找到日志。用法: npm run ai:replay:plans -- [--round 5-5] [--ab --limit 6] <game.log>');
    const logs = files.map(readReplayFile);
    const rows = logs.flatMap(log => log.rows).filter(row => !options.rounds.size || options.rounds.has(row.round));
    if (!rows.length) throw new Error('没有可回放的备战观察；请使用含「[AI接管] … 观察」的详细日志并检查回合筛选。');
    const details = rows.map(audit);
    const summary = {statuses: countBy(details.map(row => row.status)), invalidObservations: logs.reduce((sum, log) => sum + log.invalidObservations, 0),
        before: summarizeMetrics(details.map(row => row.before)), after: summarizeMetrics(details.map(row => row.after))};
    const ab = options.ab ? await runAb(rows, options) : null;
    if (options.json) {
        console.log(JSON.stringify({files: files.length, observations: rows.length, summary, rows: details, ab}, null, 2));
        return;
    }
    console.log(`离线回放: ${files.length} 份日志，${rows.length} 次观察；${JSON.stringify(summary.statuses)}；坏观察 ${summary.invalidObservations}`);
    for (const detail of details) {
        const {file, round, status, before, after, timeLeftMs, timeLeftSource} = detail;
        const clock = timeLeftMs === null ? '时间未知' : `${timeLeftSource === 'estimated' ? '约 ' : ''}${timeLeftMs}ms`;
        const comparison = before ? `${before.issues.join(',') || '通过'} → ${after?.issues.join(',') || (after ? '通过' : '未下发')}` : detail.failure ?? status;
        console.log(`${file} ${round} (${clock}): ${comparison}`);
    }
    console.log(formatMetrics('记录计划/草案', summary.before));
    console.log(formatMetrics('套用本地约束后', summary.after));
    console.log('历史缺失项不补造；部分时间来自阶段变化估算，旧摘要不含变阵意图。');
    if (ab) {
        console.log(`同输入提示词 A/B：${ab.model}，${ab.pairs} 对 / ${ab.requests} 次请求，超时 ${ab.timeoutMs}ms`);
        for (const [variant, metrics] of Object.entries(ab.variants)) {
            console.log(formatMetrics(`${variant} ${JSON.stringify(metrics.statuses)}`, metrics));
        }
        const {bothParsed, oldOnly, newOnly, neither, fewerIssues, sameIssues, moreIssues} = ab.paired;
        console.log(`同回合配对：双解析 ${bothParsed}、仅旧 ${oldOnly}、仅新 ${newOnly}、均失败 ${neither}；双解析中新方案约束问题更少/相同/更多: ${fewerIssues}/${sameIssues}/${moreIssues}`);
        console.log('用 --json 查看逐回合的计划、失败原因与指标。两组按同一份观察，不模拟后续刷新或战斗。');
    } else console.log('未调用模型；提供 AI_REPLAY_API_KEY 后显式加 --ab 可比较旧/新提示词。');
    console.log('以上是可执行性和可复核的动作代理指标，不是实战胜率或名次。');
}

module.exports = {readReplayFile, audit, evaluate, runAb};
if (require.main === module) main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
});
