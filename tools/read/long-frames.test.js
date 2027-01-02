/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { activityOf, along, during, moreDone, slicesOf, summed, threadOf, timeline }
    from './long-frames.mjs';

const CORE = 'http://x/src/layers/';
const CORK = 'http://x/modules/cork/src/';
/** @param {string} name @param {string} [url] */
const f = (name, url = '')=>({ name, url });
const TURN = [f('runOnce', `${CORE}kernel/internal/threads.js`),
    f('run', 'http://x/src/process/controller.js')];
const GUEST = [f('r00401000', 'wasm://wasm/1'), ...TURN];

test('a sample is counted under one activity, by its innermost frame that says one', ()=>{
    const rows = /** @type {[any[], string][]} */ ([
        [[f('(garbage collector)'), ...GUEST], 'collection'],
        [[f('(idle)')], 'event loop: idle'],
        [[f('(program)')], 'browser: no function of ours'],
        [GUEST, 'guest: translated'],
        [[f('run_integer', 'wasm://wasm/2'), ...TURN], 'guest: interpreted'],
        [[f('wasm-function[3]', 'wasm://wasm/interp-wasm.wasm-0006'), ...TURN],
            'guest: interpreted'],
        // A helper in a translated module has no name.
        [[f('wasm-function[6]', 'wasm://wasm/0027f22a'), ...GUEST], 'guest: translated'],
        [[f('hashOf', `${CORK}hash.js`), f('formRegion', `${CORK}region.js`), ...TURN],
            'translator: forming'],
        [[f('leb', `${CORK}wasm/encode.js`), ...TURN], 'translator: emitting'],
        [[f('evaluate', `${CORK}ir.js`), f('interpret', `${CORK}interp.js`), ...TURN],
            'guest: interpreted'],
        [[f('decodeAt', `${CORK}decode/decoder.js`), f('run', `${CORK}region.js`), ...TURN],
            'translator: forming'],
        [[f('js-to-wasm:iii:i'), f('enterRegion', `${CORK}emit/region.js`), ...TURN],
            'engine: entering translated code'],
        [[f('Instance'), f('instantiate', `${CORK}runtime/modules.js`), ...TURN],
            'translator: instantiating'],
        [[f('copyWords', 'http://x/src/system/words.js'), f('glDrawElements', `${CORE}graphics/gl.js`),
            f('call', `${CORE}bridge/internal/dispatch.js`),
            f('cross', `${CORE}bridge/internal/dispatch.js`), ...GUEST],
        'host call: glDrawElements gl.js'],
        [[f('sleepFor', 'http://x/cellar/src/bell.js'), f('waitFor', 'http://x/cellar/src/bell.js'),
            f('fence', `${CORE}graphics/channel.js`), f('glFinish', `${CORE}graphics/gl.js`),
            f('cross', `${CORE}bridge/internal/dispatch.js`), ...GUEST], 'wait: fence channel.js'],
        [[f('pump', `${CORE}audio/output/pump.js`), f('run', 'http://x/src/process/controller.js')],
            'engine: pump pump.js'],
        [[f('crc32', 'http://x/src/system/hash.js'), f('handler', `${CORE}win32/kernel32/files.js`),
            f('cross', `${CORE}bridge/internal/dispatch.js`), ...GUEST], 'host call: crc32 hash.js'],
        [[f('playRing', `${CORE}graphics/commands.js`), f('drain', `${CORE}graphics/exports.js`),
            f('atOnce.<computed>', `${CORE}graphics/exports.js`),
            f('cross', `${CORE}bridge/internal/dispatch.js`), ...GUEST],
        'host call: drain exports.js'],
        [[f('fill', 'http://x/cellar/src/frames.js'), f('makeRoom', 'http://x/cellar/src/frames.js'),
            f('faultIn', `${CORE}cpu/internal/cork-host.js`), ...TURN],
        'paging: making room for a page'],
        [[f('now', `${CORE}cpu/internal/cork-host.js`), ...TURN], 'engine: the loop itself'],
    ]);
    for (const [stack, activity] of rows)
    {
        assert.equal(activityOf(stack), activity);
    }
});

/** Ten samples a millisecond apart from 100 ms on the frames' clock, 5000 on the profile's. */
const profile = ()=>({
    startTime: 5_000_000,
    bottlifyAnchor: 109,
    nodes: [
        { id: 1, callFrame: { functionName: '(root)', url: '' }, children: [2, 3, 5] },
        { id: 2, callFrame: { functionName: 'r00401000', url: 'wasm://wasm/1' } },
        { id: 3, callFrame: { functionName: 'step', url: `${CORK}runtime/forming.js` },
            children: [4] },
        { id: 4, callFrame: { functionName: 'emitBatch', url: `${CORK}runtime/emit-built.js` } },
        { id: 5, callFrame: { functionName: '__bottlifyAnchor__', url: '' } },
    ],
    samples: [2, 2, 3, 4, 4, 4, 2, 2, 2, 5],
    timeDeltas: [0, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000],
});

