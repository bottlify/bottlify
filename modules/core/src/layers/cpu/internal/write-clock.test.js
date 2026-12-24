/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { testRun } from '../testing.fixture.js';
import { createWriteClock } from './write-clock.js';

/**
 * The engine's marks, as cork keeps them: a page armed, or written since it
 * was armed; one never armed is taken as written. `unwatched` pages are always
 * taken, as a stack's are while its stores go untested.
 */
function marks(){
    /** @type {Map<number, 'armed' | 'written'>} */
    const state = new Map();
    const unwatched = new Set();
    const epochs = [0, 0, 0];
    return {
        epochs,
        unwatched,
        /** A store that tested its page now: the mark, if the page is armed. @param {number} page */
        tested(page){
            if (state.get(page) === 'armed')
            {
                state.set(page, 'written');
            }
        },
        /** @param {number} address @param {number} length @param {number[]} written */
        take(address, length, written){
            let count = 0;
            for (let page = address >>> 12; page <= (address + length - 1) >>> 12; page++)
            {
                if (unwatched.has(page) || state.get(page) !== 'armed')
                {
                    written[count++] = page;
                }
                state.set(page, 'armed');
            }
            return count;
        },
    };
}

/** @param {ReturnType<typeof marks>} engine */
const clockOver = engine=>createWriteClock({ take: engine.take, epochs: ()=>engine.epochs },
    testRun);

test('every watch takes the engine\'s marks into the clock\'s one scratch list', ()=>{
    const lists = new Set();
    const clock = createWriteClock({
        take(address, length, out){
            assert.ok(Array.isArray(out));
            lists.add(out);
            out[0] = address / 4096;
            return 1;
        },
        epochs: ()=>[],
    }, testRun);
    const first = clock.watch(4096, 4);
    const second = clock.watch(8192, 4);
    assert.deepEqual([...first.take(4096, 4)], [1]);
    assert.deepEqual([...second.take(8192, 4)], [2]);
    assert.equal(lists.size, 1);
});

test('a watch takes the pages written since its last look at them, and only those', ()=>{
    const engine = marks();
    const clock = clockOver(engine);
    const watch = clock.watch(0x10000, 4 * 4096);
    assert.deepEqual(watch.take(0x10000, 4 * 4096), [], 'nothing since the watch began');
    engine.tested(0x11);
    engine.tested(0x13);
    assert.deepEqual(watch.take(0x10000, 4 * 4096), [0x11, 0x13]);
    assert.deepEqual(watch.take(0x10000, 4 * 4096), [], 'each once');
    engine.tested(0x12);
    assert.deepEqual(watch.take(0x10000, 4096), [], 'a range the write is not in');
    assert.deepEqual(watch.take(0x12000, 1), [0x12], 'kept for the look that covers it');
    assert.deepEqual(watch.take(0x0, 0x100000), [], 'clipped to the watch');
});

test('two watches over one page each find a write the other took first', ()=>{
    // Two small buffers in one page: a draw from one armed the page again,
    // and the other's next draw found it clean and sent stale bytes.
    const engine = marks();
    const clock = clockOver(engine);
    const one = clock.watch(0x20000, 0x1800);
    const two = clock.watch(0x21800, 0x1800);
    engine.tested(0x21);
    assert.deepEqual(one.take(0x20000, 0x1800), [0x21]);
    assert.deepEqual(two.take(0x21800, 0x1800), [0x21], 'the other\'s look did not wipe it');
    assert.deepEqual(one.take(0x20000, 0x1800), []);
    assert.deepEqual(two.take(0x21800, 0x1800), []);
    // A watch begun later wipes no mark either.
    engine.tested(0x22);
    clock.watch(0x22000, 16);
    assert.deepEqual(two.take(0x21800, 0x1800), [0x22]);
});

test('a page armed while another executor ran is taken until that run has ended, once more', ()=>{
    // The store tested its page while the page was marked written, so marked
    // nothing; a look armed the page; then the store landed, unmarked.
    const engine = marks();
    const clock = clockOver(engine);
    const watch = clock.watch(0x30000, 4096);
    engine.tested(0x30);
    engine.epochs[2] = 7;
    assert.deepEqual(watch.take(0x30000, 4096), [0x30]);
    assert.equal(clock.unsettled(), 1);
    // The store lands now, and others of the same run after it.
    assert.deepEqual(watch.take(0x30000, 4096), [0x30], 'its run still on');
    assert.deepEqual(watch.take(0x30000, 4096), [0x30], 'and on');
    engine.epochs[2] = 8;
    assert.deepEqual(watch.take(0x30000, 4096), [0x30], 'its run over: one last look');
    assert.equal(clock.unsettled(), 0);
    assert.deepEqual(watch.take(0x30000, 4096), []);

    // A run begun after the arming tests the armed page and marks it itself.
    engine.epochs[1] = 3;
    engine.tested(0x30);
    assert.deepEqual(watch.take(0x30000, 4096), [0x30]);
    engine.epochs[1] = 4;
    engine.epochs[2] = 9;
    assert.deepEqual(watch.take(0x30000, 4096), [0x30], 'executor 1 ended its run');
    assert.deepEqual(watch.take(0x30000, 4096), [], 'executor 2\'s run began after the arming');
});

