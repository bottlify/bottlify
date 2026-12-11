/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPageHolds } from './page-holds.js';

test('a store that waits on a held page is counted with how long it waited, and a hold that'
    + ' cannot close its pages is counted refused', ()=>{
    let closable = true;
    /** @type {string[]} */
    const lost = [];
    const holds = createPageHolds({ close: ()=>closable, open: ()=>{},
        lost: detail=>void lost.push(detail) });
    assert.deepEqual(holds.figures(), { held: 0, waited: 0, waitedMs: 0, maxWaitMs: 0,
        timedOut: 0, refused: 0, holding: 0, holds: 0, passed: 0, waitedBy: '' });
    let read = false;
    assert.equal(holds.hold(0x1000, 0x2000, { settled: ()=>read, wait: ()=>{
        // The reader takes a while, then is done.
        const until = performance.now() + 5;
        while (performance.now() < until)
        {
            // waiting
        }
        read = true;
        return true;
    } }), true);
    assert.equal(holds.figures().holding, 0x2000);
    holds.writing(0x1800, 4);
    const after = holds.figures();
    assert.equal(after.waited, 1, 'the store waited once');
    assert.ok(after.waitedMs >= 4 && after.maxWaitMs >= 4, JSON.stringify(after));
    assert.equal(after.holding, 0, 'and the pages were let go');
    assert.match(after.waitedBy, /^other 1 \(\d+ ms\)$/, 'counted by what was lent');
    // A read already done costs a store nothing.
    read = true;
    assert.equal(holds.hold(0x3000, 0x1000, { settled: ()=>read, wait: ()=>true }), true);
    holds.writing(0x3000, 4);
    assert.equal(holds.figures().waited, 1);
    closable = false;
    assert.equal(holds.hold(0x5000, 0x1000, { settled: ()=>false, wait: ()=>true }), false);
    assert.equal(holds.figures().refused, 1, 'a page that could not be closed');
    assert.deepEqual(lost, []);
});

test('a hold costs the same however many holds are outstanding: those done are let go from'
    + ' the oldest, and every hold is looked at only as often as as many are made', ()=>{
    /** @type {Set<number>} */
    const open = new Set();
    const holds = createPageHolds({ close: ()=>true, open: address=>void open.add(address),
        lost: ()=>{} });
    let looks = 0;
    let readUpTo = -1;
    /** @param {number} index */
    const until = index=>({ settled: ()=>{
        looks++;
        return index <= readUpTo;
    }, wait: ()=>true });
    /** The looks at readers the next `count` holds make, the last one's pages its own. @param {number} from @param {number} count */
    const looksOver = (from, count)=>{
        looks = 0;
        for (let index = from; index < from + count; index++)
        {
            holds.hold(index * 0x1000, 0x1000, until(index));
        }
        return looks;
    };
    const few = looksOver(0, 64);
    const many = looksOver(64, 4096);
    assert.ok(many <= 4096 * (few / 64 + 1), `${many} looks for 4096 holds, ${few} for 64`);
    // The reader done with the first 100: the next hold lets them go, oldest first.
    readUpTo = 99;
    looksOver(5000, 1);
    assert.equal(open.size, 100);
    assert.ok(open.has(0) && open.has(99 * 0x1000) && !open.has(100 * 0x1000));
});

/**
 * Holds over pages a model processor closes and opens: `close` refuses a page closed
 * already, as cork's does, and `open` a page not closed, so a page closed twice or opened
 * by a hold that does not hold it fails the test.
 */
const modelled = ()=>{
    /** @type {Set<number>} */
    const closed = new Set();
    let waited = 0;
    const holds = createPageHolds({
        close: (address, length)=>{
            for (let page = address / 4096; page < (address + length) / 4096; page++)
            {
                if (closed.has(page))
                {
                    return false;
                }
            }
            for (let page = address / 4096; page < (address + length) / 4096; page++)
            {
                closed.add(page);
            }
            return true;
        },
        open: (address, length)=>{
            for (let page = address / 4096; page < (address + length) / 4096; page++)
            {
                assert.ok(closed.delete(page), `page 0x${page.toString(16)} opened, not closed`);
            }
        },
        lost: detail=>assert.fail(detail),
    });
    /** A lend: read when `read` is set, a claim making it so. */
    const lend = ()=>{
        const one = { read: false, claimed: 0 };
        return { one, until: { settled: ()=>one.read, wait: ()=>{
            waited++;
            one.claimed++;
            one.read = true;
            return true;
        } } };
    };
    return { holds, closed, lend, waited: ()=>waited };
};

