/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createDeadlines } from '../../../system/deadlines.js';
import { JOB_TRAP_BYTES, RUN, jobLoopCode, writeJob } from '../common/job-loop.js';
import { dueAfter } from '../../../system/guest-time.js';

/** SetThreadPriority's relative value for the highest priority there is. */
const THREAD_PRIORITY_TIME_CRITICAL = 15;

/**
 * Multimedia timers: `timeSetEvent`'s callbacks, on a thread of their own.
 *
 * Windows fires a multimedia timer's routine from a timer thread, at the
 * requested period, whatever the program's own threads are doing -- audio
 * middleware builds its mixing on exactly that. The shape is the wave notice
 * thread's (`thread.js`): a loop of a few guest instructions asks the host for
 * the next routine to call, calls it, asks again. The difference is what the
 * asking trap does with nothing due: it blocks the thread with a deadline, the
 * earliest due time, and the kernel's clock wakes it there, to ask again.
 *
 * The event forms (`TIME_CALLBACK_EVENT_SET`/`_PULSE`) signal instead of
 * calling, so nothing of theirs needs the thread: the kernel's clock fires
 * them on the host at their tick (`clockTimer`), as it does a waitable
 * timer. Left to the thread, a tick waited for it to be given the processor,
 * behind a main thread's slice; a sound thread woken by them wrote 98 periods
 * of a hundred a second, and the speaker went short.
 */

/** LPTIMECALLBACK's: the timer, a message and dwUser, then two reserved. */
const ARGUMENTS = 5;

/** fuEvent bits: one shot or periodic, and how the timer is reported. */
const TIME_PERIODIC = 0x0001;
const TIME_CALLBACK_EVENT_SET = 0x0010;
const TIME_CALLBACK_EVENT_PULSE = 0x0020;
const CALLBACK_MASK = 0x0030;
/** No routine of the timer's runs once timeKillEvent has answered. */
const TIME_KILL_SYNCHRONOUS = 0x0100;
/** MMSYSERR_INVALPARAM: no such timer was ever made. */
const MMSYSERR_INVALPARAM = 11;
/** TIMERR_NOCANDO: the timer was made and is gone -- a one shot that has fired. */
const TIMERR_NOCANDO = 97;
/**
 * How many timers may be armed at once. winmm's timer tests make twenty and
 * expect the last four refused.
 */
const MAX_TIMERS = 16;
/** The longest delay `timeSetEvent` takes, in milliseconds; the shortest is one. */
export const MAX_PERIOD = 1000000;

/**
 * @typedef {Object} TimerDeps
 * @property {(bytes: number) => number} allocate
 *           Guest memory the processor may execute and the host may write.
 * @property {import('../common/guest.js').Guest} guest
 * @property {(name: string, fn: { argBytes?: number, sig?: string, handler: (args: number[]) =>
 *     any }) => number} register
 *           Binds the loop's trap; answers the stub's guest address.
 * @property {(options: { entry: number, name: string }) => any} createThread
 * @property {() => any} currentThread
 * @property {(thread: any, reason: string,
 *             timed?: { deadline: number, result: number }) => void} block
 *           Without `timed`, until woken; with it, until the clock reaches
 *           the deadline, when the thread resumes with `result`.
 * @property {(thread: any, result: number) => boolean} wake
 * @property {(thread: any) => any} park
 * @property {() => number} now  Guest milliseconds, as last credited.
 * @property {() => number} timeNow  `now` brought up to the host's clock: what a due time
 *     is counted from.
 * @property {() => any} [clockTimer]  A timer the kernel's clock fires on the
 *           host (a waitable timer); with the two below, an event timer's.
 * @property {(timer: any, due: number, period: number,
 *             fired: (at: number) => void) => void} [armClockTimer]
 * @property {(timer: any) => void} [cancelClockTimer]
 * @property {(handle: number) => void} setEvent
 * @property {(handle: number) => void} pulseEvent
 */

/**
 * @param {TimerDeps} deps
 */
