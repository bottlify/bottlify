/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The guest's clock in JavaScript, what `clock-rust` is held to.
 */

import { UPTIME_MS, SYSTEM_MS, MACHINE_MS } from '../../../system/guest-time.js';
import { HOST_MS, readHost } from '../../../system/host-clock.js';
import { machineNow } from './time.js';

/** @typedef {import('../../../system/guest-time.js').ClockReading} ClockReading */

const ORIGIN_MS = performance.timeOrigin;
const SMALL_JUMP_MS = 1;
const DATE_OFF_MS = 1000;
const DATE_LOOK_MS = 100;
const MOST_OF_A_TICK = 0.9995;

/**
 * @param {Object} [options]
 * @param {() => number} [options.now]      Host clock, in milliseconds.
 * @param {(() => number) | null} [options.date]  The host's date, which the guest's is held to
 *     (`wallClock`); null, it is carried from the start by guest time alone.
 */
export function clockInJavaScript({
    now = machineNow,
    date = null,
} = {})
{
    const startedAt = now();
    /** The date at guest time 0, whole, so that both move at the same ticks, which the end of a
     * wait is at too; and the guest time it was last held to the host's at. */
    const dated = new Float64Array([Math.floor(startedAt), -Infinity]);
    const [EPOCH, HELD] = [0, 1];
    // A move and its host reading go to every mirror together.
    const ms = new Float64Array(4);
    ms[MACHINE_MS] = NaN;
    const SKIPPED = 3;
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

        diagnostics(){
            return {
                virtualMs: Math.round(ms[UPTIME_MS]),
                wallMs: Math.round(now() - startedAt),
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
