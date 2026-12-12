/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPageHolds } from './page-holds.js';

/**
 * A reader of lends as a lender answers for them (`outOver`, `claim`): a lend reads its
 * range in place until it is read or claimed.
 */
const lendsReader = ()=>{
    /** @type {{ address: number, length: number, read: boolean, claimed: number, kind: string,
     *     id: number }[]} */
    const lends = [];
    let asked = 0;
    let closed = false;
    /** @param {number} address @param {number} length */
    const over = (address, length)=>lends.filter(one=>!one.read && one.address < address + length
        && one.address + one.length > address);
    return {
        lends,
        asked: ()=>asked,
        close(){
            closed = true;
        },
        /** @param {number} address @param {number} length @param {string} [kind] */
        lend(address, length, kind = 'other'){
            const one = { address, length, read: false, claimed: 0, kind, id: lends.length };
            lends.push(one);
            return one;
        },
        /** @type {import('./page-holds.js').PageReader} */
        reader: {
            reads(address, length){
                asked++;
                return closed ? -1 : over(address, length)[0]?.id ?? -1;
            },
            kindOf: (/** @type {number} */ id)=>lends[id].kind,
            claim(address, length){
                for (const one of over(address, length))
                {
                    one.claimed++;
                    one.read = true;
                }
                return true;
            },
            settled: (/** @type {number} */ id)=>lends[id].read,
            closed: ()=>closed,
        },
    };
};

/**
 * Holds over pages a model processor closes and opens as cork's does: a page held
 * already stays held, and an open opens only held pages.
 */
const modelled = ()=>{
    /** @type {Set<number>} */
    const closed = new Set();
    const holds = createPageHolds({
        close: (address, length)=>{
            for (let page = address / 4096; page < (address + length) / 4096; page++)
            {
                closed.add(page);
            }
            return true;
        },
        open: (address, length)=>{
            for (let page = Math.floor(address / 4096); page < (address + length) / 4096; page++)
            {
                closed.delete(page);
            }
        },
        lost: detail=>assert.fail(detail),
    });
    return { holds, closed, ...lendsReader() };
};

/** A lend and its pages held, as `fence.js` makes them. @param {ReturnType<typeof modelled>} model @param {number} address @param {number} length @param {string} [kind] */
const lendHeld = (model, address, length, kind)=>{
    const first = Math.floor(address / 4096) * 4096;
    const end = Math.ceil((address + length) / 4096) * 4096;
    const hold = model.holds.hold(first, end - first, model.reader);
    assert.ok(hold);
    const one = model.lend(address, length, kind);
    // Told its lend, as `fence.js` tells it: the cheap look first.
    hold.lend = one.id;
    return one;
};

test('a store that waits on a held page is counted with how long it waited and by what was'
    + ' lent, and a hold that cannot close its pages is counted refused', ()=>{
    let closable = true;
    /** @type {string[]} */
    const lost = [];
    const holds = createPageHolds({ close: ()=>closable, open: ()=>{},
        lost: detail=>void lost.push(detail) });
    assert.deepEqual(holds.figures(), { held: 0, waited: 0, waitedMs: 0, maxWaitMs: 0,
        timedOut: 0, refused: 0, holds: 0, waitedBy: '' });
    const { reader, lend } = lendsReader();
    const slow = lend(0x1000, 0x2000, 'texels');
    const claim = reader.claim;
    reader.claim = (address, length)=>{
        // The reader takes a while, then is done.
        const until = performance.now() + 5;
        while (performance.now() < until)
        {
            // waiting
        }
        return claim(address, length);
    };
    assert.ok(holds.hold(0x1000, 0x2000, reader));
    assert.equal(holds.figures().held, 0x2000);
    holds.writing(0x1800, 4);
    const after = holds.figures();
    assert.equal(after.waited, 1, 'the store waited once');
    assert.ok(after.waitedMs >= 4 && after.maxWaitMs >= 4, JSON.stringify(after));
    assert.equal(slow.claimed, 1);
    assert.match(after.waitedBy, /^texels 1 \(\d+ ms\)$/, 'counted by what was lent');
    // A read already done costs a store nothing.
    lend(0x3000, 0x1000).read = true;
    assert.ok(holds.hold(0x3000, 0x1000, reader));
    holds.writing(0x3000, 4);
    assert.equal(holds.figures().waited, 1);
    closable = false;
    assert.equal(holds.hold(0x5000, 0x1000, reader), null);
    assert.equal(holds.figures().refused, 1, 'a page that could not be closed');
    assert.deepEqual(lost, []);
});

