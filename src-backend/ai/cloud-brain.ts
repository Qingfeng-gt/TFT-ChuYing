import { DEEPSEEK_DEFAULTS, type CloudAugmentChoice, type CloudObservation, type CloudPlan, type CloudSettings } from './cloud-types';
import { getCurrentChessData } from '../TFTInfo/SeasonRegistry';
import {canPivotCloudLineup, isNormalCloudChampion} from './cloud-policy';

/** 回合计划只表达意图；下发前后都由本地检查可行性。 */
export const S19_SYSTEM_PROMPT = `你为 S19 云顶之弈生成本回合可执行的运营计划，目标是进前四。只使用输入证据；缺失或未识别意味着未知，不是空位、零金币或没选海克斯。

状态可信度：board/bench 的单位可能带 verification。action=本回合本地操作确认；observed=本帧识别；stale=身份来自历史推断、本帧没有重新识别。stale 棋子只能作为参考，不能用来证明"没有某张牌"，也不能单独支撑卖牌、换人或给装备；occupancy 里的 unidentified 同样不是空位。stateHealth.reliable=false 时，优先做当前商店、经济和升级等低风险动作，不要围绕未验证棋子大幅变阵或给出精细站位。stateVersion 只用于本地校验，不要复制进输出。

按优先级决策：
1. 止血：survivalRisk.desperate=true 时优先提升这一轮阵面；用自然商店的升星、已拥有的成套棋子和可用装备。若还有搜买空间和时间，搜牌不保利息（rollGoldFloor=0）。濒死时只有能马上多上一个棋子、且金钱和时间仍足以补强才升级；升级回合不刷新。
2. 即时战力：boardTraits 才是已上场羁绊；benchTraits/ownedTraits 只是潜力。先保带装主力、星级和已成型羁绊，再考虑增加前排或输出，不按最终阵容名单硬换。
3. 路线与经济：按当前/下一人口的 stages、threeStarTargets、coreItems、已选 selectedAugments 和商店决定搜牌或升级。参考 2-1/4级、2-5/5级、3-2/6级、4-1/7级、5-1/8级，不为追节奏做不可执行的升级。低费追三星有进度时不提前拉人口；稳定连胜时不乱花钱。
4. 变阵是例外：连败或当前过渡乏力，且另一套有更多可立即上场的核心、缺口更小、与已选强化更相配，才选 pivot。健康连胜或刚换阵时不换。lineupId 用候选精确 ID；未定阵时可初选，沿用填 null。

先选 primaryAction：level=本回合先升一级、不搜；roll=当前等级搜质量；stabilize=优先上场止血，必要时搜；economy=不买经验/刷新，只做低成本补强；pivot=换阵并上已有质量，可搜补强但不升级。
- 只有 level 能填 targetLevel，且只能是 actionBudget.levelUp.toLevel。要求 affordable=true、blockedReason=null；levelGoldFloor 不超过 maxGoldFloor。不升级用 targetLevel=null、levelGoldFloor=50。
- 搜牌同时满足金币和时间：maxRolls 不超过 roll.estimatedMaxByTime、roll.maxByGold，以及扣除留金后按每搜 2 金、至少留 1 金买牌算出的次数。时间未知时不升级、不搜牌、不卖牌；搜牌预算为零时不搜。无搜牌用 maxRolls=0、rollGoldFloor=null。highCostRoll 默认 false；仅在追高费质量时允许额外买能立即合星的非目标高费，不扩大搜牌预算。
- buyPriority（≤8）按本回合价值排：先当前商店的关键牌，再是本轮搜牌目标。考虑现有对子、费用和空位；备战席满时优先能合星的牌或先上场腾位。economy 只能花不损失当前利息档的钱；买单张高费前先检查买得起、能否马上变强。
- fieldPriority（≤9）按上场优先级排已拥有棋子，也可列出同时列于 buyPriority 的现有商店棋子。有空位先补人口；满人口才考虑用明确更强的替补换下无装、未成型的棋子。人口用 actionBudget.board.free，不用棋盘几何空格数；不依赖未识别棋子下场。
- sellPriority（≤6）按顺序给 {"champion":"名字","benchSlot":1}。仅列可明确放弃的已识别、无装、单张 1 星备战席棋子；不卖核心、当前过渡、对子、追三目标、特殊单位和本计划需要的棋子，也不卖场上棋子。
- positioning（≤9）给 {"champion":"名字","role":"frontline"或"backline"}。equipFor（≤4）给 {"item":"装备名","champion":"名字"}；看 combatRole、核心推荐和已穿装备。只分配可穿装备；有拆卸器时才考虑转移已穿装备。不重复穿同名，不超过三件，窃贼手套只给空装棋子。

只输出一个 JSON 对象，round 原样复制；留金 0–50、maxRolls 0–20，均为整数。timeLeftSource=estimated 代表本地由回合开始时间推算，不是倒计时 OCR，必须留出更大安全余量；timeLeftSource=unknown 时不要承诺时间敏感操作。reason 用不超过 120 字说明当前最重要的一个证据和取舍。空数组表示无建议；禁止输出坐标、命令、Markdown 或未定义字段。`;

