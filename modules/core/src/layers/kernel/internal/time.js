/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Time as the guest sees it.
 *
 * The guest's clock cannot simply be the host's. While our own code runs -- a
 * trap being handled, an image being mapped -- the guest executes nothing, and
 * if that interval is not credited to the guest's clock, a program measuring how
 * long its own frame took concludes it took no time and speeds up. Equally, a
 * long host-side operation must not appear to the guest as a single enormous
 * jump, because code that divides by elapsed time will produce something absurd.
 *
 * So virtual time advances with the guest, and host-side intervals are credited up to a
 * ceiling. The numbers lie in the run's memory, in one block its thread alone moves, and Rust
 * counts them (`clock-rust/clock.rs`): a fraction made in JavaScript is an object each time.
 */

import { bufferReaching } from '@bottlify/cellar';
import { UPTIME_MS, SYSTEM_MS, MACHINE_MS } from '../../../system/guest-time.js';
import { HOST_HALVES, hostWhole, readHost } from '../../../system/host-clock.js';
import { rustModule } from '../../../system/rust-module.js';
import { CLOCK_32, CLOCK_64 } from './clock.bytes.js';

/** @typedef {import('../../../system/guest-time.js').ClockReading} ClockReading */

/** When a run on the virtual clock starts, the same for every one: 2026-01-01, UTC. */
const VIRTUAL_EPOCH = 1767225600000;

/** Where this thread's `performance.now` counts from: read once, as each read makes a number. */
const ORIGIN_MS = performance.timeOrigin;

/**
 * The machine's clock, in milliseconds since 1970 and their fractions. Date.now's whole ones
 * woke a sleep up to one early and told a frame's length one off; and it is set back when
 * the machine's date is. Where a browser coarsens this clock, it coarsens that one as much.
 */
export const machineNow = ()=>ORIGIN_MS + performance.now();

/**
 * The clock the guest's is credited from. The machine's; or, on `clock: 'virtual'`,
 * the program's own instructions as time and the waits nothing else could run in
 * (`leap`), so that a run on one executor is the same whenever and wherever it is
 * made.
 *
 * @param {() => number | null} virtualNow  The cpu layer's; null on the machine's clock.
 */
export function createHostClock(virtualNow){
    const virtual = virtualNow() !== null;
    let leapt = VIRTUAL_EPOCH;
    return {
        virtual,
        /** The machine's date, which a sleep and its owner move; null on the virtual clock. */
        date: virtual ? null : ()=>Date.now(),
        now: virtual ? ()=>/** @type {number} */ (virtualNow()) + leapt : machineNow,
        /** Whole milliseconds of the same clock from some moment, for a wait to be told by. */
        whole: virtual ? ()=>/** @type {number} */ (virtualNow()) + leapt : hostWhole,
        /** Passes a wait on the virtual clock. @param {number} ms */
        leap(ms){
            leapt += ms;
        },
    };
}

/** The block past what `guest-time.js` names, by doubles (`clock.rs`), and its length. */
const WALL = 3, EPOCH = 4, HELD = 5, SKIPPED = 6, LAST = 7, AT = 8, STARTED = 9, ORIGIN = 10;
const CELLS = 11;
/** What a jump answers. */
const MOVED = 1, HELD_BACK = 2;

/** @typedef {Record<'credit' | 'advance' | 'skip' | 'date' | 'hold',
 *     (...args: number[]) => number>} Counting */

/**
 * The guest's clock, in the run's memory.
 *
 * @param {Object} options
 * @param {import('../../../system/slot-rows.js').Run} options.run
 * @param {() => number} [options.now]      Host clock, in milliseconds.
 * @param {(() => number) | null} [options.date]  The host's date, which the guest's is held to
 *     (`wallClock`); null, it is carried from the start by guest time alone.
 */
