/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NEED_RULE, createExecutorNeed } from './executor-need.js';

const { windowMs, opening, fade, closeAfter, newCodeOver, newCodeWait } = NEED_RULE;
/** The windows of a loss without a pause till one opens. */
const openAfter = Math.ceil(-Math.log(1 - opening / windowMs * (1 - Math.exp(-windowMs / fade)))
    * fade / windowMs);
/** The steady loss that comes to an opening in the end, as a part of the time. */
const steady = opening / fade;
/** Host ms a step of the loads below lasts: two threads' work meets by chance within a window. */
const STEP = 5;

/** The same numbers for the same seed, in [0, 1). @param {number} seed */
const random = seed=>()=>{
    seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0;
    const mixed = Math.imul(seed ^ seed >>> 13, 0x297a2d39);
    return ((mixed ^ mixed >>> 16) >>> 0) / 2 ** 32;
};

/**
 * Runs `windows` of a load over as many executors as the rule opens, at most `most`, each open a
 * window after it was asked for: `ready(ms)` threads have work at that ms.
 *
 * @param {(ms: number) => number} ready @param {number} windows @param {number} [most]
 * @returns {{ window: number, opened: boolean, open: number }[]} what it opened and let go
 */
function over(ready, windows, most = 6){
    const need = createExecutorNeed();
    const changes = [];
    let open = 1;
    let comes = Infinity;
    const past = ()=>Array.from({ length: open - 1 }, (_, at)=>({ index: at + 1 }));
    need.look(0, past(), false);
    for (let ms = STEP; ms <= windows * windowMs; ms += STEP)
    {
        const wanting = ready(ms);
        if (wanting > open)
        {
            need.waited(STEP);
        }
        for (let index = 1; index < Math.min(wanting, open); index++)
        {
            need.used(index, STEP);
        }
        if (ms >= comes)
        {
            comes = Infinity;
            open++;
        }
        if (!need.look(ms, past(), comes !== Infinity))
        {
            continue;
        }
        const window = ms / windowMs;
        if (need.wantsMore() && open < most && comes === Infinity)
        {
            comes = ms + windowMs;
            need.changed();
            changes.push({ window, opened: true, open: open + 1 });
        }
        else if (open > 1 && need.spare(open - 1))
        {
            open--;
            need.changed();
            changes.push({ window, opened: false, open });
        }
    }
    return changes;
}

test('threads that all compute get an executor each, one after the other, and keep them', ()=>{
    for (const threads of [2, 3, 5])
    {
        const changes = over(()=>threads, 1000);
        assert.equal(changes.length, threads - 1, JSON.stringify(changes));
        assert.ok(changes.every(one=>one.opened));
        assert.equal(changes[0].window, openAfter, 'as soon as it has lasted');
        assert.ok(changes[threads - 2].window <= (threads - 1) * (openAfter + 2));
    }
});

test('a burst cheaper than an opening opens none, however often, nor does one thread', ()=>{
    assert.deepEqual(over(()=>1, 1000), []);
    // Four compute for half a second of every ten.
    assert.deepEqual(over(ms=>ms % 10_000 < 500 ? 4 : 1, 1000), []);
    // One worth an opening opens one, wherever its edges fall on the windows.
    for (let from = 0; from < 1000; from += 100)
    {
        const [{ window, opened }] = over(ms=>ms > 5000 + from && ms < 10_700 + from ? 2 : 1, 40);
        assert.ok(opened && window <= 12, `a burst of 5.7 s from ${from} ms on: at ${window}`);
    }
});

test('a game\'s burst at its start opens none, and the long load of a level does', ()=>{
    // System Shock's first seconds in four starts, the part of each a second one could have used.
    // By three seconds running of a third some starts opened one here and some 40 s later, and
    // one opened here showed its first frame 4 to 5 s later than none did.
    for (const [name, parts, opens] of /** @type {[string, number[], boolean][]} */ ([
        ['start 1', [0, 0, 2, 70, 94, 89, 90, 18, 5, 0], false],
        ['start 2', [0, 0, 42, 73, 91, 91, 91, 41, 0, 0], false],
        ['start 3', [0, 25, 53, 82, 7, 0, 0, 0, 0, 0], false],
        ['start 4', [0, 0, 0, 24, 3, 0, 0, 0, 0, 0], false],
        // The level's load, from the third start's twentieth second on.
        ['load', [1, 35, 62, 40, 46, 38, 47, 53, 63, 47, 64, 60, 43, 47, 12], true]]))
    {
        const need = createExecutorNeed();
        need.look(0, [], false);
        let asked = 0;
        for (const [second, part] of parts.entries())
        {
            need.waited(part * 10);
            need.look((second + 1) * 1000, [], false);
            asked ||= need.wantsMore() ? second + 1 : 0;
        }
        assert.equal(asked > 0, opens, `${name}: asked at ${asked}`);
        assert.ok(asked <= 13, `${name}: asked at ${asked}`);
    }
});

