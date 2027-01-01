/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * live.mjs: every command and mode names a module that is there; the profile
 * command's views and summary read a profile as Chrome writes one; phases
 * takes the change of two readings; workers and their threads are named.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { COMMANDS, help } from './live.mjs';
import { callersView, summary, summaryLine, timeView } from './commands/profile.mjs';
import { processLines, windowLines } from './commands/phases.mjs';
import { READ, linesOf } from './commands/modules.mjs';
import { threadLabels } from './commands/memory-gc.mjs';
import { workerLabels } from '../lib/connect.mjs';

test('every command and mode of live.mjs is a module of commands/, and help lists them', ()=>{
    for (const [name, command] of Object.entries(COMMANDS))
    {
        for (const file of command.modes ? Object.values(command.modes) : [command.module])
        {
            assert.ok(existsSync(new URL(`commands/${file}`, import.meta.url)), `${name}: ${file}`);
        }
        assert.match(help(), new RegExp(`\\n  ${name} `));
    }
});

/** A profile of three functions: main calls work, which calls now; idle beside. */
const PROFILE = {
    nodes: [
        { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 }, children: [2, 5] },
        { id: 2, callFrame: { functionName: 'main', url: 'x/a.js', lineNumber: 0 }, children: [3] },
        { id: 3, callFrame: { functionName: 'work', url: 'x/a.js', lineNumber: 9 }, children: [4] },
        { id: 4, callFrame: { functionName: 'now', url: '', lineNumber: -1 } },
        { id: 5, callFrame: { functionName: '(idle)', url: '', lineNumber: -1 } },
    ],
    samples: [3, 4, 4, 5],
    timeDeltas: [10_000, 30_000, 30_000, 30_000],
};

test('the time view weighs functions by their time, and finds a stretch outside guest code', ()=>{
    const lines = timeView(PROFILE, { minMs: 50 });
    assert.ok(lines[0].startsWith('100 ms sampled: idle  30.0%'));
    assert.ok(lines.includes('   60.0%  now :0'));
    assert.ok(lines.includes('   70.0%  main a.js:1'));
    assert.match(lines.at(-1) ?? '', /70 ms: now :0=60, work a.js:10=10/);
});

test('the callers view names who calls a function, by the time under it', ()=>{
    const lines = callersView(PROFILE, /^now /, { depth: 2 });
    assert.equal(lines[0], '^now : 60 of 100 ms (60.0%)');
    assert.equal(lines[1], '   60.0%  work a.js:10  <  main a.js:1');
});

/**
 * An executor's profile as Chrome records one: translated code (`wasm://`)
 * calling out to the host (`wasm-to-js`), which waits for the process's
 * answer (`waitFor`); the collector and idle beside.
 */
const EXECUTOR = {
    nodes: [
        { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 },
            children: [2, 6, 7] },
        { id: 2, callFrame: { functionName: 'runSlice', url: 'x/executor.worker.js',
            lineNumber: 0 }, children: [3] },
        { id: 3, callFrame: { functionName: 'r00401000', url: 'wasm://wasm/00208c12',
            lineNumber: 0 }, children: [4] },
        { id: 4, callFrame: { functionName: 'wasm-to-js', url: '', lineNumber: -1 },
            children: [5] },
        { id: 5, callFrame: { functionName: 'waitFor', url: 'x/cellar/src/bell.js',
            lineNumber: 9 } },
        { id: 6, callFrame: { functionName: '(idle)', url: '', lineNumber: -1 } },
        { id: 7, callFrame: { functionName: '(garbage collector)', url: '', lineNumber: -1 } },
    ],
    samples: [3, 3, 4, 5, 6, 7],
    timeDeltas: [20_000, 20_000, 10_000, 20_000, 20_000, 10_000],
};

test('the summary shares a worker\'s time by what each sample\'s stack holds', ()=>{
    const of = summary(EXECUTOR);
    assert.equal(of.ms, 100);
    assert.equal(of.busy, 80);
    assert.equal(of.guest, 70);
    assert.equal(of.host, 30);
    assert.equal(of.waiting, 20);
    assert.equal(of.gc, 10);
    assert.match(summaryLine('executor-e2 (main)', of),
        /^executor-e2 \(main\) +busy +80% +guest +70% +wasm-to-js +30% +waiting +20% +gc 10.0%/);
});

test('a stretch outside guest code ends at a wasm:// region, and at the window\'s end', ()=>{
    const lines = timeView(EXECUTOR, { minMs: 1 });
    assert.deepEqual(lines.slice(-3), ['stretches of 1 ms or more outside guest code: 2',
        '  0.1 s 30 ms: waitFor bell.js:10=20, wasm-to-js :0=10',
        '  0.1 s 10 ms: (garbage collector) :0=10']);
});

/** Two readings of one process five seconds apart, as phases.mjs takes them. */
const reading = (/** @type {number} */ at, /** @type {number} */ k)=>({ at, processes: [{
    id: 7, image: 'C:\\App\\game.exe', phases: { guest: [10 * k, 1000 * k] },
    calls: { 'GDI32.dll!SwapBuffers': [5 * k, 20 * k] },
    presenter: { presents: 30 * k, shown: 0, shownByOwner: 10 * k },
    executors: [{ index: 1, spent: { startedAt: 3, wallMs: 5000 * k, slicesMs: 2000 * k,
        answerWaitMs: 500 * k, idleMs: 3000 * k, slices: 4 * k, traps: 100 * k, faults: 0 } }],
    shared: { hereMs: 1000 * k, answerMs: 250 * k, waitMs: 3000 * k, betweenMs: 0, answers: 9 * k,
        crossings: 9 * k },
    threads: { main: [1e9 * k, 4000 * k, 0, 500 * k, 300 * k, 99 * k], idle: [0, 0, 0, 0, 0, 0] },
    placements: ['main>1 x0.3', 'main>1 x0.2', 'processor 1 here, 0 on e1'] }] });