for (const [width, base] of /** @type {const} */ ([[32, 0x10000000], [64, 0x7ff600000000]]))
{
    test(`${width}-bit: a hold the reader is done with is let go at once, though one made before it`
        + ' is never read: its pages open, and a store there finds nothing held', ()=>{
        const { holds, closed, lend, waited } = modelled();
        // A small level of a managed texture, lent and never read by the played device.
        const never = lend();
        assert.equal(holds.hold(base, 0x1000, never.until), true);
        // The draws after it, each read by the time the next is lent.
        for (let index = 1; index <= 2000; index++)
        {
            const one = lend();
            assert.equal(holds.hold(base + index * 0x1000, 0x1000, one.until), true);
            one.one.read = true;
        }
        holds.sweep();
        assert.deepEqual([...closed], [base / 4096], 'only the lend never read keeps its page');
        assert.equal(holds.figures().holding, 0x1000);
        assert.equal(holds.faulted(base + 0x5000), false, 'a store into a page let go: no hold');
        assert.equal(waited(), 0);
        // Its next lock claims it: the store waits it out, its page opens.
        assert.equal(holds.faulted(base + 0x10), true);
        assert.equal(never.one.claimed, 1);
        assert.deepEqual([...closed], []);
    });

    test(`${width}-bit: holds made as draws make them stay few while one never read waits:`
        + ' the done are let go as more are made, not only after it', ()=>{
        const { holds, closed, lend } = modelled();
        assert.equal(holds.hold(base, 0x1000, lend().until), true);
        /** @type {{ read: boolean } | null} */
        let last = null;
        for (let index = 1; index <= 5000; index++)
        {
            const one = lend();
            holds.hold(base + index * 0x1000, 0x1000, one.until);
            if (last)
            {
                last.read = true;
            }
            last = one.one;
        }
        assert.ok(closed.size <= 16, `${closed.size} pages closed of 5001 holds, 4999 read`);
    });

    test(`${width}-bit: a page two holds cover stays closed until both are done, a hold`
        + ' let go twice opens nothing twice, and a store over a held range claims every lend'
        + ' on its pages only', ()=>{
        const { holds, closed, lend } = modelled();
        const early = lend();
        const a = lend();
        const b = lend();
        assert.equal(holds.hold(base, 0x1000, early.until), true);
        assert.equal(holds.hold(base + 0x10000, 0x3000, a.until), true);
        // b's range begins on a's last page: that page is closed once, by a.
        assert.equal(holds.hold(base + 0x12000, 0x2000, b.until), true);
        assert.deepEqual([...closed].sort((x, y)=>x - y), [0, 0x10, 0x11, 0x12, 0x13]
            .map(page=>base / 4096 + page));
        a.one.read = true;
        holds.sweep();
        assert.deepEqual([...closed].sort((x, y)=>x - y), [0, 0x12, 0x13]
            .map(page=>base / 4096 + page), 'the page b also covers stays closed');
        // a let go again by a store over its range: nothing held there, nothing opened twice.
        holds.writing(base + 0x10000, 0x1000);
        holds.sweep();
        assert.equal(a.one.claimed, 0);
        // A store on b's first page claims b alone.
        holds.writing(base + 0x12800, 4);
        assert.equal(b.one.claimed, 1);
        assert.equal(early.one.claimed, 0);
        assert.deepEqual([...closed], [base / 4096]);
        // The same pages held again after: closed again, once.
        assert.equal(holds.hold(base + 0x12000, 0x1000, lend().until), true);
        assert.equal(closed.size, 2);
    });
}

test('a held page is never open while a hold the reader is not done with covers it, and once'
    + ' swept every page is open that no such hold covers: seeded holds, reads, stores and'
    + ' faults', ()=>{
    let seed = 0x5eed;
    const next = (/** @type {number} */ n)=>{
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 8) % n;
    };
    for (let round = 0; round < 40; round++)
    {
        const { holds, closed, lend } = modelled();
        /** @type {{ first: number, last: number, one: { read: boolean } }[]} */
        const live = [];
        for (let step = 0; step < 400; step++)
        {
            const what = next(10);
            if (what < 4)
            {
                const first = next(64);
                const pages = 1 + next(4);
                const made = lend();
                if (holds.hold(first * 4096, pages * 4096, made.until))
                {
                    live.push({ first, last: first + pages - 1, one: made.one });
                }
            }
            else if (what < 7 && live.length > 0)
            {
                // The reader done with one, mostly the oldest.
                live[next(3) === 0 ? next(live.length) : 0].one.read = true;
            }
            else if (what < 8)
            {
                holds.writing(next(64) * 4096 + next(4096), 1 + next(8192));
            }
            else if (what < 9)
            {
                holds.faulted(next(64) * 4096 + next(4096));
            }
            else
            {
                holds.sweep();
                for (let page = 0; page < 68; page++)
                {
                    const covered = live.some(hold=>!hold.one.read && hold.first <= page
                        && hold.last >= page);
                    assert.equal(closed.has(page), covered, `round ${round} step ${step}:`
                        + ` page ${page} after a sweep`);
                }
            }
            for (let at = live.length - 1; at >= 0; at--)
            {
                if (live[at].one.read)
                {
                    live.splice(at, 1);
                }
            }
            for (const hold of live)
            {
                for (let page = hold.first; page <= hold.last; page++)
                {
                    assert.ok(closed.has(page), `round ${round} step ${step}: page ${page}`
                        + ' open under a hold not read');
                }
            }
        }
    }
});

test('a store\'s look at the holds costs the pages it reaches, not the holds'
    + ' outstanding', ()=>{
    /**
     * The fastest of five batches of 500 stores into pages held by holds the reader is
     * done with, `outstanding` holds out that it is not.
     *
     * @param {number} outstanding
     */
    const trapCost = outstanding=>{
        const holds = createPageHolds({ close: ()=>true, open: ()=>{}, lost: ()=>{} });
        for (let index = 0; index < outstanding; index++)
        {
            holds.hold((0x1000 + index) * 4096, 4096, { settled: ()=>false, wait: ()=>true });
        }
        const done = { settled: ()=>true, wait: ()=>true };
        let best = Infinity;
        for (let batch = 0; batch < 5; batch++)
        {
            for (let trap = 0; trap < 500; trap++)
            {
                holds.hold(trap * 4096, 4096, done);
            }
            const started = performance.now();
            for (let trap = 0; trap < 500; trap++)
            {
                holds.faulted(trap * 4096 + 0x10);
            }
            best = Math.min(best, performance.now() - started);
        }
        return best;
    };
    trapCost(16);
    const few = trapCost(16);
    const many = trapCost(16384);
    assert.ok(many < few * 8 + 2, `${many.toFixed(2)} ms with 16384 holds out, ${few.toFixed(2)}`
        + ' ms with 16');
});
