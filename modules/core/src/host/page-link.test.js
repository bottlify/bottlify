/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { openEngineEnd, openPageEnd, placePageLink } from './page-link.js';

test('what the engine tells reaches the page in order on the run\'s link, a value the codec'
    + ' refuses made plain as a clone\'s refusal was', async()=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    const memory = placePageLink(run);
    const inRun = memory.a.words.buffer === run.memory.buffer
        && memory.a.out.data.buffer === run.memory.buffer;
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
    const held = ()=>run.figures().places.small.used + run.figures().places.runBytes;
    const before = held();
    engine.event('report', report);
    assert.deepEqual(await page.call('engine', 'request', ['report', []]), report,
        'answered whole');
    for (let turn = 0; turn < 500 && (heard.length < 1 || held() !== before); turn++)
    {
        await new Promise(resolve=>setTimeout(resolve, 1));
    }
    assert.deepEqual(heard, [report], 'told whole');
    assert.equal(held(), before, 'every place given back, by the page through the engine');
    assert.deepEqual(said, []);
    engine.close();
    page.close();
});
