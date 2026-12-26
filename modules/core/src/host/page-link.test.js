/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { pagePacing } from '../app.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { linkable, openEngineEnd, openPageEnd, placePageLink } from './page-link.js';
import { liesIn } from '../system/buffer-now.js';

test('making a reply plain visits each nested field once and only replaces changed branches', ()=>{
    let reads = 0;
    const kept = { table: Uint8Array.of(3), by: new Map([['n', new Set([1])]]) };
    const leaf = { get count(){ reads++; return 3n; } };
    const source = { kept, nested: [[{ leaf }]], ignored: ()=>{} };
    const made = /** @type {any} */ (linkable(source));
    assert.equal(reads, 1);
    assert.deepEqual(made, { kept, nested: [[{ leaf: { count: 3 } }]] });
    assert.equal(made.kept, kept);
    assert.equal(linkable(kept), kept);
    assert.equal(typeof source.ignored, 'function');
    assert.equal(source.nested[0][0].leaf, leaf);
});

test('values made plain keep map and set order, explicit nulls and own fields', ()=>{
    const fields = { a: 2, b: undefined, c: ()=>{}, d: null, e: 4n };
    const keys = new Map();
    keys.set(1, 'one').set(2n, 'two').set(3, 'three');
    const values = new Set([1, 2n, undefined, 3]);
    const array = [1, undefined, 3n, Symbol()];
    assert.deepEqual(linkable({ fields, keys, values, array }), {
        fields: { a: 2, d: null, e: 4 },
        keys: new Map([[1, 'one'], [2, 'two'], [3, 'three']]),
        values: new Set([1, 2, null, 3]), array: [1, null, 3, null],
    });
    assert.deepEqual([...keys.keys()], [1, 2n, 3]);
    assert.deepEqual([...values], [1, 2n, undefined, 3]);
    assert.equal(typeof array[2], 'bigint');
});

test('what the engine tells reaches the page in order on the run\'s link, a value the codec'
    + ' refuses made plain as a clone\'s refusal was', async()=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    const memory = placePageLink(run);
    const inRun = liesIn(memory.a.words, run.memory)
        && liesIn(memory.a.out.data, run.memory);
    assert.ok(inRun, 'the link lies in the run\'s memory');
    const engine = openEngineEnd(memory.a, {});
    // Told before the page opened its end: kept in the ring until it does.
    engine.event('early', { n: 1 });
    /** @type {[string, unknown][]} */
    const heard = [];
    const page = openPageEnd(memory.b, (name, payload)=>{
        heard.push([name, payload]);
    });
    engine.event('frame', { width: 640, height: 480, presented: 2 });
    engine.event('bytes', { bytes: Uint8Array.of(1, 2, 3) });
    engine.event('failed', new Error('gone'));
    engine.event('floats', { samples: new Float32Array([0.5]) });
    engine.event('kept', { names: new Set(['a']), by: new Map([['b', 2]]) });
    for (let turn = 0; turn < 200 && heard.length < 6; turn++)
    {
        await new Promise(resolve=>setTimeout(resolve, 1));
    }
    engine.close();
    page.close();
    assert.deepEqual(heard.map(([name])=>name),
        ['early', 'frame', 'bytes', 'failed', 'floats', 'kept']);
    assert.deepEqual(heard[1][1], { width: 640, height: 480, presented: 2 });
    assert.deepEqual([.../** @type {any} */ (heard[2][1]).bytes], [1, 2, 3]);
    assert.deepEqual(heard[3][1], { name: 'Error', message: 'gone' });
    assert.deepEqual(heard[4][1], { samples: [0.5] });
    assert.deepEqual(heard[5][1], { names: new Set(['a']), by: new Map([['b', 2]]) },
        'a Map and a Set cross as themselves');
});

test('a burst of events longer than the ring crosses whole, none refused; one after the link'
    + ' closed is no loss', async()=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    /** @type {string[]} */
    const said = [];
    const memory = placePageLink(run);
    const engine = openEngineEnd(memory.a, {}, text=>said.push(text));
    /** @type {number[]} */
    const heard = [];
    const page = openPageEnd(memory.b, (_name, payload)=>{
        heard.push(/** @type {number} */ (payload));
    }, text=>said.push(text));
    // Told, never waiting for an answer: no bound on the calls waiting refuses any. The
    // engine's thread waits for room as the page reads, here on a worker's behalf by the
    // page's pump between the engine's sends.
    const burst = 4200;
    for (let i = 0; i < burst; i++)
    {
        engine.event('e', i);
        if (i % 512 === 0)
        {
            page.pump();
        }
    }
    for (let turn = 0; turn < 500 && heard.length < burst; turn++)
    {
        await new Promise(resolve=>setTimeout(resolve, 1));
    }
    assert.equal(heard.length, burst, 'every event, in order');
    assert.ok(heard.every((n, i)=>n === i));
    assert.equal(engine.figures().eventsLost, 0);
    assert.deepEqual(said, []);
    engine.close();
    page.close();
    engine.event('after', 0);
    assert.equal(engine.figures().eventsLost, 0, 'what the close fails is not a loss');
});

