const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const root = path.resolve(__dirname, '../..');
const cache = new Map();

function loadTs(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const module = {exports: {}};
    cache.set(file, module);
    const {outputText} = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
        fileName: file, compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS},
    });
    const localRequire = name => {
        if (!name.startsWith('.')) throw new Error(`不允许的外部依赖: ${name}`);
        const target = path.resolve(path.dirname(file), name);
        return loadTs(target.endsWith('.ts') ? target : `${target}.ts`);
    };
    new Function('require', 'module', 'exports', outputText)(localRequire, module, module.exports);
    return module.exports;
}

const policy = loadTs(path.join(root, 'src-backend/ai/cloud-policy.ts'));

function observation(overrides = {}) {
    const base = {
        round: '5-5', phase: 'planning', timeLeftMs: 20_000, timeLeftSource: 'estimated',
        gold: 30, level: 8, xp: {current: 12, total: 68}, playerHp: 17, playerRank: 4,
        streak: {type: 'loss', count: 2}, recentResults: [], survivalRisk: {desperate: true, lossesSurvivable: 0},
        board: [{name: '塔里克', cost: 1, stars: 2, traits: ['海之歌'], items: [], position: 'R2_C1'}],
        bench: [
            {name: '佐伊', cost: 1, stars: 1, traits: ['海之歌'], items: [], benchSlot: 1},
            {name: '卡蜜尔', cost: 2, stars: 1, traits: ['舞者'], items: [], benchSlot: 2},
        ],
        shop: [{name: '佐伊', cost: 1, traits: ['海之歌'], mergesOnBuy: true}],
        items: [], lineups: [], currentLineupId: null,
        boardTraits: [], benchTraits: [], ownedTraits: [], selectedAugments: [],
        occupancy: {
            board: {occupied: ['R2_C1'], identified: ['R2_C1'], unidentified: [], empty: [], occupiedCount: 1, complete: true},
            bench: {occupied: [1, 2], identified: [1, 2], unidentified: [], empty: [3, 4, 5, 6, 7, 8, 9], occupiedCount: 2, complete: true},
        },
    };
    const merged = {...base, ...overrides};
    merged.actionBudget ??= policy.buildCloudActionBudget({
        level: merged.level, xp: merged.xp, gold: merged.gold, timeLeftMs: merged.timeLeftMs,
        boardCapacity: 8, boardOccupied: merged.occupancy.board.occupiedCount,
        benchOccupied: merged.occupancy.bench.occupiedCount, desperate: merged.survivalRisk.desperate,
        canFieldAnotherUnit: true, canImproveBoard: true, equipCount: merged.items.length,
    });
    return merged;
}

function plan(overrides = {}) {
    return {round: '5-5', primaryAction: 'stabilize', lineupId: null, targetLevel: null,
        levelGoldFloor: 50, rollGoldFloor: null, maxRolls: 0, highCostRoll: false,
        reason: '测试止血', buyPriority: [], positioning: [], fieldPriority: [], sellPriority: [], equipFor: [], ...overrides};
}