test('a page armed in another run is kept by that run\'s counts, not the last arming\'s', ()=>{
    const engine = marks();
    const clock = clockOver(engine);
    const watch = clock.watch(0x50000, 2 * 4096);
    engine.epochs[2] = 7;
    engine.tested(0x50);
    assert.deepEqual(watch.take(0x50000, 4096), [0x50], 'armed while executor 2 ran');
    // Executor 2's run ends and executor 1's begins: the next arming is of these counts.
    engine.epochs[2] = 8;
    engine.epochs[1] = 3;
    engine.tested(0x51);
    assert.deepEqual(watch.take(0x51000, 4096), [0x51]);
    assert.deepEqual(watch.take(0x51000, 4096), [0x51], 'executor 1 still runs');
    assert.deepEqual(watch.take(0x51000, 4096), [0x51], 'and on');
    engine.epochs[1] = 4;
    assert.deepEqual(watch.take(0x51000, 4096), [0x51], 'its run over: one last look');
    assert.deepEqual(watch.take(0x51000, 4096), []);
});

test('a page whose counts the ring of snapshots came round to is not settled sooner', ()=>{
    const engine = marks();
    const clock = clockOver(engine);
    const watch = clock.watch(0x60000, 2 * 4096);
    engine.epochs[2] = 7;
    engine.tested(0x60);
    assert.deepEqual(watch.take(0x60000, 4096), [0x60], 'armed while executor 2 ran');
    // Executor 1's runs, each arming page 0x61, make a snapshot a run: the ring goes round
    // more than once over the snapshot page 0x60 keeps, executor 2 in its run all along.
    for (let run = 0; run < 150; run++)
    {
        engine.epochs[1] = 2 * run + 1;
        engine.tested(0x61);
        watch.take(0x61000, 4096);
        assert.deepEqual(watch.take(0x60000, 4096), [0x60], `executor 2 still runs (${run})`);
    }
    engine.epochs[1] = 400;
    assert.deepEqual(watch.take(0x60000, 4096), [0x60], 'executor 2 still runs');
    engine.epochs[2] = 8;
    assert.deepEqual(watch.take(0x60000, 4096), [0x60], 'its run over: one last look');
    assert.deepEqual(watch.take(0x60000, 4096), []);
});

test('with no executor running at the arming, a page is taken once', ()=>{
    const engine = marks();
    const clock = clockOver(engine);
    const watch = clock.watch(0x40000, 4096);
    engine.tested(0x40);
    assert.deepEqual(watch.take(0x40000, 4096), [0x40]);
    assert.equal(clock.unsettled(), 0);
    assert.deepEqual(watch.take(0x40000, 4096), []);
});

test('a page the engine cannot watch is taken at every look', ()=>{
    const engine = marks();
    engine.unwatched.add(0x51);
    const clock = clockOver(engine);
    const watch = clock.watch(0x50000, 2 * 4096);
    assert.deepEqual(watch.take(0x50000, 2 * 4096), [0x51]);
    assert.deepEqual(watch.take(0x50000, 2 * 4096), [0x51]);
});

test('a watch of a page costs a few words, not a closure and a page array', async()=>{
    const { setFlagsFromString } = await import('node:v8');
    const { runInNewContext } = await import('node:vm');
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc');
    const clock = clockOver(marks());
    const used = ()=>{
        gc();
        gc();
        return process.memoryUsage().heapUsed;
    };
    const count = 20000;
    /** @type {any[]} */
    const watches = [];
    const before = used();
    for (let at = 0; at < count; at++)
    {
        // Over a few pages: the clock's per-page marks are not the watches' cost.
        watches.push(clock.watch((at % 16) * 4096 + 64, 64));
    }
    const each = (used() - before) / count;
    // The GL renderer holds one per range a draw reads: tens of thousands in a game.
    assert.ok(each < 120, `${each.toFixed(0)} bytes a watch`);
    assert.equal(watches.length, count);
});

