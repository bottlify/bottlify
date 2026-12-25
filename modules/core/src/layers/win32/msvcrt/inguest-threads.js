/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The C++ library's mutexes, condition variables and call_once in the guest, over kernel32's
 * slim lock and condition variable, whose addresses the tables below are given. To 2012's and
 * 2013's headers a mutex is a block behind a pointer: its flags, room for the lock, the owner's
 * thread id and how often it was taken; a condition variable a pointer to kernel32's. Since
 * 2015 both are the program's own objects, valid as a compiler lays them out: a pointer nothing
 * uses, then the lock or the condition variable, a mutex's flags before.
 */

/** @typedef {import('./guest-code.js').Guest} Guest */
/** @typedef {import('./guest-code.js').i32} i32 */
/** @typedef {import('./guest-code.js').u32} u32 */
/** @typedef {import('./guest-code.js').ptr} ptr */

/** kernel32's exports, one address each. */
export const ACQUIRE = new Uint32Array(1);
export const TRY_ACQUIRE = new Uint32Array(1);
export const RELEASE = new Uint32Array(1);
export const SLEEP = new Uint32Array(1);
export const WAKE = new Uint32Array(1);
export const WAKE_ALL = new Uint32Array(1);
export const ENTER = new Uint32Array(1);
export const LEAVE = new Uint32Array(1);
export const INIT_ONCE = new Uint32Array(1);
export const WAIT = new Uint32Array(1);
export const EXIT_CODE = new Uint32Array(1);
export const CLOSE = new Uint32Array(1);
/** The library's own: milliseconds left until an xtime, and a started thread's block let go of. */
export const TIME_LEFT = new Uint32Array(1);
export const LET_GO = new Uint32Array(1);
/** Starts the thread a _Pad waits for, 0, or throws; any other answer: it was not run. */
export const START_PAD = new Uint32Array(1);
/** Throws what std::thread does where the system has no thread for it. */
export const CANNOT_START = new Uint32Array(1);
/** The lock every call_once shares and, eight bytes on, what waits for one that runs. */
export const ONCE = new Uint32Array(1);
/** Calls a call_once's routine under a frame of the exceptions' (`onceUnwound`). */
export const GUARDED = new Uint32Array(1);

/** _Mtx_init's flags. */
export const MUTEX_PLAIN = 0x1;
export const MUTEX_RECURSIVE = 0x100;
/** _Thrd_success and its kin. */
const SUCCESS = 0;
const TIMED_OUT = 2;
const BUSY = 3;
const FAILED = 4;
/** The calling thread's id in its block, in pointers. */
const THREAD_ID = 9;
/**
 * A mutex's owner lies at seven pointers and eight, how often it was taken right after;
 * its lock one pointer in.
 */
const OWNER = 7;
const INFINITE = 0xffffffff;
const NOBODY = 0xffffffff;
/** A once_flag's states: not begun, done, running. */
const NOT_BEGUN = 0;
const DONE = 1;
const RUNNING = 2;
/** EXCEPTION_RECORD's flags of an unwind, and the answer that lets the search go on. */
const UNWINDING = 0x6;
const CONTINUE_SEARCH = 1;

/**
 * A mutex taken: by its owner again it is counted, or refused as busy where it was made
 * neither plain nor recursive. `acquire` is kernel32's, from the tables of the code placed.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u32' | 'setU32' | 'teb' | 'callStd' | 'pointerBytes'>} guest
 * @param {ptr} block @param {u32} flags
 * @param {u32} acquire
 * @returns {i32}
 */
export function lockBlock({ u32, setU32, teb, callStd, pointerBytes }, block, flags,
    acquire)
{
    const owner = pointerBytes * OWNER + 8;
    const count = owner + 4;
    const me = u32(teb() + pointerBytes * THREAD_ID);
    if (u32(block + owner) === me)
    {
        if (flags !== MUTEX_PLAIN && (flags & MUTEX_RECURSIVE) === 0)
        {
            return BUSY;
        }
        setU32(block + count, (u32(block + count) + 1) >>> 0);
        return SUCCESS;
    }
    callStd(acquire, block + pointerBytes);
    setU32(block + owner, me);
    setU32(block + count, 1);
    return SUCCESS;
}

/**
 * A mutex taken where it is nobody's, or counted as `lockBlock` does.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u32' | 'setU32' | 'teb' | 'callStd' | 'pointerBytes'>} guest
 * @param {ptr} block @param {u32} flags
 * @param {u32} acquire
 * @returns {i32}
 */
