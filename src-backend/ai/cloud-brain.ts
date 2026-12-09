import { DEEPSEEK_DEFAULTS, type CloudAugmentChoice, type CloudObservation, type CloudPlan, type CloudSettings } from './cloud-types';

export const S19_SYSTEM_PROMPT = `你是 S19「棱彩音乐盛典」云顶之弈的回合策略大脑，目标是活到结算并尽量进入前四，不投降。
输入 JSON 是本机识别到的本回合信息。阵容只从 lineups 里选，使用精确 id。一旦 lockedLineupId 存在，不换阵。
基于场上和备战席的对子、核心牌、商店、装备与连胜/连败决定经济。开局优先上战力和积累经济；正常参考 2-1 到 4、2-5 到 5、3-2 到 6、4-1 到 7、5-1 到 8，按实际局势调整。
低费追三星阵容不要过早升级；有对子且需要止血时可以降低搜牌底线，不能只因商店缺牌就打空。高人口阵优先升级，未到成型人口时少搜。
缺失字段为未知，不能臆测血量、对手或强化内容。playerHp/playerRank 已知时：血量低于 30 或排名在 5 名以后优先止血、提升战力；血量高于 50 且连胜时可以贪经济/升级。未知时按常规运营。
没有容错时（血量 <= 25，或按血量和阶段估算再输 1~2 局就会被淘汰，或后期排名垫底）必须放手一搏：rollGoldFloor 设 0，maxRolls 至少 5，可以升级时 targetLevel 填下一级且 levelGoldFloor 设 0；不要再保留 30 以上金币。
只提供阵容和经济参数。具体买卖、站位和装备由本地规则执行；海克斯选择由独立的海克斯请求决定；禁止返回坐标、命令或其它动作。
还可以返回三个可选数组：buyPriority（本回合商店优先购买的棋子中文名，最多 8 个）、positioning（{"champion":"棋子名","role":"frontline"|"backline"}，最多 9 个，只影响新上场棋子）、equipFor（{"item":"装备名","champion":"棋子名"}，最多 4 个）。这些名字只能来自输入里出现过的棋盘、备战席、商店、阵容或装备栏；没有把握就返回空数组。
仅输出一个 JSON 对象，不要 Markdown，不新增字段。按示例填写全部字段，round 原样复制输入值。
不选阵容、不升级、不搜牌分别用 lineupId、targetLevel、rollGoldFloor 的 null 表示。不升级时 levelGoldFloor 填 50。金币底线为 0–50 整数；maxRolls 为 0–8 整数，不搜牌时填 0。reason 为不超过 120 字的简短中文理由。`;

function cloudPlanPrompt(observation: CloudObservation): string {
    const {round, gold, level, lockedLineupId, lineups} = observation;
    const upgrade = level === null || gold === null || level >= 9
        ? '本回合 targetLevel 填 null。'
        : `本回合 targetLevel 只能填 ${level + 1} 或 null。`;
    const roll = gold === null ? '金币未知，rollGoldFloor 填 null，maxRolls 填 0。' : '';
    const lineup = lockedLineupId !== null || lineups.length === 0 ? '已锁阵或无候选阵容，lineupId 填 null。' : '';
    const example: CloudPlan = {round, lineupId: null, targetLevel: null, levelGoldFloor: 50, rollGoldFloor: null,
        maxRolls: 0, buyPriority: [], positioning: [], equipFor: [], reason: '暂时保留经济'};
    return `${S19_SYSTEM_PROMPT}\n${upgrade}${roll}${lineup}\nbuyPriority/positioning/equipFor 只能使用输入里出现过的名字，不确定就返回空数组。\n示例 JSON（仅示范格式，请根据本回合局势填写）：${JSON.stringify(example)}`;
}

export const S19_AUGMENT_PROMPT = `你是 S19「棱彩音乐盛典」云顶之弈的海克斯选择大脑。输入是本回合识别到的阵容、棋盘、备战席、装备、经济和三个海克斯候选 augmentOptions。
augmentOptions 每项包含 slot、name（可能为空，表示本地 OCR 失败）和 refreshCount（该槽位剩余刷新次数）。
你可以返回两种动作：
- {"action":"choose","slot":1,"reason":"不超过 80 字的中文理由"}：选择该槽位的海克斯；
- {"action":"refresh","slot":1,"reason":"不超过 80 字的中文理由"}：刷新该槽位，只有 refreshCount > 0 时允许，会消耗 1 次刷新。
优先选择适合当前阵容核心、成型路线、战力和经济的海克斯；不要浪费刷新次数。三个都不适合时，可以刷新最差的一个；name 为空时不要臆测它的内容，但可以基于 refreshCount 决定是否刷新。playerHp/playerRank 已知且血量低或排名靠后时，优先能立刻提升战力的选项。
只能返回 augmentOptions 中真实存在的 slot，不能返回坐标、命令或其他动作。只输出一个 JSON 对象，不要 Markdown。`;