export function createClock({ run, now = machineNow, date = null }){
    const place = run.place(CELLS * 8, { name: 'clock' });
    const buffer = bufferReaching(run.memory, place + CELLS * 8);
    /** The block; a copy of it once it is given back. */
    let ms = new Float64Array(buffer, place, CELLS).fill(0);
    const wallHalves = new Uint16Array(buffer, place + WALL * 8, 4);
    const counting = /** @type {Counting} */ (/** @type {unknown} */ (
        rustModule(run.memory, CLOCK_32, CLOCK_64)));
    const clock = place / 4;
    ms[STARTED] = now();
    ms[EPOCH] = Math.floor(ms[STARTED]);
    ms[HELD] = -Infinity;
    ms[MACHINE_MS] = NaN;
    ms[ORIGIN] = ORIGIN_MS;
    const held = date === null ? 0 : 1;
    let disposed = false;
    let overtaken = 0;
    /** The program ran, and the host's event loop, where its calls are answered, has had no
     * turn since; and a jump was refused for that. */
    let answerDue = false;
    let heldBack = false;
    let heldJumps = 0;
    /**
     * The guest's date follows its uptime. On a sleep or a clock adjustment
     * only the date returns to the host's, even if it went back.
     * @returns {ClockReading}
     */
    const reading = ()=>{
        if (!disposed && counting.date(clock, held) === 1 && date !== null)
        {
            counting.hold(clock, date());
        }
        return ms;
    };
    /** @type {((times: ClockReading) => void)[]} */
    const moved = [];
    const tell = ()=>{
        const times = reading();
        for (let at = 0; at < moved.length; at++)
        {
            moved[at](times);
        }
    };

    return {
        /**
         * The counter and its mirrors must agree before the clock's caller
         * gives control back to the program.
         *
         * @param {(times: ClockReading) => void} listener
         */
        whenMoved(listener){
            moved.push(listener);
        },

        /**
         * Time between slices counts too, or the guest falls behind its sound
         * device. Cap a stall but credit an intentional wait in full. One
         * crediting a clock: where it was credited to is the block's.
         * @param {() => number} source @param {number} cap  milliseconds
         * @returns {(limit?: number, fresh?: boolean, told?: boolean) => void} Credit the clock up
         *     to the given limit. A fresh one reads the machine's clock, on any clock; another
         *     goes by its last read on this thread (`HOST_MS`). Not `told`, the mirrors hear of
         *     it with the next credit, which has to come before the program runs on.
         */
        creditFrom(source, cap){
            const machine = source === machineNow ? 1 : 0;
            ms[LAST] = source();
            let owed = false;
            return (limit = cap, fresh = true, told = true)=>{
                if (fresh)
                {
                    readHost();
                }
                if (disposed)
                {
                    return;
                }
                // By halves, small integers: the fraction itself is a number made.
                for (let half = 0; half < 4; half++)
                {
                    wallHalves[half] = HOST_HALVES[half];
                }
                if (machine === 0)
                {
                    ms[AT] = source();
                }
                if (counting.credit(clock, limit, machine) === 1)
                {
                    owed = true;
                }
                if (owed && told)
                {
                    owed = false;
                    tell();
                }
            };
        },

        /** The program ran: what it asked of the host may be answered in the event loop's turn. */
        guestRan(){
            answerDue = true;
        },
        /** The event loop had its turn. */
        hostAnswered(){
            answerDue = heldBack = false;
        },
        /** Whether a jump waits for that turn. */
        heldBack: ()=>heldBack,

        /** Milliseconds of guest time since boot. */
        virtualTime: ()=>ms[UPTIME_MS],

        reading,
        /** The guest's date in milliseconds since 1970. */
        wallClock: ()=>reading()[SYSTEM_MS],

        /**
         * The guest ran for real: advance its clock by the wall time that passed.
         *
         * @param {number} elapsedMs
         */
        advance(elapsedMs){
            if (!disposed)
            {
                counting.advance(clock, elapsedMs);
                tell();
            }
        },

        /**
         * Moves the clock to a deadline the machine is only waiting for.
         *
         * Every thread is in a timed wait and nothing else can run, so the wait
         * is the only thing that can change the machine's mind and there is
         * nothing to gain by sitting through it in real time.
         *
         * Never past the host's clock, though, and that bound is the whole
         * point: a machine with nothing to do may catch up with real time and
         * must not overtake it. Overtaking is what makes a program's own clock
         * run fast -- animations play at several times their speed, and it asks
         * a real sound device for far more audio than it can drain.
         *
         * Nor before the host had a turn to answer in, where the jump is more than a remainder
         * (`guestRan`): after a stall it was 200 ms at once, and a wait ended in its time-out
         * with what it waited for already on its way.
         *
         * @param {number} targetMs  Guest time the machine is waiting for.
         * @returns {boolean} whether the clock moved
         */
        skipTo(targetMs){
            if (disposed)
            {
                return false;
            }
            const machine = now === machineNow;
            if (machine)
            {
                ms[WALL] = performance.now();
            }
            else
            {
                ms[AT] = now();
            }
            const jump = counting.skip(clock, targetMs, answerDue ? 1 : 0, machine ? 1 : 0);
            if (jump === MOVED)
            {
                tell();
                return true;
            }
            if (jump === HELD_BACK)
            {
                heldBack = true;
                heldJumps++;
            }
            else
            {
                overtaken++;
            }
            return false;
        },

        /** Gives the block back: the clock stands, and says what it said. */
        dispose(){
            if (!disposed)
            {
                disposed = true;
                ms = ms.slice();
                run.give(place);
            }
        },

        diagnostics(){
            return {
                virtualMs: Math.round(ms[UPTIME_MS]),
                wallMs: Math.round(now() - ms[STARTED]),
                // Guest time handed over for a wait nobody had to sit through,
                // and the times that was refused because the clock had already
                // caught up with the host's.
                skippedMs: Math.round(ms[SKIPPED]),
                overtaken,
                // Jumps put off until the host had a turn to answer in.
                heldJumps,
            };
        },
    };
}