test('the frames\' clock is laid over the profile by its anchor, and a stretch is cut to its'
    + ' edges', ()=>{
    const line = /** @type {any} */ (timeline(profile()));
    assert.equal(line.at[0], 100);
    assert.deepEqual(during(line, 101.5, 105), [['translator: emitting', 2],
        ['translator: forming', 1], ['guest: translated, a function\'s first run', 0.5]]);
    assert.deepEqual(during(line, 106, 109), [['guest: translated', 3]], 'met before');
    assert.equal(typeof timeline({ ...profile(), bottlifyAnchor: undefined }), 'string',
        'a profile with no anchor is not measured, not zero');
});

test('a long frame\'s cause is what it had beyond an ordinary one', ()=>{
    const line = /** @type {any} */ (timeline(profile()));
    const { long, count, rows } = summed(line, [{ startedAt: 100, ms: 2 },
        { startedAt: 102, ms: 5 }, { startedAt: 107, ms: 2 }], 4);
    assert.equal(count, 3);
    assert.equal(long.length, 1);
    assert.deepEqual(rows.map(row=>[row.name, row.ms, row.ordinary, row.first]), [
        ['translator: emitting', 3, 0, 1],
        ['translator: forming', 1, 0, 0],
        ['guest: translated', 1, 1, 0],
    ]);
});

test('the slices are read from the journal, each back from its end', ()=>{
    assert.deepEqual(slicesOf('90.0 DEBUG kernel main resumed from a wait with 0\n'
        + '120.5 DEBUG kernel.slice thread 7 held 20500 us, 1234 instructions from 401a2c\n'),
    [{ startedAt: 100, ms: 20.5, thread: 'thread 7', instructions: 1234, from: '401a2c' }]);
});

test('where the program waits for an answer, a frame is named by the thread that owes it', ()=>{
    /** A line of samples a millisecond long from 100 ms. @param {string[]} activity */
    const line = activity=>({ at: Float64Array.from(activity, (_, k)=>100 + k),
        ms: new Float64Array(activity.length).fill(1), activity });
    const asks = 'wait: waitForAnswer executor.worker.js';
    const sleeps = 'wait: runSharedTurn threads.js';
    const program = line(['guest: translated', asks, asks, asks, 'wait: idle run-link.js', asks]);
    const engine = line([sleeps, 'host call: glDrawElements gl.js', sleeps, sleeps, sleeps,
        'collection']);
    const graphics = line(['engine: goOn ring.js', 'engine: goOn ring.js', 'event loop: idle',
        'engine: goOn ring.js', 'event loop: idle', 'event loop: idle']);
    const joined = along(program, engine, graphics);
    assert.deepEqual(during(joined, 100, 106).map(([name, ms])=>[name, ms]).sort(), [
        ['guest: translated', 1],
        ['the engine\'s thread, asked: collection', 1],
        ['the engine\'s thread, asked: host call: glDrawElements gl.js', 1],
        ['the program waits: an answer on its way', 1],
        ['the program waits: graphics at work', 1],
        ['the program waits: no thread seen here at work', 1],
    ]);
    // Samples of two threads do not fall together: each piece goes to who was at work in it.
    const between = { ...engine, at: engine.at.map(at=>at + 0.25) };
    assert.equal(during(along(program, between, graphics), 101, 102)
        .find(([name])=>/glDraw/.test(name))?.[1], 0.75);
    assert.equal(along(program, null, null), program, 'one thread is its own line');
});

test('a thread is known by what it ran', ()=>{
    /** @param {...[string, string]} frames */
    const of = (...frames)=>({ nodes: frames.map(([functionName, url])=>
        ({ callFrame: { functionName, url } })) });
    assert.equal(threadOf(of(['runOnce', `${CORE}kernel/internal/threads.js`],
        ['goOn', `${CORE}graphics/remote/ring.js`])), 'engine');
    assert.equal(threadOf(of(['serve', 'http://x/src/host/executor.worker.js'])), 'program');
    assert.equal(threadOf(of(['goOn', `${CORE}graphics/remote/ring.js`])), 'graphics');
    assert.equal(threadOf(of(['receive', 'http://x/translator.worker.js'])), 'other');
});

test('a long frame whose instructions grew with its time is the program\'s own work', ()=>{
    const frames = [10, 10, 10, 10, 40, 40].map((ms, k)=>({ startedAt: k * 10, ms,
        notes: { instructions: k === 4 ? 4_000_000 : 1_000_000 } }));
    assert.deepEqual(moreDone(frames, 33), { long: 2, more: 1 });
    assert.equal(moreDone(frames.map(({ startedAt, ms })=>({ startedAt, ms })), 33), null,
        'not measured');
});