test('none opens while the program\'s code is being made, and one that never stops waits its'
    + ' time out', ()=>{
    /** The window one is asked for in, `made` the bytes made by each window's end.
     * @param {(window: number) => number} made  in KB @param {number} windows
     * @param {number} [ready] */
    const askedIn = (made, windows, ready = 0)=>{
        const need = createExecutorNeed();
        need.look(0, [], false, 0);
        for (let window = 1; window <= windows; window++)
        {
            need.waited(windowMs / 2);
            need.look(window * windowMs, [], false, made(window) * 1024, ready * 1024);
            if (need.wantsMore())
            {
                return window;
            }
        }
        return 0;
    };
    const enough = askedIn(()=>1000, 100);
    assert.ok(enough > openAfter && enough <= 2 * openAfter, `no code made: in ${enough}`);
    // All of a small program's code is new at its start, and is soon made again.
    assert.equal(askedIn(window=>Math.min(200, 100 * window), 100), enough, 'a program of 200 KB');
    assert.ok(askedIn(window=>2000 * Math.min(window, 3), 100) > newCodeOver, 'one of 6 MB waits');
    // A load of 60 s, with a pause of 5 in it, and then play that makes next to none.
    const load = (/** @type {number} */ window)=>1000 * Math.min(window, 60)
        - 1000 * Math.min(5, Math.max(0, window - 40)) + 20 * Math.max(0, window - 60);
    const after = askedIn(load, 200);
    assert.ok(after > 60 && after <= 60 + newCodeOver, `after the load: in ${after}`);
    // An even stream for ever, as a managed program's: its share falls by itself.
    const even = askedIn(window=>1000 * window, 400);
    assert.ok(even >= newCodeWait && even <= newCodeWait + 2 * newCodeOver, `even: in ${even}`);
    // Started before: nearly all is there from the first, and what is still made is little of it.
    const again = askedIn(load, 200, 200_000 / 0.8);
    assert.ok(again <= 2 * newCodeOver, `a second start: in ${again}`);
    // Ever more code: a tenth of all of it is always new.
    const never = askedIn(window=>10_000 * 1.02 ** window, 400);
    assert.ok(never > newCodeWait && never <= newCodeWait + 2 * newCodeOver, `in ${never}`);
});

test('a filler kept waiting and a thread that stands ready are lost time alike, not twice', ()=>{
    for (const [waits, kept, opens] of /** @type {[number, number, boolean][]} */ ([
        [0.1, 0, true], [0, 0.1, true], [0.05, 0.05, false], [0.05, 0.1, true],
        [0, 0.05, false]]))
    {
        const need = createExecutorNeed();
        need.look(0, [], false);
        for (let window = 1; window <= 300; window++)
        {
            need.waited(waits * windowMs);
            need.crowded(kept * windowMs);
            need.look(window * windowMs, [], false);
        }
        assert.equal(need.wantsMore(), opens, `${waits} and ${kept} of the time`);
    }
});

test('an executor whose work is over goes after a long rest and no sooner, and one that rests'
    + ' less than that stays', ()=>{
    const busy = 20;
    const changes = over(ms=>(ms <= busy * windowMs ? 2 : 1), 200);
    assert.deepEqual(changes.map(({ opened })=>opened), [true, false]);
    const full = over(ms=>(ms <= busy * windowMs ? 2 : 1), busy + closeAfter - 1);
    assert.equal(full.length, 1, 'not before');
    const rests = (closeAfter - 2) * windowMs;
    const again = over(ms=>{
        const at = ms % (rests + 5 * windowMs);
        return at < 5 * windowMs ? 2 : at % 100 < 50 ? 1 : 0;
    }, 1000);
    assert.deepEqual(again.map(({ opened })=>opened), [true], 'kept from burst to burst');
});

test('an executor in use stays, whatever the others do, and one next to nobody uses goes', ()=>{
    for (const [part, stays] of /** @type {[number, boolean][]} */ ([[1, true], [0.03, true],
        [0.001, false], [0, false]]))
    {
        const need = createExecutorNeed();
        const open = [{ index: 1 }, { index: 2 }];
        need.look(0, open, false);
        for (let window = 1; window <= 10 * closeAfter; window++)
        {
            // Nobody stands ready, and the process's own executor runs no thread at all.
            need.used(1, part * windowMs);
            need.look(window * windowMs, open, false);
        }
        assert.equal(need.spare(1), !stays, `${part} of the time`);
        assert.equal(need.spare(2), true);
    }
});

test('no steady load, at the threshold or about it, has one opened and let go in turn', ()=>{
    for (let seed = 1; seed <= 30; seed++)
    {
        const next = random(seed);
        // Threads that each compute a part of the time, their work meeting by chance.
        const parts = Array.from({ length: 2 + Math.floor(next() * 3) }, ()=>next());
        const changes = over(()=>parts.reduce((sum, part)=>sum + (next() < part ? 1 : 0), 0),
            600);
        const closed = changes.filter(({ opened })=>!opened).length;
        assert.ok(closed <= 1, `seed ${seed}, parts ${parts}: ${JSON.stringify(changes)}`);
    }
    // Two whose need lies on the threshold itself.
    for (const off of [-0.02, -0.01, 0, 0.01, 0.02])
    {
        const next = random(7);
        const part = Math.sqrt(steady + off);
        const changes = over(()=>(next() < part ? 1 : 0) + (next() < part ? 1 : 0), 3000);
        assert.ok(changes.filter(({ opened })=>!opened).length === 0, JSON.stringify(changes));
    }
});

test('a slice longer than a window counts as the windows it lasted, an idle stretch as rest', ()=>{
    const need = createExecutorNeed();
    const one = [{ index: 1 }];
    need.look(0, [], false);
    const long = opening;
    need.waited(long);
    assert.equal(need.look(long, [], false), true);
    assert.equal(need.wantsMore(), true);
    need.changed();
    assert.equal(need.look(long + closeAfter * windowMs, one, false), true);
    assert.equal(need.spare(1), true, 'nobody ran all that time');
    // One on its way: what waits meanwhile waits for it.
    need.changed();
    need.waited(1e6);
    need.look(long + 2 * closeAfter * windowMs, [], true);
    assert.equal(need.wantsMore(), false);
});