/** 当前赛季 4/5 费棋子，供云端在梭哈高费时点名 */
export function highCostChampionHint(): string {
    const names = Object.entries(getCurrentChessData() as Record<string, {price: number; attackRange: number}>)
        // attackRange 为 0 的是锻造器/野怪等特殊单位，不会出现在商店
        .filter(([, unit]) => unit.attackRange > 0 && unit.price >= 4)
        .map(([name, unit]) => `${name}(${unit.price}费)`);
    return names.length > 0 ? `当前赛季高费棋子：${names.join('、')}。` : '';
}

/** 供真实对局和离线 A/B 回放复用。 */
export function cloudPlanPrompt(observation: CloudObservation): string {
    const {round, level, gold, lineups, currentLineupId, actionBudget} = observation;
    const next = actionBudget?.levelUp;
    const upgrade = observation.timeLeftSource !== 'unknown' && next && next.affordable === true && !next.blockedReason && level !== null
        ? `targetLevel 只能填 ${next.toLevel} 或 null；升级费用 ${next.cost}，留金至多 ${next.maxGoldFloor}。`
        : '本回合 targetLevel 填 null（升级不可执行或未确认）。';
    const canRoll = gold !== null && (actionBudget?.roll.maxByGold ?? 0) > 0 && (actionBudget?.roll.estimatedMaxByTime ?? 0) > 0;
    const roll = canRoll ? '' : '搜牌预算不足或未知，rollGoldFloor 填 null，maxRolls 填 0。';
    const lineup = lineups.length === 0 ? '没有候选阵容，lineupId 填 null。'
        : currentLineupId === null ? '尚未确定阵容，优先从 lineups 中初选。'
            : canPivotCloudLineup(observation) ? '沿用阵容时 lineupId=null。' : '本回合禁止变阵，lineupId=null。';
    const example: CloudPlan = {round, primaryAction: 'stabilize', lineupId: null,
        targetLevel: null, levelGoldFloor: 50, rollGoldFloor: null, maxRolls: 0, highCostRoll: false,
        buyPriority: [], positioning: [], fieldPriority: [], sellPriority: [], equipFor: [], reason: '一句话说明取舍'};
    return `${S19_SYSTEM_PROMPT}\n${upgrade} ${roll} ${lineup} ${highCostChampionHint()}\n` +
        `字段结构（不是推荐策略，必须按局势重新填写）：${JSON.stringify(example)}`;
}