test('each take answers its own pages in the clock\'s one list, whichever watch took before',
    ()=>{
        const engine = marks();
        const clock = clockOver(engine);
        const wide = clock.watch(0x10000, 4 * 4096);
        const narrow = clock.watch(0x20000, 16);
        assert.deepEqual(wide.take(0x10000, 4 * 4096), []);
        assert.deepEqual(narrow.take(0x20000, 16), []);
        engine.tested(0x10);
        engine.tested(0x12);
        engine.tested(0x13);
        engine.tested(0x20);
        const first = [...wide.take(0x10000, 4 * 4096)];
        assert.deepEqual(first, [0x10, 0x12, 0x13]);
        assert.deepEqual([...narrow.take(0x20000, 16)], [0x20], 'one page, after three');
        engine.tested(0x11);
        assert.deepEqual([...wide.take(0x10000, 4 * 4096)], [0x11], 'one, after one');
        assert.deepEqual([...narrow.take(0x20000, 16)], [], 'none, after one');
        engine.tested(0x10);
        engine.tested(0x13);
        assert.deepEqual([...wide.take(0x10000, 4 * 4096)], [0x10, 0x13]);
    });

test('looks that find pages written while another executor runs take no page out of the'
    + ' unsettled ones and put it back', t=>{
    const engine = marks();
    const clock = clockOver(engine);
    const watch = clock.watch(0x40000, 4 * 4096);
    let turn = 0;
    // A page let go of and taken again at every look was an entry of the map made anew, and
    // an iterator a look over the pages found: the engine thread's garbage in a game.
    const deletes = t.mock.method(Map.prototype, 'delete');
    for (let n = 0; n < 2000; n++)
    {
        // Another executor's run begins and ends; a page is stored to on every look.
        engine.epochs[1] = ++turn;
        engine.tested(0x40 + (n & 3));
        assert.deepEqual([...watch.take(0x40000, 4 * 4096)].includes(0x40 + (n & 3)), true);
    }
    assert.equal(deletes.mock.callCount(), 0);
    assert.equal(clock.unsettled(), 0, 'each run over: every page settled');
});

test('watching whole ranges needs no per-page history of its own', async()=>{
    const engine = marks();
    const clock = clockOver(engine);
    let at = 0;
    const watch = ()=>{
        const from = 0x10000 + (at++ & 2047);
        clock.lastWrite(from, 8192);
    };
    const before = clock.lastWrite(0x10000, 8192);
    const part = clock.watch(0x11000, 64);
    engine.tested(0x11);
    assert.deepEqual(part.take(0x11000, 64), [0x11]);
    const after = clock.lastWrite(0x10000, 8192);
    assert.ok(after > before);
    assert.equal(clock.lastWrite(0x10000, 8192), after);
    engine.epochs[1] = 9;
    engine.tested(0x10);
    const armed = clock.lastWrite(0x10000, 8192);
    assert.ok(armed > after);
    engine.epochs[1] = 10;
    assert.ok(clock.lastWrite(0x10000, 8192) > armed, 'one last look');
    const made = await bytesPerCall(watch);
    assert.ok(made < 8, `${made} bytes a look`);
});

/**
 * The clock as it was with a page's ticks in maps, each page of a look asked on its own: what
 * the blocks of pages are held to.
 *
 * @param {ReturnType<typeof marks>} engine
 */
function pageByPageClock(engine){
    let tick = 0;
    /** @type {Map<number, number>} */
    const writtenAt = new Map();
    /** The counts of the executors when the page was armed. @type {Map<number, number[]>} */
    const unsettled = new Map();
    /** @param {number} first @param {number} last */
    const look = (first, last)=>{
        tick++;
        /** @type {number[]} */
        const out = [];
        const count = engine.take(first * 4096, (last - first + 1) * 4096, out);
        const now = [...engine.epochs];
        for (const page of out.slice(0, count))
        {
            writtenAt.set(page, tick);
            unsettled.delete(page);
            if (now.some(epoch=>epoch % 2 === 1))
            {
                unsettled.set(page, now);
            }
        }
        for (let page = first; page <= last; page++)
        {
            const then = unsettled.get(page);
            if (then && writtenAt.get(page) !== tick)
            {
                writtenAt.set(page, tick);
                if (then.every((epoch, index)=>epoch % 2 === 0 || now[index] !== epoch))
                {
                    unsettled.delete(page);
                }
            }
        }
    };
    return {
        /** @param {number} first @param {number} last */
        watch(first, last){
            look(first, last);
            const seen = new Map(Array.from({ length: last - first + 1 },
                (_, index)=>[first + index, tick]));
            /** @param {number} from @param {number} to */
            return (from, to)=>{
                const [low, high] = [Math.max(first, from), Math.min(last, to)];
                if (high < low)
                {
                    return [];
                }
                look(low, high);
                const pages = [];
                for (let page = low; page <= high; page++)
                {
                    if ((writtenAt.get(page) ?? 0) > Number(seen.get(page)))
                    {
                        pages.push(page);
                    }
                    seen.set(page, tick);
                }
                return pages;
            };
        },
        /** @param {number} first @param {number} last */
        latest(first, last){
            look(first, last);
            return Math.max(0, ...Array.from({ length: last - first + 1 },
                (_, index)=>writtenAt.get(first + index) ?? 0));
        },
    };
}

