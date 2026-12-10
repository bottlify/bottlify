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
    for (let turn = 0; turn < 200 && heard.length < 5; turn++)
    {
        await new Promise(resolve=>setTimeout(resolve, 1));
    }
    engine.close();
    page.close();
    assert.deepEqual(heard.map(([name])=>name), ['early', 'frame', 'bytes', 'failed', 'floats']);
    assert.deepEqual(heard[1][1], { width: 640, height: 480, presented: 2 });
    assert.deepEqual([.../** @type {any} */ (heard[2][1]).bytes], [1, 2, 3]);
    assert.deepEqual(heard[3][1], { name: 'Error', message: 'gone' });
    assert.deepEqual(heard[4][1], { samples: [0.5] });
});

test('an event the link refuses is lost and said once, not swallowed; one after the link closed'
    + ' is not', async()=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    /** @type {string[]} */
    const said = [];
    // No page end opened: no answer comes, and past the calls a side keeps
    // waiting for their answers the link refuses the next.
    const engine = openEngineEnd(placePageLink(run).a, {}, text=>said.push(text));
    for (let i = 0; i < 4200; i++)
    {
        engine.event('e', 0);
    }
    await new Promise(resolve=>setTimeout(resolve, 10));
    const lost = engine.figures().eventsLost;
    assert.ok(lost > 0, 'the refused events are counted');
    assert.equal(said.length, 1, 'and said once');
    assert.match(said[0], /lost/);
    engine.close();
    await new Promise(resolve=>setTimeout(resolve, 10));
    assert.equal(engine.figures().eventsLost, lost, 'what the close fails is not a loss');
    engine.event('after', 0);
    await new Promise(resolve=>setTimeout(resolve, 10));
    assert.equal(engine.figures().eventsLost, lost);
});
