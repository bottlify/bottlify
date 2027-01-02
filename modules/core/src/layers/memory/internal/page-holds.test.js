/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { createPageHolds } from './page-holds.js';

/**
 * A reader of lends as a lender answers for them (`outOver`, `claim`): a lend reads its
 * range in place until it is read or claimed.
 */
const lendsReader = ({ stash = false } = {})=>{
    /** @type {{ address: number, length: number, read: boolean, claimed: number, kind: string,
     *     id: number, stashed?: boolean }[]} */
    const lends = [];
    let asked = 0;
    let closed = false;
    /** @param {number} address @param {number} length */
    const over = (address, length)=>lends.filter(one=>!one.read && !one.stashed
        && one.address < address + length && one.address + one.length > address);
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
                    // Stashed, as Cellar's claim of a lend not begun: read from the
                    // stash later, out but no longer read in place.
                    one.stashed = stash;
                    one.read = !stash;
                }
                return true;
            },
            readsInPlace: (/** @type {number} */ id)=>!closed && !lends[id].read
                && !lends[id].stashed,
            closed: ()=>closed,
        },
    };
};

/**
 * Holds over pages a model processor closes and opens as cork's does: a page held
 * already stays held, and an open opens only held pages.
 */
const modelled = (/** @type {{ stash?: boolean }} */ options = {})=>{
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
    return { holds, closed, ...lendsReader(options) };
};

/** Numbers from 0 to 1, the same every run. @param {number} seed */
const seeded = seed=>()=>{
    seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x6d2b79f5 | 0;
    return ((seed ^ seed >>> 14) >>> 0) / 2 ** 32;
};

/** A lend and its pages held, as `fence.js` makes them. @param {ReturnType<typeof modelled>} model @param {number} address @param {number} length @param {string} [kind] */
const lendHeld = (model, address, length, kind)=>{
    const first = Math.floor(address / 4096) * 4096;
    const end = Math.ceil((address + length) / 4096) * 4096;
    const hold = model.holds.hold(first, end - first, model.reader);
    assert.ok(hold);
    const one = model.lend(address, length, kind);
    if ('rewritten' in hold)
    {
        // Copied as it is lent: read in place by nothing.
        one.read = true;
        return one;
    }
    // Told its lend, as `fence.js` tells it: the cheap look first.
    hold.lend = one.id;
    return one;
};

test('a store that waits on a held page is counted with how long it waited and by what was'
    + ' lent, and a hold that cannot close its pages is counted refused', ()=>{
    let closable = /** @type {true | string} */ (true);
    /** @type {string[]} */
    const lost = [];
    const holds = createPageHolds({ close: ()=>closable, open: ()=>{},
        lost: detail=>void lost.push(detail) });
    assert.deepEqual(holds.figures(), { held: 0, ranges: 0, waited: 0, waitedMs: 0, maxWaitMs: 0,
        timedOut: 0, refused: 0, untested: 0, copied: 0, roomless: 0, faulted: 0, raced: 0,
        rewritten: 0, rewrittenBytes: 0, kept: 0, holds: 0, keeping: 0,
        refusedFor: '', waitedBy: '' });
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
    closable = 'closed';
    assert.equal(holds.hold(0x5000, 0x1000, reader), null);
    closable = 'away from home';
    holds.hold(0x5000, 0x1000, reader);
    holds.hold(0x6000, 0x1000, reader);
    assert.deepEqual([holds.figures().refused, holds.figures().refusedFor],
        [3, 'away from home 2, closed 1'], 'a page that could not be closed, and why');
    assert.deepEqual(lost, []);
});

