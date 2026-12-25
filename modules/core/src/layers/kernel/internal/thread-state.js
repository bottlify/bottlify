/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What a thread's record says of it: its state, and the priority it runs at. */

/** @enum {string} */
export const ThreadState = {
    /** Runnable, waiting for a turn. */
    READY: 'ready',
    /** On the CPU right now. */
    RUNNING: 'running',
    /** Waiting for something; not a candidate until woken. */
    BLOCKED: 'blocked',
    /** Finished. Its handle may outlive it. */
    TERMINATED: 'terminated',
};

/** The base of the normal priority class, and the two relative values pinned outside it. */
const NORMAL_BASE = 8;
const THREAD_PRIORITY_IDLE = -15;
const THREAD_PRIORITY_TIME_CRITICAL = 15;

/**
 * A thread's absolute priority, from the relative one a program set on it.
 *
 * @param {number} relative
 */
export function absolutePriority(relative){
    if (relative === THREAD_PRIORITY_IDLE)
    {
        return 1;
    }
    if (relative === THREAD_PRIORITY_TIME_CRITICAL)
    {
        return 15;
    }
    return NORMAL_BASE + relative;
}

/**
 * The one processor an affinity mask names, or -1.
 *
 * @param {number | undefined} mask
 */
export const pinOf = mask=>(mask === undefined || mask === 0 || (mask & (mask - 1)) !== 0 ? -1
    : 31 - Math.clz32(mask));
