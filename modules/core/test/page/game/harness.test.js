/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * "An instrument registers what it measures": the harness turns the engine's
 * own events into the fields a report carries, and this pins that translation
 * against a fake `app` rather than a real machine -- what a request asks for
 * against what reaches `input.send`, what a presented frame does to the
 * counters, and what an emitted event becomes in the collected report.
 */

import { allocationPerCall } from '../../../../../tools/fixtures/allocation.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeGuestHeld } from '../../../../../tools/lib/run-report.mjs';
import {
    listen, scheduleKeyTimes, schedulePresses, presentFrame, recordSample, resetSamples, profile,
    byModule, guestSamples, seedFiles, bundleStoreOptions, presentingProcess, scalars,
    executorKept, executorsAnswered, asPlayed, showsLive,
} from './harness.js';
import { createMemory } from '@bottlify/cellar';
import { drainOutput } from './sound-drain.js';
import { createMixer } from '../../../src/layers/audio/output/mixer.js';
import { soundDirectory } from '../../../src/layers/audio/output/directory.js';
import { soundMemory, soundRun } from '../../../src/layers/audio/output/sound.fixture.js';
import { createApp } from '../../../src/app.js';
import { executorRow } from '../../../src/layers/cpu/module.js';
import { buildExe } from '../../../../../tools/fixtures/make-pe.mjs';
import { createPageHolds } from '../../../src/layers/memory/internal/page-holds.js';
import { waitingParent } from '../../../../../tools/fixtures/spawn-program.mjs';
import { describeAway } from '../../../../../tools/lib/run-report.mjs';

test('a watched run shows its frames, one on the stand-in GPU has none to show', ()=>{
    assert.equal(showsLive({ live: true }), true);
    assert.equal(showsLive({ live: true, fakeGpu: true }), false);
    assert.equal(showsLive({ fakeGpu: false }), false);
});

/** An `app` that only remembers what was sent and what it was asked to do. */
function fakeApp(){
    /** @type {Map<string, ((payload: any) => void)[]>} */
    const handlers = new Map();
    /** @type {any[]} */
    const sent = [];
    return {
        sent,
        input: { send: (/** @type {any} */ message)=>sent.push(message) },
        /** @param {string} name @param {(payload: any) => void} handler */
        on(name, handler){
            const list = handlers.get(name) ?? [];
            list.push(handler);
            handlers.set(name, list);
        },
        attachLog(){},
        /** @param {string} name @param {any} payload */
        emit(name, payload){
            for (const handler of handlers.get(name) ?? [])
            {
                handler(payload);
            }
        },
    };
}

test('a typed key at a moment lands in input.send', async()=>{
    const app = fakeApp();
    scheduleKeyTimes(app, { keyTimes: [{ code: 'KeyA', atMs: 5, holdMs: 10 }] });

    await new Promise(resolve=>setTimeout(resolve, 40));

    assert.deepEqual(app.sent, [
        { kind: 'key', code: 'KeyA', down: true },
        { kind: 'key', code: 'KeyA', down: false },
    ]);
});

test('a click at a moment lands in input.send, where the pointer is, then lets go', async()=>{
    const app = fakeApp();
    scheduleKeyTimes(app, { clickTimes: [{ x: 375, y: 306, atMs: 5, holdMs: 10 }] });

    await new Promise(resolve=>setTimeout(resolve, 40));

    assert.deepEqual(app.sent, [
        { kind: 'pointerMove', x: 375, y: 306, dx: 0, dy: 0 },
        { kind: 'pointerButton', button: 'left', down: true },
        { kind: 'pointerButton', button: 'left', down: false },
    ]);
});