/**
 * 请求云端选择一个海克斯
 * @returns 选择结果；没有可用选项或模型返回非法内容时返回 null（调用方回退本地推荐）
 */
export async function requestAugmentChoice(
    settings: CloudSettings,
    apiKey: string,
    observation: CloudObservation,
    signal: AbortSignal,
    timeoutMs: number,
): Promise<CloudAugmentChoice | null> {
    const options = observation.augmentOptions ?? [];
    if (options.length === 0) return null;
    if (options.every(option => !option.name.trim()) && options.every(option => !(Number(option.refreshCount) > 0))) {
        return null;
    }

    const timeout = AbortSignal.timeout(timeoutMs);
    const requestSignal = AbortSignal.any([signal, timeout]);
    const config = readCloudSettings(settings);
    try {
        const response = await fetch(`${config.baseUrl}/chat/completions`, {
            method: 'POST', redirect: 'error', signal: requestSignal,
            headers: {Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json'},
            body: JSON.stringify({
                model: config.model, stream: false, max_tokens: 300,
                ...(config.platform === 'deepseek' ? {thinking: {type: 'disabled'}, response_format: {type: 'json_object'}} : {}),
                messages: [
                    {role: 'system', content: S19_AUGMENT_PROMPT},
                    {role: 'user', content: JSON.stringify({season: 'S19', ...observation, augmentOptions: options})},
                ],
            }),
        });
        if (!response.ok) {
            void response.body?.cancel().catch(() => undefined);
            if (response.status === 401 || response.status === 403) throw new Error('API Key 无效或没有模型访问权限');
            if (response.status === 402) throw new Error('平台余额不足');
            if (response.status === 429) throw new Error('平台暂时限流');
            if (response.status === 404) throw new Error('找不到接口或模型，请检查 Base URL 和模型 ID');
            throw new Error(`平台请求失败（HTTP ${response.status}）`);
        }
        const envelope = await responseJson(response);
        const first = record(envelope) && Array.isArray(envelope.choices) ? envelope.choices[0] : undefined;
        const content = record(first) && record(first.message) ? first.message.content : undefined;
        if (record(first) && first.finish_reason === 'length') throw new Error('平台返回的海克斯选择被截断');
        if (typeof content !== 'string' || !content.trim()) throw new Error('平台未返回海克斯选择');
        const raw: unknown = JSON.parse(content.trim());
        if (!record(raw) || (raw.action !== 'choose' && raw.action !== 'refresh') ||
            typeof raw.slot !== 'number' || !options.some(option => option.slot === raw.slot)) {
            throw new Error('平台返回的海克斯动作或槽位无效');
        }
        const target = options.find(option => option.slot === raw.slot)!;
        if (raw.action === 'refresh' && !(Number(target.refreshCount) > 0)) {
            throw new Error('平台要求刷新的海克斯槽位没有剩余次数');
        }
        const reason = typeof raw.reason === 'string'
            // eslint-disable-next-line no-control-regex -- 清理模型返回文本里的控制字符
            ? raw.reason.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120)
            : '';
        return {action: raw.action, slot: raw.slot, reason: reason || '云端选择'};
    } catch (error) {
        signal.throwIfAborted();
        if (timeout.aborted) throw new Error('海克斯选择响应超时');
        if (error instanceof SyntaxError) throw new Error('平台返回的不是有效 JSON');
        if (error instanceof TypeError) throw new Error('无法连接平台，请检查网络及 Base URL（不跟随重定向）');
        throw error;
    }
}