test('who can do without a range for now is told if it is read, and waits for none', ()=>{
    const holds = createPageHolds({ close: ()=>true, open: ()=>{}, lost: ()=>{},
        held: (address, length)=>address < 0x3000 && address + length > 0x1000 });
    const { reader, lend } = lendsReader();
    reader.claim = ()=>assert.fail('nothing is claimed');
    assert.equal(holds.isRead(0x1000, 0x1000), false, 'before anything is held');
    lend(0x1000, 0x2000);
    assert.ok(holds.hold(0x1000, 0x2000, reader));
    assert.deepEqual([holds.isRead(0, 0x1000), holds.isRead(0, 0x10000),
        holds.isRead(0x2000, 0x1000), holds.isRead(0x3000, 0x1000)], [false, true, true, false]);
});

test('a store whose reader never finishes is said, by what it was and where it was made', ()=>{
    /** @type {string[]} */
    const lost = [];
    const holds = createPageHolds({ close: ()=>true, open: ()=>{},
        lost: detail=>void lost.push(detail) });
    const { reader, lend } = lendsReader();
    reader.claim = ()=>false;
    for (const at of [0x1000, 0x5000])
    {
        lend(at, 0x1000);
        assert.ok(holds.hold(at, 0x1000, reader));
    }
    holds.writing(0x1804, 4);
    holds.writing(0x5000, 16, 'a free of 16 bytes');
    assert.equal(lost.length, 2);
    assert.match(lost[0], /^a write of 4 bytes at 0x1804 waited for the graphics worker/);
    assert.match(lost[1], /^a free of 16 bytes at 0x5000 waited for the graphics worker/);
});

for (const base of [0x10000, 2 ** 33 + 0x10000])
{
    test(`at 0x${base.toString(16)}: a range written while a lend of it was still to be read is`
        + ' copied for what a fault costs, then held again, and longer after a race at once', ()=>{
        const model = modelled();
        const { holds, closed, reader } = model;
        const LENGTH = 0xa000;
        /** One lend of the range, raced for where it is held: whether it was copied. */
        const lent = (race = false)=>{
            const copied = 'rewritten' in (holds.hold(base, LENGTH, reader) ?? {});
            const one = model.lend(base, LENGTH);
            one.read = copied || !race;
            assert.equal(closed.size > 0, !copied);
            holds.faulted(base + 0x5010);
            assert.equal(closed.size, 0);
            return copied;
        };
        const copies = ()=>{
            let count = 0;
            while (lent())
            {
                count++;
            }
            return count;
        };
        assert.equal(lent(), false, 'a store after the read ended is no race');
        assert.equal(lent(true), false);
        const first = copies();
        assert.equal(first, 16);
        // `copies` ended on a lend held and read: the next finds it came through.
        assert.equal(lent(true), false, 'forgotten');
        assert.equal(copies(), first, 'as after the first race');
        lent(true);
        for (let k = 0; k < first; k++)
        {
            assert.equal(lent(), true);
        }
        assert.equal(lent(true), false, 'raced for as soon as it is held again');
        assert.equal(copies(), first * 2);
        assert.equal(holds.figures().raced, 4);
        // What costs more to copy than to fault for is held whatever came before.
        assert.ok(holds.hold(base, 0x100000, reader));
        lendHeld(model, base, 0x100000);
        holds.faulted(base + 0x5010);
        assert.equal('rewritten' in (holds.hold(base, 0x100000, reader) ?? {}), false);
        // A host's write waits without a fault, and is none the next lend is to spare.
        lendHeld(model, base + 0x400000, 0x1000);
        holds.writing(base + 0x400000, 4);
        assert.equal('rewritten' in (holds.hold(base + 0x400000, 0x1000, reader) ?? {}), false);
    });
}

