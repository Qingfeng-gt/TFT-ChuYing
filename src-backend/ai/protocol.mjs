export const SCHEMA_VERSION = 1;
export const MAX_MESSAGE_BYTES = 256 * 1024;

const MIN_CONFIDENCE = 0.9;
const SHOP_SLOTS = Array.from({ length: 5 }, (_, index) => `SHOP_SLOT_${index + 1}`);
const BENCH_SLOTS = Array.from({ length: 9 }, (_, index) => `SLOT_${index + 1}`);
const BOARD_SLOTS = Array.from({ length: 28 }, (_, index) => `R${Math.floor(index / 7) + 1}_C${index % 7 + 1}`);

export function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function expect(condition, message) {
    if (!condition) throw new Error(message);
}

function confidence(value, field) {
    expect(Number.isFinite(value) && value >= 0 && value <= 1, `${field}.confidence 必须在 0 到 1 之间`);
    return value;
}

function integer(value, field, minimum) {
    expect(Number.isSafeInteger(value) && value >= minimum, `${field} 必须是至少为 ${minimum} 的整数`);
    return value;
}

function numberField(value, field, minimum) {
    if (value === undefined || (isRecord(value) && value.status === 'unknown' && value.value === null)) {
        return { status: 'unknown', value: null };
    }
    expect(isRecord(value) && value.status === 'known', `${field} 必须标记为 known 或 unknown`);
    return { status: 'known', value: integer(value.value, field, minimum), confidence: confidence(value.confidence, field) };
}

function xpField(value) {
    if (value === undefined || (isRecord(value) && value.status === 'unknown')) return { status: 'unknown' };
    expect(isRecord(value) && value.status === 'known', 'xp 必须标记为 known 或 unknown');
    const current = integer(value.current, 'xp.current', 0);
    const total = integer(value.total, 'xp.total', 1);
    expect(current <= total, 'xp.current 不得大于 xp.total');
    return { status: 'known', current, total, confidence: confidence(value.confidence, 'xp') };
}

function enumField(value, field, choices) {
    if (value === undefined || value === 'unknown') return 'unknown';
    expect(choices.includes(value), `${field} 的取值无效`);
    return value;
}

function slotMap(raw, slots, field) {
    expect(raw === undefined || isRecord(raw), `${field} 必须是槽位对象`);
    const provided = raw ?? {};
    for (const slot of Object.keys(provided)) expect(slots.includes(slot), `${field} 包含无效槽位: ${slot}`);

    return Object.fromEntries(slots.map(slot => {
        const value = provided[slot];
        const path = `${field}.${slot}`;
        if (value === undefined) return [slot, { status: 'unknown' }];
        expect(isRecord(value), `${path} 必须是对象`);
        if (value.status === 'unknown') return [slot, { status: 'unknown' }];
        expect(['empty', 'occupied', 'identified'].includes(value.status), `${path}.status 无效`);
        const result = { status: value.status, confidence: confidence(value.confidence, path) };
        if (value.status === 'identified') {
            expect(typeof value.unitId === 'string' && /^[\w.-]{1,128}$/.test(value.unitId), `${path}.unitId 无效`);
            result.unitId = value.unitId;
            if (field === 'shop') result.cost = value.cost == null ? null : integer(value.cost, `${path}.cost`, 0);
        }
        return [slot, result];
    }));
}