test('phases takes each figure\'s change over the window, and says what it was not given', ()=>{
    const lines = windowLines(reading(0, 1), reading(5000, 2), 8);
    assert.deepEqual(lines.slice(0, 3), ['5.0 s:', 'process 7 C:\\App\\game.exe',
        '  frames: 10 (2.0/s) shown - by the device 10, by the presenter 0; presents 30']);
    assert.ok(lines.includes('  e0 (the process\'s own): its slices 1.00 s (20%), answering the'
        + ' others 0.25 s (5%), waiting for them 3.00 s (60%), between turns 0.00 s (0%);'
        + ' 9 answers to 9 crossings'), lines.join('\n'));
    assert.ok(lines.includes('  e1 over its 5.00 s: slices 2.00 s (40%), of them waiting for'
        + ' answers 0.50 s (10%); idle 3.00 s (60%) (a wait counted when it ends); 4 slices,'
        + ' 100 traps, 0 faults'), lines.join('\n'));
    assert.ok(lines.includes('  last 3 placements (thread>executor): main>1 x2,'
        + ' processor 1 here, 0 on e1 x1'));
    assert.ok(lines.some(line=>line.startsWith('  thread main: slices 4.00 s (80%)')));
    assert.ok(!lines.some(line=>line.includes('thread idle')));
    assert.ok(lines.includes('  phase guest                1.00 s  x10'));

    const bare = { ...reading(5000, 2).processes[0], presenter: null, executors: null,
        threads: null, placements: null };
    const said = processLines(bare, undefined, 5000, 8);
    assert.deepEqual(said.slice(1, 5), ['  frames: not measured', '  executors: not measured',
        '  placements: not measured', '  threads: not measured']);
});

test('an executor whose answer did not move in the window is not measured, not zero', ()=>{
    const after = reading(5000, 1);
    const lines = windowLines(reading(0, 1), after, 8);
    assert.ok(lines.includes('  e1: not measured (no answer in the window)'));
});

test('workers are named by kind, numbered where several, an executor by its own index', ()=>{
    const labels = workerLabels([
        { sessionId: 'a', url: 'https://h/engine/engine.worker.js' },
        { sessionId: 'b', url: 'https://h/engine/executor.worker.js', name: 'executor e2' },
        { sessionId: 'c', url: 'https://h/engine/cork/translator.worker.js' },
        { sessionId: 'd', url: 'https://h/engine/cork/translator.worker.js' },
        { sessionId: 'e', url: 'https://h/engine/executor.worker.js' },
    ], { 2: ['main', 'thread-3'] });
    assert.deepEqual(labels.map(one=>[one.label, one.threads.join()]), [['engine', ''],
        ['executor-e2', 'main,thread-3'], ['translator#1', ''], ['translator#2', ''],
        ['executor#2', '']]);
});

test('memory gc names a thread by the mark its worker made in the trace', ()=>{
    const labels = threadLabels([{ name: 'bottlify-worker:graphics', tid: 11 },
        { name: 'V8.GCTraceGCNVP', tid: 11 }, { name: 'bottlify-worker:executor-e1', tid: 12 }]);
    assert.deepEqual([...labels], [[11, 'graphics'], [12, 'executor-e1']]);
});

test('modules tells each executor of each process, and says who has not answered', async()=>{
    const cork = { moduleFlow: [{ fromMs: 0, made: 2, madeBytes: 2 << 20, functions: 5, gone: 1,
        goneBytes: 1 << 20, held: 1, heldBytes: 1 << 20 }], regionPace: { slices: 1,
        instructions: 1e6, ms: 2, lost: 0, regions: [{ entry: 0x401000, instructions: 1e6, ms: 2,
            nsAnInstruction: 2, madeMs: 4000 }] } };
    const tables = [{ name: 'cpu', metrics: { cork, executors: [
        { index: 1, answeredMsAgo: 1500, cork }, { index: 2, answer: 'not answered yet' }] } }];
    const lines = linesOf(JSON.parse(await new Function('window', `return ${READ}`)({
        __bottlify__: { app: { debug: { processes: async()=>[{ id: 7, image: 'a.exe' }],
            diagnosticsOf: async(/** @type {number} */ id)=>(id === 7 ? tables : null) } } } })));
    const told = ['    modules by the half minute, MB (how many): 0 s made 2.0 (2), let go 1.0 (1),'
        + ' held 1.0 (1)', '    room for code: not measured',
    '    rounds of the slices: not measured',
    '    FTZ and DAZ: not measured',
    '    x87 precision: not measured',
    '    regions by their pace: 1 slices that crossed into nothing,'
        + ' 1 M instructions, 2.00 ns each',
    '      0x00401000 100.0 % 2.00 ns (1.0 of the mean), module made at 4 s'];
    assert.deepEqual(lines, ['process 7 a.exe', '  e0:', ...told, '  e1, as it was 1.5 s ago:',
        ...told, '  e2: not measured: not answered yet']);
});
