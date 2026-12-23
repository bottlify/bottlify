/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { LinkAnswersNotSent, LinkRecordRefused } from '@bottlify/cellar';
import { createLinkMemory, createMemory, linkBytes, openLink } from '@bottlify/cellar';
import { idleOn, linkSide, retryWait } from './run-link.js';

const run = await createMemory({ memory: { hot: 64 << 20 } });
/** Free pages, including ranges held by the link arena. */
const free = ()=>{
    return run.figures().pages.free;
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
 * @param {typeof run | null} bRun
 * @param {string[]} lost
 */
function pair(handlers, bRun, lost){
    const memory = smallLink();
    const aSide = linkSide({ handlers, lost: detail=>lost.push(detail) });
    const bHandlers = { b: {
        echo: (/** @type {any} */ value)=>value,
        length: (/** @type {any} */ value)=>value.bytes.length,
    } };
    const bSide = linkSide({ handlers: bHandlers, lost: detail=>lost.push(detail) });
    const a = aSide.open(run.link(memory.a, aSide.handlers));
    const b = bSide.open(bRun ? bRun.link(memory.b, bSide.handlers)
        : openLink(memory.b, bSide.handlers));
    opened.push(a, b);
    a.serve().catch(()=>{});
    b.serve().catch(()=>{});
    return { a, b };
}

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
        const before = free();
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
        const settled = ()=>free() === before && (bRun === null || told.length > 0);
        for (let turn = 0; turn < 100 && !settled(); turn++)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
        assert.deepEqual(told, bRun !== null ? [200_000] : []);
        assert.equal(free(), before, 'every place given back');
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
    } }, lost: detail=>lost.push(detail) });
    const raw = openLink(memory.a, aSide.handlers);
    const b = openLink(memory.b, {});
    opened.push(raw, b);
    // Cellar's own refusal of a record past the other side's place, as its pump throws one
    // it gave up as it flushed: met once by the pump, then the pump as it is.
    let refusal = null;
    try
    {
        raw.tell('a', 'sum', ['x'.repeat(16384), 0]);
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

test('the idle loop awaits the link itself when the pump handled a record', async()=>{
    const memory = smallLink();
    const raw = openLink(memory.a);
    opened.push(raw, openLink(memory.b));
    const handled = raw.idleAsync(0, ()=>true);
    const side = linkSide({ handlers: {}, lost: detail=>assert.fail(detail) });
    const link = side.open(Object.assign(Object.create(raw), { idleAsync: ()=>handled }));
    assert.equal(link.idleAsync(1), handled);
    assert.equal(await handled, 'handled');
});

test('only typed link failures are reported even when their text changes', async()=>{
    const memory = smallLink();
    const raw = openLink(memory.a);
    opened.push(raw, openLink(memory.b));
    /** @type {string[]} */
    const losses = [];
    const side = linkSide({ handlers: {}, lost: detail=>losses.push(detail) });
    const refused = new LinkRecordRefused(8192, true, 4096, 'full');
    const answers = new LinkAnswersNotSent([refused]);
    refused.message = 'changed refusal';
    answers.message = 'changed answers';
    const similar = new RangeError('link: a record of something unrelated');
    const other = new AggregateError([], 'link: answers that could not be calculated');
    const sync = [refused, similar];
    const asyncErrors = [answers, other];
    const link = side.open(Object.assign(Object.create(raw), {
        pump: ()=>{ throw sync.shift(); },
        idleAsync: async()=>{ throw asyncErrors.shift(); },
    }));
    assert.throws(()=>link.pump(), (/** @type {unknown} */ e)=>e === similar);
    const until = { wakes: [] };
    await assert.rejects(idleOn(until, link, 1).catch(e=>retryWait(until, e)),
        (/** @type {unknown} */ e)=>e === other);
    assert.equal(losses.length, 2);
    assert.match(losses[0], /changed refusal/);
    assert.match(losses[1], /changed answers/);
});

test('a failed idle pump retries with the same deadline, check and host answers', async()=>{
    const memory = smallLink();
    const raw = openLink(memory.a);
    opened.push(raw, openLink(memory.b));
    const refused = new LinkRecordRefused(8192, true, 4096, 'full');
    let losses = 0;
    let attempts = 0;
    const side = linkSide({ handlers: {}, lost: ()=>losses++ });
    const until = { wakes: [Promise.resolve()] };
    const ready = ()=>false;
    /** @type {import('@bottlify/cellar').Link['idleAsync']} */
    const idleAsync = async(ms, check, wakes)=>{
        assert.equal(ms, 1.75);
        assert.equal(check, ready);
        assert.equal(wakes, until.wakes);
        if (++attempts !== 2)
        {
            throw refused;
        }
        return 'handled';
    };
    const link = side.open(Object.assign(Object.create(raw), { idleAsync }));
    const wait = ()=>idleOn(until, link, 1.75, ready).catch(e=>retryWait(until, e));
    assert.equal(await wait(), 'handled');
    await assert.rejects(wait(), (/** @type {unknown} */ e)=>e === refused);
    assert.equal(losses, 2, 'the same error twice ends the retry');
    assert.equal(attempts, 4);
    assert.throws(()=>retryWait({ wakes: [] }, refused), (/** @type {unknown} */ e)=>e === refused);
});

test('link values are neither prewalked nor mistaken for private placement messages', async()=>{
    const { a } = pair({}, run, []);
    let reads = 0;
    const value = { get count(){ return ++reads; } };
    assert.deepEqual(await a.call('b', 'echo', [value]), { count: 1 });
    assert.equal(reads, 1);
    const plain = { 'bottlify placed value': 9 };
    assert.deepEqual(await a.call('b', 'echo', [plain]), plain);
    const large = 'q'.repeat(50000);
    assert.equal(await a.call('b', 'echo', [large]), large);
    assert.ok(a.figures().placed > 0);
});