export function normalizeObservation(frame, sessionId, observationId, engine) {
    expect(isRecord(frame), '观察帧必须是对象');
    const round = frame.round ?? null;
    const season = frame.season ?? null;
    expect(round === null || (typeof round === 'string' && /^\d{1,2}-\d{1,2}$/.test(round)), 'round 格式应为 2-1 或 null');
    expect(season === null || (typeof season === 'string' && /^[\w.-]{1,32}$/.test(season)), 'season 格式无效');
    const geometry = frame.geometry ?? null;
    expect(geometry === null || isRecord(geometry), 'geometry 必须是对象或 null');
    return {
        schemaVersion: SCHEMA_VERSION,
        sessionId,
        observationId,
        capturedAtMs: frame.capturedAtMs == null ? null : integer(frame.capturedAtMs, 'capturedAtMs', 0),
        source: {
            engine,
            season,
            provider: enumField(frame.provider, 'provider', ['cpu', 'directml', 'cuda']),
            capture: enumField(frame.capture, 'capture', ['file', 'dxgi', 'gdi']),
        },
        geometry: geometry === null ? null : {
            width: integer(geometry.width, 'geometry.width', 1),
            height: integer(geometry.height, 'geometry.height', 1),
        },
        round,
        phase: enumField(frame.phase, 'phase', ['planning', 'combat', 'ended']),
        shopStatus: enumField(frame.shopStatus, 'shopStatus', ['open', 'closed']),
        modalStatus: enumField(frame.modalStatus, 'modalStatus', ['none', 'augment', 'carousel', 'other']),
        gold: numberField(frame.gold, 'gold', 0),
        level: numberField(frame.level, 'level', 1),
        xp: xpField(frame.xp),
        playerHp: numberField(frame.playerHp, 'playerHp', 0),
        board: slotMap(frame.board, BOARD_SLOTS, 'board'),
        bench: slotMap(frame.bench, BENCH_SLOTS, 'bench'),
        shop: slotMap(frame.shop, SHOP_SLOTS, 'shop'),
    };
}

function checkShop(observation, cost) {
    if (observation.phase !== 'planning' || observation.shopStatus !== 'open' || observation.modalStatus !== 'none') {
        return 'shop-not-ready';
    }
    if (observation.gold.status !== 'known' || observation.gold.confidence < MIN_CONFIDENCE) return 'gold-unknown';
    if (observation.gold.value < cost) return 'insufficient-gold';
    return null;
}

function checkBuy(observation, slot, expectedUnitId) {
    if (!SHOP_SLOTS.includes(slot)) return 'invalid-slot';
    if (observation.phase !== 'planning' || observation.shopStatus !== 'open' || observation.modalStatus !== 'none') {
        return 'shop-not-ready';
    }
    const offer = observation.shop[slot];
    if (offer.status !== 'identified' || offer.confidence < MIN_CONFIDENCE || !Number.isSafeInteger(offer.cost) || offer.cost <= 0) return 'offer-unknown';
    if (offer.unitId !== expectedUnitId) return 'offer-changed';
    const shopRejection = checkShop(observation, offer.cost);
    if (shopRejection) return shopRejection;
    if (!Object.values(observation.bench).some(unit => unit.status === 'empty' && unit.confidence >= MIN_CONFIDENCE)) {
        return 'bench-space-unconfirmed';
    }
    return null;
}

export function decideExample(observation) {
    const slot = SHOP_SLOTS.find(candidate => checkBuy(observation, candidate, observation.shop[candidate].unitId) === null);
    return {
        sessionId: observation.sessionId,
        basedOnObservationId: observation.observationId,
        action: slot ? { type: 'buy', slot, expectedUnitId: observation.shop[slot].unitId } : { type: 'wait' },
    };
}

export function simulateDecision(decision, observation) {
    if (!isRecord(decision) || !isRecord(decision.action)) return { status: 'rejected', code: 'invalid-decision' };
    if (decision.sessionId !== observation.sessionId || decision.basedOnObservationId !== observation.observationId) {
        return { status: 'rejected', code: 'stale-observation' };
    }
    const { action } = decision;
    if (action.type === 'wait') return { status: 'simulated', code: 'wait' };
    let rejection;
    if (action.type === 'buy') rejection = checkBuy(observation, action.slot, action.expectedUnitId);
    else if (action.type === 'refresh') rejection = checkShop(observation, 2);
    else if (action.type === 'level') rejection = checkShop(observation, 4);
    else return { status: 'rejected', code: 'unsupported-action' };
    return rejection ? { status: 'rejected', code: rejection } : { status: 'simulated', code: action.type };
}