test('whatever the odds of a race, lends cost no more than some twice the cheaper of a copy each'
    + ' and a hold each', ()=>{
    const random = seeded(0x51c3);
    const LENGTH = 0xa000;
    // As measured, in microseconds (`RACE_BYTES`).
    const [COPY, FAULT] = [5.6, 90];
    const LENDS = 20_000;
    for (const odds of [0, 0.002, 0.01, 0.06, 0.2, 0.5, 1])
    {
        const { holds, reader, lend } = modelled();
        let cost = 0;
        let races = 0;
        for (let n = 0; n < LENDS; n++)
        {
            const race = random() < odds;
            races += race ? 1 : 0;
            if ('rewritten' in (holds.hold(0x10000, LENGTH, reader) ?? {}))
            {
                cost += COPY;
                continue;
            }
            const one = lend(0x10000, LENGTH);
            if (race)
            {
                holds.faulted(0x10000);
                cost += FAULT;
            }
            one.read = true;
            reader.look?.();
        }
        const cheaper = Math.min(LENDS * COPY, races * FAULT);
        assert.ok(cost <= 2.2 * cheaper + FAULT, `odds ${odds}: ${cost} against ${cheaper}`);
    }
});

test('a look opens the ranges whose reads ended, up to those still read', ()=>{
    const model = modelled();
    const { holds, closed, reader } = model;
    const lends = Array.from({ length: 12 }, (_, k)=>lendHeld(model, 0x10000 + k * 0x2000, 0x1000));
    reader.look?.();
    assert.equal(closed.size, 12, 'none read');
    lends.slice(0, 9).forEach(one=>{
        one.read = true;
    });
    lendHeld(model, 0x80000, 0x1000);
    reader.look?.();
    reader.look?.();
    assert.deepEqual([...closed].sort((a, b)=>a - b), [0x22, 0x24, 0x26, 0x80]);
    assert.equal(holds.figures().faulted, 0);
});

test('a look opens nothing under a hold whose lend is still to be made, though an older range over'
    + ' its pages has been read', ()=>{
    const model = modelled();
    const { holds, closed, reader } = model;
    for (let k = 0; k < 4; k++)
    {
        lendHeld(model, 0x40000 + k * 0x1000, 0x1000);
    }
    lendHeld(model, 0x10000, 0x1000).read = true;
    const hold = holds.hold(0x10000, 0x1000, reader);
    reader.look?.();
    assert.ok(hold && closed.has(0x10), 'the page about to be lent stays closed');
    const one = model.lend(0x10000, 0x1000);
    /** @type {{ lend: number }} */ (hold).lend = one.id;
    one.read = true;
    reader.look?.();
    reader.look?.();
    assert.equal(closed.has(0x10), false, 'and is opened once its own lend is read');
});

