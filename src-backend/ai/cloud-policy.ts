import {assessLevelPurchase, shopRollTimeNeeded} from '../services/RoundActionBudget';
import {UNPURCHASABLE_CHESS, UNSELLABLE_BOARD_UNITS} from '../TFTInfo/chess';
import type {CloudActionBudget, CloudOccupancy, CloudObservation, CloudPlan, CloudSellTarget, CloudUnit} from './cloud-types';

export const SHOP_ROLL_COST = 2;
export const MIN_ROLL_PURCHASE_GOLD = 1;
export const CLOUD_SALE_START_MS = 5_000;
export const CLOUD_ROLL_START_MS = 5_000;
const EXTRA_ROLL_MS = 1_500;
const MAX_PLAN_ROLLS = 20;
const EMERGENCY_FALLBACK_ROLLS = 3;
const HEALTHY_HP = 50;

export function isNormalCloudChampion(name: string): boolean {
    return !UNPURCHASABLE_CHESS.has(name) && !UNSELLABLE_BOARD_UNITS.has(name) && !/锻造器|时空核心/.test(name);
}

export function rollLimitByTime(timeLeftMs: number, requiredMs: number): number {
    const minimum = Math.max(CLOUD_ROLL_START_MS, requiredMs);
    if (timeLeftMs < minimum) return 0;
    return Math.min(timeLeftMs < 10_000 ? 2 : MAX_PLAN_ROLLS,
        1 + Math.floor((timeLeftMs - minimum) / EXTRA_ROLL_MS));
}

export function buildCloudActionBudget(input: {
    level: number | null;
    xp: CloudObservation['xp'];
    gold: number | null;
    timeLeftMs: number | null;
    boardCapacity: number | null;
    boardOccupied: number | null;
    benchOccupied: number | null;
    desperate: boolean;
    canFieldAnotherUnit: boolean | null;
    canImproveBoard: boolean;
    equipCount: number;
}): CloudActionBudget {
    const {level, xp, gold, timeLeftMs, boardCapacity, boardOccupied, benchOccupied, desperate, equipCount} = input;
    const boardFree = boardCapacity === null || boardOccupied === null
        ? null : Math.max(0, boardCapacity - boardOccupied);
    const benchFree = benchOccupied === null ? null : Math.max(0, 9 - benchOccupied);
    const rollRequiredMs = shopRollTimeNeeded(desperate, input.canImproveBoard, equipCount);

    let levelUp: CloudActionBudget['levelUp'] = null;
    if (level !== null && Number.isInteger(level) && level >= 1 && level < 10 && xp &&
        Number.isInteger(xp.current) && Number.isInteger(xp.total) && xp.current >= 0 && xp.current < xp.total) {
        const xpNeeded = xp.total - xp.current;
        // 不用预期经验表填补 OCR 缺失；有读数才估算。历史回放缺时间时只校验已知约束。
        const {cost, requiredMs, reason} = assessLevelPurchase({
            xpNeeded, gold: gold ?? Infinity, goldFloor: 0, timeLeftMs: timeLeftMs ?? Infinity,
            urgent: desperate, canFieldAnotherUnit: input.canFieldAnotherUnit !== false,
            equipReserveMs: equipCount > 0 ? 2_200 : 0,
        });
        levelUp = {
            fromLevel: level, toLevel: level + 1, xpNeeded, cost, requiredMs,
            goldAfter: gold === null || gold < cost ? null : gold - cost,
            affordable: gold === null ? null : gold >= cost,
            maxGoldFloor: gold === null || gold < cost ? null : Math.min(50, gold - cost),
            canFieldAnotherUnit: input.canFieldAnotherUnit,
            blockedReason: gold === null ? '金币未知' : reason,
        };
    }
    return {
        levelUp,
        board: {capacity: boardCapacity, occupied: boardOccupied, free: boardFree},
        bench: {capacity: 9, occupied: benchOccupied, free: benchFree},
        roll: {
            cost: SHOP_ROLL_COST,
            maxByGold: gold === null ? null : affordableRolls(gold, 0),
            estimatedMaxByTime: timeLeftMs === null ? null : rollLimitByTime(timeLeftMs, rollRequiredMs),
            requiredMs: rollRequiredMs,
        },
    };
}

function occupancyCount(side: CloudOccupancy['board'] | CloudOccupancy['bench'] | undefined,
                        fallback: number | null): number | null {
    return side?.occupiedCount ?? (side?.complete === false ? null : fallback);
}