export function tryBlock({ u32, setU32, teb, callStd, pointerBytes }, block, flags,
    acquire)
{
    const owner = pointerBytes * OWNER + 8;
    const count = owner + 4;
    const me = u32(teb() + pointerBytes * THREAD_ID);
    if (u32(block + owner) === me)
    {
        if (flags !== MUTEX_PLAIN && (flags & MUTEX_RECURSIVE) === 0)
        {
            return BUSY;
        }
        setU32(block + count, (u32(block + count) + 1) >>> 0);
        return SUCCESS;
    }
    const taken = callStd(acquire, block + pointerBytes);
    if ((taken & 0xff) === 0)
    {
        return BUSY;
    }
    setU32(block + owner, me);
    setU32(block + count, 1);
    return SUCCESS;
}

/**
 * @guestCode cdecl
 * @param {Pick<Guest, 'u32' | 'setU32' | 'callStd' | 'pointerBytes'>} guest
 * @param {ptr} block @param {u32} release
 * @returns {i32}
 */
export function unlockBlock({ u32, setU32, callStd, pointerBytes }, block, release){
    const owner = pointerBytes * OWNER + 8;
    const count = owner + 4;
    const left = (u32(block + count) - 1) >>> 0;
    setU32(block + count, left);
    if (left === 0)
    {
        setU32(block + owner, NOBODY);
        callStd(release, block + pointerBytes);
    }
    return SUCCESS;
}

/**
 * @guestCode cdecl
 * @param {Pick<Guest, 'u32' | 'teb' | 'pointerBytes'>} guest
 * @param {ptr} block
 * @returns {i32}
 */
export function ownsBlock({ u32, teb, pointerBytes }, block){
    const owner = pointerBytes * OWNER + 8;
    const count = owner + 4;
    return u32(block + count) !== 0
        && u32(block + owner) === u32(teb() + pointerBytes * THREAD_ID) ? 1 : 0;
}

/**
 * Asleep on a condition variable of kernel32's: the mutex is nobody's until the
 * thread wakes, and its own again after.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u32' | 'setU32' | 'teb' | 'callStd' | 'pointerBytes'>} guest
 * @param {ptr} sleepers @param {ptr} block @param {u32} left
 * @param {u32} sleep
 * @returns {i32}
 */
export function sleepOn({ u32, setU32, teb, callStd, pointerBytes }, sleepers, block, left,
    sleep)
{
    const owner = pointerBytes * OWNER + 8;
    const count = owner + 4;
    setU32(block + owner, NOBODY);
    setU32(block + count, 0);
    const woken = callStd(sleep, sleepers, block + pointerBytes, left, 0);
    setU32(block + owner, u32(teb() + pointerBytes * THREAD_ID));
    setU32(block + count, 1);
    return woken === 0 ? TIMED_OUT : SUCCESS;
}

/**
 * int _Mtx_lock(_Mtx_t *mutex)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} mutex
 * @returns {i32}
 */
export function _Mtx_lock({ u32, setU32, ptr, teb, callStd, pointerBytes }, mutex){
    const block = ptr(mutex);
    return lockBlock({ u32, setU32, teb, callStd, pointerBytes }, block, u32(block), ACQUIRE[0]);
}

/**
 * int _Mtx_lock(_Mtx_t *mutex), both the program's own
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} mutex
 * @returns {i32}
 */
export function lockInPlace({ u32, setU32, teb, callStd, pointerBytes }, mutex){
    return lockBlock({ u32, setU32, teb, callStd, pointerBytes }, mutex + pointerBytes, u32(mutex),
        ACQUIRE[0]);
}

/**
 * int _Mtx_trylock(_Mtx_t *mutex)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} mutex
 * @returns {i32}
 */
export function _Mtx_trylock({ u32, setU32, ptr, teb, callStd, pointerBytes }, mutex){
    const block = ptr(mutex);
    return tryBlock({ u32, setU32, teb, callStd, pointerBytes }, block, u32(block), TRY_ACQUIRE[0]);
}

/**
 * int _Mtx_trylock(_Mtx_t *mutex), both the program's own
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} mutex
 * @returns {i32}
 */
export function tryInPlace({ u32, setU32, teb, callStd, pointerBytes }, mutex){
    return tryBlock({ u32, setU32, teb, callStd, pointerBytes }, mutex + pointerBytes, u32(mutex),
        TRY_ACQUIRE[0]);
}

/**
 * int _Mtx_unlock(_Mtx_t *mutex)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} mutex
 * @returns {i32}
 */
export function _Mtx_unlock({ u32, setU32, ptr, callStd, pointerBytes }, mutex){
    return unlockBlock({ u32, setU32, callStd, pointerBytes }, ptr(mutex), RELEASE[0]);
}

/**
 * int _Mtx_unlock(_Mtx_t *mutex), both the program's own
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} mutex
 * @returns {i32}
 */
export function unlockInPlace({ u32, setU32, callStd, pointerBytes }, mutex){
    return unlockBlock({ u32, setU32, callStd, pointerBytes }, mutex + pointerBytes,
        RELEASE[0]);
}