export const S19_AUGMENT_PROMPT = `你是 S19「棱彩音乐盛典」云顶之弈的海克斯选择大脑。输入是本回合识别到的阵容、棋盘、备战席、装备、经济和三个海克斯候选 augmentOptions。
augmentOptions 每项包含 slot、name（可能为空，表示本地 OCR 失败）和 refreshCount（该槽位剩余刷新次数）。
你可以返回两种动作：
- {"action":"choose","slot":1,"reason":"不超过 80 字的中文理由"}：选择该槽位的海克斯；
- {"action":"refresh","slot":1,"reason":"不超过 80 字的中文理由"}：刷新该槽位，只有 refreshCount > 0 时允许，会消耗 1 次刷新。
优先选择适合当前阵容核心、成型路线、战力和经济的海克斯；不要浪费刷新次数。selectedAugments 是本局已经选过的海克斯，优先选能和它们配合的强化；lineups[].stages / coreItems 可以用来判断哪个海克斯更贴合后续成型路线。timeLeftMs 是剩余可操作时间，时间很少时不要为了刷新而错过选择。三个都不适合时，可以刷新最差的一个；name 为空时不要臆测它的内容，但可以基于 refreshCount 决定是否刷新。playerHp/playerRank 已知且血量低或排名靠后时，优先能立刻提升战力的选项。recentResults 是最近几场 PVP 的输赢，连败或血量低时优先选能立刻提升当前阵容战力的海克斯。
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
        for (const stage of lineup.stages ?? []) for (const name of stage.champions) units.add(name);
    }
    return units;
}

/**
 * 买牌优先可用的棋子名：本回合出现过的棋子 + 当前赛季全部棋子
 * @description buyPriority 指向的是“想买的牌”，不必先出现在商店里；
 *              允许云端点名还没刷到的高费棋子，梭哈时才能真正转阵容。
 */
function purchasableUnits(visible: Set<string>): Set<string> {
    return new Set([...visible, ...Object.keys(getCurrentChessData())].filter(isNormalCloudChampion));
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

function planSellPriority(value: unknown, allowed: Set<string>): NonNullable<CloudPlan['sellPriority']> {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new Error('sellPriority 必须是数组');
    const result: NonNullable<CloudPlan['sellPriority']> = [];
    for (const entry of value) {
        if (!record(entry) || typeof entry.champion !== 'string' || !bounded(entry.benchSlot, 1, 9)) {
            throw new Error('sellPriority 条目必须包含棋子名和 1–9 备战席槽位');
        }
        const champion = entry.champion.trim();
        if (allowed.has(champion)) result.push({champion, benchSlot: entry.benchSlot});
        if (result.length >= 6) break;
    }
    return result;
}

/** 解析策略草案。数值可行性由 reviewCloudPlan 检查；不要直接执行这里的返回值。 */
export function readCloudPlan(raw: unknown, observation: CloudObservation): CloudPlan {
    const allowedKeys = ['round', 'lineupId', 'targetLevel', 'levelGoldFloor', 'rollGoldFloor', 'maxRolls', 'highCostRoll', 'reason',
        'primaryAction', 'buyPriority', 'positioning', 'fieldPriority', 'sellPriority', 'equipFor'];
    if (!record(raw)) throw new Error('云端策略必须是 JSON 对象');
    if (Object.keys(raw).some(key => !allowedKeys.includes(key))) throw new Error('云端策略含有未允许的字段');
    if (raw.round !== observation.round) throw new Error('云端策略回合号（round）与当前回合不一致或缺失');

    const {lineupId = null, targetLevel = null, rollGoldFloor = null, maxRolls = 0, highCostRoll = false} = raw;
    if (lineupId !== null && (typeof lineupId !== 'string' || !observation.lineups.some(lineup => lineup.id === lineupId))) {
        throw new Error('云端策略的阵容 ID（lineupId）不在候选列表中');
    }
    if (typeof highCostRoll !== 'boolean') throw new Error('云端策略的梭哈高费标记（highCostRoll）必须是布尔值');
    if (raw.primaryAction !== undefined && raw.primaryAction !== 'stabilize' && raw.primaryAction !== 'level' &&
        raw.primaryAction !== 'roll' && raw.primaryAction !== 'economy' && raw.primaryAction !== 'pivot') {
        throw new Error('云端策略的主要目标（primaryAction）无效');
    }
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
    const asNumber = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : -1;
    const buyPriority = planStringList(raw.buyPriority, purchasableUnits(units), 8, 'buyPriority');
    const fieldable = new Set([
        ...observation.board, ...observation.bench, ...observation.shop.filter(unit => buyPriority.includes(unit.name)),
    ].map(unit => unit.name).filter(isNormalCloudChampion));
    return {
        round: observation.round, lineupId, targetLevel: targetLevel === null ? null : asNumber(targetLevel),
        levelGoldFloor: targetLevel === null && raw.levelGoldFloor === undefined ? 50 : asNumber(raw.levelGoldFloor),
        rollGoldFloor: rollGoldFloor === null ? null : asNumber(rollGoldFloor), maxRolls: asNumber(maxRolls), highCostRoll,
        primaryAction: raw.primaryAction,
        reason: reason.slice(0, 120),
        buyPriority,
        positioning: planPositioning(raw.positioning, units),
        fieldPriority: planStringList(raw.fieldPriority, fieldable, 9, 'fieldPriority'),
        sellPriority: planSellPriority(raw.sellPriority, units),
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
                                       signal: AbortSignal, timeoutMs: number,
                                       systemPrompt = cloudPlanPrompt(observation)): Promise<CloudPlan> {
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
                    {role: 'system', content: systemPrompt},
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
    round: '3-2', phase: 'planning', timeLeftMs: 25_000, gold: 34, level: 5, xp: {current: 8, total: 20}, streak: null,
    stateVersion: 0,
    stateHealth: {
        version: 0,
        board: {identified: 0, stale: 0, unidentified: 0, empty: 28},
        bench: {identified: 0, stale: 0, unidentified: 0, empty: 9},
        conflicts: 0, reliable: true,
    },
    playerHp: 100, playerRank: 1,
    board: [], bench: [], shop: [], items: [], lineups: [], currentLineupId: null,
    boardTraits: [], benchTraits: [], ownedTraits: [], selectedAugments: [],
    occupancy: {
        board: {occupied: [], identified: [], unidentified: [], empty: []},
        bench: {occupied: [], identified: [], unidentified: [], empty: []},
    },
};
