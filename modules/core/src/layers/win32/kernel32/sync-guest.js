/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * WaitForSingleObject, SetEvent, ResetEvent, ReleaseMutex and ReleaseSemaphore
 * in the guest, over the words `kernel/internal/sync-words.js` lays out: a
 * handle's says an event's state (`MIRROR`), or where its object's own word is
 * and of which kind. A word is changed with `lock cmpxchg`, one written back
 * as it was too, which orders the caller's memory as the host's crossing did.
 * What has to wait, is refused or is kept by the host goes there as it was made.
 * Sleep and SleepEx beside them: a time of zero with no thread to give the turn to.
 */

/** @typedef {import('../msvcrt/guest-code.js').Guest} Guest */
/** @typedef {import('../msvcrt/guest-code.js').u32} u32 */
/** @typedef {import('../msvcrt/guest-code.js').ptr} ptr */

/** Handles below four times this have a word: 64 KiB of table. */
export const EVENT_SLOTS = 0x4000;
/** Mutexes with a word of their own: 64 KiB of them. */
export const MUTEX_SLOTS = 0x4000;
/** Events' words and, at the table's end, the semaphores' two each: 64 KiB for both. */
export const EVENT_WORD_SLOTS = 0x4000;
export const SEMAPHORE_SLOTS = 0x800;

/** What a handle's word says of an event with none of its own, or of NULL (`MIRROR`). */
const CLEAR = 1;
const SET = 3;
const INVALID = 2;
/** The kind of the object whose word the rest of a handle's is the address of. */
const EVENT_TAG = 1;
const MUTEX_TAG = 2;
const SEMAPHORE_TAG = 3;
/** An event's word (`EVENT_WORD`): past these two the host keeps it. */
const SIGNALLED = 1;
const MANUAL = 2;
/** A mutex's (`MUTEX_WORD`): takes below its bits, the owner's id above. */
const RECURSION = 0x7f;
const MUTEX_HOST = 0x80;
const OWNER_SHIFT = 8;
/** A semaphore's first word (`SEMAPHORE_WORD`): the host keeps it; its count. */
const HOST = 0x80000000;
const COUNT = 0x7fffffff;
const WAIT_OBJECT_0 = 0;
const WAIT_TIMEOUT = 0x102;
const WAIT_FAILED = 0xffffffff;
const ERROR_INVALID_HANDLE = 6;

/**
 * The kernel's table of handle words: its address, written into the code's
 * copy of this table where the code is placed.
 */
export const HANDLE_WORDS = new Uint32Array(1);
/** The kernel's word of how many threads wait to run with no executor: its address, the same way. */
export const READY_WORD = new Uint32Array(1);
/**
 * How often a wait looks again at a mutex another thread holds before the host
 * queues it: `LOOKS_BESIDE` where that thread may be running on another executor,
 * none on one alone. Queued, a thread is given the mutex while it is off the
 * processor, and the next to come waits for it to run.
 */
export const MUTEX_LOOKS = new Uint32Array(1);
/** Chosen by a sweep of 0 to 4000 over holds of 200 to 8000 instructions. */
export const LOOKS_BESIDE = 4000;

/**
 * DWORD WaitForSingleObject(HANDLE, DWORD dwMilliseconds)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {u32} handle @param {u32} timeout
 * @returns {u32}
 */
export function WaitForSingleObject({ u32, setU32, compareExchange, teb, host, pointerBytes },
    handle, timeout)
{
    const index = handle >>> 2;
    if (index >= EVENT_SLOTS)
    {
        return host();
    }
    const word = u32(HANDLE_WORDS[0] + index * 4);
    if (word < 4)
    {
        if (word === CLEAR && timeout === 0)
        {
            return WAIT_TIMEOUT;
        }
        if (word !== INVALID || handle !== 0)
        {
            return host();
        }
        setU32(teb() + (pointerBytes === 8 ? 0x68 : 0x34), ERROR_INVALID_HANDLE);
        return WAIT_FAILED;
    }
    const kind = word & 3;
    const at = (word - kind) >>> 0;
    let state = u32(at);
    let next = state;
    if (kind === EVENT_TAG)
    {
        if ((state & SIGNALLED) === 0)
        {
            if (timeout !== 0)
            {
                return host();
            }
            return WAIT_TIMEOUT;
        }
        if (state > (SIGNALLED | MANUAL))
        {
            return host();
        }
        if ((state & MANUAL) === 0)
        {
            next = 0;
        }
    }
    else if (kind === MUTEX_TAG)
    {
        const mine = u32(teb() + (pointerBytes === 8 ? 0x48 : 0x24)) << OWNER_SHIFT;
        for (let looks = timeout === 0 ? 0 : MUTEX_LOOKS[0]; looks !== 0 && state !== 0
            && (state & MUTEX_HOST) === 0 && ((state ^ mine) >>> 0) >= RECURSION;
            looks = (looks - 1) >>> 0)
        {
            state = u32(at);
        }
        // Free, or the caller's already: any other word differs past the count.
        if (state !== 0 && ((state ^ mine) >>> 0) >= RECURSION)
        {
            return host();
        }
        next = state === 0 ? (mine | 1) >>> 0 : (state + 1) >>> 0;
    }
    else
    {
        if ((state & COUNT) === 0)
        {
            if (timeout !== 0)
            {
                return host();
            }
            return WAIT_TIMEOUT;
        }
        if ((state & HOST) !== 0)
        {
            return host();
        }
        next = (state - 1) >>> 0;
    }
    if (compareExchange(at, state, next) !== state)
    {
        return host();
    }
    return WAIT_OBJECT_0;
}

