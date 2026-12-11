// 无参数运行执行层回归；可追加 2026-12-10 的三份日志复核对应的历史经济故障。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const {once} = require('node:events');
const path = require('node:path');
const ts = require('typescript');

const [firstLog, secondLog, latestLog] = process.argv.slice(2);
if (Boolean(firstLog) !== Boolean(secondLog) || process.argv.length > 5) {
    console.error('用法: node scripts/ai-replay/verify-round-economy.cjs [<14-22 日志> <14-53 日志> [<22-23 日志>]]');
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
    const line = rounds.get(round)?.find(value => value.includes(' 观察: {'));
    assert.ok(line, `历史经济回归用例缺少 ${round} 观察，请传入指定的两份日志；其他日志请用 ai:replay:plans。`);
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
    fightBoardSlotPoint: boardPoints, benchSlotPoints: benchPoints,
    littleLegendDefaultPoint: {x: 210, y: 390}, lootRegion: {leftTop: {x: 200, y: 250}, rightBottom: {x: 1000, y: 700}},
    lootClickRegion: {leftTop: {x: 40, y: 24}, rightBottom: {x: 1120, y: 480}}};
const monitor = {stage: 0, round: 0, stageText: '', currentStageType: 'PVP', isFighting: false};
const messages = [];
const log = message => messages.push(message);
let texts = [];
let mouseClicks = 0;
const clickPoints = [];
let sleepHook = () => {};
const deps = {
    Logger: {logger: {info: log, debug: log, warn: log, error: log}},
    TFTProtocol: protocol,
    TFTProtocolS18: {...protocol, levelRegion: {}, coinRegion: {}},
    SeasonRegistry: {
        getCurrentChessData: () => ({}), getChampionRange: () => 1, getSeasonIdByMode: () => 'S19',
        getChessDataByMode: () => ({}), getCurrentTraitData: () => ({}),
    },
    SettingsStore: {settingsStore: {get: () => 'RANK'}},
    GameStageMonitor: {gameStageMonitor: monitor},
    HelperTools: {sleep: async ms => { sleepHook(ms); }},
    chess: {UNSELLABLE_BOARD_UNITS: new Set()},
    tft: {
        FRAME_MS: 16,
        MouseButtonType: enumNames,
        OcrWorkerType: enumNames,
        mouseController: {async clickAt(point) { mouseClicks++; clickPoints.push({x: point.x, y: point.y}); }},
        screenCapture: {toAbsoluteRegion: region => region, captureRegionAsPng: async () => Buffer.alloc(0)},
        ocrService: {recognize: async () => texts.shift() ?? ''},
    },
};

