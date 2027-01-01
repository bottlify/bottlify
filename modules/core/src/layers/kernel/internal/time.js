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
 * So virtual time advances with the guest, and host-side intervals are credited
 * with a floor and a ceiling (§12.6).
 */

import { UPTIME_MS, SYSTEM_MS, MACHINE_MS } from '../../../system/guest-time.js';
import { HOST_MS, hostWhole, readHost } from '../../../system/host-clock.js';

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
const machineNow = ()=>ORIGIN_MS + performance.now();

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

/** A jump this short passes only what the last credit had not reached: no wait is cut by it. */
const SMALL_JUMP_MS = 1;

/** How far the guest's date may be off the host's, and how much guest time goes between looks. */
const DATE_OFF_MS = 1000;
const DATE_LOOK_MS = 100;
/** The most of a millisecond a date carries: a number as large as one rounds more to the next. */
const MOST_OF_A_TICK = 0.9995;

/**
 * @param {Object} [options]
 * @param {() => number} [options.now]      Host clock, in milliseconds.
 * @param {(() => number) | null} [options.date]  The host's date, which the guest's is held to
 *     (`wallClock`); null, it is carried from the start by guest time alone.
 * @param {number} [options.floorMs]        Below this, an interval is not worth crediting.
 * @param {number} [options.ceilingMs]      No single credit exceeds this.
 */
export function createClock({
    now = machineNow,
    date = null,
    floorMs = 0.5,
    ceilingMs = 16,
} = {})
{
    const startedAt = now();
    /** The date at guest time 0, whole, so that both move at the same ticks, which the end of a
     * wait is at too; and the guest time it was last held to the host's at. */
    const dated = new Float64Array([Math.floor(startedAt), -Infinity]);
    const [EPOCH, HELD] = [0, 1];
    // A move and its host reading go to every mirror together.
    const ms = new Float64Array(5);
    ms[MACHINE_MS] = NaN;
    const [CREDITED, SKIPPED] = [3, 4];
    let capped = 0;
    let ignored = 0;
    let overtaken = 0;
    /** The program ran, and the host's event loop, where its calls are answered, has had no
     * turn since; and a jump was refused for that. */
    let answerDue = false;
    let heldBack = false;
    let heldJumps = 0;
    /** @type {number | null} */
    let suspendedAt = null;
    /**
     * The guest's date follows its uptime. On a sleep or a clock adjustment
     * only the date returns to the host's, even if it went back.
     * @returns {ClockReading}
     */
    const reading = ()=>{
        const at = ms[UPTIME_MS];
        if (date !== null && at - dated[HELD] >= DATE_LOOK_MS)
        {
            dated[HELD] = at;
            const off = date() - (dated[EPOCH] + at);
            if (Math.abs(off) > DATE_OFF_MS)
            {
                dated[EPOCH] += Math.round(off);
            }
        }
        const whole = Math.floor(at);
        ms[SYSTEM_MS] = dated[EPOCH] + whole + Math.min(at - whole, MOST_OF_A_TICK);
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
         * device. Cap a stall but credit an intentional wait in full. Apply
         * fractions here so no boxed interval crosses a call every turn.
         * @param {() => number} source @param {number} cap  milliseconds
         * @returns {(limit?: number, fresh?: boolean, told?: boolean) => void} Credit the clock up
         *     to the given limit. A fresh one reads the machine's clock, on any clock; another
         *     goes by its last read on this thread (`HOST_MS`). Not `told`, the mirrors hear of
         *     it with the next credit, which has to come before the program runs on.
         */
        creditFrom(source, cap){
            const last = new Float64Array([source()]);
            const read = new Float64Array(1);
            let owed = false;
            return (limit = cap, fresh = true, told = true)=>{
                // Read here where it is the machine's: a fraction handed back is a number made.
                if (fresh)
                {
                    readHost();
                }
                if (source === machineNow)
                {
                    read[0] = ORIGIN_MS + HOST_MS[0];
                }
                else
                {
                    read[0] = source();
                }
                const at = read[0];
                const passed = at - last[0];
                last[0] = at;
                if (passed > 0 && limit > 0)
                {
                    // Each added where it is known: the lesser of the two is a number made.
                    if (passed < limit)
                    {
                        ms[UPTIME_MS] += passed;
                    }
                    else
                    {
                        ms[UPTIME_MS] += limit;
                    }
                    ms[MACHINE_MS] = source === machineNow ? at : NaN;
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
            ms[UPTIME_MS] += elapsedMs;
            ms[MACHINE_MS] = NaN;
            tell();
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
            const at = now();
            const passed = at - startedAt;
            const jump = (targetMs < passed ? targetMs : passed) - ms[UPTIME_MS];
            if (!(jump > 0))
            {
                overtaken++;
                return false;
            }
            if (answerDue && jump > SMALL_JUMP_MS)
            {
                heldBack = true;
                heldJumps++;
                return false;
            }
            ms[UPTIME_MS] += jump;
            ms[MACHINE_MS] = now === machineNow ? at : NaN;
            tell();
            ms[SKIPPED] += jump;
            return true;
        },

        /** Our code is about to run; the guest is not executing from here. */
        suspend(){
            suspendedAt = now();
        },

        /**
         * Our code is done. Credits the guest for the interval, bounded.
         *
         * @returns {number} the milliseconds actually credited
         */
        resume(){
            if (suspendedAt === null)
            {
                return 0;
            }
            const at = now();
            const elapsed = at - suspendedAt;
            suspendedAt = null;

            // Too short to matter: crediting sub-millisecond noise on every trap
            // would make the guest's clock drift ahead of anything real.
            if (elapsed < floorMs)
            {
                ignored++;
                return 0;
            }

            // Too long to hand over at once. A one-second stall delivered whole
            // would make a frame look a thousand times slower than any real one,
            // and code that scales by elapsed time reacts to that violently.
            const credit = Math.min(elapsed, ceilingMs);
            if (elapsed > ceilingMs)
            {
                capped++;
            }
            ms[UPTIME_MS] += credit;
            ms[CREDITED] += credit;
            ms[MACHINE_MS] = now === machineNow ? at : NaN;
            tell();
            return credit;
        },

        diagnostics(){
            return {
                virtualMs: Math.round(ms[UPTIME_MS]),
                wallMs: Math.round(now() - startedAt),
                creditedMs: Math.round(ms[CREDITED]),
                // Frequent capping means the host is stalling for longer than the
                // guest can be told about, and the two clocks are drifting apart.
                capped,
                ignored,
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
