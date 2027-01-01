/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NEED_RULE, createExecutorNeed } from './executor-need.js';

const { windowMs, openAfter, closeAfter, share, atOnceMs, atOnceShare } = NEED_RULE;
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
        need.glance(ms, comes !== Infinity);
        if (!need.look(ms, past(), comes !== Infinity) && !need.wantsMore())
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
        assert.ok(changes[0].window * windowMs <= 2 * atOnceMs, 'at once');
        assert.ok(changes[threads - 2].window <= (threads - 1) * (openAfter + 2));
    }
});

test('a burst opens none, however often it comes, nor does one thread', ()=>{
    assert.deepEqual(over(()=>1, 1000), []);
    // Four compute for a part of a second, as at a level's small loads, and one goes on alone.
    for (const burst of [STEP, atOnceMs / 4, atOnceMs * (atOnceShare - 0.05)])
    {
        assert.deepEqual(over(ms=>ms % (5 * windowMs) < burst ? 4 : 1, 1000), [], `${burst}`);
    }
});

test('a thread that stands beside a busy one has an executor in half a second', ()=>{
    for (let began = 0; began < atOnceMs; began += STEP)
    {
        // Of a real run's time a fifth and more is the turns' own, in which nobody stands.
        const next = random(began + 1);
        const [first] = over(ms=>(ms > 10 * windowMs + began && next() < 0.77 ? 2 : 1), 20);
        const after = first.window * windowMs - 10 * windowMs - began;
        assert.ok(after >= atOnceMs * atOnceShare - 2 * STEP && after <= 500,
            `${after} ms, begun ${began} into a window`);
    }
});

test('a load that stays under six tenths and needs one has it in three short windows, and the'
    + ' thickest that did not need one never, however their work and their rests lie', ()=>{
    // Work and rests of up to 60 ms. One load of Call of Duty 4 did so for two seconds; 0.35 is
    // the most Warcraft 3 came to.
    for (let seed = 1; seed <= 200; seed++)
    {
        for (const [part, needs] of /** @type {[number, boolean][]} */ ([[0.56, true],
            [0.35, false]]))
        {
            const next = random(seed);
            /** @type {boolean[]} */
            const stands = [];
            for (let worked = 0, length = 0; length < 4 * windowMs / STEP;)
            {
                const ahead = worked >= part * length;
                for (let run = 1 + Math.floor(next() * (ahead ? 12 * (1 - part) : 12 * part));
                    run > 0; run--)
                {
                    stands.push(!ahead);
                    worked += ahead ? 0 : 1;
                    length++;
                }
            }
            const began = Math.floor(next() * atOnceMs / STEP) * STEP;
            const [first] = over(ms=>(ms > began && stands[(ms - began) / STEP] ? 2 : 1), 2);
            assert.equal(first !== undefined, needs, `seed ${seed}, a share of ${part}`);
            assert.ok(!needs || first.window * windowMs - began <= 3 * atOnceMs,
                `seed ${seed}: ${first?.window * windowMs - began} ms`);
        }
    }
});

test('the most a short window came to is told, where it opens one and where it does not', ()=>{
    const need = createExecutorNeed();
    need.glance(0, false);
    /** Each window's share, and whether one is on its way in it. @type {[number, boolean][]} */
    const windows = [[0.1, false], [0.4, false], [0.2, false], [1, true], [0.8, false]];
    const most = windows.map(([part, opening], window)=>{
        need.waited(part * atOnceMs);
        need.glance((window + 1) * atOnceMs, opening);
        return [need.shortMost(), need.wantsMore()];
    });
    // What waits while one is on its way is none of it.
    assert.deepEqual(most, [[0.1, false], [0.4, false], [0.4, false], [0.4, false], [0.8, true]]);
});

test('need that has gaps waits for its several windows', ()=>{
    // Four tenths of each tenth of a second: never half of a quarter of one.
    const [first] = over(ms=>(ms % 100 < 40 ? 2 : 1), 20);
    assert.equal(first.window, openAfter);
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
    for (let seed = 1; seed <= 60; seed++)
    {
        const next = random(seed);
        // Threads that each compute a part of the time, their work meeting by chance.
        const parts = Array.from({ length: 2 + Math.floor(next() * 3) }, ()=>next());
        const changes = over(()=>parts.reduce((sum, part)=>sum + (next() < part ? 1 : 0), 0),
            2000);
        const closed = changes.filter(({ opened })=>!opened).length;
        assert.ok(closed <= 1, `seed ${seed}, parts ${parts}: ${JSON.stringify(changes)}`);
    }
    // Two whose need lies on the threshold itself.
    for (const off of [-0.02, -0.01, 0, 0.01, 0.02])
    {
        const next = random(7);
        const part = Math.sqrt(share + off);
        const changes = over(()=>(next() < part ? 1 : 0) + (next() < part ? 1 : 0), 10_000);
        assert.ok(changes.filter(({ opened })=>!opened).length === 0, JSON.stringify(changes));
    }
});

test('a slice longer than a window counts as the windows it lasted, an idle stretch as rest', ()=>{
    const need = createExecutorNeed();
    const one = [{ index: 1 }];
    need.look(0, [], false);
    const long = openAfter * windowMs;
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
