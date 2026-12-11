/**
 * AI 接管（云端大脑）
 *
 * 把云端大脑接进原版挂机的完整生命周期：
 *   StartState → LobbyState（排队）→ GameLoadingState → GameRunningState → 下一局
 *
 * 识别、操作仍然复用原版 TftOperator / StrategyService，云端只负责每回合的
 * 阵容、升级、搜牌、买牌优先、站位和装备倾向；无法连接或返回非法计划时回退到本地规则。
 */

import { TFTMode } from '../TFTProtocol';
import { CURRENT_SEASON } from '../TFTInfo/SeasonRegistry';
import { lineupLoader } from '../lineup';
import { gameStageMonitor } from '../services/GameStageMonitor';
import type { CloudRoundAdvisor } from '../services/StrategyService';
import type { LineupConfig } from '../lineup/LineupTypes';
import { logger } from '../utils/Logger';
import { settingsStore } from '../utils/SettingsStore';
import { requestAugmentChoice, requestCloudPlan } from './cloud-brain';
import { CLOUD_ROLL_START_MS } from './cloud-policy';
import { cloudCredentials } from './cloud-credentials';
import { takeoverState } from './takeover-state';
import type { CloudAugmentChoice, CloudObservation, CloudPlan } from './cloud-types';

/** 单次云端计划的等待上限（毫秒），超过后本回合改用本地规则 */
const PLAN_TIMEOUT_MS = 4500;
const MIN_REQUEST_WINDOW_MS = 750;

/** AI 接管允许的游戏模式（当前主赛季的匹配/排位） */
export function isTakeoverMode(mode: TFTMode): boolean {
    return mode === TFTMode.NORMAL || mode === TFTMode.RANK;
}

/** 用户在阵容页勾选的、属于当前主赛季的阵容 */
function selectedLineups(): LineupConfig[] {
    const selectedIds = new Set(settingsStore.get('selectedLineupIds'));
    return lineupLoader
        .getLineupsBySeason(CURRENT_SEASON)
        .filter(lineup => selectedIds.has(lineup.id));
}

/**
 * 启动前的同步检查
 * @throws 没有 API Key、没有当前赛季阵容或模式不支持时抛出带用户提示的错误
 */
export function assertTakeoverReady(): void {
    const mode = settingsStore.get('tftMode');
    if (!isTakeoverMode(mode)) {
        throw new Error('AI 接管只支持当前主赛季的匹配和排位模式');
    }
    if (selectedLineups().length === 0) {
        throw new Error(`请先在阵容页面选择至少一个 ${CURRENT_SEASON} 赛季阵容`);
    }
    cloudCredentials.read();
}

/**
 * 为一局游戏创建云端顾问
 * @param signal 本局的中止信号（用户停止或离开对局时触发）
 */
export function createTakeoverAdvisor(signal: AbortSignal): CloudRoundAdvisor {
    const {settings, apiKey} = cloudCredentials.read();
    const lineups = selectedLineups();
    if (lineups.length === 0) {
        throw new Error(`请先在阵容页面选择至少一个 ${CURRENT_SEASON} 赛季阵容`);
    }

    logger.info(`[AI接管] 云端大脑已就绪: ${settings.platform} / ${settings.model}，候选阵容 ${lineups.length} 套`);
    takeoverState.publish({phase: 'starting', message: '云端大脑已就绪，等待进入对局', model: settings.model});

    return {
        lineups,
        assertTurn() {
            signal.throwIfAborted();
            if (gameStageMonitor.isFighting) throw new Error('已经进入战斗，云端计划不再应用');
        },
        async advise(observation: CloudObservation): Promise<CloudPlan | null> {
            // 不用掉最后的本地操作窗口；越接近开战越早回退。
            const timeoutMs = Math.min(PLAN_TIMEOUT_MS, Math.floor((observation.timeLeftMs ?? 0) - CLOUD_ROLL_START_MS));
            if (timeoutMs < MIN_REQUEST_WINDOW_MS) {
                logger.debug(`[AI接管] ${observation.round} 云端策略不可用，本回合使用本地规则: 备战余量不足，未发起请求`);
                return null;
            }
            // 记录发起请求时的回合，返回后如果回合/战斗状态变了就作废
            const stageAtStart = gameStageMonitor.stageText;
            const fightingAtStart = gameStageMonitor.isFighting;
            const startedAt = Date.now();
            const stillOnSameTurn = () => {
                signal.throwIfAborted();
                if (gameStageMonitor.isFighting !== fightingAtStart) throw new Error('回合状态已变化');
                if (gameStageMonitor.stageText !== stageAtStart) throw new Error('回合已变化');
                if (Date.now() - startedAt > PLAN_TIMEOUT_MS + 7000) throw new Error('云端计划等待超时');
            };

            stillOnSameTurn();
            const plan = await requestCloudPlan(settings, apiKey, observation, signal, timeoutMs).catch(error => {
                // 网络/平台错误：本回合回退本地规则；如果是被取消，继续向上抛
                signal.throwIfAborted();
                logger.warn(
                    `[AI接管] ${observation.round} 云端策略不可用，本回合使用本地规则: ` +
                    `${error instanceof Error ? error.message : String(error)}`
                );
                return null;
            });
            // 回合已经变化时不再应用，让上层直接结束本回合
            stillOnSameTurn();
            return plan;
        },
        async chooseAugment(
            options: {slot: number; name: string; refreshCount: number}[],
            observation: CloudObservation,
        ): Promise<CloudAugmentChoice | null> {
            signal.throwIfAborted();
            try {
                const choice = await requestAugmentChoice(
                    settings,
                    apiKey,
                    {...observation, augmentOptions: options},
                    signal,
                    PLAN_TIMEOUT_MS + 1000,
                );
                if (choice) {
                    logger.info(
                        `[AI接管] 海克斯${choice.action === 'refresh' ? '刷新' : '选择'}: ` +
                        `槽位 ${choice.slot}（${choice.reason}）`
                    );
                }
                return choice;
            } catch (error) {
                signal.throwIfAborted();
                logger.warn(
                    `[AI接管] 海克斯选择不可用，回退本地推荐: ` +
                    `${error instanceof Error ? error.message : String(error)}`
                );
                return null;
            }
        },
    };
}
