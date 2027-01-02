/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flatBytesOf } from '../../modules/core/src/app.js';
import { describeAway, describeBatchRooms, describeBuffers, describeCauses, describeFrames,
    describeRun,
    describeRelinkTook, describeRelinkWave, describeRelinked,
    describeNeed, describeUntranslatable, describeShare, describeWakes,
    describeAccounts, describeLinks, describeAwaitedAnswers, describeHanded, describeLongCalls,
    describePageWaits,
    describeReadSwitches,
    describeCodeDrops, describeCodeMarks, describeFootprint, describeHeldTwice, describeMade,
    describeMappings, describeMemoryRoad, describeSoundTaken,
    describeCodeRoom, describeBrief, describeMetCode,
    describeModuleFlow, describeModuleLives, describeRegionPace,
    describeRounds, describeTinyFloats, describeX87,
    describeNoRoom, describePageFile, describeProcesses, describeReturns,
    describeRunCache, describeGuestHeld, describeRunPlaces,
    describeStanding, describeBottle, describeEntryHash,
    describePaging,
    describeWatchedLeft, describeSpoiled, describeEmitters, describeNoTranslator, describeStart,
    describeStoreModules, describeStoresOnCode, describeOnHomes,
    describeStretches, describeTabMemory, describeTogether, describeWriteWatch, liveWriteWatch,
    describeOpenings, describeTakenOff, takenOff,
    parseWriteWatches } from './run-report.mjs';

const MIB = 1024 * 1024;

test('what the other executors took off the first is told against one doing it all', ()=>{
    const own = { hereMs: 600, answerMs: 100, waitMs: 250, betweenMs: 50, hereRetired: 3e9,
        elsewhereRetired: 2e9 };
    const remotes = [{ index: 1, slicesMs: 700, answerWaitMs: 200 }];
    const whole = takenOff({ own, remotes });
    assert.deepEqual(whole, { wall: 1000, byTime: 1.25, byInstructions: 1.15 });
    // Over a stretch of the run, only what came in it.
    const then = { own: Object.fromEntries(Object.entries(own).map(([name, one])=>
        [name, one / 2])), remotes: [{ index: 1, slicesMs: 0, answerWaitMs: 0 }] };
    assert.equal(takenOff({ own, remotes }, then)?.byTime, (375 + 500) / 500);
    // An executor that did not answer, or was closed since, is not taken for one that did nothing.
    for (const none of [[], [{ index: 1, slicesMs: null, answerWaitMs: null }]])
    {
        assert.equal(takenOff({ own, remotes: none })?.byTime, null);
    }
    assert.equal(takenOff({ own, remotes: [{ index: 1, slicesMs: 100, answerWaitMs: 50 }] },
        { own: then.own, remotes })?.byTime, null);
    assert.equal(takenOff(null), null);
    assert.equal(describeTakenOff('the run', whole), 'one executor would have taken the run,'
        + ' 1.0 s, so many times as long: by time 1.25, by instructions 1.15');
    assert.match(describeTakenOff('the run', null), /by time not measured, by instructions not/);
});

test('when executors came by need and went is said with the share, and who spun', ()=>{
    assert.deepEqual(describeNeed({ soonAgain: 0, spun: { render: 3, main: 40 }, changes: [
        { atMs: 12_340, index: 1, opened: true, share: 0.41 },
        { atMs: 95_000, index: 1, opened: false, share: 0.02 }] }), [
        'executors by need: 1 asked for at 12.3 s (41 % waited), 1 let go at 95.0 s (2 % waited);'
            + ' 0 back within a minute',
        '  seconds a thread ran through with no call into the host: main 40, render 3']);
    assert.deepEqual(describeNeed({ soonAgain: 0, spun: {}, changes: [] }),
        ['executors by need: none asked for or let go; 0 back within a minute']);
    assert.match(describeNeed({ soonAgain: 0, spun: {}, changes: [] },
        { bytes: 12 * MIB, refused: 3 })[0], /; their pages 12 MiB, none free for one 3 times$/);
    assert.match(describeNeed(null)[0], /not measured/);
});

test('how long woken threads stood is told by where they ran, what is not measured said', ()=>{
    const none = { count: 0, ms: 0, under: [0, 0, 0] };
    const wakes = { boundsUs: [10, 100], here: none,
        elsewhere: { count: 4, ms: 0.6, under: [1, 2, 1] } };
    assert.deepEqual(describeWakes(wakes, [{ slices: 10, takenAfterMs: 0.2 }, null]), [
        'woken threads run here: 0, none',
        '  given to another executor: 4, 150 us each (<10 us 1, <100 us 2, longer 1);'
            + ' a slice given is taken there after 20 us each']);
    assert.match(describeWakes(wakes)[1], /taken there after not measured$/);
    assert.match(describeWakes(null)[0], /not measured/);
});

test('what opening an executor cost a frame is read beside the frames before it', ()=>{
    const frames = [[1000, 90], [16_000, 12], [19_990, 30], [20_100, 41], [25_000, 20],
        [25_400, 70]].map(([startedAt, ms])=>({ startedAt, ms }));
    frames.push({ startedAt: 31_000, ms: 150 }, { startedAt: 40_000, ms: 260 });
    assert.deepEqual(describeOpenings([{ index: 1, asked: 20_000, open: 20_250, ready: 20_900,
        listed: 3000, taken: 2990, made: 2048 }], frames), [
        'executor 1 asked for at 20.0 s, open 250 ms later, to threads 650 ms after, with 2990 of'
            + ' 3000 regions, 2 KB of them made anew',
        '  longest frame 70.0 ms from the asking to 10 s after that, 30.0 ms in the 10 s before',
        '  in the minute after: 2 past 100 ms, 1 past 200 ms;'
            + ' in the minute before: 0 past 100 ms, 0 past 200 ms']);
    const unseen = describeOpenings([{ index: 1, asked: 500, open: 600 }], []);
    assert.match(unseen[0], /to threads 0 ms after, with no code taken ahead$/);
    assert.match(unseen[1], /longest frame not measured from .*, not measured in/);
    assert.match(unseen[2], /after: not measured; .*before: not measured$/);
    assert.deepEqual(describeOpenings([], frames), []);
});

test('the share of time two threads could compute at once, by thread, or not measured', ()=>{
    const lines = describeTogether({ ms: [9000, 800, 200, 0], most: 0.301, mostOver: 5,
        mostAt: 12, shares: '0 30 7', threads: {
            main: [32e9, 9000, 700, 0, 0, 0, 8, 0], sound: [5e9, 1000, 300, 0, 0, 0, 8, 0],
            idle: [0, 0, 0, 0, 0, 0, 8, 0] } });
    assert.deepEqual(lines, [
        'two threads ready to compute at once: 1.0 s of 10.0 s of slices (10.0 %), at most 30.1 %'
            + ' of 5 seconds together, 12 s into the run',
        '  each second\'s share, per cent, from the first slice to the last such second: 0 30 7',
        '  main: stood ready 0.7 s, ran 9.0 s, retired 32000 M',
        '  sound: stood ready 0.3 s, ran 1.0 s, retired 5000 M']);
    for (const nothing of [null, undefined,
        { ms: [0, 0, 0, 0], most: 0, mostOver: 5, mostAt: 0, threads: {} }])
    {
        assert.match(describeTogether(nothing)[0], /not measured/);
    }
});

test('the run cache line carries the budget, what the keeper holds now and at most', ()=>{
    const line = describeRunCache({ budget: 160 * MIB, segments: 2, segmentBytes: 32 * MIB,
        segmentBytesPeak: 48 * MIB, placedBytes: 20 * MIB, placedBytesPeak: 40 * MIB,
        hot: 3, hotBytes: 20 * MIB, cold: 1, coldBytes: 6 * MIB, written: 1,
        writtenBytes: 6 * MIB, cooled: 1, raised: 2, gone: 4, refusedRoom: 0, refusedLarge: 0,
        roomAsked: 5, gaveForDemand: 70, placesAsked: 36, placesStayed: 34, heldWeighed: 2,
        cooledForPlace: 1, held: {
            shaders: { holds: 9, bytes: 9 * 4096, placedBytes: MIB, mostBytes: 2 * MIB },
            uniforms: { holds: 3, bytes: 3 * MIB, placedBytes: 3 * MIB, mostBytes: 5 * MIB } } });
    for (const part of ['budget 160.0 MiB', 'segments 2 (32.0 MiB, at most 48.0)',
        'placed 20.0 MiB (at most 40.0)', 'hot 3', 'cold 1 (6.0 MiB)', 'written 1', 'gone 4',
        'room asked 5', 'pages given to the run\'s memory 70',
        'homes of frames asked of it 36 times, kept 34; held memory weighed 2 times,'
            + ' bodies let go of for a home 1',
        'held memory uniforms 3 of 3.0 MiB in 3.0, at most 5.0; shaders 9 of 0.0 MiB in 1.0,'
            + ' at most 2.0'])
    {
        assert.ok(line.includes(part), `${part} in ${line}`);
    }
    assert.match(describeRunCache({ budget: 0, segments: 0, gone: 0 }),
        /homes of frames asked of it not measured/);
});