/** 自然商店与搜牌购买遵守同一金币底线。经济回合只花当前利息档之上的金币。 */
export function cloudShopGoldFloor(plan: CloudPlan, gold: number): number {
    if (plan.targetLevel !== null) return plan.levelGoldFloor;
    if (plan.rollGoldFloor !== null) return plan.rollGoldFloor;
    return plan.primaryAction === 'economy' ? Math.min(50, Math.floor(gold / 10) * 10) : 0;
}

export function affordableRolls(gold: number, floor: number): number {
    return Math.max(0, Math.floor((gold - floor - MIN_ROLL_PURCHASE_GOLD) / SHOP_ROLL_COST));
}

/** 卖牌保护只锁核心/当前过渡，不锁全人口候选；否则明确放弃的远期棋子也无法卖出。 */
export function cloudSaleProtectedNames(observation: Pick<CloudObservation, 'lineups' | 'level' | 'currentLineupId'>,
                                        plan: CloudPlan): Set<string> {
    const names = new Set([...plan.buyPriority, ...plan.fieldPriority, ...plan.equipFor.map(pair => pair.champion)]);
    for (const lineup of observation.lineups) {
        if (lineup.id !== observation.currentLineupId && lineup.id !== plan.lineupId) continue;
        for (const name of lineup.core) names.add(name);
        const stages = lineup.stages ?? [];
        const level = observation.level;
        const active = level === null ? undefined : [...stages].reverse().find(stage => stage.level <= level) ?? stages[0];
        for (const name of active?.champions ?? []) names.add(name);
        for (const stage of stages) {
            for (const name of [...(stage.core ?? []), ...(stage.threeStarTargets ?? [])]) names.add(name);
        }
    }
    return names;
}

export function canSellCloudBenchUnit(unit: CloudUnit, owned: readonly CloudUnit[], protectedNames: ReadonlySet<string>): boolean {
    return unit.stars === 1 && (unit.items?.length ?? 0) === 0 && isNormalCloudChampion(unit.name) &&
        !protectedNames.has(unit.name) && owned.filter(other => other.name === unit.name).length === 1;
}

function validSellTargets(plan: CloudPlan, observation: CloudObservation): CloudSellTarget[] {
    if (observation.timeLeftSource === 'unknown' ||
        (observation.timeLeftMs != null && observation.timeLeftMs < CLOUD_SALE_START_MS)) return [];
    const protectedNames = cloudSaleProtectedNames(observation, plan);
    const owned = [...observation.board, ...observation.bench];
    const slots = new Set<number>();
    return (plan.sellPriority ?? []).filter(target => {
        const unit = observation.bench.find(unit => unit.benchSlot === target.benchSlot);
        if (!unit || unit.name !== target.champion || slots.has(target.benchSlot) ||
            observation.occupancy?.bench.unidentified.includes(target.benchSlot) ||
            !canSellCloudBenchUnit(unit, owned, protectedNames)) return false;
        slots.add(target.benchSlot);
        return slots.size <= 6;
    });
}

/** 满席时也可先上场腾位，或在确认可以买到即合星的牌时继续搜。 */
function canMakeRollBuySpace(observation: CloudObservation, budget: CloudActionBudget, plan: CloudPlan, spendable: number): boolean {
    if ((budget.bench.free ?? 0) > 0 || (plan.sellPriority?.length ?? 0) > 0) return true;
    const fielded = new Set(observation.board.map(unit => unit.name));
    if ((budget.board.free ?? 0) > 0 && observation.bench.some(unit =>
        isNormalCloudChampion(unit.name) && !fielded.has(unit.name))) return true;
    const owned = [...observation.board, ...observation.bench];
    const protectedNames = cloudSaleProtectedNames(observation, plan);
    const mergeTarget = owned.some(unit => unit.stars === 1 && isNormalCloudChampion(unit.name) &&
        (fielded.has(unit.name) || protectedNames.has(unit.name) || (plan.highCostRoll && unit.cost >= 4)) &&
        spendable >= SHOP_ROLL_COST + unit.cost && !owned.some(other => other.name === unit.name && (other.stars ?? 0) >= 3) &&
        owned.filter(other => other.name === unit.name && other.stars === 1).length >= 2);
    return mergeTarget || ((observation.timeLeftMs ?? 0) >= Math.max(CLOUD_SALE_START_MS, budget.roll.requiredMs + 2500) &&
        observation.bench.some(unit => unit.benchSlot != null && canSellCloudBenchUnit(unit, owned, protectedNames)));
}