test('an event and an answer longer than the page gathers a record in reach it whole, and the'
    + ' run\'s memory they crossed in comes back', async()=>{
    const run = await createMemory({ memory: { hot: 16 << 20 } });
    /** @type {string[]} */
    const said = [];
    const memory = placePageLink(run);
    // A report of a game runs past the 256 KiB the page gathers a record in.
    const report = { tables: Array.from({ length: 20000 }, (_, i)=>({ name: `table ${i}` })) };
    const engine = openEngineEnd(memory.a, { engine: { request: ()=>report } },
        text=>said.push(text), run);
    /** @type {any[]} */
    const heard = [];
    const page = openPageEnd(memory.b, (_name, payload)=>{
        heard.push(payload);
    }, text=>said.push(text));
    const free = ()=>run.figures().pages.free;
    const before = free();
    engine.event('report', report);
    assert.deepEqual(await page.call('engine', 'request', ['report', []]), report,
        'answered whole');
    for (let turn = 0; turn < 500 && (heard.length < 1 || free() !== before); turn++)
    {
        await new Promise(resolve=>setTimeout(resolve, 1));
    }
    assert.deepEqual(heard, [report], 'told whole');
    assert.equal(free(), before, 'the engine recovered every arena page');
    assert.deepEqual(said, []);
    engine.close();
    page.close();
});

test('single-thread waits hear page input before and during sleep', async t=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    const memory = placePageLink(run);
    let received = 0;
    const engine = openEngineEnd(memory.a, { engine: { input: ()=>{ received++; } } });
    const page = openPageEnd(memory.b, ()=>{});
    t.after(async()=>{
        engine.close();
        page.close();
        await run.close();
    });
    const pacing = pagePacing({ macrotask: async()=>assert.fail('busy turn'),
        hidden: ()=>true, inbound: engine.link, lookMs: Infinity,
        nap: async()=>assert.fail('a timer cannot deliver input') });
    const idle = { timer: true, sleep: true, deadlineMs: null, wakes: [] };
    page.tell('engine', 'input', []);
    await pacing.wait(idle);
    assert.equal(received, 1);
    const sleeping = pacing.wait(idle);
    page.tell('engine', 'input', []);
    await sleeping;
    engine.link.pump();
    assert.equal(received, 2);
    await pacing.wait({ ...idle, wakes: [Promise.resolve()] });
    await assert.rejects(pacing.wait({ ...idle, wakes: [Promise.reject(Error('lost'))] }), /lost/);
    const closing = pacing.wait(idle);
    engine.close();
    await closing;
});

test('seeded page events match a separate handle check and plain conversion', async t=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    const memory = placePageLink(run);
    const engine = openEngineEnd(memory.a, {});
    /** @type {unknown[]} */
    const heard = [];
    const page = openPageEnd(memory.b, (name, value)=>heard.push([name, value]));
    t.after(()=>{
        engine.close();
        page.close();
    });
    let seed = 0x7e35;
    const next = ()=>(seed = Math.imul(seed, 1664525) + 1013904223 >>> 0);
    const handle = new SharedArrayBuffer(8);
    for (let i = 0; i < 256; i++)
    {
        const n = next() >>> 16;
        const leaves = [n, BigInt(n), Float32Array.of(n), new Error(String(n)),
            { toJSON: ()=>n }, new Set([BigInt(n)]), handle, new Uint8Array(handle)];
        const fields = Array.from({ length: 1 + (next() >>> 30) }, ()=>leaves[next() >>> 29]);
        const payload = { id: i, rows: fields.map(value=>({ value })) };
        const shared = fields.some(field=>field === handle
            || (ArrayBuffer.isView(field) && field.buffer === handle));
        const plain = fields.map(field=>{
            if (field instanceof Error)
            {
                return { name: field.name, message: field.message };
            }
            if (field instanceof Set)
            {
                return new Set([n]);
            }
            return field instanceof Float32Array ? [n] : n;
        });
        const expected = { id: i, rows: plain.map(value=>({ value })) };
        if (!shared)
        {
            assert.deepEqual(linkable(payload), expected);
        }
        assert.equal(engine.event('row', payload), !shared);
        page.pump();
        assert.deepEqual(heard.splice(0), shared ? [] : [['row', expected]]);
    }
    assert.deepEqual(engine.figures(), { eventsLost: 0, lastLost: '' });
});

test('the bytes of an event are its hearer\'s to keep, whatever is told after it', async t=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    const memory = placePageLink(run);
    const engine = openEngineEnd(memory.a, {});
    /** @type {any[]} */
    const heard = [];
    const page = openPageEnd(memory.b, (_name, payload)=>heard.push(payload));
    t.after(async()=>{
        engine.link.close();
        page.close();
        await run.close();
    });
    const picture = (/** @type {number} */ of)=>({ cursor: { bgra: new Uint8Array(4096).fill(of) } });
    // One at a time: each takes the room the one before gave back.
    for (let of = 1; of < 5; of++)
    {
        engine.event('cursor', picture(of));
        while (heard.length < of)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
    }
    assert.deepEqual(heard, [1, 2, 3, 4].map(picture));
});