test('watches over blocks of pages answer what a clock asked page by page answers', ()=>{
    for (let seed = 1; seed <= 20; seed++)
    {
        let state = seed;
        /** @param {number} most */
        const below = most=>{
            state = Math.imul(state, 1103515245) + 12345 >>> 0;
            return (state >>> 8) % most;
        };
        // Across the ends of blocks of 256 pages, and past 4 GiB.
        const base = seed % 2 === 0 ? 0xf0 : 0x100000 - 0x80;
        const [one, other] = [marks(), marks()];
        const [clock, wanted] = [clockOver(one), pageByPageClock(other)];
        /** @type {{ mine: any, its: any }[]} */
        const watches = [];
        let found = 0;
        for (let step = 0; step < 3000; step++)
        {
            const first = base + below(300);
            const last = first + (below(3) === 0 ? below(300) : below(6));
            const what = below(20);
            if (what < 7)
            {
                for (let page = first; page < first + 6; page++)
                {
                    one.tested(page);
                    other.tested(page);
                }
            }
            else if (what < 11)
            {
                // An executor's run of guest code begins, or ends.
                const which = 1 + below(2);
                [one, other].forEach(engine=>engine.epochs[which]++);
            }
            else if (what === 11 && step % 5 === 0)
            {
                const add = below(2) === 0;
                [one, other].forEach(engine=>(add ? engine.unwatched.add(first)
                    : engine.unwatched.clear()));
            }
            else if (what === 12 && watches.length < 24)
            {
                watches.push({ mine: clock.watch(first * 4096 + 8, (last - first) * 4096 + 1),
                    its: wanted.watch(first, last) });
            }
            else if (what === 13)
            {
                assert.equal(clock.lastWrite(first * 4096, (last - first) * 4096 + 1),
                    wanted.latest(first, last), `seed ${seed}, step ${step}`);
            }
            else if (watches.length > 0)
            {
                const { mine, its } = watches[below(watches.length)];
                // The whole of the watch, or a part.
                const [from, to] = below(3) === 0 ? [base, base + 700] : [first, last];
                const pages = [...mine.take(from * 4096 + 5, (to - from) * 4096 + 1)];
                assert.deepEqual(pages, its(from, to), `seed ${seed}, step ${step}`);
                found += pages.length;
            }
        }
        assert.ok(found > 400, `seed ${seed}: ${found} pages found`);
    }
});

test('where the run has no room for a block its pages are written at every look, and once there is'
    + ' room every one of them once more', ()=>{
    const engine = marks();
    let room = false;
    /** @type {number[]} */
    const places = [];
    const clock = createWriteClock({ take: engine.take, epochs: ()=>engine.epochs }, {
        memory: testRun.memory,
        place(bytes, options){
            assert.deepEqual(options, { wait: false }, 'a look waits for no room');
            const at = room ? testRun.place(bytes) : -1;
            places.push(at);
            return at;
        },
    });
    // Two blocks, all their pages found written at the first look, as never armed.
    const whole = clock.watch(0x700000, 0x102000);
    const part = clock.watch(0x700000, 2 * 4096);
    whole.take(0x700000, 0x102000);
    const all = Array.from({ length: 258 }, (_, k)=>0x700 + k);
    engine.tested(0x701);
    assert.deepEqual(whole.take(0x700000, 0x102000), all, 'found written, with no room to say so');
    assert.deepEqual(whole.take(0x700000, 0x102000), all, 'and never as clean from then on');
    assert.deepEqual(part.take(0x700000, 2 * 4096), [0x700, 0x701]);
    const before = clock.lastWrite(0x700000, 4096);
    assert.ok(clock.lastWrite(0x700000, 4096) > before, 'written since, at every asking');
    room = true;
    engine.tested(0x702);
    assert.deepEqual(whole.take(0x700000, 0x102000), all, 'which were written is not known');
    assert.deepEqual(whole.take(0x700000, 0x102000), [0x800, 0x801], 'the other has none yet');
    engine.tested(0x801);
    assert.deepEqual(whole.take(0x700000, 0x102000), [0x800, 0x801]);
    assert.deepEqual(whole.take(0x700000, 0x102000), []);
    assert.deepEqual(part.take(0x700000, 2 * 4096), [0x700, 0x701]);
    assert.deepEqual(part.take(0x700000, 2 * 4096), []);
    assert.equal(clock.lastWrite(0x700000, 4096), clock.lastWrite(0x700000, 4096));
    assert.equal(places.filter(at=>at >= 0).length, 2);
});
