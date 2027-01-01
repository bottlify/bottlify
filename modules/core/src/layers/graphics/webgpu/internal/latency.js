/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How far a program may run ahead of the device it draws on.
 *
 * Nothing a present does waits for the GPU to draw what it was handed: the
 * frame is recorded, replayed onto the queue once its pipelines exist, and the
 * call answers. A device slower than the program then falls further behind
 * for as long as the program runs -- a queue that grows, a picture that shows
 * a key press later and later, and a read of the last frame that waits for all
 * of it. A Windows driver holds the presenting call instead once a few frames
 * are queued (Direct3D's maximum frame latency is three unless the program
 * sets another), and so does this: each frame a presenting call queues is
 * counted from the call until the device has finished the work submitted with
 * it, and a call that queues one past the bound waits for the oldest to
 * finish. The wait is the bridge's: the call answers with a promise, its
 * thread parks on it, and the scheduler runs the others meanwhile.
 */

import { lossOf } from '../loss.js';

/** The frames the device may still be working on when a presenting call answers. */
export const DEFAULT_MAX_FRAME_LATENCY = 3;

/**
 * @typedef {(submitted?: PromiseLike<unknown> | null) => Promise<void> | null} FrameQueued
 *     A presenting call has queued a frame. `submitted` settles once the
 *     frame's work is on the queue -- a replay waits for its pipelines first --
 *     and is absent when it already is. Answers null when the call may answer
 *     at once, or what it waits on first.
 */

/**
 * The same by calls, no promise a frame: `recorded` as a presenting call has queued one answers
 * its ticket, 0 where none are counted; `submitted` as its work is on the queue, `dropped` as
 * its replay failed; `held` is what the call that recorded the last waits on, null for nothing.
 *
 * @typedef {{ recorded: () => number, submitted: (ticket: number) => void,
 *     dropped: (ticket: number) => void, held: () => Promise<void> | null }} FrameBound
 */

/**
 * @param {{ queue?: any, limit?: number, device?: any,
 *     now?: () => number, ends?: () => import('./device-answers.js').Asks | null }} [options]
 *     A `queue` without `onSubmittedWorkDone` (no GPU, a recording double) counts and bounds
 *     nothing; a `limit` of zero bounds nothing and still counts. Once `device` is lost nothing
 *     is counted or held: it may never say it finished. `ends`, asked for once a frame is
 *     queued, counts each end the device owes.
 */