export function createTimerService(deps){
    /**
     * @typedef {Object} Timer
     * @property {number} id
     * @property {number} due   guest ms
     * @property {number} period  0 for one shot
     * @property {number} target  the routine, or the event handle
     * @property {number | bigint} user
     * @property {number} flags
     * @property {() => boolean} [when]  An event set only while this holds.
     * @property {number} slot  Its due time's id in `loop`, the loop's timers
     *     only; -1 for an event timer the kernel's clock fires.
     * @property {any} [clock]  The kernel's timer firing it, for an event timer.
     */
    /** @type {Map<number, Timer>} */
    const timers = new Map();
    /**
     * The due times of the timers the loop fires, by `slot`: a one-shot whose
     * routine is running is out of it, so the loop does not call it twice.
     */
    const loop = createDeadlines();
    /** @type {(Timer | undefined)[]} */
    const bySlot = [];

    /** A timer gone, from the table and the loop. @param {Timer} timer */
    const drop = timer=>{
        if (timers.get(timer.id) !== timer)
        {
            return;
        }
        timers.delete(timer.id);
        if (timer.slot >= 0)
        {
            loop.release(timer.slot);
            bySlot[timer.slot] = undefined;
        }
    };
    let nextId = 1;
    /** @type {any} */
    let thread = null;
    /** The thread while it is parked in the trap, with or without a deadline. */
    /** @type {any} */
    let waiting = null;
    let record = 0;
    let fired = 0;
    /** Periodic ticks passed over because the thread was behind (`advance`). */
    let skipped = 0;
    /**
     * The one-shot timer whose routine the loop is calling. It stays in the
     * table until the loop asks again, which is when the routine has
     * returned: a routine may kill its own timer, as winmm's timer tests do,
     * and is told TIMERR_NOERROR.
     *
     * @type {Timer | null}
     */
    let calling = null;
    /** The timer, of either kind, whose routine the loop has and has not returned from.
     * @type {Timer | null} */
    let inRoutine = null;
    /** The threads that killed it and wait for that. @type {any[]} */
    const killers = [];
    /**
     * The kernel's timers of event timers gone, armed again by the next: the
     * kernel keeps every object it made.
     *
     * @type {any[]}
     */
    const spareClocks = [];

    /**
     * How late each tick was fired past its due time, in guest ms, counted
     * under each bound and past the last, and the worst: a tick a whole period
     * late is a refill a sound thread woken by it never makes.
     */
    const late = { under1: 0, under2: 0, under5: 0, under10: 0, more: 0, worstMs: 0 };
    /** @param {number} ms */
    const noteLate = ms=>{
        const key = ms < 1 ? 'under1' : ms < 2 ? 'under2' : ms < 5 ? 'under5'
            : ms < 10 ? 'under10' : 'more';
        late[key]++;
        late.worstMs = Math.max(late.worstMs, Math.round(ms * 10) / 10);
    };

    /**
     * Settles one due timer: a one shot leaves the table, a periodic one is
     * moved on by its period from when it was due, not from now, so a late
     * wake does not stretch every period after it.
     * @param {Timer} timer
     */
    const advance = timer=>{
        fired++;
        noteLate(deps.now() - timer.due);
        if (timer.period > 0)
        {
            timer.due += timer.period;
            // Ticks already gone by are not fired back to back. A callback
            // slower than its period otherwise owed more ticks with every one,
            // and the time-critical thread then took the processor at every
            // turn: a 33 ms timer measured 2.3 s behind and still falling.
            // The next one is the first of the same grid still to come
            // (roadmap/decisions.md).
            const now = deps.now();
            if (timer.due <= now)
            {
                const missed = Math.floor((now - timer.due) / timer.period) + 1;
                timer.due += missed * timer.period;
                skipped += missed;
            }
            loop.move(timer.slot, timer.due);
        }
        else
        {
            drop(timer);
        }
    };

    /**
     * What the loop's trap answers: a routine to call, or a wake once something
     * is due (the loop asks again), or the parked token meanwhile.
     *
     * @param {number[]} args
     */
    const fetch = ([at])=>{
        record = at >>> 0;
        const me = deps.currentThread();
        inRoutine = null;
        while (killers.length > 0)
        {
            deps.wake(killers.pop(), 0);
        }
        if (calling !== null)
        {
            drop(calling);
            calling = null;
        }
        for (;;)
        {
            const slot = loop.first();
            const timer = slot < 0 ? null : /** @type {Timer} */ (bySlot[slot]);
            if (timer === null)
            {
                waiting = me;
                deps.block(me, 'a multimedia timer');
                return deps.park(me);
            }
            const now = deps.now();
            if (timer.due > now)
            {
                waiting = me;
                deps.block(me, 'a multimedia timer', { deadline: timer.due, result: 0 });
                return deps.park(me);
            }
            const kind = timer.flags & CALLBACK_MASK;
            if (kind === TIME_CALLBACK_EVENT_SET)
            {
                if (!timer.when || timer.when())
                {
                    deps.setEvent(timer.target);
                }
                advance(timer);
                continue;
            }
            if (kind === TIME_CALLBACK_EVENT_PULSE)
            {
                deps.pulseEvent(timer.target);
                advance(timer);
                continue;
            }
            writeJob(deps.guest, record, ARGUMENTS, timer.target, [timer.id, 0, timer.user]);
            inRoutine = timer;
            if (timer.period > 0)
            {
                advance(timer);
            }
            else
            {
                fired++;
                loop.remove(timer.slot);
                calling = timer;
            }
            return RUN;
        }
    };

    const start = ()=>{
        const stub = deps.register('<mm-timers>', { argBytes: JOB_TRAP_BYTES, handler: fetch });
        const code = jobLoopCode(stub, ARGUMENTS, deps.guest.pointerSize);
        const entry = deps.allocate(code.length);
        deps.guest.setBytes(entry, code);
        thread = deps.createThread({ entry, name: 'winmm-timer' });
        // Windows runs the multimedia timer thread time-critical: a callback
        // that refills a sound buffer is due at its tick, not after whatever
        // else is running.
        if (thread)
        {
            thread.priority = THREAD_PRIORITY_TIME_CRITICAL;
        }
    };

    return {
        /**
         * MMRESULT timeSetEvent(UINT uDelay, UINT uResolution, LPTIMECALLBACK lpTimeProc,
         *                       DWORD_PTR dwUser, UINT fuEvent)
         *
         * @param {number} delay @param {number} target @param {number | bigint} user
         * @param {number} flags
         * @param {() => boolean} [when]  for an event the engine sets, the host's own
         *     timer (WASAPI's): the event is set at a tick only while this holds
         * @returns {number} the timer's id, or 0
         */
        set(delay, target, user, flags, when){
            if (delay < 1 || delay > MAX_PERIOD || target === 0 || timers.size >= MAX_TIMERS)
            {
                return 0;
            }
            const id = nextId++;
            /** @type {Timer} */
            const timer = {
                id, due: dueAfter(deps.timeNow(), delay),
                period: (flags & TIME_PERIODIC) ? delay : 0,
                target, user, flags, when, slot: -1,
            };
            timers.set(id, timer);
            const kind = flags & CALLBACK_MASK;
            if (kind !== 0 && deps.clockTimer && deps.armClockTimer)
            {
                timer.clock = spareClocks.pop() ?? deps.clockTimer();
                deps.armClockTimer(timer.clock, timer.due, timer.period, at=>{
                    fired++;
                    noteLate(deps.now() - at);
                    if (timer.period === 0)
                    {
                        drop(timer);
                        spareClocks.push(timer.clock);
                    }
                    if (kind === TIME_CALLBACK_EVENT_PULSE)
                    {
                        deps.pulseEvent(target);
                    }
                    else if (!when || when())
                    {
                        deps.setEvent(target);
                    }
                });
                return id;
            }
            timer.slot = loop.claim();
            bySlot[timer.slot] = timer;
            loop.add(timer.due, timer.slot);
            if (thread === null)
            {
                start();
            }
            else if (waiting !== null)
            {
                // Parked for a later deadline, or for nothing: either way the
                // thread must look at the table again.
                const woken = waiting;
                waiting = null;
                deps.wake(woken, 0);
            }
            return id;
        },

        /**
         * MMRESULT timeKillEvent(UINT uTimerID): under TIME_KILL_SYNCHRONOUS answered once
         * the routine has returned, unless it is the routine that asks.
         *
         * @param {number} id
         */
        kill(id){
            const timer = timers.get(id);
            if (timer)
            {
                if (timer.clock)
                {
                    deps.cancelClockTimer?.(timer.clock);
                    spareClocks.push(timer.clock);
                }
                drop(timer);
                const me = deps.currentThread();
                if (timer === inRoutine && (timer.flags & TIME_KILL_SYNCHRONOUS) !== 0
                    && me !== thread)
                {
                    killers.push(me);
                    deps.block(me, 'a multimedia timer\'s routine');
                    return deps.park(me);
                }
                return 0;
            }
            return id > 0 && id < nextId ? TIMERR_NOCANDO : MMSYSERR_INVALPARAM;
        },

        diagnostics: ()=>({
            started: thread !== null,
            waiting: waiting !== null,
            armed: timers.size,
            fired,
            skipped,
            late: { ...late },
            // Each armed timer's period and how far its next due time lies
            // behind now: a periodic timer whose callbacks take longer than its
            // period falls further behind with every one.
            timers: [...timers.values()].map(timer=>({ id: timer.id, period: timer.period,
                behindMs: Math.round(deps.now() - timer.due) })),
        }),
    };
}
