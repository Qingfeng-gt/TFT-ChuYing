export interface LevelReading {
    level: number;
    currentXp: number;
    totalXp: number;
}

export interface PlayerReading {
    hp: number | null;
    rank: number | null;
}

// S19 主模式。等级 1–2 沿用初始经验档，3–9 由对局 HUD 读数校验。
const S19_XP_TOTAL: Readonly<Record<number, number>> = {
    1: 2, 2: 2, 3: 6, 4: 10, 5: 20, 6: 36, 7: 60, 8: 68, 9: 68,
};

export function expectedLevelXp(season: string, level: number): number | undefined {
    return season === 'S19' ? S19_XP_TOTAL[level] : undefined;
}

/** 斜杠被 OCR 重复读成一位数字，例如 8/136。 */
export function hasDuplicatedXpSeparator(totalText: string, expected: number): boolean {
    const suffix = String(expected);
    return totalText.endsWith(suffix) && /^[017]$/.test(totalText.slice(0, -suffix.length));
}

export function isUsableLevelXp(reading: LevelReading, previous: LevelReading | null): boolean {
    if (!Number.isInteger(reading.level) || reading.level < 1 || reading.level > 10 ||
        !Number.isInteger(reading.currentXp) || !Number.isInteger(reading.totalXp) ||
        reading.totalXp <= 0 || reading.currentXp < 0 || reading.currentXp >= reading.totalXp) return false;
    if (!previous) return true;
    if (reading.level < previous.level) return false;
    return reading.level !== previous.level || reading.currentXp >= previous.currentXp;
}

export function readGoldDigits(text: string): number | null {
    const normalized = text.trim().replace(/[０-９]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xFEE0));
    return /^(?:0|[1-9]\d{0,2})$/.test(normalized) ? Number(normalized) : null;
}

export function goldReadingNeedsConfirmation(gold: number, reference: number | null): boolean {
    if (reference === null) return false;
    return reference - gold > Math.max(12, reference * 0.25) ||
        gold - reference > Math.max(30, reference * 0.75);
}

/** 跳过的回合越多，对已经发生的伤害或回血留越多余量。 */
export function playerHpReadIssue(hp: number, previousHp: number | null, stage: number, elapsedRounds: number): string | null {
    if (!Number.isInteger(hp) || hp < 0 || hp > 100) return '血量超出范围';
    if (previousHp === null) return null;
    const allowance = Math.max(1, elapsedRounds);
    const damageLimit = stage <= 2 ? 24 : stage === 3 ? 32 : stage === 4 ? 36 : 48;
    if (previousHp - hp > damageLimit * allowance) return '单次掉血超出当前阶段的校验范围';
    if (hp - previousHp > 18 * allowance) return '回血幅度异常';
    return null;
}

export function playerHpNeedsConfirmation(hp: number, previousHp: number | null): boolean {
    if (previousHp === null) return hp <= 30;
    return hp > previousHp || previousHp - hp >= 16 || (previousHp > 30 && hp <= 30);
}
