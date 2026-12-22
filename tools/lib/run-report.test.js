/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeBatchRooms, describeBuffers, describeFrames, describeKept, describeLinks,
    describeModuleLives, describeProcesses, describeRunCache, describeStoreModules,
    describeCodeDrops, describeStart, describeCodeMarks,
    describeStoresOnCode, describeStoredModules, describeWriteWatch, liveWriteWatch,
    parseWriteWatches } from './run-report.mjs';

const MIB = 1024 * 1024;

test('the run cache line carries the budget, what the keeper holds now and at most', ()=>{
    const line = describeRunCache({ budget: 160 * MIB, segments: 2, segmentBytes: 32 * MIB,
        segmentBytesPeak: 48 * MIB, placedBytes: 20 * MIB, placedBytesPeak: 40 * MIB,
        hot: 3, hotBytes: 20 * MIB, cold: 1, coldBytes: 6 * MIB, written: 1,
        writtenBytes: 6 * MIB, cooled: 1, raised: 2, gone: 4, refusedRoom: 0, refusedLarge: 0 });
    for (const part of ['budget 160.0 MiB', 'segments 2 (32.0 MiB, at most 48.0)',
        'placed 20.0 MiB (at most 40.0)', 'hot 3', 'cold 1 (6.0 MiB)', 'written 1', 'gone 4'])
    {
        assert.ok(line.includes(part), `${part} in ${line}`);
    }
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
        unnamedBytes: 1048576, listed: [
            { realm: 'thread of process 1', layer: 'cpu', purpose: 'guest memory', kind: 'guest',
                bytes: 2 * 1048576, shared: true, named: true },
            { realm: 'graphics worker', layer: 'graphics', purpose: 'unnamed', kind: null,
                bytes: 1048576, shared: false, named: false, site: 'make (x.js:1:2)' },
        ] } }), [
        'buffers listed: 2, 3.0 MiB, unnamed 1.0 MiB',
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
        fallbackPages: 7, alternatePages: 5, pages: { spaces: 2 }, callers: { heap: [3, 2] } });
    assert.match(line, /3 mapped .*2 runs .*2 at 0x10000/);
    assert.match(line, /own 2\/1, lent 1\/1, null 4\/2/);
    assert.match(line, /map 4, ZERO 2, fill 3, disk 4, lend 1/);
    assert.match(line, /alternate 5, single takes 7, spaces 2/);
    assert.ok(line.includes('host map/unmap by caller: heap 3/2'));
    assert.match(describeFrames(runs), /backing not measured/);
});

test('the kept functions line counts a batch\'s and a relink\'s regions by what became of them',
    ()=>{
        assert.equal(describeKept({}), 'kept functions: not measured');
        const counted = { keptBatch: { kept: 7, 'not kept: adds more to the module': 1 },
            keptRelink: { 'emitted: gone from the run\'s cache': 2, taken: 5 }, keptNotStored: 2,
            keptWaits: { chunks: 3, away: 40, notBack: 2, ms: 310.4, longestMs: 250.2 } };
        assert.equal(describeKept(counted), 'kept functions: batches 8: kept 7, not kept: adds'
            + ' more to the module 1; relinks 7: taken 5, emitted: gone from the run\'s cache 2;'
            + ' puts refused for room 2; relinks held for functions on the disk 3 chunks, 310 ms,'
            + ' longest 250 ms, 2 of 40 functions not back; read again: not measured');
        assert.equal(describeKept({ keptBatch: {}, keptRelink: {}, keptNotStored: 0 }),
            'kept functions: batches none; relinks none; puts refused for room 0;'
            + ' relinks held for functions on the disk not measured; read again: not measured');
    });

test('the kept functions line says how often each was read again, and the batch rooms line where'
    + ' batches were made', ()=>{
    const [none, one, two] = [0, 1, 2].map(n=>({ bodies: n, bytes: n << 20 }));
    const said = describeKept({ keptBatch: {}, keptRelink: {}, kept: { bodies: { written: two,
        neverRead: one, readOnce: one, readMore: none, relinked: one,
        unread: { waiting: one, adopted: none, emittedAnew: none, gone: none },
        elsewhere: { bodies: 3, reads: 4, byBatches: 3, afterWriter: 2, afterOther: 1 } } } });
    assert.ok(said.endsWith('; written 2 (2.0 MiB): never read 1 (1.0 MiB) - not relinked'
        + ' yet 1 (1.0 MiB), relinked elsewhere 0 (0.0 MiB), emitted anew 0 (0.0 MiB), no region\'s'
        + ' 0 (0.0 MiB) -, once 1 (1.0 MiB),'
        + ' more 0 (0.0 MiB), of regions relinked 1 (1.0 MiB); another runtime\'s 3, read 4 times,'
        + ' 3 of them by batches, 2 after its writer\'s relink, 1 after another\'s'),
    said);
    assert.equal(describeStoredModules({}), 'stored modules: not measured');
    const [nil, some] = [0, 1].map(n=>({ modules: n, bytes: n << 20 }));
    assert.equal(describeStoredModules({ storedModules: { put: some, read: nil,
        readFromEarlierRun: nil, replaced: some, replacedUnread: some, replacedMs: 2500,
        replacedLongestMs: 2500 } }), 'stored modules: put 1 (1.0 MiB); read first here, put in'
        + ' this run 0 (0.0 MiB), in an earlier one 0 (0.0 MiB); replaced by a relink 1 (1.0 MiB),'
        + ' no one having read 1 (1.0 MiB), after 2.5 s on average, 2.5 s at most');
    assert.equal(describeBatchRooms({}), 'batch rooms: not measured');
    assert.equal(describeBatchRooms({ batchRooms: { batches: 5, none: 1, ranges: 9,
        bytes: 3 << 20, ownBytes: 1 << 19, takeMs: 1.25, longestMs: 0.5 } }),
    'batch rooms: 5 batches lent, 1 of'
        + ' them nothing; 9 ranges, 3.0 MiB; 0.5 MiB in arrays of their own; takes 1.3 ms, longest'
        + ' 0.50 ms');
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

test('what an executor took of the stored translations is one line', ()=>{
    assert.equal(describeStart({}), 'stored translations: not measured');
    assert.equal(describeStart({ cacheHits: 90, cacheMisses: 10, foreignRegionsMade: 8,
        foreignBatchesLeft: 5, foreignBatches: { batches: 2, bytes: 3 << 20, wantedHalf: 1,
            wantedHalfBytes: 2 << 20 }, heldModules: 7, heldBytes: 4 << 20 }), 'stored'
        + ' translations: 90 of 100 regions taken; made again though stored 8, of 2 batches left 5'
        + ' times (3.0 MiB), 1 of them (2.0 MiB) wanted by half or more in the end; holds'
        + ' 7 modules, 4.0 MiB');
});
