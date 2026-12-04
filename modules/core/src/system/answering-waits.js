/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread's blocking waits on another thread, which keep answering what
 * other threads ask of this one. The thread that holds the run cache's keeper
 * answers workers' keeper requests (a graphics worker's reserve) on its event
 * loop; a wait of its own that blocks - a write into a page a lend holds, a
 * lend's fence - holds those requests while the worker it waits for may be
 * waiting on one of them. So every such wait goes through `waitAnswering`,
 * and what this thread answers (`answerWhileWaiting`) is answered between
 * slices of it.
 */

import { deadlineOf } from '@bottlify/cellar';

/**
 * The longest a wait sleeps before it answers what this thread was asked:
 * a request made meanwhile waits that long at most.
 */
export const ANSWER_EVERY_MS = 1;

/** What this thread answers while it waits. @type {Set<() => void>} */
const answering = new Set();

/**
 * Answers what other threads ask of this one while it waits, until the
 * returned function is called.
 *
 * @param {() => void} answer  answers every request waiting now, without blocking
 * @returns {() => void}
 */
export function answerWhileWaiting(answer){
    answering.add(answer);
    return ()=>{
        answering.delete(answer);
    };
}

/**
 * `wait` until it is done or `deadline` passes, answering what this thread
 * is asked every `ANSWER_EVERY_MS` meanwhile: whether it was done.
 *
 * @param {(deadline: number) => boolean} wait  blocks until it is done (true) or its
 *     deadline passes (false); a deadline is Cellar's (`deadlineOf`)
 * @param {number} deadline
 * @returns {boolean}
 */
export function waitAnswering(wait, deadline){
    if (answering.size === 0)
    {
        return wait(deadline);
    }
    for (;;)
    {
        const slice = Math.min(deadline, deadlineOf(ANSWER_EVERY_MS));
        if (wait(slice))
        {
            return true;
        }
        for (const answer of answering)
        {
            answer();
        }
        if (slice >= deadline)
        {
            return false;
        }
    }
}