for (const [width, base] of /** @type {const} */ ([[32, 0x10000000], [64, 0x7ff600000000]]))
{
    test(`${width}-bit: a lend the reader is done with lets its pages go, though one made before`
        + ' it is never read: a store into its page claims it', ()=>{
        const model = modelled();
        const { holds, closed } = model;
        // A small level of a managed texture, lent and never read by the played device.
        const never = lendHeld(model, base + 0x10, 0x100);
        // The draws after it, each read by the time the next is lent.
        for (let index = 1; index <= 2000; index++)
        {
            lendHeld(model, base + index * 0x1000, 0x1000).read = true;
        }
        holds.sweep();
        assert.deepEqual([...closed], [base / 4096], 'only the lend never read keeps its page');
        // Its next lock claims it: the store waits it out, its page opens.
        assert.equal(holds.faulted(base + 0x10), true);
        assert.equal(never.claimed, 1);
        assert.deepEqual([...closed], []);
    });

    test(`${width}-bit: pages held as draws hold them stay few while one never read waits:`
        + ' the done are opened as more are held', ()=>{
        const model = modelled();
        lendHeld(model, base, 0x1000);
        /** @type {{ read: boolean } | null} */
        let last = null;
        for (let index = 1; index <= 5000; index++)
        {
            const one = lendHeld(model, base + index * 0x1000, 0x1000);
            if (last)
            {
                last.read = true;
            }
            last = one;
        }
        assert.ok(model.closed.size <= 16, `${model.closed.size} pages closed of 5001 lends,`
            + ' 4999 read');
    });

    test(`${width}-bit: a page two lends reach stays closed until both are done, and a store`
        + ' over a held range claims the lends over it only', ()=>{
        const model = modelled();
        const { holds, closed } = model;
        const early = lendHeld(model, base, 0x1000);
        const a = lendHeld(model, base + 0x10000, 0x2800);
        // b begins on a's last page.
        const b = lendHeld(model, base + 0x12800, 0x1800);
        assert.deepEqual([...closed].sort((x, y)=>x - y), [0, 0x10, 0x11, 0x12, 0x13]
            .map(page=>base / 4096 + page));
        a.read = true;
        holds.sweep();
        assert.deepEqual([...closed].sort((x, y)=>x - y), [0, 0x12, 0x13]
            .map(page=>base / 4096 + page), 'the page b also reaches stays closed');
        holds.writing(base + 0x10000, 0x1000);
        assert.equal(a.claimed, 0, 'read already: nothing claimed');
        // A store on b's first page claims b alone, and opens what nothing reads.
        holds.writing(base + 0x12900, 4);
        assert.equal(b.claimed, 1);
        assert.equal(early.claimed, 0);
        holds.sweep();
        assert.deepEqual([...closed], [base / 4096]);
    });
}

test('a held page is never open while a lend not done reaches it, and once swept every page'
    + ' is open that none reaches: seeded lends, reads, stores and faults', ()=>{
    let seed = 0x5eed;
    const next = (/** @type {number} */ n)=>{
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 8) % n;
    };
    for (let round = 0; round < 40; round++)
    {
        const model = modelled();
        const { holds, closed, lends } = model;
        for (let step = 0; step < 400; step++)
        {
            const what = next(10);
            const live = lends.filter(one=>!one.read);
            if (what < 4)
            {
                lendHeld(model, next(64) * 4096 + next(4096), 1 + next(4 * 4096));
            }
            else if (what < 7 && live.length > 0)
            {
                // The reader done with one, mostly the oldest.
                live[next(3) === 0 ? next(live.length) : 0].read = true;
            }
            else if (what < 8)
            {
                holds.writing(next(64) * 4096 + next(4096), 1 + next(8192));
            }
            else if (what < 9)
            {
                const page = next(68);
                if (closed.has(page))
                {
                    holds.faulted(page * 4096 + next(4096));
                }
            }
            else
            {
                holds.sweep();
                for (let page = 0; page < 70; page++)
                {
                    const reached = lends.some(one=>!one.read && one.address < (page + 1) * 4096
                        && one.address + one.length > page * 4096);
                    assert.equal(closed.has(page), reached, `round ${round} step ${step}:`
                        + ` page ${page} after a sweep`);
                }
            }
            for (const one of lends.filter(lend=>!lend.read))
            {
                for (let page = Math.floor(one.address / 4096);
                    page < (one.address + one.length) / 4096; page++)
                {
                    assert.ok(closed.has(page), `round ${round} step ${step}: page ${page}`
                        + ' open under a lend not done');
                }
            }
        }
    }
});

test('a trapped store asks the readers of a few closed ranges, not of every one outstanding',
    ()=>{
        const model = modelled();
        for (let index = 0; index < 16384; index++)
        {
            lendHeld(model, (0x1000 + index) * 4096, 4096);
        }
        const before = model.asked();
        for (let trap = 0; trap < 100; trap++)
        {
            lendHeld(model, trap * 4096, 4096).read = true;
            model.holds.faulted(trap * 4096 + 0x10);
        }
        const asked = model.asked() - before;
        assert.ok(asked <= 100 * 12, `${asked} looks for 100 holds and traps`);
    });

test('a reader that closed is asked nothing more, and the pages it held open as looked at',
    ()=>{
        const model = modelled();
        lendHeld(model, 0x1000, 0x1000);
        model.close();
        model.holds.sweep();
        assert.deepEqual([...model.closed], []);
    });