test('a memory dump taken beside a profile or after a snapshot is said to be spoiled', ()=>{
    const alone = { memoryDumps: [18], cpuProfile: 0, heapSnapshots: [] };
    assert.equal(describeSpoiled(alone), null);
    assert.equal(describeSpoiled({ ...alone, heapSnapshots: [30] }), null, 'taken after it');
    assert.equal(describeSpoiled({ ...alone, memoryDumps: [], cpuProfile: 5 }), null);
    assert.match(String(describeSpoiled({ ...alone, cpuProfile: 5, heapSnapshots: [10] })),
        /--cpu-profile and --heap-snapshot beside it/);
});

test('the footprint line says what the processes held at the end and at most, or why not', ()=>{
    const held = (/** @type {number} */ renderer)=>({ renderer: renderer * MIB, gpu: 100 * MIB,
        all: (renderer + 150) * MIB });
    assert.equal(describeFootprint([{ at: 10, held: held(900) }, { at: 20, held: held(700) }]),
        'memory really held (private footprint, 2 looks): the page\'s renderer 700.0 MiB at 20 s,'
        + ' at most 900.0 MiB at 10 s; the GPU process 100.0 MiB; the whole browser 850.0 MiB');
    assert.match(describeFootprint([{ at: 10, held: held(900) }, { at: 20, failed: 'busy' }]),
        /1 looks, 1 more failed: busy\): .* 900\.0 MiB at 10 s/);
    assert.match(describeFootprint([{ at: 10, failed: 'busy' }]), /not measured, busy$/);
    assert.match(describeFootprint([]), /not measured, the run ended before the first look$/);
});

test('the tab memory line says it is an estimate and what measures the tab', ()=>{
    const line = describeTabMemory({ limit: null, used: 512 * MIB });
    for (const part of ['estimate', 'a constant for the browser', 'the footprint\'s line',
        `"used":${512 * MIB}`])
    {
        assert.ok(line.includes(part), `${part} in ${line}`);
    }
    assert.ok(describeTabMemory(null).endsWith(': not measured'));
});

test('the run cache line weighs each space: its bodies, their blocks, what rounding costs', ()=>{
    const figures = { budget: 160 * MIB, segments: 1, segmentBytes: 32 * MIB,
        segmentBytesPeak: 32 * MIB, placedBytes: 12288, placedBytesPeak: 12288, hot: 3,
        hotBytes: 5000, cold: 0, coldBytes: 0, written: 0, writtenBytes: 0, gone: 0 };
    const line = describeRunCache({ ...figures, spaces: {
        reads: { bodies: 2, bytes: 1000, hotBytes: 1000, placedBytes: 8192 },
        texels: { bodies: 1, bytes: 4096, hotBytes: 4096, placedBytes: 4096 } } });
    assert.ok(line.includes('; reads: 2 bodies (0.0 MiB), in memory 0.0 MiB in blocks of 0.0 MiB,'
        + ' rounding 88 %'), line);
    assert.ok(line.includes('; texels: 1 bodies'), line);
    assert.ok(line.includes('rounding 0 %'), line);
    assert.ok(describeRunCache(figures)
        .endsWith('; spaces not measured; at the most placed: not measured'));
    const peaked = describeRunCache({ ...figures, spaces: {}, placedBytesPeak: 2 * MIB,
        roundingBytesPeak: MIB, spacesPeak: { texels: { bodies: 9, bytes: MIB, hotBytes: MIB,
            placedBytes: 2 * MIB } } });
    assert.ok(peaked.includes('; at the most placed (2.0 MiB), rounding 1.0 MiB; texels: 9 bodies'),
        peaked);
    assert.ok(peaked.endsWith('rounding 50 %'), peaked);
    /** @param {number} at */
    const weighed = at=>describeRunCache({ ...figures, spaces: {}, placedBytesPeak: 2 * MIB,
        roundingBytesPeak: MIB, spacesPeak: {}, spacesPeakAt: at });
    assert.ok(line.includes('pages given to the run\'s memory not measured'), 'never a zero');
    assert.ok(weighed(2 * MIB).endsWith('at the most placed (2.0 MiB), rounding 1.0 MiB'));
    assert.ok(weighed(1.5 * MIB).endsWith('rounding 1.0 MiB, the spaces weighed at 1.5 MiB'));
});

test('the run cache line tells the bodies its disk should have had from those let go', ()=>{
    const figures = { budget: 160 * MIB, segments: 1, segmentBytes: 0, segmentBytesPeak: 0,
        placedBytes: 0, placedBytesPeak: 0, hot: 0, hotBytes: 0, cold: 0, coldBytes: 0,
        written: 0, writtenBytes: 0, gone: 815 };
    const line = describeRunCache({ ...figures, diskBytes: 838 * MIB, diskMostBytes: 11078 * MIB,
        packNotOpen: 3, diskFull: 0, diskFailures: 1, gaveWayBytes: 2 * MIB,
        goneWhy: { asked: 799, refused: 12, notOpen: 3, lost: 1 } });
    assert.ok(line.includes('its disk 838.0 MiB of 11078.0 MiB (full 0 times, no pack open 3,'
        + ' failures 1), given way 2.0 MiB; gone though the disk should have had them:'
        + ' refused 12, notOpen 3, lost 1; gone else: asked 799'), line);
    const older = describeRunCache({ ...figures, diskBytes: 0, diskMostBytes: null });
    assert.ok(older.includes('its disk 0.0 MiB of no bound (full not measured times'), older);
    assert.ok(older.includes('should have had them: not measured; gone else: not measured'),
        'a Cellar that gives no reasons');
    assert.ok(older.includes('; disk by space not measured; free in its segments: whole pages'
        + ' between bodies not measured'), 'nor what is free');
    const whole = describeRunCache({ ...figures, freeInsideBytes: 3 * MIB, freeEndBytes: MIB,
        holeBytes: 2 * MIB, memoryBytes: 512 * MIB,
        given: { bytes: 344 * MIB, freeBytes: 40 * MIB, heldBackBytes: 8 * MIB,
            letOut: [{ cause: 'stood', fromS: 30, pages: 64 }], most: { atBytes: 344 * MIB,
                frames: 200 * MIB, cache: 100 * MIB, placed: 30 * MIB, taken: 4 * MIB,
                free: 10 * MIB } },
        spacesBack: { texels: { times: 2, bytes: MIB } },
        spacesWritten: { reads: { times: 0, bytes: 0, unread: 0, unreadBytes: 0 }, late: null,
            texels: { times: 5, bytes: 4 * MIB, unread: 3, unreadBytes: 2 * MIB } } });
    assert.ok(whole.includes('; disk by space: late not counted, texels written 5 (4.0 MiB),'
        + ' gone unread 3 (2.0 MiB), read back 2 (1.0 MiB)'), whole);
    assert.ok(whole.includes('between bodies 3.0 MiB, past the last 1.0 MiB, in pages a body lies'
        + ' in 2.0 MiB; the run\'s memory is 512.0 MiB long, given out ever 344.0 MiB'
        + ' (free of it now 40.0); at 344.0 MiB: the program 200.0, the cache'
        + ' 100.0, the engine\'s places and the processes\' tables 34.0, free 10.0; held back'
        + ' 8.0, let out 4 from 30 s (a wait stood)'), whole);
    assert.ok(older.includes('given out not measured'), older);
});

test('a run cache that did not answer says so, never a zero', ()=>{
    assert.equal(describeRunCache(undefined), 'run cache: not measured');
    assert.equal(describeRunCache('not measured: kept elsewhere'),
        'run cache: not measured: kept elsewhere');
});

test('the processes line names the process the report is of and every process\'s frames', ()=>{
    const lines = describeProcesses([
        { image: '3DMark06.exe', frames: 4200, worker: false, chosen: true },
        { image: 'fmsiscan.exe', frames: null, worker: true, chosen: false }]);
    assert.match(lines[0], /report of 3DMark06\.exe/);
    assert.match(lines[1], /\* 3DMark06\.exe: 4200 frames/);
    assert.match(lines[2], /fmsiscan\.exe \(worker\): frames not measured/);
    const none = describeProcesses([{ image: 'a.exe', frames: 0, worker: false, chosen: false }]);
    assert.match(none[0], /facade/);
    assert.deepEqual(describeProcesses(undefined), ['processes: not measured']);
});

