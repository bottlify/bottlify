/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerAwait } from '../../../../../../../tools/fixtures/allocation.mjs';
import { createMemory } from '@bottlify/cellar';
import { TIMED_PASSES, createGpuTimer } from './gputime.js';

const run = await createMemory({ memory: { hot: 4 << 20 } });
after(()=>run.close());

/**
 * A device whose resolved timestamps are what `stamps` says, in nanoseconds.
 *
 * @param {bigint[]} stamps @param {boolean} [stamping]
 */
function device(stamps, stamping = true){
    /** @type {any[]} */
    const calls = [];
    return {
        calls,
        features: new Set(stamping ? ['timestamp-query'] : []),
        createQuerySet: (/** @type {any} */ descriptor)=>({ descriptor, destroy(){} }),
        createBuffer: (/** @type {any} */ descriptor)=>({
            descriptor,
            mapAsync: ()=>Promise.resolve(),
            getMappedRange: ()=>BigInt64Array.from(stamps).buffer,
            unmap(){},
            destroy(){},
        }),
        encoder: {
            resolveQuerySet: (/** @type {any[]} */ ...args)=>calls.push(['resolve', ...args]),
            copyBufferToBuffer: (/** @type {any[]} */ ...args)=>calls.push(['copy', ...args]),
        },
    };
}

test('each pass of a frame is timed by the GPU and summed by the surface it drew into', async()=>{
    const gpu = device([1000000n, 3000000n, 3000000n, 3500000n]);
    const timer = createGpuTimer({ run, device: gpu });
    const frame = /** @type {any} */ (timer.frame());
    const first = frame.pass('scene 800x600');
    assert.equal(first.beginningOfPassWriteIndex, 0);
    const set = first.querySet;
    const second = frame.pass('shadow 128x128');
    assert.equal(second.endOfPassWriteIndex, 3);
    assert.equal(set, second.querySet, 'one set a frame');
    frame.resolve(gpu.encoder);
    assert.deepEqual(gpu.calls.map(call=>call[0]), ['resolve', 'copy']);
    frame.settle();
    await new Promise(resolve=>setTimeout(resolve, 0));
    const stats = /** @type {any} */ (timer.stats());
    assert.equal(stats.frames, 1);
    timer.dispose();
    assert.equal(stats.gpuMs, 2.5);
    assert.deepEqual(stats.byLabel, [{ label: 'scene 800x600', passes: 1, ms: 2 },
        { label: 'shadow 128x128', passes: 1, ms: 0.5 }]);
});

test('a device that cannot stamp says so, and times nothing', ()=>{
    const timer = createGpuTimer({ run, device: device([], false) });
    assert.equal(timer.frame(), null);
    assert.deepEqual(timer.stats(), { available: false });
    assert.equal(createGpuTimer({ device: device([]) }).available, false);
    assert.equal(createGpuTimer({ run, device: device([]),
        enabled: false }).available, false);
});

test('the device can draw without waiting for space for pass times', ()=>{
    let asked = false;
    const timer = createGpuTimer({ device: device([]), run: {
        memory: run.memory,
        place(bytes, options){
            asked = true;
            assert.equal(options?.wait, false);
            return -1;
        },
        give: ()=>assert.fail('no history was placed'),
    } });
    assert.ok(asked);
    assert.deepEqual(timer.stats(), { available: false });
    assert.equal(timer.frame(), null);
    timer.dispose();
});

test('a frame past the slots times its first passes and leaves the rest untimed', ()=>{
    const timer = createGpuTimer({ run, device: device([]) });
    const frame = /** @type {any} */ (timer.frame());
    for (let pass = 0; pass < TIMED_PASSES; pass++)
    {
        assert.ok(frame.pass(`p${pass}`));
    }
    assert.equal(frame.pass('one too many'), undefined);
    timer.dispose();
});

test('a pass is timed from the end of the one before, and one with no time is counted apart',
    async()=>{
        // The first pass's beginning was left unwritten, as some drivers leave
        // it; the third ends before the second did.
        const gpu = device([0n, 5000000n, 1n, 8000000n, 2n, 6000000n]);
        const timer = createGpuTimer({ run, device: gpu });
        const frame = /** @type {any} */ (timer.frame());
        frame.pass('unwritten');
        frame.pass('fine');
        frame.pass('backwards');
        frame.resolve(gpu.encoder);
        frame.settle();
        await new Promise(resolve=>setTimeout(resolve, 0));
        const stats = /** @type {any} */ (timer.stats());
        timer.dispose();
        assert.equal(stats.unpaired, 2);
        assert.equal(stats.gpuMs, 3, 'from the end of the first to the end of the second');
        assert.deepEqual(stats.byLabel.map((/** @type {any} */ entry)=>entry.label), ['fine']);
        assert.deepEqual(stats.lastUnpaired, ['backwards', '8000000', '6000000']);
    });

