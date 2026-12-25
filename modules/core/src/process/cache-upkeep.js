/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the run's cache owes its disk and its memory, a part at a time: a save of what was kept,
 * a sweep of what lies idle. A clock says when each is due. The run's turns do the parts as well
 * as timers: the thread that holds the cache runs the program, and may not come to its timers
 * for minutes of play, which left all a load had translated to a tab that was then closed.
 */

/** How often, at most, what the run kept is written out with an index naming it (`persist`). */
export const SAVE_MS = 2000;
/** Between two parts on a timer: a save whole held the thread for 31 to 63 ms, a part for a
 * tenth of it. */
const PART_GAP_MS = 4;
/** Of the time that passes, what the parts may take of a program's turns. */
const TURNS_SHARE = 1 / 20;
/** Where long passed since the last, parts are done together till they took so long. */
const STOP_MS = 4;

/** What `times` holds: when a save and a sweep are due, when the last parts ended, when a turn
 * may do more, and when the timer comes. */
const [SAVE_DUE, SWEEP_DUE, ENDED, TURN_DUE, TIMER_DUE] = [0, 1, 2, 3, 4];

/**
 * @param {Object} deps
 * @param {() => boolean | null} deps.savePart  as the keeper's: null while more is left
 * @param {() => boolean} deps.sweepPart  as the keeper's: true while more is left
 * @param {(whole: boolean) => void} deps.saved  told of each save's end, whether it was whole
 * @param {() => void} deps.sweeps  told as each sweep begins
 * @param {number} deps.sweepMs  how often; Infinity, never
 * @param {() => number} [deps.now]
 */
export function cacheUpkeep({ savePart, sweepPart, saved, sweeps, sweepMs,
    now = ()=>performance.now() })
{
    const times = Float64Array.of(Infinity, now() + sweepMs, now(), -Infinity, Infinity);
    let saving = false;
    let sweeping = false;
    /** Whether anything was kept since the save under way began: the next one's. */
    let keptSince = false;
    let savedLast = true;
    let closed = false;
    /** @type {any} */
    let timer = null;

    const part = ()=>{
        // In turns, so that neither waits for the other's end.
        savedLast = saving && !(sweeping && savedLast);
        if (!savedLast)
        {
            sweeping = sweepPart();
            return;
        }
        const whole = savePart();
        if (whole !== null)
        {
            saving = false;
            saved(whole);
            times[SAVE_DUE] = keptSince ? now() + SAVE_MS : Infinity;
            keptSince = false;
        }
    };
    /** Begins what is due. */
    const begin = ()=>{
        const at = now();
        if (!saving && at >= times[SAVE_DUE])
        {
            saving = true;
            times[SAVE_DUE] = Infinity;
        }
        if (!sweeping && at >= times[SWEEP_DUE])
        {
            sweeping = true;
            times[SWEEP_DUE] = at + sweepMs;
            sweeps();
        }
    };
    const parts = ()=>{
        const from = now();
        const most = Math.min(STOP_MS, (from - times[ENDED]) * TURNS_SHARE);
        let end = from;
        let longest = 0;
        for (let going = true; going;)
        {
            const began = end;
            part();
            end = now();
            longest = Math.max(longest, end - began);
            going = (saving || sweeping) && end - from + longest <= most;
        }
        times[ENDED] = end;
        times[TURN_DUE] = end + (end - from) / TURNS_SHARE;
    };
    /** Has the timer come by the next thing to do, where it would not. */
    const arm = ()=>{
        const at = now();
        const due = saving || sweeping ? at + PART_GAP_MS
            : Math.min(times[SAVE_DUE], times[SWEEP_DUE]);
        if (closed || due >= times[TIMER_DUE])
        {
            return;
        }
        clearTimeout(timer);
        times[TIMER_DUE] = due;
        timer = setTimeout(tick, Math.max(0, due - at));
        // A run's timer is not what keeps a host's process alive.
        timer.unref?.();
    };
    const tick = ()=>{
        times[TIMER_DUE] = Infinity;
        begin();
        if (saving || sweeping)
        {
            parts();
        }
        arm();
    };
    arm();
    return {
        /** A save is wanted of what was just kept, with what is kept in `SAVE_MS` after it. */
        persist(){
            if (saving)
            {
                keptSince = true;
            }
            else if (times[SAVE_DUE] === Infinity)
            {
                times[SAVE_DUE] = now() + SAVE_MS;
                arm();
            }
        },
        /** A turn of the run's loop: a part of what is due, once its share of the time is up. */
        turn(){
            if (closed || now() < times[TURN_DUE])
            {
                return;
            }
            const was = saving || sweeping;
            begin();
            if (saving || sweeping)
            {
                parts();
                was || arm();
            }
        },
        stop(){
            closed = true;
            clearTimeout(timer);
        },
    };
}
