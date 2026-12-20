import HardwareIcon from '@mui/icons-material/Hardware';
import {forgeNames} from '../../../src-backend/native-test/types';
import BoardReview from './BoardReview';
import {useState} from 'react';
import styled from 'styled-components';
import {heroArt, iconById, colors} from './reviewCatalog';
import {TFT_19_TRAIT_DATA} from '../../../src-backend/TFTInfo/trait';
import type {NativeAttachedItem, NativeBoardSlot, NativeTestResult} from '../../../src-backend/native-test/types';
import {hextechButtonGhost} from '../../styles/hextech';

function items(cell?: NativeBoardSlot) {
    const gear = cell?.equipment;
    return (gear?.value ?? gear?.visibleCandidates ?? []).filter(item => item.status === 'known' || item.status === 'candidate');
}

function stars(cell?: NativeBoardSlot) {
    const tier = cell?.star;
    return tier?.value && tier.value > 0 && ['candidate', 'known'].includes(tier.status) ? '★'.repeat(Math.min(3, tier.value)) : '?';
}

type IconItem = Pick<NativeAttachedItem, 'name' | 'value'>;

function itemName(item: IconItem) {
    return item.name || item.value || '未知装备';
}

function Gear({item}: {item: IconItem}) {
    const src = iconById.get(item.value ?? '');
    const name = itemName(item);
    return <i title={name}>{src ? <img src={src} alt={name}/> : name[0]}</i>;
}

const Loadout = styled.div`
  font-size: 12px;
  color: #bbc8da;
  margin: 6px 0;
  line-height: 1.7;
  b { color: #ffd480; }
  div { display: flex; align-items: center; gap: 5px; margin-top: 4px; }
  i, img { display: block; width: 22px; height: 22px; }
  span { margin-left: auto; color: #91adca; }
`;

export function UnitLoadout({cell}: {cell?: NativeBoardSlot}) {
    const gear = items(cell);
    const score = cell?.star?.score ?? cell?.star?.confidence;
    return <Loadout>
        <b title={cell?.star?.reason}>星级 {stars(cell) === '?' ? '未知' : stars(cell)}</b>
        {cell?.star?.status === 'candidate' && ' 候选'}
        {score != null && ` · ${(score * 100).toFixed(1)}%`}
        {!gear.length && <div>{cell?.equipment?.status === 'known' ? '确认无装备' : '未识别到随身装备'}</div>}
        {gear.map(item => <div key={item.position}>
            <Gear item={item}/>{itemName(item)}
            <span>{item.status === 'candidate' && '候选 '}{item.confidence != null && `${(item.confidence * 100).toFixed(1)}%`}</span>
        </div>)}
    </Loadout>;
}

const Arena = styled.section`
  display: grid;
  grid-template-columns: minmax(122px, 1fr) minmax(360px, 3.4fr) minmax(154px, 1.25fr);
  gap: 14px;
  padding: 12px;
  background: #161f2ef5;
  border: 1px solid #38465b;
  border-radius: 8px;
  min-height: 346px;
  flex: 1;
  color: #eef2fa;
  font-size: 12px;
  aside { min-height: 0; overflow: auto; scrollbar-width: thin; }
  h3 { margin: 0 0 8px; color: #adbed5; font-size: 13px; font-weight: 600; }
  small { color: #9aacc4; line-height: 1.5; font-size: 11px; }
  button { font-family: inherit; cursor: pointer; }
  button:focus-visible { outline: 2px solid #75ddff; }
  @container (max-width: 698px) {
    grid-template-columns: 1fr 1.25fr;
    flex: none;
    aside { max-height: 260px; }
    main { grid-column: 1/-1; grid-row: 1; height: max(300px, 66cqw); }
  }
`;

const Card = styled.div`
  display: flex;
  gap: 7px;
  align-items: center;
  margin-bottom: 5px;
  background: #253144;
  border-radius: 5px;
  padding: 5px 6px;
  color: inherit;
  text-align: left;
  width: 100%;
  border: 1px solid transparent;
  font-size: 12px;
  &:is(button):hover { border-color: #71dfff; background: #23435a; }
  em {
    display: grid;
    place-items: center;
    background: #38485f;
    width: 28px;
    height: 32px;
    flex-shrink: 0;
    font: bold 15px sans-serif;
    clip-path: polygon(50% 0,100% 25%,100% 75%,50% 100%,0 75%,0 25%);
  }
  em.active { background: #d7b17a; color: #241e18; }
  strong, small { display: block; }
  b { color: #ffda8e; }
  > img { width: 33px; height: 36px; object-fit: cover; border-radius: 4px; }
  i, i img { display: inline-block; width: 20px; height: 20px; vertical-align: middle; }
  i { margin: 2px 2px 0 0; }
`;

