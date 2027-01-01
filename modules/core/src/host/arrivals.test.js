/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { random } from '../../../cork/src/testing/sequences.js';
import { PENDING_YIELD_MS, pagePacing } from '../app.js';
import { testRun } from '../layers/log/testing.fixture.js';
import { placePageLink, openEngineEnd } from './page-link.js';
import { createArrivals } from './arrivals.js';
import { RUNG_YIELD_MS, WORKER_YIELD_MS, enginePacing } from './engine-pacing.js';

test('a message is known of once a trip, also one posted during it; a reader is called until its'
    + ' end, also from inside', ()=>{
    const arrivals = createArrivals();
    const posted = [3, 0];
    posted.forEach((_, at)=>arrivals.posts(()=>posted[at]));
    assert.equal(arrivals.posted(), false, 'what was posted before');
    posted[1]++;
    assert.equal(arrivals.posted(), true);
    assert.equal(arrivals.posted(), true, 'until a trip');
    arrivals.taken();
    assert.equal(arrivals.posted(), false);
    posted[0]++;
    assert.equal(arrivals.posted(), true, 'during the trip');

    /** @type {string[]} */
    const read = [];
    const ends = [arrivals.reads(()=>read.push('first')), arrivals.reads(()=>{
        read.push('second');
        ends[1]();
        ends[1]();
    })];
    arrivals.hear();
    assert.deepEqual(read, ['second', 'first']);
    arrivals.hear();
    assert.deepEqual(read, ['second', 'first', 'first']);
});

/** How what comes is sent: in shared memory, as a message, or answered by the browser to a thread
 * of the program that waits for it. */
const SENT = { MEMORY: 0, MESSAGE: 1, ANSWER: 2 };

const QUIET = { suspended: 0, fetching: 0, idlers: 0, spun: 0 };

/**
 * An engine's pacing over a link of its own, on `clock`.
 *
 * @param {any} t @param {{ now: number }} clock @param {any} [how]
 */
function pacedOn(t, clock, how){
    const { link } = openEngineEnd(placePageLink(testRun).a, {}, undefined, testRun);
    t.after(()=>link.close());
    return /** @type {any} */ (enginePacing({ run: testRun, link, turn: async()=>{},
        threaded: true, hidden: ()=>false, now: ()=>clock.now, ...how }));
}

/** How long a quiet run of half a millisecond a turn goes on until its next trip. */
function untilTrip(/** @type {any} */ pacing, /** @type {{ now: number }} */ clock){
    pacing.resumed();
    const from = clock.now;
    for (clock.now += 0.5; !pacing.yield(QUIET);)
    {
        clock.now += 0.5;
    }
    return clock.now - from;
}

test('a row of the browser\'s answers nobody waits for has the trips of a clock of 4 ms, and so'
    + ' has a run on a network', async t=>{
    const clock = { now: 0 };
    const { pacing } = pacedOn(t, clock);
    assert.equal(untilTrip(pacing, clock), RUNG_YIELD_MS);
    /** @type {(value?: any) => void} */
    let end = ()=>{};
    const first = pacing.arrivals.during(new Promise(resolve=>{
        end = resolve;
    }));
    const refused = pacing.arrivals.during(Promise.reject(new Error('refused')));
    assert.equal(untilTrip(pacing, clock), WORKER_YIELD_MS);
    await assert.rejects(refused, /refused/);
    assert.equal(untilTrip(pacing, clock), WORKER_YIELD_MS, 'the other goes on');
    end('stored');
    assert.equal(await first, 'stored');
    assert.equal(untilTrip(pacing, clock), RUNG_YIELD_MS);
    assert.equal(untilTrip(pacedOn(t, clock, { networked: true }).pacing, clock),
        WORKER_YIELD_MS);
});

/**
 * The turns of a run on a clock of its own, things coming to its thread at the moments of `comes`:
 * how long each stood until it was met, and how many trips to the event loop there were.
 *
 * @param {any} pacing @param {{ now: number }} clock
 * @param {{ at: number, sent: number }[]} comes @param {number[]} turns  each one's length
 * @param {(() => void)} post  raises the count of messages
 */
function stood(pacing, clock, comes, turns, post){
    const left = [...comes];
    /** @type {typeof comes} */
    let here = [];
    /** @type {{ sent: number, ms: number, turn: number }[]} */
    const delays = [];
    let trips = 0;
    let turn = 0;
    /** @param {(one: typeof comes[number]) => boolean} which */
    const met = which=>{
        delays.push(...here.filter(which)
            .map(({ sent, at })=>({ sent, ms: clock.now - at, turn })));
        here = here.filter(one=>!which(one));
    };
    pacing.arrivals?.reads(()=>met(one=>one.sent === SENT.MEMORY));
    for (turn of turns)
    {
        clock.now += turn;
        while (left.length > 0 && left[0].at <= clock.now)
        {
            const one = /** @type {typeof comes[number]} */ (left.shift());
            if (one.sent === SENT.MESSAGE)
            {
                post();
            }
            here.push(one);
        }
        if (pacing.yield({ suspended: here.filter(one=>one.sent === SENT.ANSWER).length,
            fetching: 0, idlers: 0, spun: 0 }))
        {
            trips++;
            met(()=>true);
            pacing.resumed();
        }
    }
    return { delays, trips };
}

test('nothing that comes stands longer than by a clock of 4 ms, and what another thread sends'
    + ' stands a turn', t=>{
    for (let seed = 0; seed < 300; seed++)
    {
        const draw = random(seed);
        const turns = Array.from({ length: 400 }, ()=>0.05 + draw() * 1.5);
        const longest = Math.max(...turns);
        const over = turns.reduce((sum, one)=>sum + one, 0) - RUNG_YIELD_MS;
        const comes = Array.from({ length: seed % 5 === 0 ? 0 : 60 }, ()=>({ at: draw() * over,
            sent: Math.floor(draw() * 3) })).sort((a, b)=>a.at - b.at);
        const clock = { now: 0 };
        const now = ()=>clock.now;
        const by = stood(pagePacing({ macrotask: async()=>{}, hidden: ()=>false, now,
            yieldMs: WORKER_YIELD_MS }), clock, comes, turns, ()=>{});

        clock.now = 0;
        const { pacing, cork } = pacedOn(t, clock);
        const { posted } = cork.config.doorbell;
        const heard = stood(pacing, clock, comes, turns,
            ()=>Atomics.add(new Int32Array(posted.buffer), posted.index, 1));

        assert.equal(heard.delays.length, comes.length, `seed ${seed}: each was met`);
        for (const { sent, ms, turn } of heard.delays)
        {
            assert.ok(ms <= (sent === SENT.ANSWER ? PENDING_YIELD_MS + longest : turn),
                `seed ${seed}: one sent by ${sent} stood ${ms} ms`);
        }
        assert.ok(by.delays.every(one=>one.ms <= WORKER_YIELD_MS + longest));
        if (comes.length === 0)
        {
            assert.ok(heard.trips <= over / RUNG_YIELD_MS + 1 && by.trips > 2 * heard.trips,
                `seed ${seed}: ${heard.trips} trips, ${by.trips} by the clock`);
        }
    }
});