test('a wizard\'s button is pressed by its label once the screen settles, the first label'
    + ' the screen carries first', async t=>{
    const app = fakeApp();
    /** @param {string} hwnd @param {string} title @param {object} [more] */
    const button = (hwnd, title, more = {})=>({ hwnd, parent: '0x10', child: true,
        visible: true, enabled: true, className: 'Button', title, style: '0x50010000',
        rect: { left: 100, top: 200, right: 180, bottom: 224 }, ...more });
    const windows = [
        { hwnd: '0x10', parent: null, child: false, visible: true, enabled: true,
            className: '#32770', title: 'Setup', style: '0x94c808cc',
            rect: { left: 0, top: 0, right: 400, bottom: 300 } },
        button('0x20', '&Next >', { rect: { left: 300, top: 260, right: 380, bottom: 284 } }),
        button('0x24', 'Install', { enabled: false }),
        button('0x28', 'I &agree', { style: '0x50010003' }),
        button('0x2c', 'Finish', { parent: '0x30' }),
    ];
    /** @type {any} */ (app).debug = { windows: ()=>windows };
    /** @type {string[]} */
    const said = [];
    const stop = schedulePresses(app, { presses: ['finish', 'install', 'i agree', 'next >'],
        pressSettleMs: 10, pressEveryMs: 5 }, line=>said.push(line));
    t.after(stop);
    for (let waited = 0; said.length < 3 && waited < 2000; waited += 10)
    {
        await new Promise(resolve=>setTimeout(resolve, 10));
    }
    stop();
    await new Promise(resolve=>setTimeout(resolve, 150));

    assert.equal(said[0], 'press "I &agree" at 140,212', 'Finish has no parent on the'
        + ' screen and Install is disabled; a label listed before Next goes first');
    assert.deepEqual(said.slice(1, 3), ['press "&Next >" at 340,272',
        'press "&Next >" at 340,272'], 'the check box once, as it toggles, and a push button'
        + ' the program did not take pressed again');
    assert.deepEqual(app.sent.slice(0, 2), [
        { kind: 'pointerMove', x: 140, y: 212, dx: 0, dy: 0 },
        { kind: 'pointerButton', button: 'left', down: true },
    ]);
    const buttons = app.sent.filter(message=>message.kind === 'pointerButton');
    assert.equal(buttons.filter(message=>!message.down).length,
        buttons.filter(message=>message.down).length, 'and every press is let go');
});

test('a button inside a window a modal box disabled is not pressed; the box\'s is', async t=>{
    const app = fakeApp();
    const windows = [
        { hwnd: '0x10', parent: null, child: false, visible: true, enabled: false,
            className: 'TWizardForm', title: 'Setup', rect: { left: 0, top: 0, right: 400,
                bottom: 300 } },
        { hwnd: '0x20', parent: '0x10', child: true, visible: true, enabled: true,
            className: 'Button', title: '&Next >', style: '0x50010000',
            rect: { left: 300, top: 260, right: 380, bottom: 284 } },
        { hwnd: '0x30', parent: '0x10', child: false, visible: true, enabled: true,
            className: '#32770', title: 'Folder', rect: { left: 50, top: 50, right: 350,
                bottom: 200 } },
        { hwnd: '0x34', parent: '0x30', child: true, visible: true, enabled: true,
            className: 'Button', title: '&Yes', style: '0x50010000',
            rect: { left: 100, top: 150, right: 180, bottom: 174 } },
    ];
    /** @type {any} */ (app).debug = { windows: ()=>windows };
    /** @type {string[]} */
    const said = [];
    const stop = schedulePresses(app, { presses: ['next >', 'yes'], pressSettleMs: 10,
        pressEveryMs: 5 }, line=>said.push(line));
    t.after(stop);
    for (let waited = 0; said.length < 1 && waited < 2000; waited += 10)
    {
        await new Promise(resolve=>setTimeout(resolve, 10));
    }
    stop();
    assert.equal(said[0], 'press "&Yes" at 140,162',
        'Next is listed first, but its window is disabled behind the box');
});

test('a presented frame increments the counter and records the gap', ()=>{
    const app = fakeApp();
    /** @type {import('./harness.js').PresentState} */
    const state = { presented: null, pointerDown: false, pointerAt: { x: 0, y: 0 },
        gaps: [], times: [], lastPresent: 0, presents: 0 };
    const first = { frameIndex: 0 };

    presentFrame(app, {}, state, first);
    assert.equal(state.presents, 1);
    assert.equal(state.presented, first, 'the harness keeps the last frame it was handed');
    assert.deepEqual(state.gaps, [], 'nothing to gap against on the first frame');

    const second = { frameIndex: 1 };
    presentFrame(app, {}, state, second);
    assert.equal(state.presents, 2);
    assert.equal(state.gaps.length, 1, 'a gap is recorded from the second frame on');
});