function loadSource(relativePath, overrides = {}) {
    const source = fs.readFileSync(path.resolve(__dirname, '../..', relativePath), 'utf8');
    const {outputText} = ts.transpileModule(source, {
        compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true},
    });
    const module = {exports: {}};
    new Function('require', 'module', 'exports', outputText)(
        name => overrides[name] ?? deps[name.split('/').at(-1)] ?? {}, module, module.exports,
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

function createHarness() {
    deps.HudValidation = loadSource('src-backend/tft/recognition/HudValidation.ts');
    deps.RoundActionBudget = loadSource('src-backend/services/RoundActionBudget.ts');
    deps.trait = loadSource('src-backend/TFTInfo/trait.ts');
    deps['trait.ts'] = deps.trait;
    deps.chess = loadSource('src-backend/TFTInfo/chess.ts');
    deps.championRole = loadSource('src-backend/TFTInfo/championRole.ts');
    deps['cloud-policy'] = loadSource('src-backend/ai/cloud-policy.ts');
    deps.TftOperator = loadSource('src-backend/TftOperator.ts');
    deps.GameStateManager = loadSource('src-backend/services/GameStateManager.ts');
    const {tftOperator: operator} = deps.TftOperator;
    const {gameStateManager: state} = deps.GameStateManager;
    const {strategyService: strategy} = loadSource('src-backend/services/StrategyService.ts');
    operator.ensureInitialized = () => {};
    operator.shouldUseNative = () => false;
    operator.selfResetPosition = async () => {};
    const enter = (round, type = 'PVP') => {
        [monitor.stage, monitor.round] = round.split('-').map(Number);
        monitor.stageText = round;
        monitor.currentStageType = type;
        strategy.currentStage = monitor.stage;
        strategy.currentRound = monitor.round;
        monitor.isFighting = false;
    };

    return {operator, state, strategy, enter};
}

async function verifyCloudExecution({operator, state, strategy, enter}) {
    const events = [];
    let timeLeft = 20_000;
    const card = (displayName, price = 1, attackRange = 1) => ({displayName, price, attackRange, traits: []});
    const bench = (slot, tftUnit, starLevel = 1) => ({location: `SLOT_${slot}`, tftUnit, starLevel, equips: []});
    const taric = card('塔里克');
    const zoe = card('佐伊', 1, 4);
    const ashe = card('艾希', 4, 4);
    const camille = card('卡蜜尔', 2);
    const leona = card('蕾欧娜', 2);
    strategy.cloud = {};
    strategy.planningTimeLeft = () => timeLeft;
    enter('4-1');
    state.updatePlayerStatus(72, 2);
    const setPlan = patch => {
        strategy.cloudHud = {gold: 15};
        strategy.cloudPlan = {round: '4-1', primaryAction: 'roll', targetLevel: null, maxRolls: 5, rollGoldFloor: 10,
            levelGoldFloor: 50, buyPriority: ['佐伊', '塔里克'], fieldPriority: [], positioning: [], equipFor: [], sellPriority: [], ...patch};
    };
    let screen, purchaseEffect;
    const toSlots = (points, units) => Object.keys(points).map(location => units.find(unit => unit.location === location) ?? null);
    const arrange = ({board = [], units = [], covered = [], shop = [], level = 4, gold = 15,
        occupied = board.length ? [] : Object.keys(boardPoints).slice(0, level)} = {}) => {
        screen = {bench: [...units], board: [...board], benchOccupied: new Set([...covered, ...units.map(unit => unit.location)]),
            boardOccupied: new Set([...occupied, ...board.map(unit => unit.location)]), shop: [...shop], gold};
        state.updateSnapshot({level, currentXp: 0, totalXp: 10, gold, equipments: [],
            boardUnits: toSlots(boardPoints, board), boardOccupiedSlots: [...screen.boardOccupied],
            benchUnits: toSlots(benchPoints, units), benchOccupiedSlots: [...screen.benchOccupied],
            shopUnits: Array.from({length: 5}, (_, i) => shop[i] ?? null)});
        strategy.pendingPurchase = null;
        strategy.unitPositionsDirty = false;
        purchaseEffect = null;
        events.length = 0;
    };
    operator.isShopSlotEmpty = async slot => !screen.shop[slot];
    operator.getCoinCount = async () => screen.gold;
    operator.getBenchOccupiedSlots = async () => new Set(screen.benchOccupied);
    operator.getBenchInfo = async () => { events.push(['scan', 'bench']); return toSlots(benchPoints, screen.bench); };
    operator.getFightBoardInfo = async () => { events.push(['scan', 'board']); return toSlots(boardPoints, screen.board); };
    operator.getLastBenchOccupiedSlots = () => screen.benchOccupied;
    operator.getLastBoardOccupiedSlots = () => screen.boardOccupied;
    operator.buyAtSlot = async slot => {
        events.push(['buy', slot]);
        const card = screen.shop[slot - 1];
        if (purchaseEffect?.(slot, card)) return;
        const [location] = Object.keys(benchPoints).reverse().filter(location => !screen.benchOccupied.has(location));
        assert.ok(location, '模拟购买必须有空位或显式模拟合星');
        screen.gold -= card.price;
        screen.shop[slot - 1] = null;
        screen.benchOccupied.add(location);
        screen.bench.push({...bench(1, card), location});
    };
    operator.setShopLock = async locked => { events.push(['lock', locked]); };
    const buy = () => strategy.autoBuyFromShop(new Set(), '执行回归', 10, false);

    // 左侧是低优先级牌，金币只允许买一张：必须从右格购买新计划指定的头牌。
    arrange({shop: [taric, zoe], gold: 11});
    setPlan({});
    assert.equal(await buy(), 'BOUGHT');
    assert.deepEqual(events, [['buy', 2]]);
    assert.equal(state.getKnownGold(), 10);
    assert.equal(state.getBenchUnits()[0], null, '不能假定最左边空位');
    assert.equal(state.getBenchUnits()[8].tftUnit.displayName, '佐伊');

    // 满席、板上和备战席各有一只塔里克。模拟合星在另一格落下，按新格重扫后再买优先牌。
    const fullBoard = [{...bench(1, taric), location: 'R1_C1'}];
    arrange({units: [bench(1, taric)], covered: Object.keys(benchPoints), board: fullBoard,
        occupied: ['R1_C2', 'R1_C3', 'R1_C4'], shop: [ashe, taric, zoe]});
    purchaseEffect = (slot, card) => {
        if (slot !== 2) return false;
        screen.bench = [];
        screen.benchOccupied.delete('SLOT_1');
        screen.board = [{...bench(1, card, 2), location: 'R2_C4'}];
        screen.boardOccupied.delete('R1_C1');
        screen.boardOccupied.add('R2_C4');
        screen.shop[slot - 1] = null;
        screen.gold -= card.price;
        return true;
    };
    setPlan({buyPriority: ['佐伊', '艾希', '塔里克']});
    assert.equal(await buy(), 'BOUGHT');
    assert.deepEqual(events, [['buy', 2], ['scan', 'bench'], ['scan', 'board'], ['buy', 3]]);
    assert.equal(state.getBoardUnits()[0], null);
    assert.equal(state.getBoardUnitsWithLocation()[0].location, 'R2_C4');
    assert.equal(state.getBoardUnitsWithLocation()[0].starLevel, 2);
    assert.equal(state.getBenchUnits()[0].tftUnit.displayName, '佐伊');
    assert.equal(state.getBenchOccupiedSlots().size, 9);

    // 等待过程中切到战斗，不读战斗棋盘，不再用旧坐标发送后续动作。
    arrange({shop: [taric, zoe], units: [bench(1, taric), bench(2, taric)]});
    setPlan({buyPriority: ['塔里克', '佐伊']});
    purchaseEffect = () => { monitor.isFighting = true; return true; };
    assert.equal(await buy(), 'NOTHING_TO_BUY');
    assert.deepEqual(events, [['buy', 1]]);
    assert.equal(strategy.unitPositionsDirty, true);
    assert.equal(state.getKnownGold(), null);
    enter('4-1');

    // 商店单帧变空不够确认；三项都稳定未变才能记录为失败。
    arrange({shop: [zoe]});
    setPlan({});
    purchaseEffect = slot => { screen.shop[slot - 1] = null; return true; };
    assert.equal(await strategy.buyAndUpdateState(0), 'UNCONFIRMED');
    assert.equal(state.getKnownGold(), null);
    assert.equal(state.getShopUnits()[0], zoe);
    assert.equal(state.getBenchUnits().filter(Boolean).length, 0);
    arrange({shop: [zoe]});
    purchaseEffect = () => true;
    assert.equal(await strategy.buyAndUpdateState(0), 'FAILED');
    assert.equal(state.getKnownGold(), 15);
    assert.equal(strategy.unitPositionsDirty, false);

    // 旧锁定牌被新计划放弃，必须显式解锁，不能抢占新计划的额度。
    arrange({shop: [taric, zoe], gold: 11});
    strategy.pendingPurchase = {slot: 0, champion: '塔里克', price: 1, roundsHeld: 1};
    setPlan({buyPriority: ['佐伊']});
    await buy();
    assert.deepEqual(events, [['lock', false], ['buy', 2]]);
    assert.equal(strategy.pendingPurchase, null);

    // 未知槽位不能当作空位；放弃锁定后时间不足时不得刷新。
    arrange({covered: Object.keys(benchPoints), shop: [zoe]});
    setPlan({buyPriority: ['佐伊']});
    assert.equal(await buy(), 'BENCH_FULL');
    assert.deepEqual(events, [['lock', true]]);
    assert.equal(strategy.pendingPurchase.champion, '佐伊');
    operator.setShopLock = async locked => { events.push(['lock', locked]); timeLeft = 4_900; };
    operator.refreshShop = async () => assert.fail('解锁后剩余时间不足，不应点击刷新');
    timeLeft = 5_010;
    assert.equal(await strategy.executeRollStrategy(5_000, true), false);
    assert.deepEqual(events, [['lock', true], ['lock', false]]);
    assert.equal(strategy.pendingPurchase, null);
    timeLeft = 20_000;

    // 卖牌需匹配槽位、棋名，保留点名上场棋子，且画面复核失败时不点击出售。
    arrange({units: [bench(1, camille), bench(2, taric), bench(3, leona), bench(4, ashe)]});
    setPlan({buyPriority: [], fieldPriority: ['塔里克'], sellPriority: [
        {champion: '佐伊', benchSlot: 1}, {champion: '塔里克', benchSlot: 2},
        {champion: '蕾欧娜', benchSlot: 3}, {champion: '艾希', benchSlot: 4},
    ]});
    operator.confirmUnequippedBenchUnit = async (location, name) => { events.push(['verify', location, name]); return name === '艾希'; };
    operator.sellUnit = async location => { events.push(['sell', location]); return true; };
    await strategy.executeCloudSellPriority();
    assert.deepEqual(events, [['verify', 'SLOT_3', '蕾欧娜'], ['verify', 'SLOT_4', '艾希'], ['sell', 'SLOT_4']]);
    assert.equal(state.getBenchUnits()[3], null);
    assert.equal(state.getKnownGold(), 19);

    // 识别坐标和占位扫描取并集，只有真实人口空位才执行优先上场。
    arrange({level: 3, occupied: ['R2_C2'], board: [{...bench(1, taric), location: 'R2_C1'}],
        units: [bench(1, ashe, 2), bench(2, zoe)]});
    setPlan({fieldPriority: ['佐伊']});
    operator.moveBenchToBoard = async location => { events.push(['field', location]); return true; };
    assert.equal(state.getBoardUnitCount(), 2);
    await strategy.optimizeBoard(new Set(), false);
    assert.deepEqual(events, [['field', 'SLOT_2']]);
    assert.equal(state.getBoardUnitCount(), 3);
    // 本地满员即使没有 fieldPriority，只要替补更强也会尝试换上；不卖场上带装备的棋子。
    const equipped = {...bench(1, leona), location: 'R1_C1', equips: [{name: '离子火花'}]};
    const weak = {...bench(1, taric), location: 'R1_C2'};
    const incoming = bench(1, ashe, 2);
    arrange({level: 2, board: [equipped, weak], units: [incoming], covered: Object.keys(benchPoints)});
    setPlan({buyPriority: [], fieldPriority: []});
    operator.swapBenchWithBoard = async (inUnit, outUnit) => {
        events.push(['swap', inUnit.location, outUnit.location]);
        return {bench: {...outUnit, location: inUnit.location}, board: {...inUnit, location: outUnit.location}};
    };
    await strategy.optimizeBoard(new Set());
    assert.deepEqual(events, [['swap', 'SLOT_1', 'R1_C2']]);
    assert.equal(state.getBoardUnits()[1].tftUnit.displayName, '艾希');
    assert.equal(state.getBoardUnits()[0].equips.length, 1);

    // 只出现在未来等级的无关卡不买，有更强替补或保留目标不会被主动清掉。
    arrange({level: 2, board: [equipped, {...weak, starLevel: 2}], units: [bench(2, zoe), bench(4, ashe), bench(6, taric)],
        shop: [ashe, camille]});
    strategy.currentLineup = {stages: {level4: {champions: [{name: '塔里克', starTarget: 3}, {name: '佐伊'}]},
        level9: {champions: [{name: '艾希'}, {name: '卡蜜尔'}]}}};
    strategy.cloudPlan = null;
    const farFutureTargets = new Set(['艾希', '卡蜜尔', '佐伊', '塔里克']);
    assert.deepEqual(strategy.analyzePurchaseDecision(state.getShopUnits(), state.getOwnedChampionNames(), farFutureTargets), []);
    operator.confirmUnequippedBenchUnit = async () => true;
    await strategy.cleanBench(2, () => true, 2, true);
    assert.deepEqual(events, [['sell', 'SLOT_4']]);
    assert.ok(state.getBenchUnits()[1]);
    assert.ok(state.getBenchUnits()[5]);

    // 目标三星：已有二星和两个一星时仍然允许买第三个一星，满席搜牌资格与买牌一致。
    arrange({level: 4, board: [{...weak, starLevel: 2}], covered: Object.keys(benchPoints),
        units: [bench(1, taric), bench(2, taric)], shop: [taric]});
    assert.equal(strategy.hasAffordableRollMerge(10), true);
    assert.deepEqual(strategy.analyzePurchaseDecision(state.getShopUnits(), state.getOwnedChampionNames(), farFutureTargets), [0]);
    console.log('通过 · 买牌确认/失败/未知、满席合星移位重扫、过期操作、换人和备战席保护');
}

async function withFakeSleep(action) {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    sleepHook = ms => { now += ms; };
    try { await action(ms => { now += ms; }); }
    finally { Date.now = realNow; sleepHook = () => {}; }
}

async function verifyLoot({operator, state, strategy, enter}) {
    enter('4-7', 'PVE');
    strategy.planningTimeLeft = () => 16_000;
    const orb = {x: 821, y: 443, type: 'blue', confidence: 0.89};
    let occupied = new Set(Object.keys(benchPoints));
    strategy.cloudPlan = {buyPriority: ['塔里克'], fieldPriority: [], equipFor: [], sellPriority: []};
    const unit = (location, displayName, starLevel = 1) => ({location, starLevel, tftUnit: {displayName, price: 1}, equips: []});
    const bench = [unit('SLOT_1', '塔里克'), {...unit('SLOT_2', '卡蜜尔'), equips: [{name: '反曲之弓'}]},
        unit('SLOT_3', '艾希', 3), unit('SLOT_4', '蕾欧娜')];
    const board = [unit('R1_C1', '佐伊', 3)];
    const slots = (points, units) => Object.keys(points).map(location => units.find(unit => unit.location === location) ?? null);
    const arrange = () => state.updateSnapshot({level: 1, currentXp: 0, totalXp: 0, gold: 23, shopUnits: [], equipments: [],
        boardUnits: slots(boardPoints, board), benchUnits: slots(benchPoints, bench),
        boardOccupiedSlots: ['R1_C1'], benchOccupiedSlots: [...occupied]});
    arrange();
    const sales = [];
    operator.getBenchOccupiedSlots = async () => new Set(occupied);
    operator.confirmUnequippedBenchUnit = async (location, champion, _, stars) => location === 'SLOT_4' && champion === '蕾欧娜' && stars === 1;
    operator.sellUnit = async location => { sales.push(location); occupied.delete(location); return true; };
    await withFakeSleep(async advance => {
        // 空截图和无效截图交替出现，不会被计为两次连续的“球消失”。
        let frames = [[], null, [], null];
        operator.readLootOrbs = async () => frames.shift() ?? null;
        assert.equal(await strategy.tryPickUpLootOrb(orb, orb, Date.now() + 1_200, () => true), 'unknown');
        frames = [[], []];
        assert.equal(await strategy.tryPickUpLootOrb(orb, orb, Date.now() + 1_200, () => true), 'picked');
        operator.readLootOrbs = async () => null;
        const before = mouseClicks;
        assert.equal(await strategy.pickUpLootOrbs(), false);
        assert.equal(mouseClicks, before);

        // 一次失败；实际满席才可腾一格。重试同球确认了拾取，新棋占回原格后要重扫它。
        operator.readLootOrbs = async () => {
            if (!sales.length) return [orb];
            occupied.add('SLOT_4');
            return [];
        };
        operator.getBenchInfo = async () => slots(benchPoints, [...bench.slice(0, 3), unit('SLOT_4', '贾克斯')]);
        operator.getFightBoardInfo = async () => slots(boardPoints, board);
        operator.getLastBenchOccupiedSlots = () => occupied;
        operator.getLastBoardOccupiedSlots = () => ['R1_C1'];
        const firstLootClick = clickPoints.length;
        assert.equal(await strategy.pickUpLootOrbs(), true);
        assert.ok(clickPoints[firstLootClick] && clickPoints[firstLootClick].x > 1000,
            '法球首次点击应落在棋盘右侧延长线外');
        assert.deepEqual(sales, ['SLOT_4']);
        assert.equal(state.getBenchUnits()[3].tftUnit.displayName, '贾克斯');
        assert.equal(strategy.unitPositionsDirty, false);

        // 另一轮检测中球一直在：已经为这个球卖过一张，冷却期内不再点，过冷却也不卖第二张。
        sales.length = 0;
        arrange();
        operator.readLootOrbs = async () => [orb];
        assert.equal(await strategy.pickUpLootOrbs(), false);
        assert.equal(sales.length, 1);
        const afterStuck = mouseClicks;
        assert.equal(await strategy.pickUpLootOrbs(), false);
        assert.equal(mouseClicks, afterStuck);
        occupied.add('SLOT_4');
        arrange();
        advance(10_000);
        assert.equal(await strategy.pickUpLootOrbs(), false);
        assert.equal(sales.length, 1);
    });
    console.log('通过 · 法球拾取证据、满席腾一格重试、拾取后重扫与失败冷却');
}

async function verifyLastStand({operator, state, strategy, enter}) {
    const historical = latestLog && readRounds(latestLog);
    const observed = historical ? observation(historical, '6-2') : {
        level: 8, xp: {current: 12, total: 68}, gold: 106, playerHp: 14, playerRank: 2,
        board: Object.keys(boardPoints).slice(0, 8).map((position, i) =>
            ({position, name: ['塔里克','扎克','希瓦娜','俄洛伊','辛德拉','佐伊','玛尔扎哈','艾希'][i], cost: 3, stars: 2})),
        bench: [{benchSlot: 3, name: '蔚', cost: 2, stars: 1}],
    };
    const round = '6-2';
    let remainingMs = 16_700;
    if (historical) {
        const lines = historical.get(round);
        assert.match(lines.find(line => line.includes('云端计划:')), /升到 9 级，不搜牌/);
        const failed = lines.find(line => line.includes('等级解析失败'));
        const skipped = lines.find(line => line.includes('云端计划本回合不搜牌'));
        assert.ok(failed && skipped && timeAt(failed) < timeAt(skipped));
        remainingMs = 29_000 - (timeAt(skipped) - timeAt(lines[0]));
    }
    enter(round);
    assert.equal(observed.gold, 106);
    assert.equal(observed.playerHp, 14);
    strategy.cloud = {};
    strategy.cloudHud = {gold: 106};
    strategy.cloudPlan = {round, primaryAction: 'level', maxRolls: 0, targetLevel: 9, levelGoldFloor: 50, rollGoldFloor: null,
        buyPriority: ['扎克', '永恩', '玛尔扎哈'], fieldPriority: [], sellPriority: [], positioning: [], equipFor: []};
    const snapshot = makeSnapshot(observed);
    state.updateSnapshot(snapshot);
    state.updatePlayerStatus(observed.playerHp, observed.playerRank);
    strategy.planningTimeLeft = () => remainingMs;
    strategy.actionableEquipCount = () => 1;
    strategy.optimizeBoard = async () => {}; // 不模拟真实阵容强度或拖拽
    strategy.updateLevelStateFromScreen = async () => null;
    strategy.buyExperienceCount = async () => assert.fail('等级/经验未确认时不得买经验');
    strategy.updateEquipStateFromScreen = async () => {};
    strategy.handleItemForges = async () => assert.fail('第一次应急搜牌前不打开锻造器');
    strategy.pickUpLootOrbs = async () => false;
    strategy.cleanBench = async () => {}; // 不捏造历史中不确定的卖牌结果
    let rolls = 0;
    operator.refreshShop = async () => { rolls++; remainingMs -= 1700; };
    operator.getCoinCount = async () => 106 - rolls * 2;
    operator.getShopInfo = async () => [{displayName: rolls % 2 ? '佐伊' : '卡蜜尔', price: 1}];
    operator.isShopSlotEmpty = async () => true;
    operator.getBenchOccupiedSlots = async () => new Set(state.getBenchOccupiedSlots());
    strategy.executeEquipStrategy = async () => true;
    strategy.adjustPositions = async () => {};
    const logAt = messages.length;
    await strategy.executeCommonStrategy();
    assert.ok(messages.slice(logAt).some(message => /跳过升级.*等级无法校验.*搜牌/.test(message)));
    assert.ok(messages.slice(logAt).some(message => /紧急搜牌.*金币 106.*原 0/.test(message)));
    assert.ok(rolls > 0, '等级重读失败后不能仍照 maxRolls: 0 空过');
    assert.equal(state.getKnownGold(), 106 - rolls * 2);
    const actualRolls = rolls;

    // 相同计划下，健康状态不覆盖云端计划；未知金币、时间不足、战斗中或无可购空间也不得刷新。
    remainingMs = 16_700;
    state.updatePlayerStatus(72, 2);
    await strategy.executeRollingLoop(new Set());
    state.updatePlayerStatus(14, 2);
    state.updateGold(null);
    await strategy.executeRollingLoop(new Set());
    state.updateGold(106);
    remainingMs = 2_000;
    await strategy.executeRollingLoop(new Set());
    remainingMs = 16_700;
    monitor.isFighting = true;
    await strategy.executeRollingLoop(new Set());
    monitor.isFighting = false;
    state.updateSnapshot({...snapshot, benchUnits: Array(9).fill(null), benchOccupiedSlots: Object.keys(benchPoints)});
    await strategy.executeRollingLoop(new Set());
    assert.equal(rolls, actualRolls);
    console.log(`通过 · 6-2 濒死 106 金，升级 OCR 失败后模拟刷新 ${actualRolls} 次；健康/未知/超时/满席边界`);
}

async function verifyMatchArchives() {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tft-archive-test-'));
    const {logger} = loadSource('src-backend/utils/Logger.ts', {fs, path,
        electron: {app: {getPath: () => userData, getVersion: () => 'test'}}});
    logger.setMinLevel('error');
    const end = async () => {
        const closed = once(logger.gameLogStream, 'close');
        logger.endGameLog();
        await closed;
    };
    try {
        let calls = 0;
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2S8AAAAASUVORK5CYII=', 'base64');
        logger.startGameLog({round: 'normal'});
        const normal = logger.getActiveGameLogPath();
        logger.captureGameDiagnostic('not-enabled', async () => { calls++; return png; });
        await end();
        assert.equal(calls, 0);
        assert.equal(fs.existsSync(path.join(path.dirname(normal), 'screenshots')), false);
        assert.match(fs.readFileSync(normal, 'utf8'), /对局日志开始[\s\S]*对局日志结束/);

        logger.startGameLog({round: 'debug'}, true);
        const debug = logger.getActiveGameLogPath();
        const shots = path.join(path.dirname(debug), 'screenshots');
        logger.captureGameDiagnostic('recognition-level', async () => { calls++; return png; });
        logger.captureGameDiagnostic('too-soon', async () => { calls++; return png; });
        for (let i = 0; logger.gameDiagnostics.busy && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(calls, 1);
        assert.notEqual(path.dirname(debug), path.dirname(normal));
        assert.equal(path.basename(debug), 'match.log');
        const [name] = fs.readdirSync(shots);
        assert.match(name, /^\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d-\d{3}_recognition-level\.png$/);
        assert.deepEqual(fs.readFileSync(path.join(shots, name)), png);
        await end();
        assert.ok(fs.readFileSync(debug, 'utf8').includes(`screenshots/${name}`));

        logger.startGameLog({}, true);
        const expired = logger.getActiveGameLogPath();
        let resolveCapture;
        logger.captureGameDiagnostic('previous-match', () => new Promise(resolve => { resolveCapture = resolve; }));
        await end();
        logger.startGameLog({}, true);
        const active = logger.getActiveGameLogPath();
        resolveCapture(png);
        await new Promise(resolve => setImmediate(resolve));
        await end();
        for (const file of [expired, active]) assert.equal(fs.existsSync(path.join(path.dirname(file), 'screenshots')), false);
    } finally {
        // Only remove the isolated directory created by mkdtemp above.
        assert.equal(path.dirname(fs.realpathSync(userData)), fs.realpathSync(os.tmpdir()));
        logger.endGameLog();
        fs.rmSync(userData, {recursive: true, force: true});
    }
    console.log('通过 · 每局分档、仅 Debug 截图、时间戳与跨局隔离');
}

async function verify() {
    await verifyCloudExecution(createHarness());
    await verifyLoot(createHarness());
    await verifyLastStand(createHarness());
    await verifyMatchArchives();
    mouseClicks = 0;
    if (!firstLog || !secondLog) return;
    const first = readRounds(firstLog);
    const second = readRounds(secondLog);
    const {operator, state, strategy, enter} = createHarness();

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
    mouseClicks = 0;
    let rolls = 0;
    operator.refreshShop = async () => { rolls++; };
    strategy.updateShopStateFromScreen = async () => {
        state.deductGold(2);
        state.updateShopUnits([{displayName: rolls % 2 ? '艾希' : '佐伊', price: 1}]);
    };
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