const Inventory = styled.div`
  margin-top: 14px;
  span { display: inline-block; position: relative; margin: 0 4px 4px 0; }
  i, img { display: block; width: 26px; height: 26px; background: #29374c; border-radius: 3px; }
  b { position: absolute; bottom: -2px; right: -2px; color: #ffdf9a; text-shadow: 0 1px 3px black, 0 0 3px black; }
`;

const Field = styled.main`
  display: grid;
  place-items: center;
  container-type: size;
  min-width: 0;
  min-height: 0;
  background: radial-gradient(ellipse, #223449 0%, transparent 74%);
  article { width: min(100cqw, 148cqh); container-type: inline-size; }
  section { display: grid; grid-template-columns: repeat(7, 13.333%); }
  section:nth-child(even) { transform: translateX(6.666%); }
  footer { display: grid; grid-template-columns: repeat(9, 1fr); }
  header { margin: 1.5cqw 0; display: flex; align-items: center; gap: 8px; color: #9aacc4; font-size: 11px; }
  header::after { content: ''; flex: 1; height: 1px; background: #34445b; }
`;

const Tile = styled.button<{$color: string}>`
  --hex: polygon(50% 0, 98% 24%, 98% 76%, 50% 100%, 2% 76%, 2% 24%);
  position: relative;
  isolation: isolate;
  border: 0;
  padding: 0;
  background: transparent;
  margin: 3% 4%;
  aspect-ratio: 0.94;
  color: white;
  mark { position: absolute; right: 0; top: 0; color: #60ffc1; z-index: 1; background: #0c2533; }
  &::before, &::after { content: ''; position: absolute; clip-path: var(--hex); z-index: -2; inset: 0; background: ${p => p.$color}; }
  &::after { inset: 2px; background: #131d2b; z-index: -1; }
  > img { position: absolute; inset: 2px; width: calc(100% - 4px); height: calc(100% - 4px); clip-path: var(--hex); object-fit: cover; }
  &:enabled:hover, &[aria-pressed=true] { filter: drop-shadow(0 0 5px #49d6ff); z-index: 2; }
  &:enabled:hover::before, &[aria-pressed=true]::before { background: #90efff; }
  b, strong, span { position: absolute; left: 0; width: 100%; text-align: center; text-shadow: 0 1px 3px black, 0 0 3px black, 0 0 3px black; }
  b { top: -8%; font-size: clamp(12px, 3cqw, 22px); color: #ffda85; line-height: 1; }
  strong { top: 52%; transform: translateY(-50%); font-size: clamp(10px, 2.25cqw, 15px); white-space: nowrap; }
  span { bottom: 0; display: flex; justify-content: center; gap: 1px; }
  i { background: #19283b; outline: 1px solid #c6b790; width: 32%; aspect-ratio: 1; font-style: normal; }
  i img { width: 100%; height: 100%; display: block; }
  footer & { --hex: inset(0 round 5px); aspect-ratio: 0.86; }
  footer & strong { font-size: clamp(9px, 2cqw, 13px); }
`;

const ForgeBadge = styled.div`
  display: grid;
  justify-items: center;
  color: #ffcf83;
  font-size: clamp(10px, 2cqw, 13px);
  svg { font-size: clamp(16px, 4cqw, 32px); }
`;

const Locate = styled.button`
  ${hextechButtonGhost};
  padding: 5px 10px;
  font-size: 12px;
`;

