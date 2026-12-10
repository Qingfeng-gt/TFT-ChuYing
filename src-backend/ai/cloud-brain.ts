import { DEEPSEEK_DEFAULTS, type CloudAugmentChoice, type CloudObservation, type CloudPlan, type CloudSettings } from './cloud-types';
import { getCurrentChessData } from '../TFTInfo/SeasonRegistry';

export const S19_SYSTEM_PROMPT = `你是 S19「棱彩音乐盛典」云顶之弈的回合策略大脑，目标是活到结算并尽量进入前四，不投降。
输入 JSON 是本机识别到的本回合信息。lineups 是全部候选阵容（精确 id），currentLineupId 是当前正在使用的阵容。
阵容默认保持：lineupId 填 null 表示沿用当前阵容。不要因为一两张牌没来、商店刚好刷到别的阵容牌、或想追高费就换阵。只有下面两种情况才考虑换阵：① 当前阵容明显打不过——recentResults 最近连续输了 2 场以上，或 streak 是连败且 count >= 2，同时血量偏低或核心缺很多；② 海克斯与当前阵容明显不搭，却能直接补强另一套阵容的核心或羁绊。连胜中（streak.type = win 且 count >= 2，或 recentResults 最近 3 场至少赢 2 场）且血量健康时 lineupId 必须填 null，禁止变阵；先把当前阵容升星、补核心、上质量。
ownedTraits 是棋盘 + 备战席按每个棋子只算一次的羁绊统计（activeTier 是已激活档位，nextTierGap 是距离下一档还差几个）；lineups 里每套阵容带 traits（成型羁绊）、owned（已拥有的阵容棋子）、ownedCore / missingCore（已拥有 / 还缺的核心）。
变阵时优先选 ownedCore 多、missingCore 少、traits 和 ownedTraits 重叠的阵容；新阵容的 ownedCore 必须明显多于当前阵容、missingCore 明显更少，否则不要换。变阵后至少给新阵容 2-3 个回合成型，期间不要再次变阵；不要因为一两张牌没来就反复横跳。即使当前阵容核心缺很多，只要还在连胜或血量健康，也优先补当前阵容，不要突然降质量换阵。
不要为了阵容名字拆掉已经成型的高羁绊：ownedTraits 里已达到高档位的羁绊棋子要优先保留和上场。备战席已经成套的高羁绊如果比场上的阵容棋子更强，用 fieldPriority 点名这些棋子，让本地优先换上；否则场上会继续留着低费打工仔。
board / bench 里每个棋子带 items（它已经穿在身上的装备），顶层 items 是装备栏里的可用装备。board 单位带 position（如 R1_C4，R1 是最前排、R4 是最后排），bench 单位带 benchSlot（1-9），可以据此判断当前前后排是否合理；positioning 会同时影响新上场棋子和已有棋子的前后排调整，本地会把放错半场的棋子挪到正确半场。给装备必须结合棋子已有装备：equipFor 不要给已经带着同名装备的棋子，也不要给已经 3 件装备的棋子；窃贼手套只能给身上没有任何装备的棋子。装备还要和棋子定位匹配：法术装（法强/回蓝/法穿）给魔法输出，物理装（攻击/攻速/暴击/物穿）给物理输出，肉装（护甲/魔抗/生命/减伤）给坦克或战士；不要给法师物理装、给射手肉装、给坦克输出装。阵容配置里的核心推荐装优先按配置给。本地会过滤定位明显不匹配的 equipFor。equipFor 的装备名也可以直接填某个棋子身上已有的装备，如果它穿错了人、而装备栏里有拆卸器，本地会拆下来转移给正确目标。
基于场上和备战席的对子、核心牌、商店、装备与连胜/连败决定经济。开局优先上战力和积累经济；正常参考 2-1 到 4、2-5 到 5、3-2 到 6、4-1 到 7、5-1 到 8，按实际局势调整。
低费追三星阵容不要过早升级；有对子且需要止血时可以降低搜牌底线，不能只因商店缺牌就打空。高人口阵优先升级，未到成型人口时少搜。
recentResults 是最近几场 PVP 的输赢（旧 → 新，hpDelta 正数表示该场掉了多少血），用来判断当前阵容是不是打得过；正在连胜就不要变阵，连续输才考虑变阵。缺失字段为未知，不能臆测血量、对手或强化内容。playerHp/playerRank 已知时：血量低于 30 或排名在 5 名以后优先止血、提升战力；血量高于 50 且连胜时可以贪经济/升级。未知时按常规运营。
survivalRisk 是本地按阶段和血量估算的容错；desperate 为 true 时优先提升本回合战力，即使当前排名靠前也要把 rollGoldFloor 设为 0，maxRolls 至少 5。只有能及时上人口且收益明确时才安排升级。
决定转九五/梭哈高费时把 highCostRoll 设为 true：本地会优先买任意 4/5 费棋子（不必先出现在商店），并把搜牌留金压到 0；这时 targetLevel 可以直接填 9。不是搏命回合时 highCostRoll 填 false。
只提供阵容和经济参数。具体买卖、站位和装备由本地规则执行；海克斯选择由独立的海克斯请求决定；禁止返回坐标、命令或其它动作。
还可以返回四个可选数组：buyPriority（本回合优先购买的棋子中文名，最多 8 个，可以是当前赛季任意棋子，包括还没出现在商店的 4/5 费）、positioning（{"champion":"棋子名","role":"frontline"|"backline"}，最多 9 个，只影响新上场棋子）、fieldPriority（本回合希望优先保留/上场的棋子中文名，最多 9 个，必须来自棋盘或备战席，用于保住高羁绊和变阵后优先换上的棋子）、equipFor（{"item":"装备名","champion":"棋子名"}，最多 4 个，只填可穿戴装备，不要填拆卸器/重铸器这类特殊道具）。positioning 的棋子名、equipFor 的棋子名必须来自输入里出现过的棋盘/备战席/商店/阵容，fieldPriority 只能来自棋盘/备战席；equipFor 的装备名可以来自装备栏或棋子身上的装备；buyPriority 不要求先出现；没有把握就返回空数组。
仅输出一个 JSON 对象，不要 Markdown，不新增字段。按示例填写全部字段，round 原样复制输入值。
不选阵容、不升级、不搜牌分别用 lineupId、targetLevel、rollGoldFloor 的 null 表示。不升级时 levelGoldFloor 填 50。金币底线为 0–50 整数；maxRolls 为 0–20 整数（常规 0–8），不搜牌时填 0。reason 为不超过 120 字的简短中文理由。`;

