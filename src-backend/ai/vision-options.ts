import { join } from 'node:path';
import { getChessDataBySeasonId, getScreenshotTemplateDir, getSeasonTemplateDirById } from '../TFTInfo/SeasonRegistry.ts';
import { UNPURCHASABLE_CHESS } from '../TFTInfo/chess.ts';
import { benchSlotPoints, benchSlotRegion, fightBoardSlotPoint } from '../TFTProtocolS18.ts';
import type { AiOptions } from './types';

export function championRules(season: AiOptions['season']) {
    return Object.values(getChessDataBySeasonId(season))
        .filter(unit => unit.price > 0 && !UNPURCHASABLE_CHESS.has(unit.displayName))
        .map(unit => ({ name: unit.displayName, id: unit.englishId, cost: unit.price, traits: unit.traits }));
}

export function visionOptions(options: Pick<AiOptions, 'season' | 'minConfidence'>, publicRoot: string) {
    const templateDir = getScreenshotTemplateDir(getSeasonTemplateDirById(options.season));
    return {
        season: options.season, minConfidence: options.minConfidence,
        champions: championRules(options.season).map(({ name, id, cost }) => ({ name, id, cost })),
        boardPoints: fightBoardSlotPoint, benchPoints: benchSlotPoints, benchRegions: benchSlotRegion,
        benchTemplatesDir: join(publicRoot, 'resources', 'assets', 'images', 'benchSlot', templateDir),
    };
}