function unitAt(result: NativeTestResult, slot: string) {
    const raw = result.board[slot] ?? result.bench[slot];
    const label = result.labels?.[slot];
    const cell: NativeBoardSlot = {
        ...raw,
        star: label?.star ? {status:'known', value:label.star, source:'manual'} : raw?.star,
        equipment: label?.items ? {status:'known', value:label.items.map((id,i) => ({
            status:'known', position:i+1, name:label.itemNames?.[i], value:id,
        }))} : raw?.equipment,
    };
    const index = result.detections.findIndex(d => d.slot === slot);
    const forge = label ? label.forgeType : raw?.forge?.type;
    const consensus = result.detections[index]?.consensus;
    if (consensus?.star && !label?.star) cell.star = {status:'candidate', value:consensus.star, source:'vote'};
    const prediction = consensus?.hero ?? result.detections[index]?.heroes[0];
    const uncertain = !label?.heroId && !consensus?.hero && result.detections[index]?.uncertain;
    const hero = forge ? undefined : label?.heroId ? {key:label.heroId,name:label.heroName ?? label.heroId,score:1} : prediction;
    const {portrait, cost} = heroArt(hero?.key, hero?.name);
    const name = forge ? forgeNames[forge] : hero?.name ?? '未知';
    const occupied = label?.occupied ?? (cell?.status === 'occupied' || index >= 0);
    const color = forge ? '#d4ab66' : occupied ? colors[cost] ?? colors[0] : '#314055';
    return {cell, index, name, portrait, color, occupied, slot, gear: forge ? [] : items(cell), hero, uncertain, label, consensus, forge};
}

type Unit = ReturnType<typeof unitAt>;

interface BoardProps {
    result: NativeTestResult;
    onLocate: (index: number) => void;
    onLabels: (labels: NativeTestResult['labels']) => void;
}

