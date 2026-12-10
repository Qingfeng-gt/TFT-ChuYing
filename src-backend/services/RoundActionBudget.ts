// 单次买经验约 0.38 秒。估算另留一次 OCR 确认、补位和两轮搜买的时间。
export const EXPERIENCE_CLICK_MS = 450;
const LEVEL_CONFIRM_AND_FIELD_MS = 3100;
const EMERGENCY_ROLL_MS = 3600;
const EMERGENCY_ROLL_GOLD = 8;

/** OCR 尚未识别倒计时；按侦测到换回合的时刻估算，历史回放沿用相同口径。 */
export function estimatedPlanningDurationMs(stageType: string): number | null {
    if (stageType === 'PVE') return 19_000;
    if (stageType === 'AUGMENT') return 39_000;
    if (stageType === 'PVP' || stageType === 'EARLY_PVE') return 29_000;
    return null;
}

export function shopRollTimeNeeded(urgent: boolean, canImproveBoard: boolean, equipCount: number): number {
    const fieldReserveMs = canImproveBoard ? 3800 : 1200;
    const equipReserveMs = Math.min(equipCount, urgent ? 1 : 2) * 2200;
    return 900 + fieldReserveMs + equipReserveMs;
}

export function assessLevelPurchase(input: {
    xpNeeded: number;
    gold: number;
    goldFloor: number;
    timeLeftMs: number;
    urgent: boolean;
    canFieldAnotherUnit: boolean;
    equipReserveMs: number;
}): {clicks: number; cost: number; requiredMs: number; reason: string | null} {
    const clicks = Math.ceil(input.xpNeeded / 4);
    const cost = clicks * 4;
    const requiredMs = clicks * EXPERIENCE_CLICK_MS + LEVEL_CONFIRM_AND_FIELD_MS +
        (input.urgent ? EMERGENCY_ROLL_MS + input.equipReserveMs : 0);
    let reason: string | null = null;
    if (!Number.isFinite(clicks) || clicks < 1) reason = '升级所需经验未确认';
    else if (input.gold < cost + input.goldFloor) reason = '金币不足以支付经验并满足升级留金';
    else if (input.urgent && !input.canFieldAnotherUnit) reason = '升级后暂无可立即上场的替补，优先搜牌';
    else if (input.urgent && input.gold - cost < EMERGENCY_ROLL_GOLD) reason = '升级后金币不足以搜牌和购买，优先搜牌';
    else if (input.timeLeftMs < requiredMs) reason = input.urgent
        ? '升级、补位后无法保留搜牌时间，优先搜牌'
        : '剩余备战时间不足以完成升级并补位';
    return {clicks, cost, requiredMs, reason};
}