test('a held pointer and a scheduled click and key are forwarded per frame', ()=>{
    const app = fakeApp();
    /** @type {import('./harness.js').PresentState} */
    const state = { presented: null, pointerDown: false, pointerAt: { x: 0, y: 0 },
        gaps: [], times: [], lastPresent: 0, presents: 0 };
    const request = {
        pointer: { x: 12, y: 34 },
        clicks: [{ x: 50, y: 60, after: 1 }],
        keys: [{ code: 'Enter', after: 1 }],
    };

    presentFrame(app, request, state, {}); // presents === 1
    assert.deepEqual(app.sent[0], { kind: 'pointerMove', x: 12, y: 34, dx: 0, dy: 0 },
        'the held pointer is placed every frame');

    // Then in turn: the click's corner, its move and press, its release; the
    // key's press and release.
    for (let frame = 2; frame <= 6; frame++)
    {
        presentFrame(app, request, state, {});
    }
    const steps = (state.inputs ?? []).filter(sent=>sent.kind !== 'pointerMove'
        || sent.dx !== 0).map(sent=>`${sent.present}:${sent.kind}:${sent.down ?? ''}`);
    assert.deepEqual(steps, ['1:pointerMove:', '2:pointerMove:', '3:pointerButton:true',
        '4:pointerButton:false', '5:key:true', '6:key:false']);
});

test('a child process is recorded', ()=>{
    const app = fakeApp();
    /** @type {any} */
    const collected = { failures: [], missing: [], output: [], events: [] };
    listen(app, collected);

    app.emit('process-child', { image: 'C:\\App\\Child.exe', commandLine: 'Child.exe' });

    assert.ok(collected.events.some(
        (/** @type {string} */ line)=>line.startsWith('[process-child]')
            && line.includes('Child.exe')),
    `a child is in the report: ${collected.events.join(' | ')}`);
});

test('the draw-path counters are folded by module', t=>{
    t.after(()=>resetSamples());
    resetSamples();
    const layout = ['Game.dll 4096+4096', 'Other.dll 8192+4096'];

    recordSample(4096 + 10, 5); // Game.dll
    recordSample(4096 + 20, 7); // Game.dll, same module as above
    recordSample(8192 + 5, 3); // Other.dll

    const report = profile(layout);
    assert.ok(report, 'a profile exists once a sample has landed');
    assert.equal(report.retired, 15, 'every retirement is folded into the total');
    const byName = Object.fromEntries(report.modules.map((/** @type {any} */ m)=>[m.at, m.count]));
    assert.deepEqual(byName, { 'Game.dll': 12, 'Other.dll': 3 },
        'two addresses in one module fold into one module-level count');
});

test('guestSamples names the cpu layer\'s raw buckets against the module layout', ()=>{
    const layout = ['Game.dll 4096+4096', 'Other.dll 8192+4096'];
    const named = guestSamples({
        slices: 12,
        overflow: 2,
        top: [
            { address: 4096 + 10, instructions: 500, samples: 3 },
            { address: 8192 + 5, instructions: 300, samples: 2 },
        ],
    }, layout);

    assert.equal(named.slices, 12);
    assert.equal(named.overflow, 2);
    assert.deepEqual(named.top, [
        { at: 'Game.dll+0xa', instructions: 500, samples: 3 },
        { at: 'Other.dll+0x5', instructions: 300, samples: 2 },
    ]);
});

test('guestSamples answers null without a sampler to report', ()=>{
    assert.equal(guestSamples(undefined, []), null);
});

test('byModule folds addresses into shares of the whole', ()=>{
    const layout = ['A.dll 0+16', 'B.dll 16+16'];
    const folded = byModule([
        { address: 4, weight: 3 },
        { address: 8, weight: 5 },
        { address: 20, weight: 2 },
    ], layout);

    assert.deepEqual(folded.map((/** @type {any} */ m)=>[m.at, m.count]),
        [['A.dll', 8], ['B.dll', 2]], 'heaviest module first');
    for (const entry of folded)
    {
        assert.equal(entry.share, entry.count / 10);
    }
});

test('a plain request keeps no bundle store, and a warm-store request names one', ()=>{
    assert.deepEqual(bundleStoreOptions({}), { store: null, prefetch: false, id: undefined },
        'unset means no cache, same as before this request field existed');
    assert.deepEqual(
        bundleStoreOptions({ store: 'local', prefetch: true, bundleId: 'some-title' }),
        { store: 'local', prefetch: true, id: 'some-title' });
});