export function readCloudSettings(raw: unknown): CloudSettings {
    if (!record(raw) || (raw.platform !== 'deepseek' && raw.platform !== 'compatible') || typeof raw.model !== 'string') {
        throw new Error('AI 平台或模型设置无效');
    }
    const model = raw.model.trim();
    // eslint-disable-next-line no-control-regex -- 校验模型 ID 是否包含控制字符
    if (!model || model.length > 160 || /[\s\u0000-\u001f\u007f]/.test(model)) throw new Error('请输入有效模型 ID');
    if (raw.platform === 'deepseek') return {...DEEPSEEK_DEFAULTS, model};
    if (typeof raw.baseUrl !== 'string' || raw.baseUrl.length > 400) throw new Error('请输入有效的 API Base URL');
    let url: URL;
    try { url = new URL(raw.baseUrl.trim()); } catch { throw new Error('请输入有效的 API Base URL'); }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
        url.username || url.password || url.search || url.hash || url.pathname.replace(/\/+$/, '').endsWith('/chat/completions')) {
        throw new Error('填写 HTTPS Base URL（本地环回允许 HTTP），不要附带密钥、参数或 /chat/completions');
    }
    return {platform: raw.platform, baseUrl: url.href.replace(/\/+$/, ''), model};
}

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function bounded(value: unknown, min: number, max: number): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** 观察里出现过的棋子名：棋盘、备战席、商店、候选阵容 */
function knownUnits(observation: CloudObservation): Set<string> {
    const units = new Set<string>();
    for (const unit of [...observation.board, ...observation.bench, ...observation.shop]) units.add(unit.name);
    for (const lineup of observation.lineups) {
        for (const name of [...lineup.core, ...lineup.champions]) units.add(name);
    }
    return units;
}

function planStringList(value: unknown, allowed: Set<string>, max: number, field: string): string[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new Error(`${field} 必须是数组`);
    const result: string[] = [];
    for (const entry of value) {
        if (typeof entry !== 'string') throw new Error(`${field} 只能包含字符串`);
        const name = entry.trim();
        if (allowed.has(name) && !result.includes(name)) result.push(name);
        if (result.length >= max) break;
    }
    return result;
}

function planPositioning(value: unknown, allowed: Set<string>): CloudPlan['positioning'] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new Error('positioning 必须是数组');
    const result: CloudPlan['positioning'] = [];
    for (const entry of value) {
        if (!record(entry) || typeof entry.champion !== 'string' ||
            (entry.role !== 'frontline' && entry.role !== 'backline')) {
            throw new Error('positioning 条目必须包含合法棋子名和 frontline/backline');
        }
        const champion = entry.champion.trim();
        if (allowed.has(champion) && !result.some(item => item.champion === champion)) {
            result.push({champion, role: entry.role});
        }
        if (result.length >= 9) break;
    }
    return result;
}

function planEquipFor(value: unknown, units: Set<string>, items: Set<string>): CloudPlan['equipFor'] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new Error('equipFor 必须是数组');
    const result: CloudPlan['equipFor'] = [];
    for (const entry of value) {
        if (!record(entry) || typeof entry.item !== 'string' || typeof entry.champion !== 'string') {
            throw new Error('equipFor 条目必须包含装备名和棋子名');
        }
        const item = entry.item.trim();
        const champion = entry.champion.trim();
        if (items.has(item) && units.has(champion) && !result.some(pair => pair.item === item && pair.champion === champion)) {
            result.push({item, champion});
        }
        if (result.length >= 4) break;
    }
    return result;
}

export function readCloudPlan(raw: unknown, observation: CloudObservation): CloudPlan {
    const allowedKeys = ['round', 'lineupId', 'targetLevel', 'levelGoldFloor', 'rollGoldFloor', 'maxRolls', 'reason',
        'buyPriority', 'positioning', 'equipFor'];
    if (!record(raw)) throw new Error('云端策略必须是 JSON 对象');
    if (Object.keys(raw).some(key => !allowedKeys.includes(key))) throw new Error('云端策略含有未允许的字段');
    if (raw.round !== observation.round) throw new Error('云端策略回合号（round）与当前回合不一致或缺失');

    const {lineupId = null, targetLevel = null, rollGoldFloor = null, maxRolls = 0} = raw;
    if (lineupId !== null && (typeof lineupId !== 'string' || !observation.lineups.some(lineup => lineup.id === lineupId))) {
        throw new Error('云端策略的阵容 ID（lineupId）不在候选列表中');
    }
    if (lineupId !== null && observation.lockedLineupId !== null && lineupId !== observation.lockedLineupId) {
        throw new Error('云端策略试图更换已锁定阵容');
    }
    if (targetLevel !== null && (!bounded(targetLevel, 2, 9) ||
        (observation.level !== null && targetLevel > observation.level + 1))) {
        throw new Error('云端策略的升级目标（targetLevel）无效或超过当前等级 +1');
    }
    const upgrade = observation.level === null ? null : targetLevel;
    const levelGoldFloor = upgrade === null ? raw.levelGoldFloor ?? 50 : raw.levelGoldFloor;
    if (!bounded(levelGoldFloor, 0, 50)) throw new Error('云端策略的升级留金（levelGoldFloor）须为 0–50 的整数');
    if (rollGoldFloor !== null && !bounded(rollGoldFloor, 0, 50)) {
        throw new Error('云端策略的搜牌留金（rollGoldFloor）须为 0–50 的整数或 null');
    }
    if (!bounded(maxRolls, 0, 8)) throw new Error('云端策略的搜牌次数（maxRolls）须为 0–8 的整数');
    if (maxRolls > 0 && rollGoldFloor === null) throw new Error('云端策略安排了搜牌，但未给出搜牌留金');
    const reason = typeof raw.reason === 'string' && raw.reason.length <= 240
        // eslint-disable-next-line no-control-regex -- 清理模型返回文本里的控制字符
        ? raw.reason.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
    if (!reason) throw new Error('云端策略的理由（reason）缺失或格式无效');
    const units = knownUnits(observation);
    return {
        round: observation.round, lineupId, targetLevel: upgrade, levelGoldFloor, rollGoldFloor, maxRolls, reason: reason.slice(0, 120),
        buyPriority: planStringList(raw.buyPriority, units, 8, 'buyPriority'),
        positioning: planPositioning(raw.positioning, units),
        equipFor: planEquipFor(raw.equipFor, units, new Set(observation.items)),
    };
}

