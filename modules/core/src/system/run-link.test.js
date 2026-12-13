/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createLinkMemory, createMemory, linkBytes, openLink } from '@bottlify/cellar';
import { PLACED_FROM, linkSide, measuresPast } from './run-link.js';
import { encodeValue } from '@bottlify/cellar/advanced';

const run = await createMemory({ memory: { hot: 64 << 20 } });
/** The bytes of the run's memory held in places. */
const held = ()=>{
    const { small, runBytes } = run.figures().places;
    return small.used + runBytes;
};
/** @type {import('@bottlify/cellar').Link[]} */
const opened = [];
after(()=>opened.forEach(link=>link.close()));

/** A link whose other side gathers a record of 4 KiB at most, in the run's memory. */
const smallLink = ()=>{
    const shape = { capacity: 4096 };
    return createLinkMemory({ ...shape, memory: run.memory, at: run.place(linkBytes(shape)) });
};

/** A value of `length` bytes and some structure around them. @param {number} length */
const wide = length=>({ name: 'report', bytes: new Uint8Array(length).map((_, i)=>i * 7),
    rows: Array.from({ length: length >> 6 }, (_, i)=>({ at: i, text: `row ${i}` })) });

/**
 * Two sides of a small link on this thread, both served: `a` answers `handlers`, `b`'s part
 * of the run's memory is `bRun` (null for a side that holds none, as the page's).
 *
 * @param {import('./run-link.js').Handlers} handlers
 * @param {import('./run-link.js').PlacingRun | null} bRun
 * @param {string[]} lost
 */
function pair(handlers, bRun, lost){
    const memory = smallLink();
    const aSide = linkSide({ handlers, lost: detail=>lost.push(detail), run });
    const bHandlers = { b: {
        echo: (/** @type {any} */ value)=>value,
        length: (/** @type {any} */ value)=>value.bytes.length,
    } };
    const bSide = linkSide({ handlers: bHandlers, lost: detail=>lost.push(detail), run: bRun });
    const a = aSide.open(openLink(memory.a, aSide.handlers));
    const b = bSide.open(openLink(memory.b, bSide.handlers));
    opened.push(a, b);
    a.serve().catch(()=>{});
    b.serve().catch(()=>{});
    return { a, b };
}

test('the measure of a value bounds what the codec writes of it', ()=>{
    for (const value of [wide(100), wide(5000), 'é'.repeat(3000), [1, 2.5, null, true],
        new Map([['k', new Float64Array(64)]]), Object.assign(new Error('gone'), { code: 5 })])
    {
        const written = encodeValue(value).length;
        assert.equal(measuresPast(value, written - 1), true, 'past one byte less than it wrote');
    }
    assert.equal(measuresPast(wide(100), PLACED_FROM), false);
    assert.equal(measuresPast(wide(PLACED_FROM), PLACED_FROM), true);
});

for (const [name, bRun] of /** @type {const} */ ([['a side of the run', run], ['the page', null]]))
{
    test(`values past what the other side gathers cross whole both ways, to and from ${name},`
        + ' and every place goes back', async()=>{
        /** @type {string[]} */
        const lost = [];
        /** @type {any[]} */
        const told = [];
        const { a, b } = pair({ a: {
            echo: (/** @type {any} */ value)=>value,
            measure: (/** @type {any} */ value)=>value.bytes.length,
            made: (/** @type {number} */ length)=>wide(length),
            told: (/** @type {any} */ value)=>{
                told.push(value.bytes.length);
            },
        } }, bRun, lost);
        const before = held();
        const value = wide(200_000);
        // From the side that places: its call, and its answer where the other side places.
        assert.equal(await a.call('b', 'length', [value]), value.bytes.length, 'called whole');
        if (bRun !== null)
        {
            assert.deepEqual(await a.call('b', 'echo', [value]), value, 'answered whole');
            assert.deepEqual(await b.call('a', 'echo', [value]), value);
            assert.equal(b.ask('a', 'measure', [value]), value.bytes.length, 'asked whole');
            b.tell('a', 'told', [value]);
        }
        else
        {
            // The page places nothing: an answer to it is laid in the run's memory all the same.
            assert.deepEqual(await b.call('a', 'echo', [wide(100)]), wide(100));
            assert.deepEqual(await b.call('a', 'made', [200_000]), value,
                'answered whole to the page');
        }
        const settled = ()=>held() === before && (bRun === null || told.length > 0);
        for (let turn = 0; turn < 100 && !settled(); turn++)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
        assert.deepEqual(told, bRun !== null ? [200_000] : []);
        assert.equal(held(), before, 'every place given back');
        assert.deepEqual(lost, []);
    });
}

test('what a pump meets sending a record it gave up is said as a loss and the side goes on,'
    + ' what else it meets thrown as it was', async()=>{
    const memory = smallLink();
    /** @type {string[]} */
    const lost = [];
    const aSide = linkSide({ handlers: { a: {
        sum: (/** @type {number} */ x, /** @type {number} */ y)=>x + y,
    } }, lost: detail=>lost.push(detail), run });
    const raw = openLink(memory.a, aSide.handlers);
    const b = openLink(memory.b, {});
    opened.push(raw, b);
    // Cellar's own refusal of a record past the other side's place, as its pump throws one
    // it gave up as it flushed: met once by the pump, then the pump as it is.
    let refusal = null;
    try
    {
        raw.tell('a', 'sum', ['x'.repeat(PLACED_FROM), 0]);
    }
    catch (e){
        refusal = e;
    }
    assert.match(String(refusal), /longer than the 4096 the other side gathers/);
    /** @type {unknown[]} */
    const throws = [refusal, new Error('broken in its sleep')];
    const pumping = Object.assign(Object.create(raw), { pump: (/** @type {any} */ options)=>{
        const next = throws.shift();
        if (next !== undefined && next !== null)
        {
            throw next;
        }
        return raw.pump(options);
    } });
    const a = aSide.open(pumping);
    const asked = b.call('a', 'sum', [2, 3]);
    assert.throws(()=>a.pump(), /broken in its sleep/, 'what else it met is thrown');
    assert.equal(lost.length, 1, 'the refusal said once');
    assert.match(lost[0], /longer than the 4096/);
    a.pump();
    b.pump();
    assert.equal(await asked, 5, 'and the side went on');
});