/**
 * int _Mtx_current_owns(_Mtx_t *mutex)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} mutex
 * @returns {i32}
 */
export function _Mtx_current_owns({ u32, ptr, teb, pointerBytes }, mutex){
    return ownsBlock({ u32, teb, pointerBytes }, ptr(mutex));
}

/**
 * int _Mtx_current_owns(_Mtx_t *mutex), both the program's own
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} mutex
 * @returns {i32}
 */
export function ownsInPlace({ u32, teb, pointerBytes }, mutex){
    return ownsBlock({ u32, teb, pointerBytes }, mutex + pointerBytes);
}

/**
 * int _Cnd_wait(_Cnd_t *condition, _Mtx_t *mutex)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} condition @param {ptr} mutex
 * @returns {i32}
 */
export function _Cnd_wait({ u32, setU32, ptr, teb, callStd, pointerBytes }, condition, mutex){
    return sleepOn({ u32, setU32, teb, callStd, pointerBytes }, ptr(condition), ptr(mutex),
        INFINITE, SLEEP[0]);
}

/**
 * int _Cnd_wait(_Cnd_t *condition, _Mtx_t *mutex), both the program's own
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} condition @param {ptr} mutex
 * @returns {i32}
 */
export function waitInPlace({ u32, setU32, teb, callStd, pointerBytes }, condition, mutex){
    return sleepOn({ u32, setU32, teb, callStd, pointerBytes }, condition + pointerBytes,
        mutex + pointerBytes, INFINITE, SLEEP[0]);
}

/**
 * int _Cnd_timedwait(_Cnd_t *condition, _Mtx_t *mutex, const xtime *until)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} condition @param {ptr} mutex @param {ptr} until
 * @returns {i32}
 */
export function _Cnd_timedwait({ u32, setU32, ptr, teb, call, callStd, pointerBytes }, condition,
    mutex, until)
{
    const left = call(TIME_LEFT[0], until);
    return sleepOn({ u32, setU32, teb, callStd, pointerBytes }, ptr(condition), ptr(mutex), left,
        SLEEP[0]);
}

/**
 * int _Cnd_timedwait(_Cnd_t *condition, _Mtx_t *mutex, const xtime *until), both the program's own
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} condition @param {ptr} mutex @param {ptr} until
 * @returns {i32}
 */
export function timedInPlace({ u32, setU32, teb, call, callStd, pointerBytes }, condition,
    mutex, until)
{
    const left = call(TIME_LEFT[0], until);
    return sleepOn({ u32, setU32, teb, callStd, pointerBytes }, condition + pointerBytes,
        mutex + pointerBytes, left, SLEEP[0]);
}

/**
 * int _Cnd_signal(_Cnd_t *condition)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} condition
 * @returns {i32}
 */
export function _Cnd_signal({ ptr, callStd }, condition){
    callStd(WAKE[0], ptr(condition));
    return SUCCESS;
}

/**
 * int _Cnd_signal(_Cnd_t *condition), both the program's own
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} condition
 * @returns {i32}
 */
export function signalInPlace({ callStd, pointerBytes }, condition){
    callStd(WAKE[0], condition + pointerBytes);
    return SUCCESS;
}

/**
 * int _Cnd_broadcast(_Cnd_t *condition)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} condition
 * @returns {i32}
 */
export function _Cnd_broadcast({ ptr, callStd }, condition){
    callStd(WAKE_ALL[0], ptr(condition));
    return SUCCESS;
}

/**
 * int _Cnd_broadcast(_Cnd_t *condition), both the program's own
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} condition
 * @returns {i32}
 */
export function broadcastInPlace({ callStd, pointerBytes }, condition){
    callStd(WAKE_ALL[0], condition + pointerBytes);
    return SUCCESS;
}

/**
 * void _Call_onceEx(int *once, void (*routine)(void *), void *argument)
 *
 * The lock is not held while the routine runs, so one that calls another once
 * waits for nobody but that one; one that throws leaves it to the next caller.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} once @param {ptr} routine @param {ptr} argument
 * @returns {void}
 */
export function _Call_onceEx({ u32, setU32, call, callStd }, once, routine, argument){
    if (u32(once) === DONE)
    {
        return;
    }
    callStd(ACQUIRE[0], ONCE[0]);
    while (u32(once) === RUNNING)
    {
        callStd(SLEEP[0], (ONCE[0] + 8) >>> 0, ONCE[0], INFINITE, 0);
    }
    if (u32(once) !== DONE)
    {
        setU32(once, RUNNING);
        callStd(RELEASE[0], ONCE[0]);
        call(GUARDED[0], routine, argument, once);
        callStd(ACQUIRE[0], ONCE[0]);
        setU32(once, DONE);
        callStd(WAKE_ALL[0], (ONCE[0] + 8) >>> 0);
    }
    callStd(RELEASE[0], ONCE[0]);
}