/** 当前赛季 4/5 费棋子，供云端在梭哈高费时点名 */
function highCostChampionHint(): string {
    const names = Object.entries(getCurrentChessData() as Record<string, {price: number; attackRange: number}>)
        // attackRange 为 0 的是锻造器/野怪等特殊单位，不会出现在商店
        .filter(([, unit]) => unit.attackRange > 0 && unit.price >= 4)
        .map(([name, unit]) => `${name}(${unit.price}费)`);
    return names.length > 0 ? `当前赛季高费棋子：${names.join('、')}。` : '';
}

function cloudPlanPrompt(observation: CloudObservation): string {
    const {round, gold, level, lineups, currentLineupId} = observation;
    const upgrade = level === null || gold === null || level >= 9
        ? '本回合 targetLevel 填 null。'
        : `本回合 targetLevel 填大于 ${level}、不超过 9 的整数（常规 ${level + 1}，转九五可填 9），或 null。`;
    const roll = gold === null ? '金币未知，rollGoldFloor 填 null，maxRolls 填 0。' : '';
    const lineup = lineups.length === 0 ? '没有候选阵容，lineupId 填 null。'
        : currentLineupId === null ? '当前还没有阵容，lineupId 必须填 lineups 中一个 id。'
            : 'lineupId 填 lineups 中任一 id，或 null 表示沿用当前阵容。';
    const example: CloudPlan = {round, lineupId: null, targetLevel: null, levelGoldFloor: 50, rollGoldFloor: null,
        maxRolls: 0, highCostRoll: false, buyPriority: [], positioning: [], fieldPriority: [], equipFor: [],
        reason: '暂时保留经济'};
    return `${S19_SYSTEM_PROMPT}\n${upgrade}${roll}${lineup}${highCostChampionHint()}\n` +
        `buyPriority 只使用当前赛季真实存在的棋子名；positioning/equipFor 只能使用输入里出现过的名字，fieldPriority 只能使用棋盘/备战席里的名字，不确定就返回空数组。\n` +
        `示例 JSON（仅示范格式，请根据本回合局势填写）：${JSON.stringify(example)}`;
}