test('the pass history lies in the run and a late map cannot write a released room', async()=>{
    const gpu = device([]);
    let place = -1;
    let released = 0;
    /** @type {Uint8Array} */
    let bytes = new Uint8Array(0);
    const timer = createGpuTimer({
        run: {
            memory: run.memory,
            place(length, options){
                place = run.place(length, options);
                bytes = new Uint8Array(run.memory.buffer, place, length);
                return place;
            },
            give(at){
                assert.equal(at, place);
                released++;
                bytes.fill(0x55);
            },
        },
        device: { ...gpu, createBuffer: (/** @type {any} */ descriptor)=>({
            ...gpu.createBuffer(descriptor),
            mapAsync: ()=>Promise.reject(new Error('destroyed')),
        }) },
    });
    try
    {
        assert.ok(bytes.some(byte=>byte !== 0), 'the table header is in the room');
        const frame = /** @type {any} */ (timer.frame());
        frame.pass('last');
        frame.resolve(gpu.encoder);
        frame.settle();
        timer.dispose();
        timer.dispose();
        await Promise.resolve();
        assert.equal(released, 1);
        assert.ok(bytes.every(byte=>byte === 0x55));
    }
    finally
    {
        run.give(place);
    }
});

test('a stream of passes maps batches in one pair of device buffers', async()=>{
    const gpu = device([]);
    const stamps = new BigInt64Array(TIMED_PASSES * 2 * 8);
    for (let at = 0; at < stamps.length; at += 2)
    {
        stamps[at] = 1000000n;
        stamps[at + 1] = 2000000n;
    }
    let buffers = 0;
    let sets = 0;
    let maps = 0;
    let destroyed = 0;
    const destroy = ()=>{ destroyed++; };
    const timer = createGpuTimer({ run, device: {
        features: gpu.features,
        createQuerySet(){
            sets++;
            return { destroy };
        },
        createBuffer(){
            buffers++;
            return {
                mapAsync(){
                    maps++;
                    return Promise.resolve();
                },
                getMappedRange: ()=>stamps.buffer, unmap(){}, destroy,
            };
        },
    } });
    const encoder = { resolveQuerySet(){}, copyBufferToBuffer(){} };
    const turn = Promise.resolve();
    let sent = 0;
    const draw = ()=>{
        const frame = /** @type {any} */ (timer.frame());
        frame.pass('scene');
        frame.resolve(encoder);
        frame.settle();
        sent++;
        return turn;
    };
    const made = await bytesPerAwait(draw);
    const stats = /** @type {any} */ (timer.stats());
    assert.equal(stats.gpuMs, stats.frames);
    assert.ok(sent - stats.frames < 8);
    assert.equal(stats.recent.length, 8);
    timer.dispose();
    assert.equal(destroyed, 3);
    assert.equal(sets, 1);
    assert.equal(buffers, 2);
    assert.ok(maps <= sent / 4);
    assert.ok(made < 220, `${made} bytes a timed frame`);
});

test('a short last batch lands after an idle spell, even after a failed map', async()=>{
    const gpu = device([0xfffffffen, 0x100000002n]);
    let maps = 0;
    const timer = createGpuTimer({ run, device: {
        ...gpu,
        createBuffer(/** @type {any} */ descriptor){
            return { ...gpu.createBuffer(descriptor),
                mapAsync: ()=>++maps === 1 ? Promise.reject(new Error('lost'))
                    : Promise.resolve() };
        },
        createCommandEncoder: ()=>({ ...gpu.encoder, finish(){} }),
        queue: { submit(){} },
    } });
    for (const label of ['lost', 'shown'])
    {
        const frame = /** @type {any} */ (timer.frame());
        frame.pass(label, 320, 200);
        frame.resolve(gpu.encoder);
        frame.settle();
        await Promise.resolve();
    }
    await new Promise(resolve=>setTimeout(resolve, 300));
    const stats = /** @type {any} */ (timer.stats());
    timer.dispose();
    assert.equal(stats.untimed, 1);
    assert.equal(stats.frames, 1);
    assert.deepEqual(stats.recent, [[{ label: 'shown 320x200', ms: 4 / 1e6 }]]);
});