function run() {
    assert.equal(policy.rollLimitByTime(4_999, 2_100), 0);
    assert.equal(policy.rollLimitByTime(5_000, 2_100), 1);
    assert.equal(policy.rollLimitByTime(6_499, 2_100), 1);
    assert.equal(policy.rollLimitByTime(6_500, 2_100), 2);

    const invalidLevel = policy.reviewCloudPlan(plan({primaryAction: 'level', targetLevel: 9, levelGoldFloor: 99}), observation());
    assert(invalidLevel.issues.includes('levelFloorInvalid'));
    assert.equal(invalidLevel.plan.targetLevel, null);

    const unaffordableRoll = policy.reviewCloudPlan(plan({primaryAction: 'roll', rollGoldFloor: 20, maxRolls: 8}), observation({gold: 24,
        survivalRisk: {desperate: false, lossesSurvivable: 4}}));
    assert(unaffordableRoll.issues.includes('rollGold'));
    assert(unaffordableRoll.plan.maxRolls < 8);

    const emergency = policy.reviewCloudPlan(plan({primaryAction: 'economy'}), observation({gold: 20}));
    assert(emergency.issues.includes('emergencyNoAction'));
    assert.equal(emergency.plan.primaryAction, 'stabilize');
    assert(emergency.plan.maxRolls > 0);

    const noTimeFallback = policy.reviewCloudPlan(plan({primaryAction: 'economy'}), observation({timeLeftMs: null,
        actionBudget: policy.buildCloudActionBudget({level: 8, xp: {current: 12, total: 68}, gold: 20, timeLeftMs: null,
            boardCapacity: 8, boardOccupied: 1, benchOccupied: 2, desperate: true, canFieldAnotherUnit: true,
            canImproveBoard: true, equipCount: 0})}));
    assert(!noTimeFallback.issues.includes('emergencyNoAction'));
    assert.equal(noTimeFallback.plan.maxRolls, 0);

    const unknownTime = policy.reviewCloudPlan(plan({primaryAction: 'roll', rollGoldFloor: 0, maxRolls: 4,
        sellPriority: [{champion: '卡蜜尔', benchSlot: 2}]}), observation({timeLeftMs: null, timeLeftSource: 'unknown'}));
    assert(unknownTime.issues.includes('rollTime'));
    assert.equal(unknownTime.plan.maxRolls, 0);
    assert.deepEqual(unknownTime.plan.sellPriority, []);

    const healthy = {desperate: false, lossesSurvivable: 4};
    const leveling = policy.reviewCloudPlan(plan({primaryAction: 'level', targetLevel: 9, levelGoldFloor: 12,
        rollGoldFloor: 0, maxRolls: 4}), observation({gold: 32, xp: {current: 49, total: 68}, survivalRisk: healthy}));
    assert(leveling.issues.includes('actionConflict'));
    assert.equal(leveling.plan.targetLevel, 9);
    assert.equal(leveling.plan.maxRolls, 0);
    assert.equal(leveling.plan.rollGoldFloor, null);
    assert.equal(policy.cloudShopGoldFloor(leveling.plan, 12), 12);
    assert.equal(policy.cloudShopGoldFloor(plan({primaryAction: 'economy'}), 49), 40);

    const protectedSale = policy.reviewCloudPlan(plan({sellPriority: [{champion: '佐伊', benchSlot: 1}], buyPriority: ['佐伊']}), observation());
    assert(protectedSale.issues.includes('saleBlocked'));
    assert.equal(protectedSale.plan.sellPriority.length, 0);

    const validSale = policy.reviewCloudPlan(plan({sellPriority: [{champion: '卡蜜尔', benchSlot: 2}]}), observation());
    assert.equal(validSale.plan.sellPriority.length, 1);

    const countOnly = observation({occupancy: {
        board: {occupied: [], identified: [], unidentified: [], empty: [], occupiedCount: 9, complete: false},
        bench: {occupied: [], identified: [], unidentified: [], empty: [], occupiedCount: 9, complete: false},
    }, actionBudget: undefined});
    const countBudget = policy.buildCloudActionBudget({level: 8, xp: countOnly.xp, gold: 30, timeLeftMs: 20_000,
        boardCapacity: null, boardOccupied: countOnly.occupancy.board.occupiedCount,
        benchOccupied: countOnly.occupancy.bench.occupiedCount, desperate: true,
        canFieldAnotherUnit: null, canImproveBoard: false, equipCount: 0});
    assert.equal(countBudget.board.occupied, 9);
    assert.equal(countBudget.bench.free, 0);

    const full = observation({occupancy: countOnly.occupancy, board: [], bench: [], gold: 20});
    const roll = plan({primaryAction: 'roll', maxRolls: 3, rollGoldFloor: 0, buyPriority: ['卡蜜尔']});
    const noSpace = policy.reviewCloudPlan(roll, full);
    assert(noSpace.issues.includes('rollSpace'));
    assert.equal(noSpace.plan.maxRolls, 0, '满席且没有确认的腾位/合星机会，不能梭哈');
    const pair = [{name: '卡蜜尔', cost: 2, stars: 1, benchSlot: 1}, {name: '卡蜜尔', cost: 2, stars: 1, benchSlot: 2}];
    assert.equal(policy.reviewCloudPlan(roll, observation({...full, bench: pair, actionBudget: undefined})).plan.maxRolls, 3);
    const cheapGold = policy.reviewCloudPlan(roll, observation({...full, gold: 3, bench: pair, actionBudget: undefined}));
    assert(cheapGold.issues.includes('rollSpace'));
    assert.equal(cheapGold.plan.maxRolls, 0, '扣除刷新费之后必须买得起实际要追的合星牌');

    assert.equal(policy.canPivotCloudLineup({playerHp: 70, streak: {type: 'win', count: 3}}), false);
    assert.equal(policy.canPivotCloudLineup({playerHp: 20, lineupState: {roundsSinceChange: 2}}), false);
    console.log('通过 · 云端策略：升级/搜牌冲突、时间与金币边界、濒死回退、满席、卖牌及变阵保护');
}

run();