test('a seeded file reaches the volume as the bytes it was, at the path it was given', ()=>{
    const bytes = new Uint8Array([0, 0x80, 0x9d, 0xff, 0x41]);
    const [file] = seedFiles([{
        path: 'C:\\App\\base\\demos\\bench.demo',
        base64: Buffer.from(bytes).toString('base64'),
    }]);
    assert.equal(file.path, 'C:\\App\\base\\demos\\bench.demo');
    assert.deepEqual([...file.bytes], [...bytes]);
});

test('a route\'s clicks move a cursor kept by relative motion to where they are aimed', ()=>{
    // DirectInput's mouse: the program starts its cursor in the middle, adds
    // every motion to it, stops it at the screen's edges, and puts it back
    // in the middle whenever it likes.
    const app = fakeApp();
    /** @type {import('./harness.js').PresentState} */
    const state = { presented: null, pointerDown: false, pointerAt: { x: 0, y: 0 },
        gaps: [], times: [], lastPresent: 0, firstPresent: 0, presents: 0 };
    const request = { clicks: [{ x: 672, y: 528, after: 2 }, { x: 132, y: 174, after: 5 }] };
    const cursor = { x: 512, y: 384 };
    /** @type {{ x: number, y: number }[]} */
    const pressedAt = [];
    /** @param {any[]} messages */
    const take = messages=>{
        for (const message of messages)
        {
            if (message.kind === 'pointerMove')
            {
                cursor.x = Math.min(1023, Math.max(0, cursor.x + message.dx));
                cursor.y = Math.min(767, Math.max(0, cursor.y + message.dy));
            }
            if (message.kind === 'pointerButton' && message.down)
            {
                pressedAt.push({ ...cursor });
            }
        }
    };
    for (let frame = 0; frame < 10; frame++)
    {
        if (frame === 5)
        {
            cursor.x = 512;
            cursor.y = 384;
        }
        const from = app.sent.length;
        presentFrame(app, request, state, {});
        take(app.sent.slice(from));
    }
    assert.deepEqual(pressedAt, [{ x: 672, y: 528 }, { x: 132, y: 174 }]);
    assert.equal(state.inputs?.filter(sent=>sent.kind === 'pointerButton').length, 4,
        'every press and release is in the record');
});

test('timed clicks that come due on the same present go one after the other', ()=>{
    // The first present came before a load that held the screen past both.
    const app = fakeApp();
    /** @type {import('./harness.js').PresentState} */
    const state = { presented: null, pointerDown: false, pointerAt: { x: 0, y: 0 },
        gaps: [], times: [], lastPresent: 0, firstPresent: 0, presents: 0 };
    const request = { clicks: [{ x: 10, y: 10, after: -1, afterSeconds: 0 },
        { x: 20, y: 20, after: -1, afterSeconds: 0 }] };
    for (let frame = 0; frame < 8; frame++)
    {
        presentFrame(app, request, state, {});
    }
    const buttons = (state.inputs ?? []).filter(sent=>sent.kind === 'pointerButton')
        .map(sent=>`${sent.present}:${sent.down ? 'down' : 'up'}`);
    assert.deepEqual(buttons, ['3:down', '4:up', '7:down', '8:up']);
});

test('the table drain captures each block as mixed, not added onto the one before', t=>{
    // A worklet zeroes its block before mixing into it; the harness's stand-in
    // did not, and a steady signal came out of a capture as a ramp to full
    // scale.
    const mixer = createMixer({ shared: true, made: soundMemory() });
    const track = mixer.open({ sampleRate: 48000, channels: 2, bitsPerSample: 16 });
    const level = 1000;
    const steady = new Uint8Array(48000 * 4);
    new Int16Array(steady.buffer).fill(level);
    track.write(steady);
    let now = 0;
    t.mock.method(performance, 'now', ()=>now);
    t.mock.timers.enable({ apis: ['setInterval'] });
    const capture = { fromMs: 0, toMs: Infinity, blocks: /** @type {Int16Array[]} */ ([]) };
    drainOutput(soundDirectory(soundRun, mixer.table).memory, 48000, capture);
    for (let tick = 0; tick < 5; tick++)
    {
        now += 20;
        t.mock.timers.tick(20);
    }
    const samples = capture.blocks.flatMap(block=>[...block]);
    assert.ok(samples.length >= 4 * 960 * 2, `four blocks or more: ${samples.length} samples`);
    assert.ok(samples.every(value=>Math.abs(value - level) <= 1),
        `every sample at the level written: ${Math.min(...samples)}..${Math.max(...samples)}`);
});

