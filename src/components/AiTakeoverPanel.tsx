import styled from 'styled-components';
import {useAiLab} from '../hooks/useAiLab';
import {hextechPanel, hextechPanelSeeThrough, hextechSectionTitle} from '../styles/hextech';
import type {AiTakeoverState} from '../../src-backend/ai/takeover-types';
import type {CloudPlan} from '../../src-backend/ai/cloud-types';

const Panel = styled.section`
  ${hextechPanel};
  ${hextechPanelSeeThrough};
  flex-shrink: 0;
  max-height: 190px;
  overflow-y: auto;
  padding: 10px ${props => props.theme.spacing.medium};
  display: flex;
  flex-direction: column;
  gap: 8px;
`;

const Header = styled.div`
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
`;

const Title = styled.h2`
  ${hextechSectionTitle};
  margin: 0;
  font-size: ${props => props.theme.fontSizes.small};
`;

const Status = styled.span<{$phase: AiTakeoverState['phase']}>`
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  font-size: 0.72rem;
  white-space: nowrap;
  color: ${props => props.$phase === 'error' ? props.theme.colors.error :
    props.$phase === 'running' || props.$phase === 'starting' ? props.theme.colors.accentCyan : props.theme.colors.goldBright};
  border: 1px solid currentColor;
  background: ${props => props.theme.colors.sidebarBg};

  &::before {
    content: '';
    width: 5px;
    height: 5px;
    background: currentColor;
    transform: rotate(45deg);
  }
`;

const Meta = styled.span`
  margin-left: auto;
  font-size: 0.72rem;
  color: ${props => props.theme.colors.textSecondary};
  overflow-wrap: anywhere;
`;

const Summary = styled.div`
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
  font-size: ${props => props.theme.fontSizes.small};
  color: ${props => props.theme.colors.textSecondary};

  strong {
    color: ${props => props.theme.colors.goldBright};
    overflow-wrap: anywhere;
  }
`;

const PlanGrid = styled.dl`
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 6px;
  margin: 0;

  div {
    padding: 5px 8px;
    background: ${props => props.theme.colors.statsCardBg};
    border: 1px solid ${props => props.theme.colors.statsCardBorder};
    overflow-wrap: anywhere;
  }
  dt { color: ${props => props.theme.colors.textSecondary}; font-size: 0.68rem; }
  dd { margin: 2px 0 0; color: ${props => props.theme.colors.goldBright}; font-size: 0.76rem; }
`;

const History = styled.ol`
  list-style: none;
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin: 0;
  padding: 0;

  li {
    padding: 3px 7px;
    font-size: 0.7rem;
    color: ${props => props.theme.colors.textSecondary};
    border-left: 2px solid ${props => props.theme.colors.goldDim};
    background: ${props => props.theme.colors.statsCardBg};
    max-width: 100%;
    overflow-wrap: anywhere;
  }
  strong { color: ${props => props.theme.colors.gold}; margin-right: 4px; }
`;

const Hint = styled.p`
  margin: 0;
  font-size: 0.75rem;
  color: ${props => props.theme.colors.textSecondary};
`;

const phaseNames: Record<AiTakeoverState['phase'], string> = {
    idle: '未启动', starting: '启动中', running: '运行中', stopped: '已停止', error: '异常',
};

function planValue(value: string | null | undefined): string {
    return value && value.trim() ? value : '—';
}

function PlanDetails({plan}: {plan: CloudPlan}) {
    const primaryNames: Record<NonNullable<CloudPlan['primaryAction']>, string> = {
        stabilize: '止血稳战', level: '先升人口', roll: '当前等级搜牌', economy: '保经济', pivot: '变阵',
    };
    const upgrade = plan.targetLevel === null ? '不主动升级' : `升到 ${plan.targetLevel} 级（留 ${plan.levelGoldFloor} 金）`;
    const roll = plan.rollGoldFloor === null || plan.maxRolls === 0
        ? '不搜牌'
        : `最多搜 ${plan.maxRolls} 次（留 ${plan.rollGoldFloor} 金）`;
    return <PlanGrid>
        <div><dt>升级</dt><dd>{upgrade}</dd></div>
        <div><dt>搜牌</dt><dd>{roll}</dd></div>
        <div><dt>主要目标</dt><dd>{plan.primaryAction ? primaryNames[plan.primaryAction] : '本地兼容模式'}</dd></div>
        <div><dt>打法</dt><dd>{plan.highCostRoll ? '选择性拿高费合星' : '常规运营'}</dd></div>
        <div><dt>买牌优先</dt><dd>{planValue(plan.buyPriority.join('、'))}</dd></div>
        <div><dt>站位</dt><dd>{planValue(plan.positioning.map(item => `${item.champion}·${item.role === 'frontline' ? '前排' : '后排'}`).join('、'))}</dd></div>
        <div><dt>优先保留</dt><dd>{planValue(plan.fieldPriority.join('、'))}</dd></div>
        <div><dt>卖牌意图</dt><dd>{planValue((plan.sellPriority ?? []).map(item => `${item.champion}@${item.benchSlot}`).join('、'))}</dd></div>
        <div><dt>装备</dt><dd>{planValue(plan.equipFor.map(item => `${item.item}→${item.champion}`).join('、'))}</dd></div>
    </PlanGrid>;
}

export function AiTakeoverPanel() {
    const {takeover, cloud} = useAiLab();
    const plan = takeover.plan ?? null;
    const empty = takeover.phase === 'idle' && takeover.history.length === 0;

    return <Panel aria-label="AI 接管状态">
        <Header>
            <Title>AI 接管</Title>
            <Status $phase={takeover.phase}>{phaseNames[takeover.phase]}</Status>
            <Meta>{cloud.platform} / {cloud.model}{cloud.hasKey ? '' : ' · 未配置密钥'}</Meta>
        </Header>
        <Summary>
            <strong>{takeover.message}</strong>
            {takeover.round && <span>回合 {takeover.round}</span>}
            {takeover.lineup && <span>阵容 {takeover.lineup}</span>}
        </Summary>
        {plan && <PlanDetails plan={plan}/>}
        {takeover.history.length > 0 ? <History aria-label="最近回合计划">
            {takeover.history.slice(0, 6).map((entry, index) => <li key={`${entry.round}-${entry.at}-${index}`}>
                <strong>{entry.round}</strong>{entry.message}
            </li>)}
        </History> : empty ? <Hint>点击「开始 AI 挂机」后，这里会显示状态和每回合计划。</Hint>
            : <Hint>云端计划会在进入战斗回合后显示；没有计划时按本地规则执行。</Hint>}
    </Panel>;
}