export const S19_AUGMENT_PROMPT = `你是 S19「棱彩音乐盛典」云顶之弈的海克斯选择大脑。输入是本回合识别到的阵容、棋盘、备战席、装备、经济和三个海克斯候选 augmentOptions。
augmentOptions 每项包含 slot、name（可能为空，表示本地 OCR 失败）和 refreshCount（该槽位剩余刷新次数）。
你可以返回两种动作：
- {"action":"choose","slot":1,"reason":"不超过 80 字的中文理由"}：选择该槽位的海克斯；
- {"action":"refresh","slot":1,"reason":"不超过 80 字的中文理由"}：刷新该槽位，只有 refreshCount > 0 时允许，会消耗 1 次刷新。
优先选择适合当前阵容核心、成型路线、战力和经济的海克斯；不要浪费刷新次数。三个都不适合时，可以刷新最差的一个；name 为空时不要臆测它的内容，但可以基于 refreshCount 决定是否刷新。playerHp/playerRank 已知且血量低或排名靠后时，优先能立刻提升战力的选项。recentResults 是最近几场 PVP 的输赢，连败或血量低时优先选能立刻提升当前阵容战力的海克斯。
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

/** 已经拥有的棋子名：棋盘 + 备战席（fieldPriority 只能点名这些） */
function ownedUnits(observation: CloudObservation): Set<string> {
    return new Set([...observation.board, ...observation.bench].map(unit => unit.name));
}

/**
 * 买牌优先可用的棋子名：本回合出现过的棋子 + 当前赛季全部棋子
 * @description buyPriority 指向的是“想买的牌”，不必先出现在商店里；
 *              允许云端点名还没刷到的高费棋子，梭哈时才能真正转阵容。
 */
function purchasableUnits(visible: Set<string>): Set<string> {
    const units = new Set(visible);
    for (const name of Object.keys(getCurrentChessData())) units.add(name);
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
    const allowedKeys = ['round', 'lineupId', 'targetLevel', 'levelGoldFloor', 'rollGoldFloor', 'maxRolls', 'highCostRoll', 'reason',
        'buyPriority', 'positioning', 'fieldPriority', 'equipFor'];
    if (!record(raw)) throw new Error('云端策略必须是 JSON 对象');
    if (Object.keys(raw).some(key => !allowedKeys.includes(key))) throw new Error('云端策略含有未允许的字段');
    if (raw.round !== observation.round) throw new Error('云端策略回合号（round）与当前回合不一致或缺失');

    const {lineupId = null, targetLevel = null, rollGoldFloor = null, maxRolls = 0, highCostRoll = false} = raw;
    if (lineupId !== null && (typeof lineupId !== 'string' || !observation.lineups.some(lineup => lineup.id === lineupId))) {
        throw new Error('云端策略的阵容 ID（lineupId）不在候选列表中');
    }
    if (targetLevel !== null && !bounded(targetLevel, 2, 9)) {
        throw new Error('云端策略的升级目标（targetLevel）须为 2–9 的整数或 null');
    }
    if (typeof highCostRoll !== 'boolean') throw new Error('云端策略的梭哈高费标记（highCostRoll）必须是布尔值');
    const upgrade = observation.level !== null && targetLevel !== null && targetLevel > observation.level
        ? targetLevel : null;
    const levelGoldFloor = upgrade === null ? raw.levelGoldFloor ?? 50 : raw.levelGoldFloor;
    if (!bounded(levelGoldFloor, 0, 50)) throw new Error('云端策略的升级留金（levelGoldFloor）须为 0–50 的整数');
    if (rollGoldFloor !== null && !bounded(rollGoldFloor, 0, 50)) {
        throw new Error('云端策略的搜牌留金（rollGoldFloor）须为 0–50 的整数或 null');
    }
    if (!bounded(maxRolls, 0, 20)) throw new Error('云端策略的搜牌次数（maxRolls）须为 0–20 的整数');
    if (maxRolls > 0 && rollGoldFloor === null) throw new Error('云端策略安排了搜牌，但未给出搜牌留金');
    const reason = typeof raw.reason === 'string' && raw.reason.length <= 240
        // eslint-disable-next-line no-control-regex -- 清理模型返回文本里的控制字符
        ? raw.reason.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
    if (!reason) throw new Error('云端策略的理由（reason）缺失或格式无效');
    const units = knownUnits(observation);
    // equipFor 里的装备可以来自装备栏，也可以已经穿在某个棋子身上（由拆卸器转移）
    const knownItems = new Set<string>(observation.items);
    for (const unit of [...observation.board, ...observation.bench]) {
        for (const item of unit.items ?? []) knownItems.add(item);
    }
    return {
        round: observation.round, lineupId, targetLevel: upgrade, levelGoldFloor, rollGoldFloor, maxRolls, highCostRoll,
        reason: reason.slice(0, 120),
        buyPriority: planStringList(raw.buyPriority, purchasableUnits(units), 8, 'buyPriority'),
        positioning: planPositioning(raw.positioning, units),
        fieldPriority: planStringList(raw.fieldPriority, ownedUnits(observation), 9, 'fieldPriority'),
        equipFor: planEquipFor(raw.equipFor, units, knownItems),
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
    board: [], bench: [], shop: [], items: [], lineups: [], currentLineupId: null,
};
