/**
 * 权威状态模型（模拟棋盘）离线验收
 * @description 由 verify-state-model.mjs 用 esbuild 打包后运行；
 *              不访问游戏窗口、网络或真实鼠标。
 */
import assert from 'node:assert/strict';
import {gameStateManager, type GameStateSnapshot} from '../../src-backend/services/GameStateManager';
import {fightBoardSlotPoint} from '../../src-backend/TFTProtocol';
import type {TFTUnit} from '../../src-backend/TFTProtocol';
import type {BoardLocation, BoardUnit, BenchLocation, BenchUnit} from '../../src-backend/TftOperator';

const BOARD_SLOTS = Object.keys(fightBoardSlotPoint).length;

const tftUnit = (displayName: string, price = 1): TFTUnit => ({
    displayName, englishId: displayName, price, traits: [], origins: [], classes: [], attackRange: 1,
});

const boardUnit = (location: BoardLocation, displayName: string, starLevel: 1 | 2 | 3 | 4 = 1): BoardUnit => ({
    location, tftUnit: tftUnit(displayName), starLevel, equips: [],
});

const benchUnit = (location: BenchLocation, displayName: string, starLevel: 1 | 2 | 3 | 4 = 1): BenchUnit => ({
    location, tftUnit: tftUnit(displayName), starLevel, equips: [],
});

const emptyBoard = (): (BoardUnit | null)[] => Array.from({length: BOARD_SLOTS}, () => null);
const emptyBench = (): (BenchUnit | null)[] => Array.from({length: 9}, () => null);

const snapshotData = (
    boardUnits: (BoardUnit | null)[],
    benchUnits: (BenchUnit | null)[],
    boardOccupiedSlots: BoardLocation[] = [],
    benchOccupiedSlots: BenchLocation[] = [],
): Omit<GameStateSnapshot, 'timestamp'> => ({
    boardUnits, benchUnits, boardOccupiedSlots, benchOccupiedSlots,
    shopUnits: [null, null, null, null, null],
    equipments: [], level: 5, currentXp: 0, totalXp: 0, gold: 10,
});

let passed = 0;

function test(name: string, fn: () => void): void {
    gameStateManager.reset();
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
}