/**
 * int std::_Execute_once(once_flag &once, int (__stdcall *routine)(void *, void *, void **),
 * void *argument)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} once @param {ptr} routine @param {ptr} argument
 * @returns {i32}
 */
export function executeOnce({ callStd }, once, routine, argument){
    return callStd(INIT_ONCE[0], once, routine, argument, 0);
}

/**
 * The handler of the frame `GUARDED` calls a routine under: as an exception goes
 * past, the once is not begun again and who waits for it is woken.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} record @param {ptr} frame
 * @returns {i32}
 */
export function onceUnwound({ u32, setU32, ptr, callStd, pointerBytes }, record, frame){
    if ((u32(record + 4) & UNWINDING) !== 0)
    {
        const once = ptr(frame + (pointerBytes === 8 ? 0x28 : 8));
        callStd(ACQUIRE[0], ONCE[0]);
        setU32(once, NOT_BEGUN);
        callStd(RELEASE[0], ONCE[0]);
        callStd(WAKE_ALL[0], (ONCE[0] + 8) >>> 0);
    }
    return CONTINUE_SEARCH;
}

/**
 * void std::threads::_Mtx_lock(void *section)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} section
 * @returns {void}
 */
export function enterSection({ callStd }, section){
    callStd(ENTER[0], section);
}

/**
 * void std::threads::_Mtx_unlock(void *section)
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} section
 * @returns {void}
 */
export function leaveSection({ callStd }, section){
    callStd(LEAVE[0], section);
}

/**
 * int _Thrd_join(_Thrd_t thread, int *code), a 32-bit process's: the thread's handle
 * and id by value.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {u32} handle @param {u32} id @param {ptr} code
 * @returns {i32}
 */
export function joinThread({ callStd }, handle, id, code){
    if (callStd(WAIT[0], handle, INFINITE) === -1
        || code !== 0 && callStd(EXIT_CODE[0], handle, code) === 0)
    {
        return FAILED;
    }
    return callStd(CLOSE[0], handle) === 0 ? FAILED : SUCCESS;
}

/**
 * The same of a 64-bit process, which passes where its copy of the _Thrd_t is.
 *
 * @guestCode cdecl
 * @param {Guest} guest @param {ptr} thread @param {ptr} code
 * @returns {i32}
 */
export function joinThreadAt({ u32, callStd }, thread, code){
    const handle = u32(thread);
    if (callStd(WAIT[0], handle, INFINITE) === -1
        || code !== 0 && callStd(EXIT_CODE[0], handle, code) === 0)
    {
        return FAILED;
    }
    return callStd(CLOSE[0], handle) === 0 ? FAILED : SUCCESS;
}

/**
 * Where a thread `_Thrd_create` made starts: the block's routine called with
 * its argument, the block let go of first, and what it answers the exit code.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} block
 * @returns {u32}
 */
export function threadStart({ ptr, call, pointerBytes }, block){
    const routine = ptr(block);
    const argument = ptr(block + pointerBytes);
    call(LET_GO[0], block);
    return call(routine, argument) >>> 0;
}

/**
 * void std::_Pad::_Launch(_Thrd_t *thread) - the pad's mutex, held since it was made, is let go
 * of asleep, until the thread says it has what it needs (`releasePad`). With no thread there is
 * nobody to say it: the creator throws, or with no memory for that has a thread that is none.
 *
 * @guestCode thiscall
 * @param {Guest} guest @param {ptr} pad @param {ptr} thread
 * @returns {void}
 */
export function launchPad({ u8, u32, setU32, ptr, teb, call, callStd, pointerBytes }, pad, thread){
    const block = ptr(pad + pointerBytes * 2);
    if (call(START_PAD[0], thread, pad) !== 0)
    {
        setU32(thread + pointerBytes, 0);
        call(CANNOT_START[0]);
        return;
    }
    while (u8(pad + pointerBytes * 3) === 0)
    {
        sleepOn({ u32, setU32, teb, callStd, pointerBytes }, ptr(pad + pointerBytes), block,
            INFINITE, SLEEP[0]);
    }
}

/**
 * void std::_Pad::_Release()
 *
 * @guestCode thiscall
 * @param {Guest} guest @param {ptr} pad
 * @returns {void}
 */
export function releasePad({ setU8, ptr, callStd, pointerBytes }, pad){
    const lock = ptr(pad + pointerBytes * 2);
    callStd(ACQUIRE[0], lock + pointerBytes);
    setU8(pad + pointerBytes * 3, 1);
    callStd(WAKE[0], ptr(pad + pointerBytes));
    callStd(RELEASE[0], lock + pointerBytes);
}