export function createFrameLatency(options = {}){
    const { queue = null, device = null, now = ()=>performance.now() } = options;
    const wanted = options.limit ?? DEFAULT_MAX_FRAME_LATENCY;
    let limit = Number.isFinite(wanted) && wanted > 0 ? Math.floor(wanted) : 0;
    let open = typeof queue?.onSubmittedWorkDone === 'function';
    /** Frames counted, and how many of them the device has finished. */
    let queued = 0;
    let finished = 0;
    let peak = 0;
    let held = 0;
    let heldMs = 0;
    /**
     * Where the finished frames' time went, summed: from the presenting call
     * until the frame's work was on the queue (its pipelines built, its
     * replay done), and the GPU's own share after that - each frame counted
     * from when it was queued or the frame before it finished, whichever came
     * later, so a queue that backs up is not counted once per frame in it.
     */
    let timedFrames = 0;
    let toQueueMs = 0;
    let gpuMs = 0;
    let lastDoneAt = -Infinity;
    /**
     * When each frame on the queue and not done was queued and submitted, the oldest at
     * `oldestAt`: the queue ends them in their order, so what hears an end is made once.
     */
    let times = new Float64Array(16);
    let oldestAt = 0;
    let timesHeld = 0;
    /**
     * Calls waiting, oldest first, each until the frames ahead of its own
     * are down to the bound.
     *
     * @type {{ ticket: number, since: number, release: () => void }[]}
     */
    const waiting = [];

    /** Whether the oldest call waiting may go. */
    const oldestDue = ()=>!open || finished >= waiting[0].ticket - limit;
    const releaseDue = ()=>{
        while (waiting.length > 0 && oldestDue())
        {
            const due = /** @type {typeof waiting[number]} */ (waiting.shift());
            heldMs += now() - due.since;
            due.release();
        }
    };
    /** @type {import('./device-answers.js').Asks | null} */
    let ends = null;
    const timesGone = ()=>{
        oldestAt = (oldestAt + 1) % (times.length / 2);
        timesHeld--;
    };
    const ended = ()=>{
        timesGone();
        ends?.answered();
        done();
    };
    const finishedOne = ()=>{
        const doneAt = now();
        const onQueueAt = times[oldestAt * 2 + 1];
        timedFrames++;
        toQueueMs += onQueueAt - times[oldestAt * 2];
        gpuMs += Math.max(0, doneAt - Math.max(onQueueAt, lastDoneAt));
        lastDoneAt = Math.max(lastDoneAt, doneAt);
        ended();
    };
    /** @param {number} queuedAt @param {number} onQueueAt */
    const timesKept = (queuedAt, onQueueAt)=>{
        const room = times.length / 2;
        if (timesHeld === room)
        {
            const wider = new Float64Array(times.length * 2);
            for (let at = 0; at < times.length; at++)
            {
                wider[at] = times[(oldestAt * 2 + at) % times.length];
            }
            times = wider;
            oldestAt = 0;
        }
        const at = (oldestAt + timesHeld++) % (times.length / 2) * 2;
        times[at] = queuedAt;
        times[at + 1] = onQueueAt;
    };
    const done = ()=>{
        finished++;
        releaseDue();
    };
    const shut = ()=>{
        open = false;
        releaseDue();
    };
    const leave = device && lossOf(device).watch(shut);
    /** The device outlives whoever draws on it, and is left. */
    const close = ()=>{
        leave?.();
        shut();
    };

    // The device fence covers only work already submitted when it is asked.
    // Its failure or a failed replay releases the ticket without crediting GPU time.
    /** @param {number} queuedAt */
    const submittedAt = queuedAt=>{
        const onQueueAt = now();
        try
        {
            const asked = queue.onSubmittedWorkDone();
            ends ??= options.ends?.() ?? null;
            ends?.asked();
            timesKept(queuedAt, onQueueAt);
            asked.then(finishedOne, ended);
        }
        catch {
            done();
        }
    };
    /**
     * The frames recorded and not on the queue yet, each at its ticket's place: the ticket, 0 for
     * none, and when it was recorded. Several devices draw on one queue, so they may reach it
     * out of their order.
     */
    let recordedFrames = new Float64Array(16);
    /** The place of a ticket, -1 for one that is not there. @param {number} ticket */
    const placeOf = ticket=>{
        const at = ticket % (recordedFrames.length / 2) * 2;
        return ticket > 0 && recordedFrames[at] === ticket ? at : -1;
    };
    /** @param {number} ticket @param {number} at */
    const keepRecorded = (ticket, at)=>{
        while (recordedFrames[ticket % (recordedFrames.length / 2) * 2] !== 0)
        {
            widenRecorded();
        }
        const place = ticket % (recordedFrames.length / 2) * 2;
        recordedFrames[place] = ticket;
        recordedFrames[place + 1] = at;
    };
    const widenRecorded = ()=>{
        const before = recordedFrames;
        recordedFrames = new Float64Array(before.length * 2);
        for (let at = 0; at < before.length; at += 2)
        {
            if (before[at] !== 0)
            {
                const place = before[at] % before.length * 2;
                recordedFrames[place] = before[at];
                recordedFrames[place + 1] = before[at + 1];
            }
        }
    };
    const recorded = ()=>{
        if (!open)
        {
            return 0;
        }
        // The most the device was ever behind, this frame among them:
        // with a bound, one more than the bound at most.
        const ticket = ++queued;
        peak = Math.max(peak, queued - finished);
        keepRecorded(ticket, now());
        return ticket;
    };
    /** @param {number} ticket */
    const submitted = ticket=>{
        const place = placeOf(ticket);
        if (place >= 0)
        {
            recordedFrames[place] = 0;
            submittedAt(recordedFrames[place + 1]);
        }
    };
    /** @param {number} ticket */
    const dropped = ticket=>{
        const place = placeOf(ticket);
        if (place >= 0)
        {
            recordedFrames[place] = 0;
            done();
        }
    };
    const heldNow = ()=>(!open || limit === 0 || finished >= queued - limit ? null
        : waitFor(queued));
    /** @param {PromiseLike<unknown>} replayed @param {number} ticket */
    const afterReplay = (replayed, ticket)=>{
        Promise.resolve(replayed).then(()=>submitted(ticket), ()=>dropped(ticket));
    };
    /** @param {number} ticket @returns {Promise<void>} */
    const waitFor = ticket=>{
        held++;
        return new Promise(release=>{
            waiting.push({ ticket, since: now(), release });
        });
    };

    return {
        /** One frame at the most from now on: as many as a program had that held the device back
         * itself (`remote/given-locks.js`). */
        near(){
            limit = 1;
        },
        /** @type {FrameQueued} */
        queued(replayed){
            const ticket = recorded();
            if (replayed)
            {
                afterReplay(replayed, ticket);
            }
            else
            {
                submitted(ticket);
            }
            return heldNow();
        },

        /** @type {FrameBound} */
        frames: { recorded, submitted, dropped, held: heldNow },

        /**
         * The finished frames' time so far, unrounded: a reader takes the
         * difference between two readings to place it in its own frames.
         * @param {(value: number) => void} write
         */
        times(write){
            write(timedFrames);
            write(toQueueMs);
            write(gpuMs);
        },

        /** Counts and holds nothing from here on, and lets whoever waits go. */
        close,

        diagnostics(){
            return {
                limit,
                counting: open,
                inFlight: queued - finished,
                peak,
                frames: queued,
                held,
                heldMs: Math.round(heldMs),
                waiting: waiting.length,
                // Where the finished frames' time went: until the frame was on
                // the queue (its pipelines built, its replay done), and the
                // GPU's own share after.
                timed: timedFrames,
                toQueueMs: Math.round(toQueueMs),
                gpuMs: Math.round(gpuMs),
            };
        },
    };
}
