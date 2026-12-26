/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { receiveResult } from '../process/result.js';
import { openProcessWorker } from './process-worker.js';
import { plainOf } from '../process/report.js';
import { processDisplay, sendFrames } from '../layers/graphics/remote/pictures.js';
import { testCache } from '../layers/cache/testing.fixture.js';
import { createLinkMemory, createMemory, linkBytes } from '@bottlify/cellar';

test('a live report reuses plain tables and normalizes only changed branches', ()=>{
    const row = { name: 'cpu', metrics: { n: 1 } };
    const tables = [row, row];
    assert.equal(plainOf(()=>tables), tables);
    const changed = { tables, bad: [undefined, Symbol(), NaN, -0, Infinity], skip: ()=>0,
        at: new Date(0), widths: new Uint16Array([2, 4]), custom: { toJSON: (
            /** @type {string} */ key)=>key } };
    const report = plainOf(()=>changed);
    assert.equal(report.tables, tables);
    assert.deepEqual(report, { tables, bad: [null, null, null, 0, null],
        at: '1970-01-01T00:00:00.000Z', widths: { 0: 2, 1: 4 }, custom: 'custom' });
    assert.equal(changed.bad[0], undefined);
    const metrics = { ['__proto__']: 'metric', get count(){ return 12; } };
    const kept = plainOf(()=>metrics);
    assert.deepEqual(kept, { ['__proto__']: 'metric', count: 12 });
    assert.equal(Object.getOwnPropertyDescriptor(kept, 'count')?.get, undefined);
    const loop = { back: /** @type {any} */ (null) };
    loop.back = loop;
    assert.equal(plainOf(()=>loop), null);
});

test('the final report survives disposal and reads metrics once', ()=>{
    let reads = 0;
    const source = [{ counters: [1, 2], get used(){ return ++reads; } }];
    const snapshot = plainOf(()=>source, undefined, true);
    source[0].counters.length = 0;
    source.length = 0;
    assert.deepEqual(snapshot, [{ counters: [1, 2], used: 1 }]);
    assert.equal(reads, 1);
});

test('a report that cannot be read as data says why, rather than nothing', ()=>{
    assert.deepEqual(plainOf(()=>[{ name: 'cpu', metrics: { n: 1 } }]),
        [{ name: 'cpu', metrics: { n: 1 } }]);
    assert.equal(plainOf(()=>{
        throw new Error('no such table');
    }), null);
    assert.deepEqual(plainOf(()=>{
        throw new Error('blocks.decoded is not a function');
    }, message=>[{ name: 'diagnostics', status: 'error', metrics: { error: message } }]),
    [{ name: 'diagnostics', status: 'error',
        metrics: { error: 'blocks.decoded is not a function' } }]);
    assert.equal(plainOf(()=>({ big: 1n })), null, 'a BigInt does not cross as JSON');
});

test('a process\'s frames are held in the run\'s cache, read in place by the run\'s thread, '
    + 'and let go of once it says it took them; one with no room is said', async t=>{
    const run = await createMemory({ memory: { hot: 32 << 20 } });
    t.after(()=>run.close());
    /** @type {Uint8Array[]} */
    const written = [];
    const device = {
        createTexture: ()=>({ createView: ()=>({}), destroy: ()=>{} }),
        // WebGPU copies the data as the call is made: so does this.
        queue: { writeTexture: (/** @type {any} */ _texture, /** @type {Uint8Array} */ data)=>{
            written.push(data.slice());
        } },
    };
    const before = run.figures().places;
    const end = processDisplay(run, device, ()=>{});
    const shape = { capacity: 4096, stash: 4096 };
    const at = run.place(linkBytes(shape));
    const pair = createLinkMemory({ ...shape, memory: run.memory, at });
    const sending = run.link(pair.a, {});
    const showing = run.link(pair.b, { surfaces: end.handlers });
    const cache = await testCache({ budget: 1 << 16, segmentBytes: 1 << 16, memory: run.arena });
    /** @type {string[]} */
    const lost = [];
    const display = sendFrames(sending, run.memory, end.at, cache.space('frames').hold ?? null,
        detail=>lost.push(detail));
    try
    {
        const frames = 40;
        const length = 64 * 64 * 4;
        for (let frame = 0; frame < frames; frame++)
        {
            const pixels = display.bytes(length) ?? assert.fail(`no room for frame ${frame}`);
            assert.ok(pixels.buffer instanceof SharedArrayBuffer, 'the cache\'s memory');
            pixels.fill(frame);
            display.send({ pixels, width: 64, height: 64, bytesPerRow: 256,
                format: 'bgra8unorm' });
            showing.pump();
        }
        const drained = sending.call('surfaces', 'drain', []);
        showing.pump();
        sending.pump();
        assert.equal(await drained, frames);
        assert.equal(written.length, frames);
        assert.ok(written.every((bytes, frame)=>bytes.length === length
            && bytes.every(byte=>byte === frame)), 'each frame shown with its own bytes');
        assert.deepEqual(display.figures(), { held: 0, refused: 0 },
            'every frame answered, none held');
        cache.idle(0);
        assert.equal(cache.keeper.under('frames/').bodies, 0, 'the memory the cache\'s again');
        assert.equal(lost.length, 0, 'nothing lost');
        // Frames never answered hold their memory: past the segment, a frame is not sent.
        const paused = processDisplay(run, device, ()=>{});
        const stuck = sendFrames(sending, run.memory, paused.at, cache.space('stuck').hold ?? null,
            detail=>lost.push(detail));
        let refusedAt = -1;
        for (let frame = 0; frame < 8 && refusedAt < 0; frame++)
        {
            const pixels = stuck.bytes(length);
            if (pixels === null)
            {
                refusedAt = frame;
                break;
            }
            stuck.send({ pixels, width: 64, height: 64, bytesPerRow: 256, format: 'bgra8unorm' });
        }
        assert.ok(refusedAt > 0, `refused once the segment was full (${refusedAt})`);
        paused.dispose();
        assert.equal(lost.length, 1, 'said once');
    }
    finally
    {
        sending.close();
        showing.close();
        await Promise.all([sending.whenReleased(), showing.whenReleased()]);
        run.give(at);
        end.dispose();
        assert.deepEqual(run.figures().places, before);
    }
});

test('a process that fails during startup reports it over its link', async t=>{
    const run = await createMemory({ memory: { hot: 32 << 20 }, threads: 2 });
    const worker = await openProcessWorker();
    t.after(()=>run.close());
    /** @type {(report: any) => void} */
    let result = ()=>{};
    const promise = new Promise((resolve, reject)=>{
        result = resolve;
        worker.onMessage(data=>{
            if (data?.type === 'failed')
            {
                reject(new Error('startup failure was posted outside the link'));
            }
        });
        worker.onLost(reason=>reject(new Error(reason)));
    });
    const received = receiveResult(()=>link, report=>result(report));
    const { link } = await run.attach(worker.raw, { extra: { options: {}, cache: null },
        handlers: { process: { result: received.result } } });
    const serving = link.serve();
    try
    {
        const failed = await promise;
        assert.match(failed.message, /started without the run/);
        assert.equal(failed.memoryRefused, false);
        assert.equal(failed.diagnostics, null);
    }
    finally
    {
        await run.end(worker.raw);
        await serving;
    }
});