/**
 * BOOL ReleaseMutex(HANDLE)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {u32} handle
 * @returns {u32}
 */
export function ReleaseMutex({ u32, compareExchange, teb, host, pointerBytes }, handle){
    const index = handle >>> 2;
    if (index >= EVENT_SLOTS)
    {
        return host();
    }
    const word = u32(HANDLE_WORDS[0] + index * 4);
    if (word < 4 || (word & 3) !== MUTEX_TAG)
    {
        return host();
    }
    const at = (word - MUTEX_TAG) >>> 0;
    const state = u32(at);
    const mine = u32(teb() + (pointerBytes === 8 ? 0x48 : 0x24)) << OWNER_SHIFT;
    const takes = (state ^ mine) >>> 0;
    if (takes === 0 || takes > RECURSION
        || compareExchange(at, state, takes === 1 ? 0 : (state - 1) >>> 0) !== state)
    {
        return host();
    }
    return 1;
}

/**
 * BOOL SetEvent(HANDLE): an event signalled already, whoever keeps its word, is
 * left so. Call of Duty 4 set such events 16.9 million times in nine minutes.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {u32} handle
 * @returns {u32}
 */
export function SetEvent({ u32, compareExchange, host }, handle){
    const index = handle >>> 2;
    if (index >= EVENT_SLOTS)
    {
        return host();
    }
    const word = u32(HANDLE_WORDS[0] + index * 4);
    if (word === SET)
    {
        return 1;
    }
    if (word < 4 || (word & 3) !== EVENT_TAG)
    {
        return host();
    }
    const at = (word - EVENT_TAG) >>> 0;
    const state = u32(at);
    if ((state & SIGNALLED) === 0 && state > (SIGNALLED | MANUAL)
        || compareExchange(at, state, state | SIGNALLED) !== state)
    {
        return host();
    }
    return 1;
}

/**
 * BOOL ResetEvent(HANDLE): one not signalled is left so.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {u32} handle
 * @returns {u32}
 */
export function ResetEvent({ u32, compareExchange, host }, handle){
    const index = handle >>> 2;
    if (index >= EVENT_SLOTS)
    {
        return host();
    }
    const word = u32(HANDLE_WORDS[0] + index * 4);
    if (word === CLEAR)
    {
        return 1;
    }
    if (word < 4 || (word & 3) !== EVENT_TAG)
    {
        return host();
    }
    const at = (word - EVENT_TAG) >>> 0;
    const state = u32(at);
    if ((state & SIGNALLED) !== 0 && state > (SIGNALLED | MANUAL)
        || compareExchange(at, state, state & ~SIGNALLED) !== state)
    {
        return host();
    }
    return 1;
}

/**
 * BOOL ReleaseSemaphore(HANDLE, LONG lReleaseCount, LPLONG lpPreviousCount)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {u32} handle @param {u32} count @param {ptr} previous
 * @returns {u32}
 */
export function ReleaseSemaphore({ u32, setU32, compareExchange, host }, handle, count, previous){
    const index = handle >>> 2;
    if (index >= EVENT_SLOTS)
    {
        return host();
    }
    const word = u32(HANDLE_WORDS[0] + index * 4);
    if (word < 4 || (word & 3) !== SEMAPHORE_TAG)
    {
        return host();
    }
    const at = (word - SEMAPHORE_TAG) >>> 0;
    const state = u32(at);
    // A count of zero or less is refused, and one past the maximum, by the host.
    if ((state & HOST) !== 0 || (count | 0) <= 0 || count > (u32(at + 4) - state) >>> 0)
    {
        return host();
    }
    if (compareExchange(at, state, state + count) !== state)
    {
        return host();
    }
    if (previous !== 0)
    {
        setU32(previous, state);
    }
    return 1;
}

/**
 * VOID Sleep(DWORD dwMilliseconds): zero gives the rest of the turn to a thread
 * waiting to run, and with none is back at once. Call of Duty 4's threads waited
 * on each other so, 16.8 million calls a run, four of five of its crossings.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {u32} milliseconds
 * @returns {u32}
 */
export function Sleep({ u32, host }, milliseconds){
    if (milliseconds !== 0 || u32(READY_WORD[0]) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * DWORD SleepEx(DWORD dwMilliseconds, BOOL bAlertable): Sleep, but an alertable
 * one, which has the thread's queued routines to run, is the host's.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {u32} milliseconds @param {u32} alertable
 * @returns {u32}
 */
export function SleepEx({ u32, host }, milliseconds, alertable){
    if ((milliseconds | alertable) !== 0 || u32(READY_WORD[0]) !== 0)
    {
        return host();
    }
    return 0;
}