async function responseJson(response: Response): Promise<unknown> {
    const reader = response.body?.getReader();
    if (!reader) throw new Error('平台未返回策略');
    const decoder = new TextDecoder();
    let bytes = 0;
    let body = '';
    try {
        for (;;) {
            const {done, value} = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > 64 * 1024) throw new Error('平台策略响应过大');
            body += decoder.decode(value, {stream: true});
        }
        return JSON.parse(body + decoder.decode());
    } finally {
        void reader.cancel().catch(() => undefined);
    }
}

export async function requestCloudPlan(settings: CloudSettings, apiKey: string, observation: CloudObservation,
                                       signal: AbortSignal, timeoutMs: number): Promise<CloudPlan> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const requestSignal = AbortSignal.any([signal, timeout]);
    const config = readCloudSettings(settings);
    try {
        const response = await fetch(`${config.baseUrl}/chat/completions`, {
            method: 'POST', redirect: 'error', signal: requestSignal,
            headers: {Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json'},
            body: JSON.stringify({
                model: config.model, stream: false, max_tokens: 800,
                ...(config.platform === 'deepseek' ? {thinking: {type: 'disabled'}, response_format: {type: 'json_object'}} : {}),
                messages: [
                    {role: 'system', content: cloudPlanPrompt(observation)},
                    {role: 'user', content: JSON.stringify({season: 'S19', ...observation})},
                ],
            }),
        });
        if (!response.ok) {
            void response.body?.cancel().catch(() => undefined);
            if (response.status === 401 || response.status === 403) throw new Error('API Key 无效或没有模型访问权限');
            if (response.status === 402) throw new Error('平台余额不足');
            if (response.status === 429) throw new Error('平台暂时限流');
            if (response.status === 404) throw new Error('找不到接口或模型，请检查 Base URL 和模型 ID');
            throw new Error(`平台请求失败（HTTP ${response.status}）`);
        }
        const envelope = await responseJson(response);
        const first = record(envelope) && Array.isArray(envelope.choices) ? envelope.choices[0] : undefined;
        const content = record(first) && record(first.message) ? first.message.content : undefined;
        if (record(first) && first.finish_reason === 'length') throw new Error('平台返回的 JSON 策略被截断');
        if (typeof content !== 'string' || !content.trim()) throw new Error('平台未返回 JSON 策略正文');
        if (content.length > 8192) throw new Error('平台策略正文过长');
        const text = content.trim();
        const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
        const raw: unknown = JSON.parse(fenced ? fenced[1] : text);
        if (record(raw) && typeof raw.reason === 'string') raw.reason = raw.reason.replaceAll(apiKey, '[已隐藏]');
        return readCloudPlan(raw, observation);
    } catch (error) {
        signal.throwIfAborted();
        if (timeout.aborted) throw new Error('云端策略响应超时');
        if (error instanceof SyntaxError) throw new Error('平台返回的不是有效 JSON');
        if (error instanceof TypeError) throw new Error('无法连接平台，请检查网络及 Base URL（不跟随重定向）');
        throw error;
    }
}

export const CLOUD_CONNECTION_PROBE: CloudObservation = {
    round: '3-2', phase: 'planning', gold: 34, level: 5, xp: {current: 8, total: 20}, streak: null,
    playerHp: 100, playerRank: 1,
    board: [], bench: [], shop: [], items: [], lineups: [], lockedLineupId: null,
};