test('the processes line says which graphics each process opened, and a failed look', ()=>{
    const lines = describeProcesses([
        { image: 'fmsiscan.exe', frames: 0, worker: true, chosen: false, created: [] },
        { image: 'Vantage.exe', frames: 0, worker: true, chosen: true,
            created: ['Direct3D 10'] }]);
    assert.match(lines[2], /Vantage\.exe \(worker\): 0 frames, graphics Direct3D 10/);
    assert.doesNotMatch(lines[1], /graphics/);
    assert.match(describeProcesses(undefined, 'the link is closed')[0],
        /failed: the link is closed/);
});

test('describeBuffers: the sum, then the buffers by owner and site, counted, largest first', ()=>{
    assert.deepEqual(describeBuffers(null), []);
    assert.deepEqual(describeBuffers({ status: 'off',
        metrics: { reason: 'off: the watchBuffers option' } }),
    ['buffers: off (off: the watchBuffers option)']);
    assert.deepEqual(describeBuffers({ status: 'ready', metrics: { bytes: 3 * 1048576,
        unnamedBytes: 1048576, platform: [{ realm: 'thread of process 1', made: 40,
            bytes: 8 * 1048576, held: 1048576, peak: 3 * 1048576 }], listed: [
            { realm: 'thread of process 1', layer: 'cpu', purpose: 'guest memory', kind: 'guest',
                bytes: 2 * 1048576, shared: true, named: true },
            { realm: 'graphics worker', layer: 'graphics', purpose: 'unnamed', kind: null,
                bytes: 1048576, shared: false, named: false, site: 'make (x.js:1:2)' },
        ] } }), [
        'buffers listed: 2, 3.0 MiB, unnamed 1.0 MiB',
        '  the platform made thread of process 1 40, 8.0 MiB in all; the most not collected at'
            + ' once 3.0 MiB, now 1.0 MiB',
        '       2.0 MiB      1 x  thread of process 1  cpu: guest memory [guest] shared',
        '       1.0 MiB      1 x  graphics worker  graphics: unnamed  at make (x.js:1:2)',
    ]);
    const small = { realm: 'graphics worker', layer: 'graphics', purpose: 'unnamed', kind: null,
        bytes: 65536, shared: false, named: false, site: 'copy (y.js:3:4)' };
    assert.deepEqual(describeBuffers({ status: 'ready', metrics: { bytes: 3 * 65536,
        unnamedBytes: 3 * 65536, listed: [small, small, small] } }), [
        'buffers listed: 3, 0.2 MiB, unnamed 0.2 MiB',
        '       0.2 MiB      3 x  graphics worker  graphics: unnamed  at copy (y.js:3:4)',
    ]);
});

test('link calls count promises separately on each side and require a frame denominator', ()=>{
    const result = { presents: 4, layers: [{ name: 'page-link', metrics: { calls: 5 } }],
        graphics: { linkToWorker: { calls: 5, promiseCalls: 0 } },
        executors: { remotes: [{ index: 2, said: { calls: 9, promiseCalls: 2 },
            spent: { waits: { calls: 23, promiseCalls: 9 } } }] } };
    const lines = describeLinks(result);
    assert.match(lines[0], /5 value calls, not measured with promises, not measured per/);
    assert.match(lines[1], /0 with promises, 0.00 per/);
    assert.match(lines[2], /to executor 2: 9 value calls, 2 with promises, 0.50 per/);
    assert.match(lines[3], /from executor 2: 23 value calls, 9 with promises, 2.25 per/);
    assert.deepEqual(describeLinks({ executors: { remotes: [{ index: 1, spent: null,
        answer: 'not answered yet: asked 900 ms ago, a slice out on it' }] } }),
    ['from executor 1: not answered yet: asked 900 ms ago, a slice out on it']);
    assert.ok(describeLinks({ ...result, presents: 0 }).every(s=>s.includes('not measured per')));
    assert.deepEqual(describeLinks({}), ['link calls: not measured']);
});

test('frame lines separate the current runs from backing over time', ()=>{
    const runs = { mapped: 3, away: 1, runs: 2, deltas: 2, largest: [{ delta: 65536, frames: 2 }],
        kinds: { own: [2, 1], lent: [1, 1], null: [4, 2] } };
    const line = describeFrames(runs, { mapped: 6, zeroFaults: 2, filled: 3, pagesIn: 4, lent: 1,
        realFaults: 8, later: 9, touched: 10, cancelled: 1, waitTimedOut: 0, restoreFailed: 0,
        fillFailed: 2, cameStraightBack: 30, cameBackMost: 20,
        fallbackPages: 7, alternatePages: 5, pages: { spaces: 2 },
        callers: { heap: [3, 2] } });
    assert.match(line, /3 mapped .*2 runs .*2 at 0x10000/);
    assert.match(line, /own 2\/1, lent 1\/1, null 4\/2/);
    assert.match(line, /map 4, ZERO 2, fill 3, disk 4, lend 1/);
    assert.match(line, /alternate 5, single takes 7, spaces 2/);
    assert.match(line, /faults: real 8, later 9, brought back 15, timed out 0, failed 2/);
    assert.match(line, /failed 2; straight back 30, 20 in a second at the most;/);
    assert.ok(line.includes('host map/unmap by caller: heap 3/2'));
    assert.match(describeFrames(runs), /backing not measured/);
    assert.match(line, /^frames: none has a home, code reads the frame table; 3 mapped/);
    assert.match(describeFrames({ ...runs, home: 2 }), /^frames: at home 50.0 % of 4; 3 mapped/);
    assert.match(describeFrames({ ...runs, home: 0 }), /^frames: at home 0.0 % of 4;/);
});