test('a report is of the process that drew when nobody presented and the facade has drawn nothing',
    ()=>{
        /** @param {string} image @param {string[]} created */
        const one = (image, created)=>({ image,
            diagnostics: [{ name: 'graphics', metrics: { created } },
                { name: 'log', metrics: { frames: 0 } }] });
        // The system scanner first, the benchmark that drew after it, the scanner's helper last.
        const found = [one('fmsiscan.exe', []), one('Vantage.exe', ['Direct3D 10']),
            one('FMSISvc.exe', [])];
        const chosen = presentingProcess(found, 0, []);
        assert.equal(chosen.diagnostics, found[1].diagnostics, 'the one that drew');
        assert.deepEqual(chosen.processes.map(each=>[each.image, each.chosen, each.created]),
            [['fmsiscan.exe', false, []], ['Vantage.exe', true, ['Direct3D 10']],
                ['FMSISvc.exe', false, []]]);
        // The facade's own process drew: its report stands.
        assert.equal(presentingProcess(found, 0, ['Direct3D 9']).diagnostics, null);
    });

test('a report is of the process that presented the most frames, not of the one started last',
    ()=>{
        /** @param {string} image @param {number | undefined} frames @param {boolean} [worker] */
        const one = (image, frames, worker)=>({ image, worker,
            diagnostics: [{ name: 'graphics', metrics: { of: image } },
                ...frames === undefined ? [] : [{ name: 'log', metrics: { frames } }]] });
        // A benchmark, then the system scanners it started, the facade's the last.
        const found = [one('3DMark06.exe', 4200), one('FMSISvc.exe', 0, true),
            one('fmsiscan.exe', undefined, true)];
        const chosen = presentingProcess(found, 0);
        assert.equal(chosen.diagnostics, found[0].diagnostics, 'the benchmark\'s tables');
        assert.deepEqual(chosen.processes.map(each=>[each.image, each.frames, each.worker,
            each.chosen]), [['3DMark06.exe', 4200, false, true], ['FMSISvc.exe', 0, true, false],
            ['fmsiscan.exe', null, true, false]]);

        // The facade's own process presenting as much keeps its report.
        assert.equal(presentingProcess(found, 4200).diagnostics, null);
        // Of two that presented, the one with more.
        const three = [one('a.exe', 10), one('b.exe', 30), one('c.exe', 20)];
        assert.equal(presentingProcess(three, 0).diagnostics, three[1].diagnostics);
        // Nothing presented anywhere: the facade's.
        assert.equal(presentingProcess([one('a.exe', 0)], 0).diagnostics, null);
    });

test('the game report keeps pin and page-file counts without exporting nested state', ()=>{
    const [cpu, fs] = scalars([{ name: 'cpu', metrics: { frames: {
        pinsNow: 3, pinned: 1, badReleases: 0, pages: { state: [] } } } },
    { name: 'filesystem', metrics: { pageFile: {
        holds: 15, outstanding: 4, copied: 2, stalled: true, working: [] } } }]);
    assert.deepEqual(cpu.metrics.frames, { pinsNow: 3, pinned: 1, badReleases: 0 });
    assert.deepEqual(fs.metrics.pageFile, { holds: 15, outstanding: 4, copied: 2 });
});

