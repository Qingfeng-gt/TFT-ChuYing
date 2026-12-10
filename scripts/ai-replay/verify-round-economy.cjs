// node scripts/ai-replay/verify-round-economy.cjs <14-22 log> <14-53 log>
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const [firstLog, secondLog] = process.argv.slice(2);
if (!firstLog || !secondLog) {
    console.error('用法: node scripts/ai-replay/verify-round-economy.cjs <14-22 日志> <14-53 日志>');
    process.exit(2);
}

function readRounds(file) {
    const rounds = new Map();
    let current;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const stage = line.match(/\[GameStageMonitor\] 阶段变化: (\d+-\d+)/);
        if (stage) {
            current = [];
            // 结算画面可能误报已经结束的回合，保留第一次进入回合的记录。
            if (!rounds.has(stage[1])) rounds.set(stage[1], current);
        }
        current?.push(line);
    }
    return rounds;
}

function observation(rounds, round) {
    const line = rounds.get(round).find(value => value.includes(' 观察: {'));
    return JSON.parse(line.slice(line.indexOf(' 观察: ') + ' 观察: '.length));
}

function firstHp(lines) {
    const values = lines.map(line => line.match(/玩家状态: HP (\d+), 排名 (\d+)/)).find(Boolean);
    return {hp: Number(values[1]), rank: Number(values[2])};
}

function timeAt(line) {
    return Date.parse(line.slice(1, 24).replace(' ', 'T') + 'Z');
}

const enumNames = new Proxy({}, {get: (_, key) => key});
const boardPoints = Object.fromEntries(Array.from({length: 28}, (_, i) => [`R${Math.floor(i / 7) + 1}_C${i % 7 + 1}`, {}]));
const benchPoints = Object.fromEntries(Array.from({length: 9}, (_, i) => [`SLOT_${i + 1}`, {}]));
const protocol = {GameStageType: enumNames, TFTMode: enumNames, ItemForgeType: enumNames,
    fightBoardSlotPoint: boardPoints, benchSlotPoints: benchPoints};
const monitor = {stage: 0, round: 0, stageText: '', currentStageType: 'PVP', isFighting: false};
const messages = [];
const log = message => messages.push(message);
let texts = [];
let mouseClicks = 0;
const deps = {
    Logger: {logger: {info: log, debug: log, warn: log, error: log}},
    TFTProtocol: protocol,
    TFTProtocolS18: {levelRegion: {}, coinRegion: {}, fightBoardSlotPoint: boardPoints, benchSlotPoints: benchPoints},
    SeasonRegistry: {
        getCurrentChessData: () => ({}), getSeasonIdByMode: () => 'S19',
    },
    SettingsStore: {settingsStore: {get: () => 'RANK'}},
    GameStageMonitor: {gameStageMonitor: monitor},
    HelperTools: {sleep: async () => {}},
    chess: {UNSELLABLE_BOARD_UNITS: new Set()},
    tft: {
        FRAME_MS: 16,
        OcrWorkerType: enumNames,
        mouseController: {async clickAt() { mouseClicks++; }},
        screenCapture: {toAbsoluteRegion: region => region, captureRegionAsPng: async () => Buffer.alloc(0)},
        ocrService: {recognize: async () => texts.shift() ?? ''},
    },
};

function loadSource(relativePath) {
    const source = fs.readFileSync(path.resolve(__dirname, '../..', relativePath), 'utf8');
    const {outputText} = ts.transpileModule(source, {
        compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true},
    });
    const module = {exports: {}};
    new Function('require', 'module', 'exports', outputText)(
        name => deps[name.split('/').at(-1)] ?? {}, module, module.exports,
    );
    return module.exports;
}

function makeSnapshot(observed) {
    const unit = (data, location) => ({
        location, starLevel: data.stars ?? -1, equips: [],
        tftUnit: {displayName: data.name, price: data.cost, traits: data.traits},
    });
    return {
        level: observed.level,
        currentXp: observed.xp?.current ?? 0,
        totalXp: observed.xp?.total ?? 0,
        gold: observed.gold,
        boardUnits: Object.keys(boardPoints).map(location => {
            const data = observed.board.find(item => item.position === location);
            return data ? unit(data, location) : null;
        }),
        benchUnits: Object.keys(benchPoints).map((location, index) => {
            const data = observed.bench.find(item => item.benchSlot === index + 1);
            return data ? unit(data, location) : null;
        }),
        shopUnits: [], equipments: [],
    };
}