test('a range whose stores test no page is answered untested, none of it closed, and counted',
    ()=>{
        /** @type {number[]} */
        const closed = [];
        const holds = createPageHolds({ close: address=>{
            closed.push(address);
            return true;
        },
        open: ()=>{}, lost: detail=>assert.fail(detail),
        untested: (address, length)=>address < 0x20000 && address + length > 0x10000 });
        const { reader } = lendsReader();
        const hold = holds.hold(0x1f000, 0x2000, reader);
        assert.equal(hold && 'untested' in hold && hold.untested, true);
        assert.deepEqual(closed, [], 'no page closed');
        assert.equal('untested' in (holds.hold(0x20000, 0x1000, reader) ?? {}), false,
            'a range past it');
        assert.deepEqual(closed, [0x20000]);
        assert.deepEqual([holds.figures().untested, holds.figures().held], [1, 0x1000]);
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

for (const stash of [false, true])
{
    test(`a held page is never open while a lend ${stash ? 'read in place' : 'not done'} reaches`
        + ' it, and once swept every page is open that none reaches: seeded lends, reads, stores'
        + ` and faults${stash ? ', a claim stashing what it reaches' : ''}`, ()=>{
        let seed = 0x5eed;
        const next = (/** @type {number} */ n)=>{
            seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
            return (seed >>> 8) % n;
        };
        for (let round = 0; round < 40; round++)
        {
            const model = modelled({ stash });
            const { holds, closed, lends } = model;
            /** Read in place: neither done nor stashed. @param {{ read: boolean, stashed?: boolean }} one */
            const inPlace = one=>!one.read && !one.stashed;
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
                        const reached = lends.some(one=>inPlace(one)
                            && one.address < (page + 1) * 4096
                            && one.address + one.length > page * 4096);
                        // A range whose own lend was stashed opens too: it reads the stash.
                        assert.equal(closed.has(page), reached, `round ${round} step ${step}:`
                            + ` page ${page} after a sweep`);
                    }
                }
                for (const one of lends.filter(inPlace))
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
}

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

test('a trapped store opens the whole range its claim left read in place by nothing, not a trap a'
    + ' page', ()=>{
    const model = modelled({ stash: true });
    const lend = lendHeld(model, 0x10000, 8 * 4096);
    // Another lend over the next pages, not claimed: those stay held.
    lendHeld(model, 0x18000, 2 * 4096);
    model.holds.faulted(0x10010);
    assert.equal(lend.claimed, 1);
    assert.ok(!lend.read, 'stashed, not done');
    assert.deepEqual([...model.closed].sort((a, b)=>a - b), [0x18, 0x19],
        'the stashed lend\'s pages open at once, the other lend\'s stay held');
    // A range another lend still reads in part keeps that page closed alone: its own lend
    // stashed, the look after the store opens the pages nothing reads in place.
    const wide = lendHeld(model, 0x30000, 4 * 4096);
    model.lend(0x32000, 0x100);
    model.holds.faulted(0x30010);
    assert.equal(wide.claimed, 1);
    assert.deepEqual([...model.closed].filter(page=>page >= 0x30), [0x32]);
});

test('a lend held and opened once read makes no record of its own', async()=>{
    // A program lends hundreds of ranges a frame, each held and let go within it.
    let read = true;
    /** @type {import('./page-holds.js').PageReader} */
    const reader = { closed: ()=>false, reads: ()=>(read ? -1 : 0), readsInPlace: ()=>!read,
        kindOf: ()=>'draw', claim: ()=>true };
    let open = 0;
    const holds = createPageHolds({ close: ()=>{
        open--;
        return true;
    }, open: ()=>{
        open++;
    }, lost: assert.fail });
    let page = 0;
    const lendOne = ()=>{
        page = (page + 1) % 512;
        const hold = /** @type {import('./page-holds.js').Hold} */ (
            holds.hold(page * 4096, 4096, reader));
        hold.lend = 0;
    };
    const bytes = await bytesPerCall(lendOne);
    assert.ok(bytes < 24, `${bytes} bytes a lend`);
    assert.equal(open, -1, 'each opened but the last');
    // A record gone round again is the new range's alone.
    read = false;
    const [first, second] = [0x100000, 0x200000].map(at=>
        /** @type {import('./page-holds.js').Hold} */ (holds.hold(at, 4096, reader)));
    assert.notEqual(first, second);
    assert.deepEqual([first.address, second.address, second.lend], [0x100000, 0x200000, -1]);
});

test('a hold read and opened before the next is asked for has its record used again', async()=>{
    // As a program that lends one range at a time: each is the last made when it opens.
    let read = 0, lend = 0, page = 0;
    const holds = createPageHolds({ close: ()=>true, open: ()=>{}, lost: assert.fail });
    /** @type {import('./page-holds.js').PageReader} */
    const reader = { reads: ()=>-1, kindOf: ()=>'x', claim: ()=>true, closed: ()=>false,
        readsInPlace: one=>one >= read };
    const bytes = await bytesPerCall(()=>{
        page = (page + 1) % 512;
        const hold = /** @type {import('./page-holds.js').Hold} */ (
            holds.hold(0x400000 + page * 4096, 4096, reader));
        hold.lend = lend++ & 0xffff;
        read = 0x10000;
        reader.look?.();
        read = 0;
    });
    assert.equal(holds.figures().holds, 0);
    assert.ok(bytes < 24, `${bytes} bytes a hold`);
});

/** Holds that keep frames, and how often each is kept. */
function keeping(){
    /** @type {Map<number, number>} */
    const frames = new Map();
    const state = { pins: 0, refuse: false };
    /** @param {number} address @param {number} length @param {number} by */
    const count = (address, length, by)=>{
        assert.equal(address % 0x10000 + length % 0x10000, 0, 'whole frames');
        for (let at = address; at < address + length; at += 0x10000)
        {
            const now = (frames.get(at) ?? 0) + by;
            assert.ok(now >= 0, 'let go of more than was kept');
            now === 0 ? frames.delete(at) : frames.set(at, now);
        }
    };
    const holds = createPageHolds({ lost: assert.fail,
        close: ()=>assert.fail('a page closed'), open: ()=>assert.fail('a page opened'),
        pin: (address, length)=>{
            if (state.refuse)
            {
                return false;
            }
            state.pins++;
            count(address, length, 1);
            return true;
        },
        unpin: (address, length)=>count(address, length, -1) });
    const made = lendsReader({ stash: true });
    /** @param {number} address @param {number} length */
    const keep = (address, length)=>holds.keep(address, length, made.reader,
        (from, bytes, kind)=>made.lend(from, bytes, kind).id, 'promised');
    return { holds, frames, state, keep, ...made };
}

test('frames are kept until what was lent there is read, and no page is closed', ()=>{
    const { holds, frames, state, keep, lends } = keeping();
    for (let at = 0; at < 8; at++)
    {
        assert.equal(keep(0x20000 + at * 64, 64), at);
    }
    assert.equal(state.pins, 1, 'storages one after another are kept once');
    assert.equal(keep(0x2fff0, 32), 8);
    assert.deepEqual([...frames], [[0x20000, 2], [0x30000, 1]], 'one across two frames');
    lends.slice(0, 7).forEach(one=>{ one.read = true; });
    holds.sweep();
    assert.equal(frames.get(0x20000), 2, 'the last of them is still to be read');
    lends[7].read = true;
    holds.sweep();
    assert.deepEqual([...frames], [[0x20000, 2], [0x30000, 1]], 'the next reaches into it');
    assert.equal(holds.readsOut(), true, 'who waits for pages is told that some are read');
    lends[8].read = true;
    assert.equal(holds.readsOut(), false);
    assert.equal(frames.size, 0);
});

test('a write over the last lend of frames leaves them to those before it', ()=>{
    const { holds, frames, keep, lends } = keeping();
    keep(0x20000, 64);
    keep(0x20040, 64);
    holds.writing(0x20040, 64);
    lends[1].stashed = true;
    holds.sweep();
    assert.equal(frames.get(0x20000), 1, 'the first is read where it lies yet');
    lends[0].read = true;
    holds.sweep();
    assert.equal(frames.size, 0);
});

test('a reader that closes lets go of every frame, and one not kept is not lent', ()=>{
    const { holds, frames, state, keep, reader, close, lends } = keeping();
    state.refuse = true;
    assert.equal(keep(0x20000, 64), -1);
    assert.equal(lends.length, 0);
    state.refuse = false;
    keep(0x20000, 64);
    keep(0x50000, 64);
    assert.equal(frames.size, 2);
    close();
    reader.look?.();
    assert.equal(frames.size, 0);
    assert.equal(holds.figures().keeping, 0);
});

test('frames kept and let go of make nothing', async t=>{
    const holds = createPageHolds({ close: ()=>true, open: ()=>{}, lost: assert.fail });
    let now = 0;
    /** @type {import('./page-holds.js').PageReader} */
    const reader = { reads: ()=>-1, kindOf: ()=>'promised', claim: ()=>true, closed: ()=>false,
        readsInPlace: lend=>lend > now - 3 };
    const lend = ()=>++now & 0xffff;
    const bytes = await bytesPerCall(()=>void holds.keep((now & 7) * 0x10000, 64, reader, lend,
        'promised'));
    t.diagnostic(String(bytes));
    assert.ok(bytes < 1, `${bytes} bytes a range`);
});