test('the report of a process in a worker of its own says who holds the homes of its frames',
    { timeout: 60_000 }, async()=>{
        /** @param {number} value */
        const u32 = value=>[0, 8, 16, 24].map(at=>(value >>> at) & 0xff);
        // Sleep(5000); ExitProcess(9)
        const child = buildExe({ imports: { 'KERNEL32.dll': ['Sleep', 'ExitProcess'] },
            code: ({ iat })=>[0x68, ...u32(5000), 0xff, 0x15, ...u32(iat('Sleep')),
                0x6a, 9, 0xff, 0x15, ...u32(iat('ExitProcess'))] });
        const app = await createApp({ executable: waitingParent('C:\\child.exe'),
            imagePath: 'C:\\parent.exe', files: [{ path: 'C:\\child.exe', bytes: child }],
            concurrency: 2 });
        const running = app.run({ timeoutMs: 40_000 });
        try
        {
            /** @type {any} */
            let there;
            while (!there?.diagnostics?.some((/** @type {any} */ layer)=>layer.name === 'cpu'
                && layer.metrics.frames !== undefined))
            {
                await new Promise(resolve=>setTimeout(resolve, 20));
                there = (await app.standing()).find((/** @type {any} */ one)=>one.worker);
            }
            const line = describeAway(scalars(there.diagnostics));
            assert.match(line, /^homes: (the process has none|\d+ frames away)/);
            const away = { frames: 1, cache: 2, placed: 3, taken: 0, free: 0, names: { bell: 3 } };
            assert.match(describeAway(scalars([{ name: 'cpu', metrics: { frames: { away,
                pages: { state: [] } } } }])), /^homes: 6 .* held by bell 3, cache 2, frames 1;/);
        }
        finally
        {
            app.stop();
            await running.catch(()=>{});
            await app.dispose();
        }
    });

test('allocation for a window of profiler frames', async()=>{
    const frames = Array.from({ length: 240 }, (_, index)=>({ index,
        notes: { interpreted: 2, gfxDone: 3, 'idle-gpu': 4, extra: 5 } }));
    const app = { log: { frames: ()=>frames } };
    const state = /** @type {any} */ ({ gaps: [], times: [], lastPresent: 0, firstPresent: 0 });
    const { heap } = await allocationPerCall(()=>{
        state.presents = 199;
        presentFrame(app, {}, state, {});
    }, { calls: 24 });
    assert.equal(state.frameRecords.size, 240);
    assert.deepEqual(state.frameRecords.get(1).notes, { interpreted: 2, instructions: 0,
        translateMs: 0, exits: 0, heapDelta: undefined, gfxDone: 3, 'idle-gpu': 4 });
    assert.ok(heap < 115000, `${heap} B/window`);
});

test('the final report waits for an executor that has not answered yet, and no longer than told',
    async()=>{
        const row = (/** @type {number} */ index, /** @type {boolean} */ waiting)=>(waiting
            ? { index, waiting, answer: 'not answered yet' } : { index, regions: 3 });
        const process = (/** @type {any[]} */ executors)=>
            [{ name: 'cpu', metrics: { executors } }];
        let asks = 0;
        // The second process's executor answers at the fourth ask.
        const answered = await executorsAnswered(async()=>[process([row(1, false)]), null,
            process([row(1, false), row(2, ++asks < 4)])], { forMs: 5000, everyMs: 1 });
        assert.deepEqual([asks, answered], [4, 0]);
        // One that answered as the run began, and is asked again, is waited for as well.
        asks = 0;
        await executorsAnswered(async()=>[process([{ index: 1, retired: 0,
            waiting: ++asks < 3 }])], { forMs: 5000, everyMs: 1 });
        assert.equal(asks, 3);
        // Four that take turns, one of them out at every look: each has answered meanwhile.
        const began = performance.now();
        /** @type {number[]} */
        const answeredAt = [];
        let looks = 0;
        assert.equal(await executorsAnswered(async()=>{
            answeredAt[looks++ % 4] = performance.now();
            return [process([0, 1, 2, 3].map(index=>({ index, waiting: index !== looks % 4,
                unanswered: null,
                answeredMsAgo: performance.now() - (answeredAt[index] ?? began - 60_000) })))];
        }, { forMs: 5000, everyMs: 1 }), 0);
        assert.equal(looks, 4, 'and those it had from before the wait are not enough');
        // Refused after it had answered once: the figures stay old, and it is an answer.
        assert.equal(await executorsAnswered(async()=>[process([{ index: 1, waiting: false,
            unanswered: 'not answered: LinkRecordRefused', answeredMsAgo: 60_000 }])],
        { forMs: 5000, everyMs: 1 }), 0);
        // One whose link refuses says so: that is an answer.
        assert.equal(await executorsAnswered(async()=>[process([{ index: 1,
            answer: 'not answered: LinkRecordRefused' }])], { forMs: 5000, everyMs: 1 }), 0);
        const from = performance.now();
        assert.equal(await executorsAnswered(async()=>[process([row(1, true)])],
            { forMs: 40, everyMs: 5 }), 1, 'the one that never answered');
        assert.ok(performance.now() - from >= 40);
        assert.equal(await executorsAnswered(async()=>[], { forMs: 5000, everyMs: 1 }), 0);
    });