async function verify() {
    const first = readRounds(firstLog);
    const second = readRounds(secondLog);
    deps.HudValidation = loadSource('src-backend/tft/recognition/HudValidation.ts');
    deps.RoundActionBudget = loadSource('src-backend/services/RoundActionBudget.ts');
    deps.TftOperator = loadSource('src-backend/TftOperator.ts');
    deps.GameStateManager = loadSource('src-backend/services/GameStateManager.ts');
    const {tftOperator: operator} = deps.TftOperator;
    const {gameStateManager: state} = deps.GameStateManager;
    const {strategyService: strategy} = loadSource('src-backend/services/StrategyService.ts');
    operator.ensureInitialized = () => {};
    operator.shouldUseNative = () => false;
    const enter = (round, type = 'PVP') => {
        [monitor.stage, monitor.round] = round.split('-').map(Number);
        monitor.stageText = round;
        monitor.currentStageType = type;
        strategy.currentStage = monitor.stage;
        strategy.currentRound = monitor.round;
    };

    for (const [rounds, round, total] of [[first, '2-6', 20], [second, '3-5', 36]]) {
        const observed = observation(rounds, round);
        assert.ok(observed.xp.total > 100);
        texts = Array(2).fill(`${observed.level}级 ${observed.xp.current}/${observed.xp.total}`);
        assert.deepEqual(await operator.getLevelInfo(), {
            level: observed.level, currentXp: observed.xp.current, totalXp: total,
        });
    }
    const oldXp = observation(first, '4-1').xp;
    const lowerXp = observation(first, '4-3');
    texts = Array(2).fill(`${lowerXp.level}级 ${lowerXp.xp.current}/${lowerXp.xp.total}`);
    assert.deepEqual(await operator.getLevelInfo({level: 6, currentXp: oldXp.current, totalXp: oldXp.total}),
        {level: 6, currentXp: 0, totalXp: 0});
    console.log('通过 · 第一局 2-6、4-3 和第二局 3-5 的经验误读');

    let playerReads = [];
    operator.getPlayerStatus = async () => playerReads.shift();
    for (const [before, round, type] of [['2-6', '2-7', 'PVE'], ['4-2', '4-3', 'PVP']]) {
        const prior = observation(second, before);
        enter(before);
        strategy.lastConfirmedHealth = {hp: prior.playerHp, round: monitor.stage * 7 + monitor.round};
        enter(round, type);
        const bad = firstHp(second.get(round));
        playerReads = [bad, bad];
        const accepted = await strategy.readPlayerHealth(() => true);
        assert.deepEqual(accepted, {hp: null, rank: null});
        assert.equal(strategy.lastConfirmedHealth.hp, prior.playerHp);
        state.updatePlayerStatus(accepted.hp, accepted.rank);
        assert.equal(strategy.getSurvivalRisk().desperate, false);
        assert.ok(messages.some(message => message.includes(`血量读数舍弃: ${prior.playerHp} → ${bad.hp}`)));
        strategy.lastRoundSnapshot = {round: before, stageType: 'PVP', hp: prior.playerHp, streak: prior.streak};
        strategy.lastKnownStreak = {type: 'loss', count: (prior.streak.type === 'loss' ? prior.streak.count : 0) + 1};
        strategy.recordRoundResult();
        assert.equal(strategy.recentRoundResults.at(-1).hpDelta, null);
    }
    enter('4-6');
    playerReads = [firstHp(second.get('4-6')), firstHp(second.get('4-6'))];
    const low = await strategy.readPlayerHealth(() => true);
    assert.equal(low.hp, 28);
    console.log('通过 · 第二局 2-7 和 4-3 的异常血量被拒绝，4-6 的低血量可确认');

    enter('3-3');
    const healthy = observation(first, '3-3');
    state.updateSnapshot(makeSnapshot(healthy));
    state.updatePlayerStatus(healthy.playerHp, healthy.playerRank);
    strategy.planningTimeLeft = () => 18_000;
    strategy.cloudPlan = {targetLevel: 6, levelGoldFloor: 30};
    strategy.updateLevelStateFromScreen = async () => ({
        level: healthy.level, currentXp: healthy.xp.current, totalXp: healthy.xp.total,
    });
    strategy.buyExperienceCount = async () => assert.fail('金币不足以满足留金时不应购买经验');
    await strategy.executeLevelUpStrategy();
    assert.ok(messages.some(message => /跳过升级.*花费 8.*金币 37.*升级留金 30/.test(message)));
    console.log('通过 · 第一局 3-3 的金币和经验搭配 30 金测试门槛，写明升级跳过原因');

    enter('4-5');
    const losing = observation(second, '4-5');
    state.updateSnapshot(makeSnapshot(losing));
    state.updatePlayerStatus(losing.playerHp, losing.playerRank);
    strategy.lastKnownStreak = losing.streak;
    // 上一局误读成 53 的掉血不能再用作容错依据。
    strategy.recentRoundResults = [{round: '4-1', result: 'loss', hpDelta: 13}];
    assert.equal(strategy.getSurvivalRisk().desperate, true);

    const missingGold = observation(second, '4-6');
    enter('4-6');
    assert.equal(missingGold.gold, null);
    state.updateSnapshot(makeSnapshot(missingGold));
    state.creditGold(4);
    assert.equal(state.getKnownGold(), null);
    texts = ['', ''];
    assert.equal(await operator.getCoinCount(80), null);
    texts = ['0', '80'];
    assert.equal(await operator.getCoinCount(80), 80);
    assert.equal(mouseClicks, 0);
    await strategy.executeLevelUpStrategy();
    await strategy.executeRollingLoop(new Set());
    assert.ok(messages.some(message => /跳过升级.*金币未确认/.test(message)));
    assert.ok(messages.some(message => /跳过搜牌.*金币未确认/.test(message)));
    let rolls = 0;
    operator.refreshShop = async () => { rolls++; };
    strategy.updateShopStateFromScreen = async () => state.deductGold(2);
    strategy.cloud = {};
    strategy.cloudHud = {gold: null};
    strategy.cloudPlan = {maxRolls: 0, targetLevel: null, rollGoldFloor: null, highCostRoll: false};
    state.updatePlayerStatus(low.hp, low.rank);
    state.updateGold(80);
    assert.equal(await strategy.executeRollStrategy(), true);
    assert.equal(rolls, 1);
    console.log('通过 · 第二局 4-6 的金币未知、升级搜牌跳过原因和重读后的恢复');

    const oldShopStop = second.get('4-5').find(line => line.includes('搜牌提前结束'));
    const leftoverAtOldShopStop = 29_000 - (timeAt(oldShopStop) - timeAt(second.get('4-5')[0]));
    assert.ok(leftoverAtOldShopStop < 9100);
    assert.ok(leftoverAtOldShopStop >= deps.RoundActionBudget.shopRollTimeNeeded(true, true, 8));
    console.log('通过 · 第二局 4-5 在旧搜牌停止点仍有一次以上的搜买时间');

    const lastRound = second.get('5-1');
    const last = observation(second, '5-1');
    const oldUpgradeStart = lastRound.find(line => line.includes('[TftOperator] 购买经验值'));
    let remainingMs = 29_000 - (timeAt(oldUpgradeStart) - timeAt(lastRound[0]));
    enter('5-1');
    state.updateSnapshot(makeSnapshot(last));
    state.updatePlayerStatus(last.playerHp, last.playerRank);
    strategy.cloudHud = {gold: last.gold};
    strategy.cloudPlan = {maxRolls: 8, targetLevel: 8, levelGoldFloor: 0, rollGoldFloor: 0, highCostRoll: true};
    strategy.planningTimeLeft = () => remainingMs;
    strategy.actionableEquipCount = () => 2;
    strategy.updateLevelStateFromScreen = async () => ({
        level: last.level, currentXp: last.xp.current, totalXp: last.xp.total,
    });
    strategy.buyExperienceCount = async () => assert.fail('低血时挤掉搜牌预算的升级不应执行');
    await strategy.executeLevelUpStrategy();
    assert.ok(messages.some(message => /升级.*无法保留搜牌时间.*花费 48/.test(message)));
    rolls = 0;
    operator.refreshShop = async () => { rolls++; remainingMs -= 1000; };
    strategy.autoBuyFromShop = async () => 'NOTHING_TO_BUY';
    await strategy.executeRollingLoop(new Set());
    assert.ok(rolls > 0);
    assert.ok(messages.some(message => /停止搜牌.*备战余量.*已刷新/.test(message)));
    console.log(`通过 · 第二局 5-1 按原操作起点优先搜牌，模拟刷新 ${rolls} 次并保留收尾时间`);
}

verify().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