test('the line of a flat process\'s run says why it was left and how its frames lay then', ()=>{
    const runHomes = { strays: 3, kept: 0, pieces: 0, largest: [], homeWaits: 5,
        homeWaitUs: 7300, homeWaitMostUs: 2100, wentHome: 40 };
    assert.equal(describeRun({ runHomes, runLeft: null }), 'its run kept; now 3 frames off'
        + ' homes of their own, 0 of them for what others have there; 40 gone home before;'
        + ' homes waited for 5 times, 7.3 ms in all, 2.1 at most');
    const line = describeRun({ runHomes, runLeft: { ...runHomes, strays: 328, kept: 167,
        pieces: 2, largest: [{ frame: 0x40, length: 118 }, { frame: 1, length: 49 }],
        why: 'so', after: 12 } });
    assert.match(line, /^its run left after 12 instructions: so \(then 328 frames off/);
    assert.match(line, /167 of them .* in 2 pieces: 118 at 0x400000, 49 at 0x10000;/);
    assert.match(line, /; now 3 frames off/);
});

test('the bodies of the cache on a program\'s homes are named, with what keeps each there', ()=>{
    assert.equal(describeOnHomes(undefined), 'cache on the program\'s homes: not measured');
    assert.equal(describeOnHomes({ onHomes: [] }), 'cache on the program\'s homes: nothing');
    assert.equal(describeOnHomes({ onHomes: [
        { name: 'texels/2/s7', at: 0x372c0000, length: 704 * 1024, by: 'held', readers: 0 },
        { name: 'blocks/9', at: 0x100000, length: 65536, by: 'read', readers: 2 }] }),
    'cache on the program\'s homes: texels/2/s7 704 KB at 0x372c0000 held,'
        + ' blocks/9 64 KB at 0x100000 read by 2');
});

test('the line of a program\'s homes says whose pages lie in them', ()=>{
    const line = (/** @type {any} */ away, frameRuns = { mapped: 5557, home: 5305 })=>
        describeAway([{ name: 'cpu', metrics: { frames: { away }, cork: { frameRuns } } }]);
    const none = { frames: 0, cache: 0, placed: 0, taken: 0, free: 0, names: {} };
    assert.equal(line({ frames: 3, cache: 0, placed: 246, taken: 1, free: 2,
        names: { emit: 21, tables: 224, '': 1 } }), 'homes: 252 frames away, theirs held by'
        + ' tables 224, emit 21, frames 3, placed with no name 1, taken 1; 2 free;'
        + ' 0 past the last home');
    assert.equal(line(none, { mapped: 5557, home: 4854 }),
        'homes: 0 frames away; 703 past the last home');
    assert.equal(line(none, /** @type {any} */ (null)),
        'homes: 0 frames away; those past the last home not measured');
    assert.equal(line(null), 'homes: the process has none');
    assert.equal(line(undefined), 'homes: not measured');
    assert.equal(describeAway(undefined), 'homes: not measured');
});

test('the line of what relinks took says how much of it was not entered lately', ()=>{
    assert.equal(describeRelinkTook({ relinkTook: { modules: 146, regions: 4232,
        bytes: 73 << 20, idleRegions: 2100, idleModules: 40, idleBytes: 11 << 20 } }),
    'the relinks took 4232 regions of 146 modules, 73.0 MiB; not entered lately: 2100 regions,'
        + ' and all of 40 modules, 11.0 MiB');
    assert.match(describeRelinkTook({}), /not measured$/);
});

test('the line of a relink says what was held at once and what kept the old', ()=>{
    assert.equal(describeRelinkWave({ relinkWave: { from: 20 << 20, most: 37 << 20,
        after: 21 << 20, regions: 4789, modules: 150, mixed: 120 } }),
    'the relink that held the most: 20.0 MiB as it began, 37.0 at the most, 21.0 after;'
        + ' 4789 regions of 150 modules, 120 of them with hot and cold both');
    assert.equal(describeRelinkWave({ relinkWave: null }),
        'the relink that held the most: none was made');
    assert.match(describeRelinkWave({}), /not measured$/);
});

test('the relinked functions line says whence each came, and the batch rooms line where batches'
    + ' were made', ()=>{
    assert.equal(describeRelinked({}), 'relinked functions: not measured');
    const waits = { chunks: 3, away: 4, notBack: 2, ms: 310.4, longestMs: 250.2 };
    assert.equal(describeRelinked({ relinkHow: { 'emitted: no record': 2, taken: 5 },
        relinkWaits: waits }), 'relinked functions: 7: taken 5, emitted: no record 2; held for'
        + ' records on the disk 3 chunks, 310 ms, longest 250 ms; 4 records not there, 2 not'
        + ' waited for');
    assert.match(describeRelinked({ relinkHow: {}, relinkWaits: waits }),
        /^relinked functions: 0; held/);
    assert.equal(describeBatchRooms({}), 'batch rooms: not measured');
    assert.equal(describeBatchRooms({ batchRooms: { batches: 5, none: 1, ranges: 9,
        bytes: 3 << 20, ownBytes: 1 << 19, takeMs: 1.25, longestMs: 0.5 } }),
    'batch rooms: 5 batches lent, 1 of'
        + ' them nothing; 9 ranges, 3.0 MiB; 0.5 MiB in arrays of their own; takes 1.3 ms, longest'
        + ' 0.50 ms');
});

test('the share line is of what its own executor retired, no share of more than there was', ()=>{
    assert.equal(describeShare({ translatedShare: 0.934, retired: 934, allRetired: 1000 }),
        'share 93.4% (retired 934)');
    assert.equal(describeShare({ translatedShare: 0, retired: 0, allRetired: 1000 }),
        'share 0.0% (retired 0)');
    assert.equal(describeShare({ translatedShare: 113.392, retired: 486e9, allRetired: 4286e6 }),
        'share not measured (retired 486000000000 of 4286000000)');
    assert.equal(describeShare({ translatedShare: 0, retired: 0, allRetired: 0 }),
        'share not measured (retired 0 of 0)');
    assert.equal(describeShare({}), 'share not measured (retired 0 of not measured)');
    assert.equal(describeShare({ translatedShare: 0.9, retired: 900, allRetired: 1000,
        interpreted: 100, instructionsRead: 20 }),
    'share 90.0% (retired 900), interpreted 100, read anew 20 (20.0%)');
    assert.equal(describeShare({ translatedShare: 0.9, retired: 900, allRetired: 1000,
        interpreted: 100, instructionsRead: 20, lentRecords: { lent: 2, back: 1, refused: 0 } }),
    'share 90.0% (retired 900), interpreted 100, read anew 20 (20.0%), room for more records lent'
        + ' 2 times, back 1');
});

test('what two executors hold alike is told by module and by region', ()=>{
    const MB = 1048576;
    /** @typedef {[string, number][]} Named */
    const first = { heldDigests: /** @type {{ modules: Named, regions: Named }} */ ({ modules: [['a', 4 * MB], ['b', 2 * MB], ['', MB], ['', MB]],
        regions: [['1/x/8', 3 * MB], ['2/x/8', 2 * MB], ['3/x/8', 2 * MB]] }) };
    const second = { heldDigests: /** @type {{ modules: Named, regions: Named }} */ ({ modules: [['b', 2 * MB], ['c', 3 * MB], ['', MB]],
        regions: [['1/x/8', 2 * MB], ['2/y/8', MB], ['3/x/8', 3 * MB]] }) };
    assert.equal(describeHeldTwice([first, second]), 'held alike by 2 executors: the same bytes'
        + ' 1 modules again, 2.0 MB of 14.0; the same regions, whatever module they lie in:'
        + ' 2 regions again, 4.0 MB of 13.0');
    assert.match(describeHeldTwice([first]), /not measured/);
    assert.match(describeHeldTwice([first, {}]), /not measured/);
});

test('what a run went on making is a line a minute, and what each reason met more than once', ()=>{
    assert.deepEqual(describeMade({ minutes: { 0: { new: { regions: 3, guest: 2048, stored: 1 },
        relinked: { regions: 2, guest: 0, stored: 0 } }, 4: { calls: { regions: 1, guest: 1024,
        stored: 0 } } }, often: [['401000', { new: 1, calls: 5 }],
        ['402000', { calls: 2 }]],
    wasm: { made: 3 << 20, dead: 2 << 20, minutes: { 0: { made: 3 << 20, dead: 2 << 20 } },
        deaths: { written: { regions: 1, bytes: 0, never: 0, neverBytes: 0, alongBytes: 0,
            againBytes: 0 },
        moved: { regions: 4, bytes: 2 << 20, never: 1, neverBytes: 1 << 20,
            alongBytes: 1 << 19, againBytes: 1 << 20 } } },
    modules: { made: 5, gone: 3, minutes: { 0: { made: 5, gone: 3 } }, why: { moved: { modules: 2,
        bytes: 1 << 20, regions: 5, single: 1, mixed: 1, seconds: 9 }, written: { modules: 1,
        bytes: 0, regions: 1, single: 1, mixed: 0, seconds: 2 } } } }),
    ['minute 0: new 3 (2 KB of code), 1 of them stored; relinked 2',
        'minute 4: calls 1 (1 KB of code)', 'often at 401000: calls x5, new x1',
        'often at 402000: calls x2',
        'wasm made 3.0 MiB, of it alive 1.0: 3.00 made to one alive',
        'wasm of minute 0: made 3.0 MiB, dead 2.0',
        'died, moved: 4 regions, 2.0 MiB; never entered 1, 1.0 MiB; not asked for 0.5; moved '
            + 'before 1.0',
        'died, written: 1 regions, 0.0 MiB; never entered 0, 0.0 MiB; not asked for 0.0; moved '
            + 'before 0.0',
        'modules made 5, gone 3, held 2', 'modules of minute 0: made 5, gone 3',
        'gone, its last region moved: 2 modules, 1.0 MiB, 2.5 regions each, 1 of one region, '
            + '1 for several reasons, here 4.5 s',
        'gone, its last region written: 1 modules, 0.0 MiB, 1.0 regions each, 1 of one region, '
            + '0 for several reasons, here 2.0 s']);
});

test('the held regions are told by why they were made, those never entered first', ()=>{
    assert.deepEqual(describeCauses({ byCause: {
        'new, asked for': { regions: 9, bytes: 4 << 20, never: 1, neverBytes: 1 << 19 },
        'new, taken along': { regions: 5, bytes: 3 << 20, never: 4, neverBytes: 2 << 20 } } }),
    ['new, taken along: 5 held, 3.0 MiB; never entered 4, 2.0 MiB',
        'new, asked for: 9 held, 4.0 MiB; never entered 1, 0.5 MiB']);
    assert.deepEqual(describeCauses({}), ['not measured']);
});

test('the regions brought back are told by how long they were gone', ()=>{
    assert.equal(describeReturns(undefined), 'not measured');
    const none = { regions: 0, afterSeconds: { 10: 0, 30: 0, more: 0 },
        byTime: { 1: 0, 2: 0, 3: 0, more: 0 },
        from: { instance: 0, module: 0, cut: 0, formed: 0 } };
    assert.equal(describeReturns(none), '0');
    assert.equal(describeReturns({ regions: 7, afterSeconds: { 10: 1, 30: 4, more: 2 },
        byTime: { 1: 5, 2: 2, 3: 0, more: 0 },
        from: { instance: 1, module: 0, cut: 4, formed: 2 } }),
    '7 regions (gone up to 10 s 1, up to 30 s 4,'
        + ' longer 2; for the first time 5, the second 2, the third 0, later 0; cut out of'
        + ' their stored module 4, in it whole 0, in an instance still here 1, formed again 2)');
});

test('the module lives line says what is alive past what is held, and an engine that cannot', ()=>{
    assert.equal(describeModuleLives({ heldModules: 16, moduleLives: { instances: 47,
        instancesCollected: 25, compiled: 40, compiledCollected: 20 } }),
    'module lives: instances 47 made, 25 collected, 22 alive, 6 past the 16 held;'
        + ' compiled 40 made, 20 alive; held by kind: not measured');
    assert.ok(describeModuleLives({ heldModules: 10, moduleLives: { instances: 10,
        instancesCollected: 0, compiled: 10, compiledCollected: 0 }, heldKinds: {
        batch: { modules: 4, regions: 5 }, relinked: { modules: 5, regions: 35 },
        adopted: { modules: 1, regions: 16 } } })
        .endsWith('held by kind: batch 4 (5 regions), relinked 5 (35 regions), adopted 1'
            + ' (16 regions)'));
    assert.equal(describeModuleLives({ moduleLives: 'not measured: no FinalizationRegistry' }),
        'module lives: not measured: no FinalizationRegistry');
    assert.equal(describeModuleLives({}), 'module lives: not measured');
    assert.equal(describeModuleFlow({ moduleFlow: [{ fromMs: 0, made: 3, madeBytes: 3 << 20,
        functions: 9, gone: 0, goneBytes: 0, held: 3, heldBytes: 3 << 20 }, { fromMs: 30_000,
        made: 1, madeBytes: 1 << 19, functions: 1, gone: 2, goneBytes: 2 << 20, held: 2,
        heldBytes: 3 << 19 }] }), 'modules by the half minute, MB (how many): 0 s made 3.0 (3), let'
        + ' go 0.0 (0), held 3.0 (3); 30 s made 0.5 (1), let go 2.0 (2), held 1.5 (2)');
    assert.equal(describeModuleFlow({}), 'modules by the half minute: not measured');
    assert.equal(describeCodeRoom({ codeRoom: { room: 72 * 2 ** 20, used: 54 * 2 ** 20, wanted: 4,
        heldBack: 9 }, moduleLives: { bytes: 60 * 2 ** 20, compiled: 700 }, heldBytes: 2 ** 20,
    regionsGone: { moved: 2, cold: 30 } }), 'room for code: the run has 54.0 MB of machine'
        + ' code by what its wasm is reckoned to make, of 72.0 MB,'
        + ' so a start is to be 4 times as hot, for which 9 wait;'
        + ' this executor made 60.0 MB in 700 modules and holds 1.0 MB; its regions left:'
        + ' cold 30, moved 2');
    assert.equal(describeCodeRoom({}), 'room for code: not measured');
    assert.equal(describeRounds({ turnsInWasm: 20, rounds: { slices: 5, whole: 3, begun: 1,
        calls: 9,
        stretches: 11, host: 2, asked: { 'x87 top': 1, budget: 4 } } }),
    'rounds of 5 slices, 3 of them whole in wasm, 1 begun by the host: in wasm 20'
        + ' regions and 11 stretches interpreted, by 9 calls; the host\'s 2; asked for: budget 4,'
        + ' x87 top 1');
    assert.equal(describeRounds({}), 'rounds of the slices: not measured');
    assert.deepEqual(describeRegionPace({ regionPace: { slices: 3, instructions: 4e6, ms: 8,
        lost: 0, regions: [
            { entry: 0x401000, instructions: 1e6, ms: 5, nsAnInstruction: 5, madeMs: 31_000 },
            { entry: 0x402000, instructions: 3e6, ms: 3, nsAnInstruction: 1, madeMs: null }] } }),
    ['regions by their pace: 3 slices that crossed into nothing, 4 M instructions, 2.00 ns each',
        '  0x00401000 25.0 % 5.00 ns (2.5 of the mean), module made at 31 s',
        '  0x00402000 75.0 % 1.00 ns (0.5 of the mean), module made at no time told: let go']);
    assert.match(describeRegionPace({})[0], /not measured/);
});

test('a mode of SSE the program asked for and did not get is told, and so is none', ()=>{
    assert.equal(describeX87({}), 'x87 precision: not measured');
    assert.equal(describeX87({ sliceEnds: { flat: 0, table: 0 }, x87Ends: {} }),
        'x87 precision: not measured');
    assert.match(describeX87({ sliceEnds: { flat: 150, table: 50 }, x87Ends: { floats: 90,
        single: 10, wide: 20, tested: 2 } }),
    /of 200 slices .* 50% did in code at single \(5% .* 10% at double .* 1% where/);
    assert.equal(describeTinyFloats({}), 'FTZ and DAZ: not measured');
    assert.match(describeTinyFloats({ tinyFloats: { executor: 0, slices: 0, modes: '', at: 0 } }),
        /not asked for/);
    assert.match(describeTinyFloats({ tinyFloats: { executor: 1, slices: 3, modes: 'FTZ and DAZ',
        at: 0x401000 } }), /FTZ and DAZ asked for and not done, 3 slices of executor 1 .* 0x401000/);
});

test('the store modules line says what the run keeps and what relinks replaced, or why none', ()=>{
    assert.equal(describeStoreModules({ held: 12, bytes: 3 * MIB, hits: 4, added: 30,
        dropped: 18, retired: 18 }), 'store modules: 12 held (3.0 MiB), 30 added, 4 sent again,'
        + ' 18 let go, of them 18 retired after replacement or eviction');
    assert.equal(describeStoreModules('not measured: none kept'), 'store modules: not measured:'
        + ' none kept');
    assert.equal(describeStoreModules(undefined), 'store modules: not measured');
});

test('write watches take every range, including high addresses and hex lengths', ()=>{
    assert.deepEqual(parseWriteWatches(['--watch-writes', '0xc20f84:12', '--log', 'log.txt',
        '--watch-writes', '4294967297:0x10']), [
        { address: 0xc20f84, length: 12 }, { address: 4294967297, length: 16 },
    ]);
    assert.deepEqual(parseWriteWatches([]), []);
    for (const bad of ['', ':7', '1:', '-1:1', '3:0', '2:1.2', '1:2:3', '9007199254740992:1'])
    {
        assert.throws(()=>parseWriteWatches(['--watch-writes', bad]), /--watch-writes/);
    }
    assert.throws(()=>parseWriteWatches(['--watch-writes']), /--watch-writes/);
});

test('the write report distinguishes no answer, no writes, and omitted middle writes', ()=>{
    assert.deepEqual(describeWriteWatch(undefined), ['write watch: not measured']);
    const range = { address: 0x100000001, length: 2, count: 0, first: [], last: [] };
    const header = 'write watch 0x100000001:2';
    assert.deepEqual(describeWriteWatch({ ranges: [range] }), [header + ' - 0 writes']);
    const guest = { sequence: 5, writer: 'translated', eip: 0x140000010, executor: 1,
        thread: 0x72000, address: 0x100000000, length: 4, before: '0000', after: 'abcd' };
    const host = { ...guest, sequence: 8, executor: 0, writer: 'host', path: 'ReadFile',
        thread: null, eip: null, before: null, after: '0000' };
    const lines = describeWriteWatch({ ranges: [{ ...range, count: 3,
        first: [guest], last: [host] }] });
    assert.deepEqual(lines, [header + ' - 3 writes',
        '  #5 translated eip 0x140000010 executor 1 teb 0x72000 store 0x100000000:4 0000 -> abcd',
        '  1 write omitted',
        '  #8 host ReadFile executor 0 teb unset store 0x100000000:4 not measured -> 0000']);
    assert.deepEqual(describeWriteWatch({ ranges: [{ ...range, count: 1,
        first: [guest], last: [guest] }] }), [header + ' - 1 write', lines[1]]);
});

test('a timeout uses the last frame report and says when it could not read one', ()=>{
    const watch = { ranges: [{ address: 0x9000, length: 1, count: 0, first: [], last: [] }] };
    assert.deepEqual(liveWriteWatch(JSON.stringify({ cork: { writeWatch: watch } })),
        ['write watch 0x9000:1 - 0 writes']);
    for (const live of [undefined, '{', '{"ready":false}', '{"cork":null}'])
    {
        assert.deepEqual(liveWriteWatch(live), ['write watch: not measured']);
    }
});

test('the marks of code are one line, and not measured where a process has one executor', ()=>{
    assert.equal(describeNoTranslator({}), 'waits for a translator: not measured');
    assert.equal(describeNoTranslator({ noTranslator: { ms: 1200.4, longestMs: 900, times: 2 } }),
        'waits for a translator, none there: 2, 1200 ms in all, the longest 900 ms');
    assert.equal(describeCodeMarks({}), 'code marks: not measured');
    assert.equal(describeCodeMarks({ codeMarks: { stores: 900, marked: 31, looks: 8, pages: 40 } }),
        'code marks: 900 stores told the other executors, 31 new to one; 8 looks found 40 pages');
});

test('where the stores into code fell is one line over the executors, and says when one did not'
    + ' answer', ()=>{
    const marks = (/** @type {any} */ granules)=>({ codeMarks: { granules } });
    const writer = marks({ stores: [[0x401, [[3, 60], [9, 30]]], [0x500, [[0, 5]]]], code: [],
        unplaced: 5, long: 2 });
    const reader = marks({ stores: [], code: [[0x401, [3, 4]]], unplaced: 0, long: 0 });
    const gone = 'closed, no thread on it any more; never answered a report';
    assert.equal(describeStoresOnCode(writer, [{ index: 1, cork: reader },
        { index: 2, cork: null, answer: gone }]),
    `stores on code: not measured; executor 2: ${gone}`);
    assert.equal(describeStoresOnCode(writer, []), 'stores on code: not measured');
    assert.equal(describeStoresOnCode(writer, [{ index: 1, cork: reader }]),
        'stores on code: in 32 bytes with code 60'
        + ' (60.0 %), beside the page\'s code 30 (30.0 %), on a page nobody dropped code of 5'
        + ' (5.0 %), not followed 5 (5.0 %); 2 longer than 32 bytes; 2 pages, the busiest 0x401:'
        + ' 90, 30 beside, code in 2 of 128; 0x500: 5, 0 beside, code in 0 of 128');
});

test('the drops of code pages are one line, by who dropped them', ()=>{
    assert.equal(describeCodeDrops({ codeMarks: {} }), 'code drops: not measured');
    const by = (/** @type {number[]} */ ...[pages, unchanged, regions, same])=>
        ({ pages, unchanged, regions, same });
    assert.equal(describeCodeDrops({ codeMarks: { drops: { found: by(1, 0, 2, 1),
        looked: by(9, 8, 40, 38), ms: 3.4 } } }), 'code drops: at its own stores 1 pages, 0 with no'
        + ' byte of a region changed; 2 regions, 1 unchanged; at a look 9 pages, 8 with no byte of'
        + ' a region changed; 40 regions, 38 unchanged; counted in 3 ms');
});

test('what each emitter took is three lines, and none where no worker was asked', ()=>{
    assert.deepEqual(describeEmitters({}), []);
    assert.deepEqual(describeEmitters({ emitters: { taken: { regions: 1, bytes: 30, ms: 0.5 },
        left: { regions: 3, bytes: 70, ms: 4 }, why: { 'exit: trap': 1, 'operation: fld': 2 },
        layers: { x87: 3 } } }),
    ['emitted by the Rust: 1 of 4 regions (25.0 %), 30 of 100 bytes (30.0 %) in 0.5 ms; by the'
        + ' JavaScript in 4.0 ms', 'left, by the layers a region needs: x87 3',
    'left, by the first refusal: operation: fld 2, exit: trap 1']);
});

test('what an executor took of the stored translations is one line', ()=>{
    assert.equal(describeStart({}), 'stored translations: not measured');
    assert.equal(describeStart({ cacheHits: 90, cacheMisses: 10, cutBatches: { batches: 2,
        bytes: 3 << 20, cuts: 5, regions: 8, spent: 1 << 19, whole: 1 }, heldModules: 7,
    heldBytes: 4 << 20 }), 'stored translations: 90 of 100 regions taken; 8 cut out of 2 batches'
        + ' (3.0 MiB) in 5 cuts (0.5 MiB), 1 of those batches taken whole since; holds 7 modules,'
        + ' 4.0 MiB');
});

test('a full disk is answered with the option that gives room, by its code alone', ()=>{
    const full = { code: 'DISK_FULL', detail: 'whatever it says' };
    for (const [memory, machine, option] of /** @type {const} */ ([[0, 96, '--machine 96'],
        [0, 0, '--memory 1024'], [200, 0, '--memory 200'], [200, 288, '--memory 200'],
        [1500, 96, '--machine 96']]))
    {
        const [, name, now] = /(--\w+) MB, .* \(now (\d+)\)$/.exec(
            String(describeNoRoom(full, { memory, machine }))) ?? [];
        assert.equal(`${name} ${now}`, option, 'the smaller of the two');
    }
    assert.equal(describeNoRoom({ code: 'NOT_FOUND' }, { memory: 0, machine: 0 }), null);
    assert.equal(describeNoRoom(/** @type {any} */ ({ detail: 'no room to hold 1 bytes' }),
        { memory: 0, machine: 0 }), null);
    assert.equal(describeNoRoom(undefined, { memory: 0, machine: 0 }), null);
});

test('the page file is said with its holds, their peak and its refusals, or as not measured', ()=>{
    const pageFile = { workingBytes: 2 ** 20, workingPieces: 1, workingPeak: 8 * 2 ** 20,
        workingLimit: 8 * 2 ** 20, holds: 40, keptBytes: 39 * 2 ** 20, keptPieces: 39, put: 41,
        putBytes: 41 * 2 ** 20, loaded: 2, copied: 1, diskFull: 0, outstanding: 0 };
    const said = (/** @type {any} */ metrics)=>describePageFile([{ name: 'filesystem', metrics }]);
    assert.equal(said({ pageFile }), 'page file: 1.0 MiB held for 1 pieces being written (at most'
        + ' 8.0 MiB, put past 8.0 MiB), 40 holds taken; 39.0 MiB in 39 pieces in the cache, 41 put'
        + ' (41.0 MiB), 2 brought into memory to be written, 1 copied as another held them;'
        + ' 0 writes refused, 0 contents handed out');
    assert.match(said({ pageFile: { ...pageFile, full: 'no room', diskFull: 3 } }),
        /3 writes refused, 0 contents handed out; full: no room$/);
    assert.match(said({ pageFile: { ...pageFile, workingPeak: undefined } }),
        /at most not measured/);
    assert.match(said({}), /none/);
    assert.equal(describePageFile(undefined), 'page file: not measured');
});

test('the mappings line says what mapping files held the thread for, and its waits for pages', ()=>{
    const mappings = { count: 4, ms: 63.3, most: 40.6, missed: 3, left: 1 };
    const roomWaits = { count: 2, ms: 1100, most: 1000.4, refused: 0 };
    assert.equal(describeMappings({ mappings, roomWaits }),
        'files mapped: 4, 63 ms in all, the longest 41 ms; 3 met bytes not here yet, 1 of them left'
        + ' to their first access; the thread waited for pages 2 times, 1100 ms in all, the'
        + ' longest 1000 ms, 0 refused');
    assert.equal(describeMappings(null), 'files mapped: not measured');
});

test('what the run\'s memory holds beside the cache, in how many places, the longest first', ()=>{
    assert.equal(describeRunPlaces(null), 'placed in the run\'s memory: not measured');
    assert.equal(describeRunPlaces({ placed: 30 * MIB, touched: 5 * MIB, runs: 2666, byName: {
        lent: { bytes: MIB, touched: 0, ranges: 9 },
        tables: { bytes: 20 * MIB, touched: 4 * MIB, ranges: 2 } }, ranges: [
        { bytes: 20 * MIB, touched: 4 * MIB, name: 'tables' }, { bytes: 65536, touched: 65536 }] }),
    'placed in the run\'s memory: 30.0 MB, 5.0 MB of it touched, in 2666 places of whole pages;'
        + ' by name tables 20.0 MB in 2 (4.0 MB), lent 1.0 MB in 9 (0.0 MB); the longest tables'
        + ' 20.0 MB (4.0 MB), 0.1 MB (0.1 MB)');
});

test('a watch of memory given back says what it looked at, and that it did not', ()=>{
    assert.equal(describeWatchedLeft({ rooms: { given: 9, looked: 40, found: 0 }, pages: null }),
        'memory given back: 9 rooms of the cache given back, 40 looks, 0 written after;'
            + ' pages NOT WATCHED');
});

test('a run on the slow road to its memory is said loudly, and one that does not say so too', ()=>{
    assert.equal(describeMemoryRoad({ oneRun: true }, flatBytesOf),
        'memory: oneRun true, read at a constant');
    // What the stand's System Shock had, 3.9 frames a second for 6.1, and no line said it.
    assert.match(describeMemoryRoad({ oneRun: true, framesMapped: true, framesMappedAt:
        { frame: 4485, retired: 0 }, runLeft: { why: 'its memory lies where it does not look' } },
    flatBytesOf), /^!!! THE RUN WAS LEFT.*does not look, first at 0x11850000, after 0 inst/);
    const slow = describeMemoryRoad({ oneRun: false,
        noRunFor: 'the bottle has too few places' }, mb=>(mb >= 384 * MIB ? 1 : 0));
    assert.match(slow, /^!!! oneRun: false, THE SLOW ROAD: .*the bottle has too few places/);
    assert.match(slow, /from 384 MB up/, 'the size the rule it is given has');
    assert.match(describeMemoryRoad({ oneRun: false }, flatBytesOf), /from \d+ MB up/);
    assert.equal(describeMemoryRoad({}, flatBytesOf), 'memory: oneRun not measured');
    assert.equal(describeMemoryRoad(null, flatBytesOf), 'memory: oneRun not measured');
});

test('a program that plays to a device that takes nothing is said loudly', ()=>{
    const audio = { pumps: 90, idlePumps: 10, deviceBlocks: 700, starvedBlocks: 3 };
    assert.equal(describeSoundTaken(audio),
        'sound: the device took 700 blocks, 3 of them with too little there');
    assert.match(describeSoundTaken({ ...audio, deviceBlocks: 0 }), /^!!! NO SOUND: /);
    assert.equal(describeSoundTaken({ ...audio, idlePumps: 90, deviceBlocks: 0 }),
        'sound: the program opened none');
    assert.equal(describeSoundTaken({}), 'sound: what the device took is not measured');
    assert.equal(describeSoundTaken(null), 'sound: what the device took is not measured');
});

test('who holds the bottle, by kind, the most first', ()=>{
    assert.equal(describeBottle(null, {}), 'the bottle\'s pages: not measured');
    assert.equal(describeBottle({ frames: 167 * MIB, cache: 40 * MIB, taken: 0, placed: 30 * MIB,
        free: 1 * MIB, length: 256 * MIB, above: 9 * MIB }, { segmentBytes: 15 * MIB }),
    'the bottle\'s pages: the programs\' frames 167.0 MB, placed by the engine 30.0 MB, the'
        + ' processes\' tables and the cache\'s own words 25.0 MB, the cache\'s bodies 15.0 MB,'
        + ' free 1.0 MB; the memory is 256.0 MB long, 9.0 MB of what is no program\'s past its low'
        + ' part');
});

test('what a program has past its RAM is said with how fast it comes back from the disk', ()=>{
    const guestMemory = { given: 333 * MIB, limit: 768 * MIB, ceiling: 256 * MIB, refused: 0,
        roomsRefused: 1 };
    const frames = { onDisk: 1478, pagesOut: 17326, pagesIn: 15848 };
    const cpu = (/** @type {any} */ metrics)=>[{ name: 'log', metrics: {} },
        { name: 'cpu', metrics }];
    assert.equal(describePaging(cpu({ guestMemory, frames, machineMemory: { refused: 2 } }), 10),
        'given 333 MB of a limit of 768 MB: 77 MB past the RAM of 256 MB; 92 MB on the disk now,'
        + ' 17326 pages of 64 KB put out and 15848 brought back (1585 a second), 3 gifts refused');
    const roomy = { ...guestMemory, given: 90 * MIB };
    assert.match(describePaging(cpu({ guestMemory: roomy, frames }), 0),
        /: 0 MB past the RAM .*\(not timed\)/);
    for (const none of [null, [], cpu({}), cpu({ guestMemory }), cpu({ frames })])
    {
        assert.equal(describePaging(none, 10), 'given past the RAM: not measured');
    }
});

test('the entry hash is said full, aloud, once entries are left to the host', ()=>{
    assert.equal(describeEntryHash(null), 'entry hash: not measured');
    assert.equal(describeEntryHash({ entries: 65536, entriesAll: 65540, hashSlots: 1 << 18 }),
        'entry hash: 65536 of 262144 slots live (25 %)');
    assert.match(describeEntryHash({ entries: 196608, entriesAll: 200000, hashSlots: 1 << 18 }),
        /^!!! THE ENTRY HASH IS FULL: 196608 of 262144 .*3392 entries reached through the host/);
});

test('a stretch not translated is told with what came before it, and none is said so', ()=>{
    assert.deepEqual(describeStretches({ stretches: [{ at: 1000, ms: 300, interpreted: 9, eip: 0x40,
        events: ['-10 relink begins, 3 regions'] }] }), ['not translated for 300 ms at 1000: 9'
        + ' instructions, at 0x40; ms from its start: -10 relink begins, 3 regions']);
    assert.match(describeStretches({ stretches: [] })[0], /none of 100 ms/);
    assert.match(describeStretches({})[0], /not measured/);
});

test('the calls an executor waited for are told by name, and their absence by why', ()=>{
    const rows = [{ name: 'USER32.dll!PeekMessageA', count: 3, ms: 28, worstMs: 21.5, long: 2 },
        { name: '(a fault)', count: 1, ms: 0.04, worstMs: 0.04, long: 0 }];
    assert.deepEqual(describeAwaitedAnswers(rows), [
        'calls executors waited on: 4, 0.03 s waited, 2 for 5 ms or more (call, times, ms in all,'
            + ' the longest, of 5 ms or more):',
        '  USER32.dll!PeekMessageA 3 28.0 21.50 2', '  (a fault) 1 0.0 0.04 0']);
    assert.equal(describeAwaitedAnswers(rows, 1).at(-1), '  and 1 calls more');
    assert.deepEqual(describeAwaitedAnswers([]), ['calls executors waited on: none']);
    assert.match(describeAwaitedAnswers(null)[0], /not measured \(one executor, or/);
    assert.match(describeAwaitedAnswers(undefined)[0], /not measured \(the report has none\)/);
});

test('the calls handed to the host are told by what they were, and what is not measured is', ()=>{
    assert.deepEqual(describeHanded({ heapHanded: { alloc: 'over 1 MB 2 in 5 ms, 4.0 at most' },
        crtHanded: {}, fileRows: { given: 3, large: 1 } }), [
        'calls the guest handed to the host, by what:',
        '  heap:', '    alloc: over 1 MB 2 in 5 ms, 4.0 at most', '  C runtime: none',
        '  files read: not measured', '  file rows: given 3, large 1']);
    assert.equal(describeHanded(undefined).filter(line=>/not measured/.test(line)).length, 4);
});

test('the calls that held a frame are told from the level on, the longest first, by what', ()=>{
    const [READ, ALLOC, LOAD] = ['ReadFile', 'VirtualAlloc', 'LoadLibraryA'].map(name=>
        `KERNEL32.dll!${name}`);
    const calls = [{ name: READ, at: 900, ms: 300, engineMs: 0 },
        { name: ALLOC, at: 3000, ms: 18, engineMs: 18 },
        { name: LOAD, at: 2502, ms: 30, engineMs: 30 },
        { name: READ, at: 2533, ms: 10, engineMs: 10 }];
    const asked = [{ name: READ, at: 2500, ms: 45.25 }];
    assert.deepEqual(describeLongCalls({ count: 4, calls, asked }, 1000), [
        'calls of 8 ms or more once it played: 3, 0.09 s, 4 in the run (second, call, ms, by'
            + ' what):',
        '  1.5 KERNEL32.dll!ReadFile 45.3: the engine at work 10.0, the engine at something else'
            + ' 35.3 (KERNEL32.dll!LoadLibraryA)',
        '  1.5 KERNEL32.dll!LoadLibraryA 30.0: the engine at work 30.0',
        '  2.0 KERNEL32.dll!VirtualAlloc 18.0: the engine at work 18.0']);
    const whole = describeLongCalls({ count: 900, calls, asked }, null, 1);
    assert.match(whole[0], /^calls of 8 ms or more in the whole run, its load not told from its/);
    assert.match(whole[0], /900 in the run, the last 4 of 900 known/);
    assert.deepEqual(whole.slice(1), ['  0.9 KERNEL32.dll!ReadFile 300.0: an answer that came'
        + ' later 300.0', '  and 3 more, the longest 45.3']);
    assert.deepEqual(describeLongCalls({ count: 4, calls, asked }, 5000),
        ['calls of 8 ms or more once it played: none, 4 in the run']);
    assert.match(describeLongCalls(null)[0], /not measured \(a build without diagnostics/);
    assert.match(describeLongCalls(undefined)[0], /not measured \(the report has none/);
});

test('the switches of reads are told by reason with those that came back', ()=>{
    assert.equal(describeReadSwitches({ readSwitchesBy: { faulted: { switched: 1, returned: 0 },
        holed: { switched: 2, returned: 1 } } }),
    'reads gone over to tested: faulted 1, came back 0; holed 2, came back 1');
    assert.match(describeReadSwitches({}), /by reason not measured$/);
});

test('the long waits for pages and what one was last refused over are told, or unmeasured', ()=>{
    assert.equal(describePageWaits({ formChanges: 2, frameBacking: { pages: { floorStops: 5,
        longWaits: { times: 3, ms: 3025.4, longest: { ms: 1011, wanted: 2, thread: 2, heldBy: 0 } },
        refused: { times: 7, wanted: 4, by: 'pages', free: 4, frames: 90, cache: 10,
            taken: 196 } } } }),
    'waits for pages past a second: 3, 3025 ms in all, the longest 1011 ms for 2 by thread 2;'
        + ' pages kept for the cache\'s floor 5 times; refused 7 times, last 4 by pages: free 4,'
        + ' the frames\' 90, the cache\'s 10, of 200; code let go of as its way of reading changed:'
        + ' 2 regions');
    assert.match(describePageWaits({ formChanges: 0, frameBacking: { pages: { floorStops: 0,
        longWaits: { times: 0, ms: 0, longest: null }, refused: null } } }),
    /^waits for pages past a second: 0, 0 ms in all; .*; refused never; .*: 0 regions$/);
    assert.match(describePageWaits({}), /not measured; .*not measured$/);
});

test('each process of a run is told with its own counts, one that said nothing with why', ()=>{
    const sum = { retired: 900_000, regions: 3, modules: 2, refused: { 'f0 01': 4 } };
    const emitters = { taken: { regions: 8, bytes: 5, ms: 1 },
        left: { regions: 2, bytes: 5, ms: 1 }, why: { fpu: 2 }, layers: {} };
    const lines = describeAccounts({ earlier: 2, sum: { ...sum, instructions: 3_000_000 },
        processes: [{ id: 4, image: 'C:\\a.exe', state: 'standing', instructions: 1_000_000, sum,
            executors: [{ index: 1, why: 'not measured: not answered yet' }] },
        { id: 8, image: 'C:\\b.exe', state: 'ended', code: 7, instructions: 2_000_000,
            sum: { ...sum, answerWaitMs: 12, emitters }, executors: [] },
        { id: 12, image: 'C:\\c.exe', state: 'ended', code: -1, why: 'not measured: gone' }] });
    assert.equal(lines[0], 'processors by process: 5, in all 3.0 M instructions, 30.0 % translated,'
        + ' 3 regions in 2 modules, refused 4');
    assert.match(lines[1], /a\.exe \(4\) standing: 1\.0 M instructions, 90\.0 % translated/);
    assert.equal(lines[2], '    executor 1: not measured: not answered yet');
    assert.match(lines[3], /b\.exe \(8\) ended with 7: .*, 12 ms of waits$/);
    assert.match(lines[4], /emitted by the Rust: 8 of 10 regions/);
    assert.equal(lines[7], '  C:\\c.exe (12) ended with -1: not measured: gone');
    assert.match(lines[8], /and 2 that ended before these/);
    assert.match(describeAccounts(undefined)[0], /not measured \(the report has none\)/);
    assert.match(describeAccounts({ notAnswered: 'not answered: x' })[0], /\(not answered: x\)/);
});

test('what the program stood for pages is said by the half minute it did', ()=>{
    assert.equal(describeStanding([2, 7.4, 5, 0, 0, 0, 1, 3, 3, ...new Array(9).fill(0),
        0, 0, 0, 4, 2, 1.25, 0, 0, 0]), 'stood for pages: from 0 s: room 2 in 7 ms, the longest'
        + ' 5.0, written 1 in 3 ms, the longest 3.0; from 60 s: read back 4 in 2 ms, the longest'
        + ' 1.3');
    assert.equal(describeStanding([]), 'stood for pages: never');
    assert.match(describeStanding(null), /not measured/);
});

test('whose the program\'s pages are is said by kind and by its largest areas', ()=>{
    const MB = 2 ** 20;
    assert.equal(describeGuestHeld({ bytes: 9 * MB, slack: MB,
        kinds: { image: 3 * MB, heaps: 5 * MB },
        areas: [{ what: 'heaps', at: 0x400000, bytes: 6 * MB, held: 5 * MB }] }),
    'the program\'s memory by owner: 9.0 MB; heaps 5.0 MB, image 3.0 MB, held for no block'
        + ' 1.0 MB; the largest heaps at 0x400000 5.0 MB of 6.0 MB');
    assert.match(describeGuestHeld({ bytes: 9 * MB, slack: 3 * MB, reserve: 2 * MB, asked: 4 * MB,
        cells: { slabs: 64, bytes: MB, live: MB / 2, cached: MB / 8, free: MB / 4, sparse: 3 },
        kinds: { heaps: 5 * MB }, areas: [] }), new RegExp('heaps 5.0 MB, freed, kept for the next'
        + ' blocks 2.0 MB, held for no block 1.0 MB; the heaps\' blocks were asked for as 4.0 MB;'
        + ' the guest heap\'s 64 slabs: 0.5 MB live, 0.1 MB in its caches, 0.3 MB free, 0.1 MB no'
        + ' cell\'s, 3 slabs less than a quarter live; the largest'));
    assert.match(describeGuestHeld(null), /not measured/);
});

test('what was interpreted is told by why, and by where; nothing where it was not counted', ()=>{
    assert.deepEqual(describeMetCode({}), []);
    const said = describeMetCode({ metCode: { ran: 4_000_000, stretches: 9, leftOut: 0,
        forMs: 2500, read: { first: 5, pushedOut: 6, rewritten: 7 },
        asItRan: { cold: 3_000_000, 'asked for': 1_000_000 },
        byWhy: { 'asked for and none made': { ran: 1_000_000, starts: 2 },
            'cold: seldom, for long': { ran: 3_000_000, starts: 7 } },
        // Infinity comes over a link as it is, out of a file as null.
        often: [{ most: 1, ran: 0, starts: 0 }, { most: null, ran: 4_000_000, starts: 9 }],
        top: [{ address: 0x401000, ran: 3_000_000, times: 40, halvings: 9,
            why: 'cold: seldom, for long' }] } });
    assert.match(said[0], /for 2\.5 s: 4\.00 M instructions in 9 stretches, 0 of them/);
    assert.match(said[1], /5 for the first time, 6 again, pushed out .*, 7 again, other/);
    assert.match(said[2], /: cold: seldom, for long 75\.0 % \(7 starts\), asked for and none/);
    assert.match(said[4], /to 1 0\.0 % \(0\), more 100\.0 % \(9\)/);
    assert.match(said[5], /0x00401000 75\.0 %, 3000000 instructions in 40 over 9 halvings: cold/);
});

test('an executor at work is told by what it said itself, one that said nothing by no line', ()=>{
    assert.deepEqual(describeBrief({ index: 1, brief: null }), []);
    const said = describeBrief({ index: 1, brief: { agoMs: 1200, retired: 50, allRetired: 100,
        translatedShare: 0.5, interpreted: 50, metCode: null, regionPace: null,
        knownCode: { listed: 3, asked: 2, met: 5, came: 1, alike: 1 },
        spent: { wallMs: 9000, slicesMs: 7000, answerWaitMs: 1500, inChainYieldMs: 300,
            idleMs: 1000 } } });
    assert.match(said[0], /^e1 at work, 1\.2 s before this: share 50\.0% .*interpreted 50/);
    assert.match(said[1], /of 9\.0 s: in slices 7\.0 s .* 1\.5 s, .* 0\.3 s, .*\), between them 1\.0 s/);
    assert.match(said[1], /forming there not measured/);
    assert.match(said[2], /known code: 3 regions/);
});

test('code that is never translated is said with its share, and none is no line', ()=>{
    assert.deepEqual(describeUntranslatable({ untranslatable: { ran: 0, at: 0 } }), []);
    assert.deepEqual(describeUntranslatable({}), []);
    assert.match(describeUntranslatable({ allRetired: 400,
        untranslatable: { ran: 100, at: 0x300001000 } })[0], /100 .*25\.0% of all.*0x300001000/);
});