for (const concurrency of [1, 2])
{
    test(`an idle machine sleeps as a player's and an input ends it, concurrency ${concurrency}`,
        { timeout: 5_000 }, async t=>{
            const run = await createMemory({ memory: { hot: 16 << 20 } });
            let turns = 0;
            const player = asPlayed({ run, concurrency, turn: async()=>{
                turns++;
                await new Promise(resolve=>setImmediate(resolve));
            } });
            t.after(async()=>{
                player.close();
                await run.close();
            });
            /** @type {any[]} */
            const heard = [];
            const input = { send: (/** @type {any} */ event)=>{
                heard.push(event);
            } };
            player.inputTo(input);
            const { pacing, cork } = player.options;
            assert.ok(pacing);
            assert.ok(cork?.config?.doorbell, 'the translation worker tells of its batches');
            const event = { kind: 'key', code: 'KeyA', down: true };
            // The ring's sleep blocks the thread: what comes in it comes from another.
            if (concurrency > 1)
            {
                input.send(event);
            }
            else
            {
                setTimeout(()=>input.send(event), 5);
            }
            let sleeps = 0;
            while (heard.length === 0)
            {
                sleeps++;
                await pacing.wait({ timer: true, sleep: true, deadlineMs: null, wakes: [] });
            }
            assert.deepEqual(heard, [event]);
            assert.ok(sleeps < 100, `${sleeps} waits until it was heard`);
            assert.ok(turns < 8, `${turns} trips to the event loop while it slept`);
        });
}

test('a report keeps what the engine says of the calls guest code hands to the host', async()=>{
    const app = await createApp({ executable: buildExe({ imports: { 'USER32.dll':
        ['GetForegroundWindow'], 'KERNEL32.dll': ['ExitProcess'] }, code: ()=>[0xf4] }) });
    try
    {
        const of = (/** @type {string} */ name)=>scalars(app.debug.tables())
            .find(layer=>layer.name === name)?.metrics ?? {};
        assert.deepEqual(Object.keys(of('win32').looks ?? {}),
            ['found', 'filtered', 'timed', 'emptied']);
        assert.deepEqual(Object.keys(of('audio').inGuest ?? {}), ['cursors', 'statuses', 'unlocks',
            'off', 'asleep', 'offStack', 'stale', 'arguments', 'locked', 'other']);
        assert.equal(typeof (/** @type {any} */ (of('kernel').sync))?.waits, 'string');
        assert.equal(typeof of('kernel').contended, 'string', 'who waits for whom at a mutex');
        // Nested, so the report takes it from the tables themselves.
        const { guestHeld } = app.debug.tables('win32')[0].metrics;
        assert.match(describeGuestHeld(guestHeld), /by owner: [1-9].*image .* at 0x/);
    }
    finally
    {
        await app.dispose();
    }
});

test('the report keeps what an executor said of itself, the one that answered nothing too', ()=>{
    const remote = { index: 1, retired: ()=>5, waits: ()=>null, brief: ()=>({ agoMs: 9 }),
        // At work: its answer never comes.
        diagnostics: ()=>new Promise(()=>{}) };
    const instance = { figures: null, remoteFigures: new Map(), remoteAnswered: new Map(),
        remoteUnanswered: new Map(), remoteAsked: new Map() };
    const kept = executorKept(executorRow(instance, remote));
    assert.equal(kept.cork, null);
    assert.match(String(kept.answer), /^not answered yet/);
    assert.deepEqual(kept.brief, { agoMs: 9 });
});

test('a report keeps the whole table of the pages held: one with a counter more than it took was'
    + ' left out, and said to be not measured', ()=>{
    const pageHolds = createPageHolds({ close: ()=>true, open: ()=>{}, lost: ()=>{} }).figures();
    const [memory] = scalars([{ name: 'memory', status: 'ready', metrics: { pageHolds } }]);
    assert.deepEqual(memory.metrics.pageHolds, pageHolds);
});