export type CloudPlanIssue = 'lineupBlocked' | 'levelNotNext' | 'levelUnknown' | 'levelUnaffordable' | 'levelTimeOrField' |
    'levelFloorInvalid' | 'rollGold' | 'rollTime' | 'rollLimitInvalid' | 'rollFloorInvalid' | 'emergencyEconomy' |
    'actionConflict' | 'saleBlocked' | 'rollSpace' | 'emergencyNoAction';

export function canPivotCloudLineup(observation: Pick<CloudObservation, 'streak' | 'playerHp' | 'lineupState' | 'recentResults'>): boolean {
    const wins = observation.recentResults?.slice(-3).filter(result => result.result === 'win').length ?? 0;
    const healthyWinning = (observation.playerHp ?? 0) >= HEALTHY_HP &&
        ((observation.streak?.type === 'win' && observation.streak.count >= 2) || wins >= 2);
    return !healthyWinning && (observation.lineupState?.roundsSinceChange ?? Infinity) > 2;
}

export function cloudBudgetAtTime(budget: CloudActionBudget, timeLeftMs: number): CloudActionBudget {
    return {...budget, roll: {...budget.roll, estimatedMaxByTime: rollLimitByTime(timeLeftMs, budget.roll.requiredMs)}};
}

/** 先收紧不可执行的建议；只有已确认濒死且有搜买条件时，才显式添加限额止血回退。 */
export function reviewCloudPlan(draft: CloudPlan, observation: CloudObservation): {plan: CloudPlan; issues: CloudPlanIssue[]} {
    const desperate = observation.survivalRisk?.desperate === true;
    const budget = observation.actionBudget ?? buildCloudActionBudget({
        ...observation, timeLeftMs: observation.timeLeftMs ?? null,
        boardCapacity: null,
        boardOccupied: occupancyCount(observation.occupancy?.board, observation.occupancy?.board.occupied.length ?? null),
        benchOccupied: occupancyCount(observation.occupancy?.bench, observation.occupancy?.bench.occupied.length ?? null),
        desperate, canFieldAnotherUnit: null, canImproveBoard: false, equipCount: 0,
    });
    const issues = new Set<CloudPlanIssue>();
    const {gold, currentLineupId} = observation;
    let {lineupId, targetLevel, levelGoldFloor, rollGoldFloor, maxRolls, primaryAction, highCostRoll} = draft;
    if (lineupId === currentLineupId) lineupId = null;
    primaryAction ??= lineupId && currentLineupId ? 'pivot' : targetLevel !== null ? 'level'
        : maxRolls > 0 ? 'roll' : desperate ? 'stabilize' : 'economy';
    if (lineupId && (!observation.lineups.some(lineup => lineup.id === lineupId) ||
        (currentLineupId && (primaryAction !== 'pivot' || !canPivotCloudLineup(observation))))) {
        issues.add('lineupBlocked');
        lineupId = null;
    }
    const next = budget.levelUp;
    if (draft.maxRolls > 0 && (primaryAction === 'level' || primaryAction === 'economy' || targetLevel !== null)) issues.add('actionConflict');
    if (targetLevel !== null) {
        if (!Number.isInteger(levelGoldFloor) || levelGoldFloor < 0 || levelGoldFloor > 50) issues.add('levelFloorInvalid');
        if (!next || gold === null) issues.add('levelUnknown');
        else if (targetLevel !== next.toLevel) issues.add('levelNotNext');
        else if (!next.affordable || gold < next.cost + levelGoldFloor) issues.add('levelUnaffordable');
        else if (next.blockedReason || (desperate && next.canFieldAnotherUnit === false) ||
            observation.timeLeftSource === 'unknown' ||
            (observation.timeLeftMs != null && observation.timeLeftMs < next.requiredMs)) issues.add('levelTimeOrField');
        if (primaryAction !== 'level') issues.add('actionConflict');
        if (issues.has('levelFloorInvalid') || issues.has('levelUnknown') || issues.has('levelNotNext') ||
            issues.has('levelUnaffordable') || issues.has('levelTimeOrField') || primaryAction !== 'level') targetLevel = null;
    }
    if (targetLevel === null) levelGoldFloor = 50;
    if (!Number.isInteger(maxRolls) || maxRolls < 0 || maxRolls > MAX_PLAN_ROLLS) {
        issues.add('rollLimitInvalid');
        maxRolls = maxRolls > MAX_PLAN_ROLLS ? MAX_PLAN_ROLLS : 0;
    }
    if (maxRolls > 0) {
        if (rollGoldFloor === null || !Number.isInteger(rollGoldFloor) || rollGoldFloor < 0 || rollGoldFloor > 50) {
            issues.add('rollFloorInvalid');
            maxRolls = 0;
        } else {
            if (gold === null || maxRolls > affordableRolls(gold, rollGoldFloor)) issues.add('rollGold');
            if (desperate && rollGoldFloor > 0) {
                issues.add('emergencyEconomy');
                rollGoldFloor = 0;
            }
            const byGold = gold === null ? 0 : affordableRolls(gold, rollGoldFloor);
            const byTime = observation.timeLeftSource === 'unknown' ? 0 : budget.roll.estimatedMaxByTime ?? MAX_PLAN_ROLLS;
            if (maxRolls > byGold) issues.add('rollGold');
            if (maxRolls > byTime) issues.add('rollTime');
            maxRolls = Math.min(maxRolls, byGold, byTime);
        }
    }
    if (maxRolls > 0 && (primaryAction === 'economy' || targetLevel !== null)) maxRolls = 0;
    if (maxRolls === 0) {
        rollGoldFloor = null;
        highCostRoll = false;
    }
    if ((primaryAction === 'level' && targetLevel === null) || (primaryAction === 'roll' && maxRolls === 0) ||
        (primaryAction === 'pivot' && (!currentLineupId || !lineupId))) {
        primaryAction = maxRolls > 0 ? 'roll' : 'stabilize';
    }
    if (desperate && primaryAction === 'economy') {
        issues.add('emergencyEconomy');
        primaryAction = 'stabilize';
    }
    let plan = {...draft, primaryAction, lineupId, targetLevel, levelGoldFloor, rollGoldFloor, maxRolls, highCostRoll};
    const sellPriority = validSellTargets(plan, observation);
    if (sellPriority.length !== (draft.sellPriority?.length ?? 0)) issues.add('saleBlocked');
    plan = {...plan, sellPriority};
    if (plan.maxRolls > 0 && budget.bench.free === 0 && !canMakeRollBuySpace(observation, budget, plan, (gold ?? 0) - (rollGoldFloor ?? 0))) {
        issues.add('rollSpace');
        plan = {...plan, maxRolls: 0, rollGoldFloor: null, highCostRoll: false,
            primaryAction: plan.primaryAction === 'roll' ? 'stabilize' : plan.primaryAction};
    }
    // 补搜前执行层仍要先补位，并按实时金币、实占和时间再次检查。不提高有效云端搜牌上限。
    if (desperate && plan.targetLevel === null && plan.maxRolls === 0 && gold !== null && budget.roll.estimatedMaxByTime !== null &&
        observation.timeLeftSource !== 'unknown' && canMakeRollBuySpace(observation, budget, plan, gold)) {
        const originalLimit = Number.isInteger(draft.maxRolls) && draft.maxRolls > 0 ? draft.maxRolls : Infinity;
        const fallback = Math.min(EMERGENCY_FALLBACK_ROLLS, originalLimit, budget.roll.estimatedMaxByTime, affordableRolls(gold, 0));
        if (fallback > 0) {
            issues.add('emergencyNoAction');
            return {plan: {...plan, rollGoldFloor: 0, maxRolls: fallback,
                reason: `濒死且原计划无可执行升级或搜牌；先补阵面，有余量时最多补搜 ${fallback} 次。`}, issues: [...issues]};
        }
    }
    // 保留草案给日志；不要在面板上以被拦下的升级/搜牌解释已下发的计划。
    if (plan.targetLevel !== draft.targetLevel || plan.maxRolls !== draft.maxRolls ||
        (draft.lineupId !== currentLineupId && plan.lineupId !== draft.lineupId)) {
        const level = plan.targetLevel === null ? '不升级' : `升至 ${plan.targetLevel} 级`;
        const roll = plan.maxRolls === 0 ? '不搜牌' : `最多搜 ${plan.maxRolls} 次`;
        plan.reason = `按本地金币、时间、占位及阵容约束调整：${level}，${roll}。`;
    }
    return {plan, issues: [...issues]};
}