try {
    test('首次观测建立状态，已识别棋子可信任', () => {
        const board = emptyBoard();
        board[0] = boardUnit('R1_C1', 'A');
        const bench = emptyBench();
        bench[2] = benchUnit('SLOT_3', 'B');
        gameStateManager.observe(snapshotData(board, bench, ['R1_C1'], ['SLOT_3']));

        assert.equal(gameStateManager.getStateVersion(), 1);
        assert.equal(gameStateManager.getStateHealth().board.identified, 1);
        assert.equal(gameStateManager.getStateHealth().bench.identified, 1);
        assert.equal(gameStateManager.isSlotVerified('R1_C1'), true);
        assert.equal(gameStateManager.isSlotVerified('SLOT_3'), true);
    });

    test('有占位但本帧没认出身份：保留旧身份并标记 stale', () => {
        const board = emptyBoard();
        board[0] = boardUnit('R1_C1', 'A');
        gameStateManager.observe(snapshotData(board, emptyBench(), ['R1_C1']));

        // 下一帧只剩占位，没有身份
        gameStateManager.observe(snapshotData(emptyBoard(), emptyBench(), ['R1_C1']));

        assert.equal(gameStateManager.getBoardUnits()[0]?.tftUnit.displayName, 'A');
        assert.equal(gameStateManager.isSlotStale('R1_C1'), true);
        assert.equal(gameStateManager.isSlotVerified('R1_C1'), false);
        assert.equal(gameStateManager.getStateHealth().board.stale, 1);
        assert.equal(gameStateManager.getStateHealth().board.unidentified, 1);
        assert.equal(gameStateManager.getStateHealth().reliable, false);
    });

    test('真正空位会清掉旧身份', () => {
        const board = emptyBoard();
        board[0] = boardUnit('R1_C1', 'A');
        gameStateManager.observe(snapshotData(board, emptyBench(), ['R1_C1']));
        gameStateManager.observe(snapshotData(emptyBoard(), emptyBench()));

        assert.equal(gameStateManager.getBoardUnits()[0], null);
        assert.equal(gameStateManager.isSlotVerified('R1_C1'), false);
        assert.equal(gameStateManager.getStateHealth().board.empty, BOARD_SLOTS);
    });

    test('同名棋子星级单调不降', () => {
        const observeStar = (star: 1 | 2 | 3 | 4) => {
            const board = emptyBoard();
            board[0] = boardUnit('R1_C1', 'A', star);
            gameStateManager.observe(snapshotData(board, emptyBench(), ['R1_C1']));
        };
        observeStar(1);
        observeStar(2);
        observeStar(1);
        assert.equal(gameStateManager.getBoardUnits()[0]?.starLevel, 2);
    });

    test('动作刚完成时，不同名的扫描结果先保留动作身份', () => {
        const board = emptyBoard();
        board[0] = boardUnit('R1_C1', 'A');
        gameStateManager.observe(snapshotData(board, emptyBench(), ['R1_C1']));

        const now = Date.now();
        gameStateManager.setBoardSlotUnit(0, boardUnit('R1_C1', 'B'));
        const different = emptyBoard();
        different[0] = boardUnit('R1_C1', 'C');
        gameStateManager.observe(
            snapshotData(different, emptyBench(), ['R1_C1']),
            {observedAt: now + 100},
        );

        assert.equal(gameStateManager.getBoardUnits()[0]?.tftUnit.displayName, 'B');
        assert.equal(gameStateManager.getStateHealth().conflicts, 1);
        assert.equal(gameStateManager.isSlotVerified('R1_C1'), false);

        // 过了动作保护期后，接受本帧识别到的身份
        const afterSettle = emptyBoard();
        afterSettle[0] = boardUnit('R1_C1', 'C');
        gameStateManager.observe(
            snapshotData(afterSettle, emptyBench(), ['R1_C1']),
            {observedAt: now + 5_000},
        );
        assert.equal(gameStateManager.getBoardUnits()[0]?.tftUnit.displayName, 'C');
    });

    test('非动作身份变化需要连续两帧确认', () => {
        const board = emptyBoard();
        board[0] = boardUnit('R1_C1', 'A');
        gameStateManager.observe(snapshotData(board, emptyBench(), ['R1_C1']));

        const changed = emptyBoard();
        changed[0] = boardUnit('R1_C1', 'C');
        gameStateManager.observe(snapshotData(changed, emptyBench(), ['R1_C1']));
        assert.equal(gameStateManager.getBoardUnits()[0]?.tftUnit.displayName, 'A');
        assert.equal(gameStateManager.isSlotStale('R1_C1'), true);

        const confirmed = emptyBoard();
        confirmed[0] = boardUnit('R1_C1', 'C');
        gameStateManager.observe(snapshotData(confirmed, emptyBench(), ['R1_C1']));
        assert.equal(gameStateManager.getBoardUnits()[0]?.tftUnit.displayName, 'C');
        assert.equal(gameStateManager.isSlotVerified('R1_C1'), true);
    });

    test('备战席上场：动作确认后两个槽位都更新，版本递增', () => {
        const bench = emptyBench();
        bench[2] = benchUnit('SLOT_3', 'B');
        gameStateManager.observe(snapshotData(emptyBoard(), bench, [], ['SLOT_3']));
        const before = gameStateManager.getStateVersion();

        gameStateManager.moveBenchToBoard('SLOT_3', 'R1_C2');

        assert.ok(gameStateManager.getStateVersion() > before);
        assert.equal(gameStateManager.getBoardUnits()[1]?.tftUnit.displayName, 'B');
        assert.equal(gameStateManager.getBenchUnits()[2], null);
        assert.equal(gameStateManager.isSlotVerified('R1_C2'), true);
        assert.equal(gameStateManager.isSlotVerified('SLOT_3'), false);
    });

    test('markModelStale 让所有槽位不可信', () => {
        const board = emptyBoard();
        board[0] = boardUnit('R1_C1', 'A');
        gameStateManager.observe(snapshotData(board, emptyBench(), ['R1_C1']));
        const before = gameStateManager.getStateVersion();

        gameStateManager.markModelStale('test-unconfirmed');

        assert.ok(gameStateManager.getStateVersion() > before);
        assert.equal(gameStateManager.isSlotVerified('R1_C1'), false);
        assert.equal(gameStateManager.getStateHealth().board.identified, 0);
        assert.equal(gameStateManager.getStateHealth().reliable, false);
    });

    test('异常长度的棋盘观测不会清空旧阵面', () => {
        const board = emptyBoard();
        board[0] = boardUnit('R1_C1', 'A');
        gameStateManager.observe(snapshotData(board, emptyBench(), ['R1_C1']));
        gameStateManager.observe(snapshotData([], emptyBench(), []));

        assert.equal(gameStateManager.getBoardUnits()[0]?.tftUnit.displayName, 'A');
        assert.equal(gameStateManager.isSlotStale('R1_C1'), true);
        assert.equal(gameStateManager.isSlotVerified('R1_C1'), false);
    });

    test('replaceUnitPositions 同样走观测融合', () => {
        const board = emptyBoard();
        board[0] = boardUnit('R1_C1', 'A');
        gameStateManager.observe(snapshotData(board, emptyBench(), ['R1_C1']));

        gameStateManager.replaceUnitPositions({
            boardUnits: emptyBoard(), benchUnits: emptyBench(),
            boardOccupiedSlots: ['R1_C1'], benchOccupiedSlots: [],
        });

        assert.equal(gameStateManager.getBoardUnits()[0]?.tftUnit.displayName, 'A');
        assert.equal(gameStateManager.isSlotStale('R1_C1'), true);
    });

    console.log(`通过 · 状态模型：${passed} 项（观测融合、stale、星级、动作确认、版本）`);
} catch (error) {
    console.error('失败 · 状态模型：', error);
    process.exitCode = 1;
}