export default function NativeBoard({result, onLocate, onLabels}: BoardProps) {
    const readOnly = !!result.videoRecovery;
    const [editing, setEditing] = useState('');
    const [notice, setNotice] = useState('');
    const [selected, setSelected] = useState('');
    const rows = Array.from({length: 4}, (_, r) =>
        Array.from({length: 7}, (_, c) => unitAt(result, `R${r + 1}_C${c + 1}`)));
    const bench = Array.from({length: 9}, (_, c) => unitAt(result, `SLOT_${c + 1}`));
    const units = [...rows.flat(), ...bench].filter(unit => unit.occupied);
    const focus = units.find(unit => selected === unit.slot);
    const equipped = units.filter(unit => unit.gear.length);
    const inventory = result.fullState?.inventory?.slots?.filter(item => item.status === 'known') ?? [];
    const traits = result.fullState?.traits;
    const visible = new Map((traits?.observedActive ?? []).map(t => [t.name, {count: t.count, active: true}]));
    for (const row of traits?.rows ?? []) {
        const name = row.name?.value;
        if (name && row.name?.status === 'known' && !visible.has(name)) {
            visible.set(name, {count: row.count?.status === 'known' ? row.count.value ?? 0 : 0,
                active: row.active?.status === 'known' && !!row.active.value});
        }
    }

    const toggle = (slot: string) => setSelected(slot === selected ? '' : slot);
    const tile = ({slot, cell, name, occupied, gear, portrait, color, uncertain, label, forge}: Unit) => {
        const title = forge ? `${slot} · ${name}` : occupied ? [slot, name, stars(cell), ...gear.map(itemName)].join(' · ') : slot + (readOnly ? ' · 空格' : label ? ' · 已标空格' : ' · 点击补录漏检');
        return <Tile key={slot} $color={color} title={title} aria-label={title} aria-pressed={slot === selected}
            disabled={readOnly && !occupied} onClick={() => occupied ? toggle(slot) : setEditing(slot)}>
            {label && <mark>✓</mark>}
            {forge ? <ForgeBadge>
                <HardwareIcon/>{forge === 'UNKNOWN' ? '锻造器' : name.slice(0,2)}
            </ForgeBadge> : occupied && <>
                {portrait && <img src={portrait} alt=""/>}
                <b>{stars(cell)}</b>
                <strong>{uncertain && '?'}{name}</strong>
                <span>{gear.map(item => <Gear item={item} key={item.position}/>)}</span>
            </>}
        </Tile>;
    };

    return <Arena>
        {!readOnly && editing && <BoardReview slot={editing} result={result} close={() => setEditing('')} saved={reply => {
            onLabels(reply.labels);
            setEditing('');
            setSelected('');
            setNotice(`已更新本地标注，共 ${reply.count} 格`);
        }}/>}
        <aside>
            <h3>羁绊 · {visible.size}</h3>
            {!visible.size && <small>未识别到可见羁绊</small>}
            {Array.from(visible, ([name, trait]) => <Card key={name}>
                <em className={trait.active ? 'active' : ''}>{trait.count || '?'}</em>
                <div><strong>{name}</strong>
                    <small>{TFT_19_TRAIT_DATA[name]?.levels.map((level, i) =>
                        <span key={level}>{i > 0 && ' › '}{level <= trait.count ? <b>{level}</b> : level}</span>)}</small>
                </div>
            </Card>)}
            <Inventory>
                <h3>物品栏 · {inventory.length}</h3>
                {!inventory.length && <small>暂无已确认物品</small>}
                {inventory.map(item => <span key={item.slot}>
                    <Gear item={{name: item.name ?? undefined, value: item.value ?? null}}/>
                    {item.quantity?.status === 'known' && (item.quantity.value ?? 0) > 1 && <b>{item.quantity.value}</b>}
                </span>)}
            </Inventory>
        </aside>
        <Field aria-label="识别棋盘">
            <article>
                {rows.map((row, i) => <section key={i}>{row.map(tile)}</section>)}
                <header>备战席 · {bench.filter(u => u.occupied).length} / 9
                    {bench.some(u => u.forge) && ` · 锻造器 ${bench.filter(u => u.forge).length}`}</header>
                <footer>{bench.map(tile)}</footer>
            </article>
        </Field>
        <aside key={selected}>
            {notice && !focus && <Note role="status">{notice}</Note>}
            {focus ? <>
                <h3>{focus.forge ? '锻造器' : '棋子'}详情 · {focus.slot}</h3>
                <Card as="button" onClick={() => toggle(focus.slot)} title="返回装备列表">
                    {focus.portrait && <img src={focus.portrait} alt=""/>}
                    <div><strong>{focus.name}</strong>
                        <small>{focus.forge ? (focus.label?.forgeType ? '人工确认' :
                            `外观相似度 ${Math.round((focus.cell.forge?.similarity ?? 0)*100)}%`) : focus.label?.heroId ? '人工确认' : focus.consensus?.hero ? '三帧投票' : focus.hero ? `分类 ${(focus.hero.score * 100).toFixed(1)}%` : '未识别英雄'}</small></div>
                </Card>
                <Actions>
                    {!readOnly && <Locate onClick={() => setEditing(focus.slot)}>纠错</Locate>}
                    <Locate onClick={() => setSelected('')}>返回</Locate>
                    {focus.index >= 0 && <Locate onClick={() => onLocate(focus.index)}>查看检测框</Locate>}
                </Actions>
                {focus.forge ? <Note>{focus.forge === 'UNKNOWN' ? '类型未确认，可在纠错中选择种类。' : '占用备战席，不计入英雄。'}</Note> : <>
                <UnitLoadout cell={focus.cell}/>
                {focus.cell.star?.source === 'vote' && <small>星级来自三帧投票</small>}
                {focus.uncertain && <Note>候选待核对</Note>}
                {result.detections[focus.index]?.heroes.filter(h => h.matchingTraits?.length).map(h =>
                    <div key={h.key}><small>{h.name} · {h.matchingTraits?.join(' / ')}</small></div>)}

                </>}
            </> : <>
                <h3>携装棋子 · {equipped.length}</h3>
                {!equipped.length && <small>未识别到随身装备</small>}
                {equipped.map(unit => <Card as="button" key={unit.slot} onClick={() => toggle(unit.slot)}>
                    {unit.portrait && <img src={unit.portrait} alt=""/>}
                    <div><strong>{unit.name === '未知' ? unit.slot : unit.name} <b>{stars(unit.cell)}</b></strong>
                        {unit.gear.map(item => <Gear key={item.position} item={item}/>)}</div>
                </Card>)}
            </>}
            <Note>{readOnly ? '录像增强为只读模式。点棋子可查看候选，? 表示待核对。'
                : '点棋子可纠错，点暗格可补录。? 表示待核对，✓ 表示已标注。装备可能漏检。'}</Note>

        </aside>
    </Arena>;
}

const Actions = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
`;
const Note = styled.p`
  margin-top: 12px;
  font-size: 11px;
  line-height: 1.7;
  color: #9aacc4;
`;
