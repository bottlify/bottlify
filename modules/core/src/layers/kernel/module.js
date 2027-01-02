/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createFrameWaits } from './internal/frame-waits.js';
import { NEED_RULE } from './internal/executor-need.js';
import { roomDenied } from '../../system/byte-range.js';
import { EVENT_TAG, HANDLE_WORD, MUTEX_TAG, SEMAPHORE_TAG, createHandleWords }
    from './internal/handle-words.js';
import { schedModuleOf } from './internal/sched-kernel.js';
import { createSyncWords, pinWords } from './internal/sync-words.js';
import { createHandleTable } from './internal/handles.js';
import { createSwitcher } from './internal/switch.js';
import {
    EXECUTORS_WAIT_MS, SCHEDULER_COUNTERS, SCHEDULER_COUNTING, SLOW_SLICE_COLUMNS,
    THREAD_COLUMNS, THREAD_ROWS, ThreadState, createScheduler,
} from './internal/threads.js';
import { SyncKind, WaitResult, createSyncObjects } from './internal/sync.js';
import { STILL_ACTIVE, createProcessTable, observedProcesses } from './internal/processes.js';
import { createClock, createHostClock } from './internal/time.js';
import { PLACE } from './internal/sched-kernel.js';
import { createStackPool } from './internal/stacks.js';
import { wholeAddress } from '../../system/address.js';
import { noteRing } from '../../system/note-ring.js';
import { dueAfter } from '../../system/guest-time.js';

/** How often the need of executors is looked at where no turn does (`lookAtNeed`). */
const NEED_LOOK_MS = 5000;
/** Host ms a turn among ready threads lasts (`createScheduler`'s `turnMs`). */
const TURN_MS = 0.25;

/**
 * Host ms of the processor a thread is owed before its equals, whatever number of turns that
 * is (`createScheduler`'s `quantumMs`, `roadmap/decisions.md` A311). Windows' is some 30 ms: that
 * long, a renderer beside a thread that computes misses frames.
 */
const QUANTUM_MS = 3;

/**
 * Host ms a thread may have had more than the one that had the least and still go before its
 * equals when its wait ends (`leadMs`, A311). As short as the quantum, two to four times as many
 * waits ended late.
 */
const LEAD_MS = 5;

/**
 * Host ms of the processor a starved thread is raised for: two quanta of a Windows client, two
 * clock ticks of 15.625 ms each (`roadmap/decisions.md` A305).
 */
const BOOST_MS = 62.5;

/** What a thread asleep is said to wait on, each length a program sleeps made once.
 * @type {Map<number, string>} */
const sleepNames = new Map();
/** Past this many lengths the text is made each time. */
const SLEEP_NAMES_KEPT = 256;

/** @param {number} ms */
const sleepName = ms=>{
    let name = sleepNames.get(ms);
    if (name === undefined)
    {
        name = `${ms} ms`;
        if (sleepNames.size < SLEEP_NAMES_KEPT)
        {
            sleepNames.set(ms, name);
        }
    }
    return name;
};

/** What the scheduler is told of a sleep, which it reads at once. */
const slept = { deadline: 0.5, result: 0 };

/** How long a flush looks on the engine's thread before it goes on through its event loop, ms. */
const FLUSH_LOOK_MS = 20;


/**
 * Runs `look` once another executor rings the process's bell - each does at the end of every
 * slice, and an executor's state is what a look waits on - or after `EXECUTORS_WAIT_MS` at
 * most: an async wait on the bell, not a timer polled. With no other executor there is no
 * bell, and what is waited on is this thread's own slice: a turn of the event loop.
 *
 * @param {any} cpu @param {() => void} look
 */
const onExecutorBell = (cpu, look)=>{
    const bell = cpu.executorBell();
    if (bell === null)
    {
        setTimeout(look, 0);
        return;
    }
    bell.waitAsync(bell.rung(), EXECUTORS_WAIT_MS).then(look);
};

/**
 * FlushProcessWriteBuffers: done once every other executor that was running
 * guest code has passed a sequentially consistent operation since - the end
 * of a slice or a crossing into the host, each of which moves its count of
 * runs of guest code (`cpu.executorEpochs`). Translated code's loads and
 * stores are plain ones in the shared memory, ordered among threads by
 * nothing: a store of one executor's thread could be unseen by another, or
 * a load return what was there before a store another made, as long as
 * neither passed such an operation - and on a host that orders memory less
 * than x86 does, longer. The caller's own stores are released by its
 * operation here, made before the counts are read on the words the executors
 * share (their bell's `fence`); with no other executor there is nothing to
 * order. A runtime hands a flag between threads this way: a collector sets
 * one, flushes, and reads whether each thread has left native code, while
 * the thread stores that it has and then reads the collector's flag - with
 * neither store seen by the other, both go on.
 *
 * @param {any} cpu
 * @param {{ now?: () => number, later?: (look: () => void) => void }} [clock]
 * @returns {true | Promise<true>}
 */
export function flushWrites(cpu, { now = ()=>performance.now(),
    later = look=>onExecutorBell(cpu, look) } = {})
{
    if (typeof cpu.executorEpochs !== 'function')
    {
        return true;
    }
    cpu.executorBell()?.fence();
    const then = cpu.executorEpochs();
    const passed = ()=>{
        const counts = cpu.executorEpochs();
        return then.every((/** @type {number} */ count, /** @type {number} */ at)=>
            (count & 1) === 0 || counts[at] !== count);
    };
    const from = now();
    while (!passed())
    {
        if (now() - from > FLUSH_LOOK_MS)
        {
            return new Promise(resolve=>{
                const look = ()=>{
                    if (passed())
                    {
                        resolve(true);
                        return;
                    }
                    later(look);
                };
                later(look);
            });
        }
    }
    return true;
}

/**
 * kernel - the execution core: threads, the scheduler, synchronisation, handles
 * and the guest's clock.
 *
 * This is our own engine, not the guest-facing API. What a guest calls to make
 * a thread is `win32/kernel32`'s business; what happens as a result is here.
 */

/**
 * The scheduler's shared tables, registered with the log layer.
 *
 * The page array spans the guest's memory: one entry per 64 KiB, and one
 * more for an address outside it.
 *
 * @param {any} cpu @param {any} log
 */
function published(cpu, log){
    const memorySize = cpu.layout.memorySize;
    const pageRows = Math.ceil(memorySize / 0x10000) + 1;
    const metrics = log.metrics;
    return {
        pages: metrics.table('kernel', 'pages', { rows: pageRows, columns: ['instructions'],
            counting: ['instructions'] }),
        counters: metrics.counters('kernel', SCHEDULER_COUNTERS, SCHEDULER_COUNTING),
        threadTable: metrics.table('kernel', 'threads',
            { rows: THREAD_ROWS, columns: THREAD_COLUMNS }),
        slowSliceTable: metrics.table('kernel', 'slowSlices',
            { rows: 8, columns: SLOW_SLICE_COLUMNS }),
        intern: (/** @type {string} */ text)=>log.intern(text),
    };
}

/**
 * Every event of the process as the guest and the host see it, one line each:
 * the word the handle's table entry holds, the event's own word, whether the
 * host keeps it, any unplaced state, and who is queued on it.
 *
 * @param {any} instance
 * @returns {string}
 */
function describeEvents(instance){
    const hex = (/** @type {number} */ value)=>(value >>> 0).toString(16);
    /** @param {number | null | undefined} address */
    const read = address=>(typeof address === 'number' ? hex(instance.readWord(address)) : 'none');
    let text = '';
    /** @param {number} handle @param {string} type @param {any} object */
    const describe = (handle, type, object)=>{
        if (type !== 'event')
        {
            return;
        }
        const word = typeof object.word === 'number'
            ? `${hex(object.word)}=${read(object.word)}` : 'none';
        text += `${text ? '; ' : ''}#${hex(handle)}`
            + ` table ${read(instance.handleWords?.wordOf(handle))}`
            + ` word ${word} host ${object.hostKeeps ? 'keeps' : 'by its word'}`
            + ` local ${object.word === undefined ? object.signalled : '-'}`
            + ` manual ${object.manualReset === true} waiters `;
        let separator = '';
        for (let at = 0; at < (object.waiters?.count ?? 0); at++)
        {
            text += separator + (object.waiters.list()[at].name ?? '');
            separator = ',';
        }
    };
    instance.handles.visit(describe);
    return text;
}

/** The kernel layer's module for one graph; see `bringLayers`. */
export function createKernelModule(){
    /**
     * The instance this module object made last, for `diagnostics()` and
     * `dispose()`. Every graph is given module objects of its own
     * (`bringLayers`), so a child's graph built beside its parent's has
     * its own and neither one's going reaches the other's.
     *
     * The module contract puts both on the module rather than on the api, so
     * something outside a `create()` call has to be able to see in. That is
     * the only reason this exists, and it holds a reference rather than the
     * state itself -- the scheduler, the sync objects, the handle table, the
     * process table and the clock belong to the closure `create()` returns,
     * so a second instance in one realm cannot take the first one's threads.
     *
     * @type {any}
     */
    let current = null;

    return {
        name: 'kernel',
        version: '0.1.0',
        requires: /** @type {readonly string[]} */ (['cpu', 'memory', 'log']),

        /**
         * @param {any} config
         * @param {import('../../system/contract.js').ScopedModuleHost} host
         * @returns {Promise<any>}
         */
        async create(config, host){
            const cpu = host.requireApi('cpu');
            const memory = host.requireApi('memory');
            const log = host.requireApi('log');

            // Where new threads get their stacks.
            const stacks = createStackPool({
                memory,
                base: config?.stacks?.base ?? 0x00400000 - 0x00100000,
                size: config?.stacks?.size ?? 0x10000,
                // Where the pool ends. Without one it grows into whatever follows
                // it, and a stack overlapping the heap corrupts by writing rather
                // than by failing -- which is the hardest kind of fault to read
                // back to its cause.
                limit: config?.stacks?.limit ?? Infinity,
            });

            /**
             * Everything this instance owns, and whether it is still open.
             *
             * The calls an api hands out close over this object rather than over
             * module-level bindings, because `create()` may run more than once in
             * one realm -- a process replacement does, and the plan for more than
             * one machine in a worker needs two at once -- so each run keeps its
             * own threads, sync objects and handles.
             *
             * @type {{ scheduler: any, sync: any, handles: any, clock: any, switcher: any,
             *          processes: any, stacks: any, disposed: boolean,
             *          resumeLog: ReturnType<typeof noteRing>,
             *          mixedParks: string[],
             *          refreshClock: (() => void) | undefined,
             *          othersRunning: (() => boolean) | undefined,
             *          hostAnswering: (() => boolean) | undefined, readyWord: number,
             *          words: any, handleWords: any,
             *          readWord: ((address: number) => number) | null,
             *          unwake: (() => void) | null, unpin: (() => void) | null,
             *          sleeps: boolean, needLook: any }}
             */
            const state = {
                stacks,
                scheduler: null,
                sync: null,
                handles: null,
                clock: null,
                switcher: null,
                processes: null,
                disposed: false,
                // Stops this machine hearing the link's wakes (`onWake`).
                unwake: null,
                unpin: null,
                // Whether an executor may put its thread to sleep by itself (`sleeps.rs`).
                sleeps: false,
                needLook: null,
                refreshClock: undefined,
                othersRunning: undefined,
                hostAnswering: undefined,
                // The guest word the scheduler keeps its ready count in (`mirrorReady`).
                readyWord: 0,
                // The words of the process's events, mutexes and semaphores (`sync-words.js`).
                words: null,
                handleWords: null,
                readWord: null,
                // The last parks, holds and scheduled resumes: what a thread that sits
                // in the park loop is read by.
                resumeLog: noteRing(16),
                // Parks made with another thread's registers (`checkRegistersOwner`).
                mixedParks: [],
            };
            /**
             * A thread parked with registers on the processor whose TEB is not its own:
             * the call it answers is another thread's, and so is the return it keeps.
             * A loss, said with whose registers they were; the park goes on as asked.
             *
             * @param {any} thread
             */
            const checkRegistersOwner = thread=>{
                const teb = cpu.threadBase();
                if (teb === (thread.tebAddress >>> 0))
                {
                    return;
                }
                let owner;
                for (const one of state.scheduler.walk())
                {
                    if ((one.tebAddress >>> 0) === teb)
                    {
                        owner = one;
                        break;
                    }
                }
                const detail = `${thread.name} parked in a call made with the registers of`
                    + ` ${owner?.name ?? `the thread whose TEB is 0x${teb.toString(16)}`}`
                    + ` (eip 0x${(cpu.eip() >>> 0).toString(16)},`
                    + ` esp 0x${(cpu.stackPointer()).toString(16)});`
                    + ` ${thread.name}: ${state.scheduler.whereNow?.(thread)}`
                    + (owner ? `, ${owner.name}: ${state.scheduler.whereNow?.(owner)}` : '');
                state.mixedParks.push(detail);
                if (state.mixedParks.length > 8)
                {
                    state.mixedParks.shift();
                }
                if (config?.divergence)
                {
                    config.divergence('kernel', detail, 'loss');
                }
                else
                {
                    log.error('kernel', detail);
                }
            };
            // A stub's return address, a quadword in a 64-bit process: whole,
            // where the caller is an image past 4 GiB, and the park loop's put
            // over it whole, not over its low dword alone.
            /** @param {number} esp */
            const readReturn = esp=>(cpu.bits() === 64
                ? (memory.readU32(esp) >>> 0) + (memory.readU32(esp + 4) >>> 0) * 2 ** 32
                : memory.readU32(esp));
            /** @param {number} esp @param {number} address */
            const writeReturn = (esp, address)=>{
                memory.writeU32(esp, address >>> 0);
                if (cpu.bits() === 64)
                {
                    memory.writeU32(esp + 4, Math.floor(address / 2 ** 32));
                }
            };
            /**
             * A thread held or parked in its call goes nowhere from it: its turn
             * ends at the call. Run on, it took its stub's `ret` into the park
             * loop and the loop's `hlt`; ended there by anything else -- a thread
             * it readied, another executor's answer -- the resume took the `ret`
             * and neither ran. Which one came first depends on the other
             * executors' timing, and a thread's retired count with it.
             */
            const endTurnAtCall = ()=>{
                cpu.stop();
            };

            state.switcher = createSwitcher({ cpu, memory });
            const hostClock = createHostClock(()=>cpu.virtualNow());
            // A clock a test moves has no date to be held to but its own.
            state.clock = createClock({ run: config?.run, now: hostClock.now,
                date: config?.clock?.now ? null : hostClock.date, ...config?.clock });
            // The time-stamp counter counts the same time QueryPerformanceCounter
            // reads, so a program calibrating one against the other measures the
            // frequency CPUID states, on whichever executor it reads it.
            cpu.useGuestClock(state.clock.virtualTime, state.clock.whenMoved,
                ()=>state.refreshClock?.());
            // cold: as a thread is first placed on another executor.
            const makeSleeper = (/** @type {any} */ thread)=>{
                const one = { place: 0, clock: 0, remote: /** @type {any} */ (null), row: /** @type {any} */ (null) };
                // cold: the same.
                one.row = state.sync.sleeper(thread, ()=>one.remote.rouse());
                one.place = one.row.place;
                thread.sleeper = one;
                return one;
            };
            const frameWaits = createFrameWaits();
            state.scheduler = createScheduler({
                frameWaits: import.meta.BOTTLIFY_DIAGNOSTICS === false ? undefined : frameWaits,
                run: config?.run,
                // By what its thread may sleep on `remote` with nobody asked; null: it may not.
                sleeperOf: (/** @type {any} */ thread, /** @type {any} */ remote)=>{
                    if (!state.sleeps || hostClock.virtual)
                    {
                        return null;
                    }
                    const one = thread.sleeper ?? makeSleeper(thread);
                    one.remote = remote;
                    one.clock = state.clock.reading().byteOffset / 4;
                    return one;
                },
                sleeperGone: (/** @type {any} */ thread)=>letSleeper(thread),
                sleeperLost: (/** @type {any} */ thread)=>
                    thread.sleeper && state.sync.sleeperOver(thread.sleeper.row),
                cpu,
                switcher: state.switcher,
                // The guest's clock, which is what a timed wait is timed against
                // and what the scheduler moves when every thread is waiting on one.
                now: ()=>state.clock.virtualTime(),
                guestTimes: state.clock.reading(),
                ...hostClock.virtual ? { wall: hostClock.now } : {},
                runsAgain: thread=>state.sync?.runsAgain(thread),
                // Moved *to* the deadline rather than *by* an interval, because
                // the clock is the one that knows the host's, and a wait nobody has
                // to sit through must never carry the guest past real time.
                // Nor while another process of the run is running: what a
                // thread here waits on may be its to set before the deadline,
                // and a clock behind the host's by every slow turn would jump
                // past that time in one step - a parent's timed wait on a child
                // ending before the child had the wall time to start.
                /** @param {number} deadline */
                skipTo: deadline=>!state.othersRunning?.() && state.clock.skipTo(deadline),
                // A slice that calls the host in a loop moves the clock as it
                // goes, as between slices (`refreshClockWith`).
                refreshClock: ()=>state.refreshClock?.(),
                // The answer a parked call woke with, which the trace has no other
                // record of: a program that quits a loop on a wait's answer cannot
                // be read back without it.
                /** @param {any} thread @param {string | null} reason @param {number} value */
                onResume: (thread, reason, value)=>log.debug('kernel',
                    '{0} resumed from {1} with {2:x}', thread.name, reason ?? 'a park', value),
                // Each slice too long for a frame, for `tools/read/long-frames.mjs`: its end is
                // the record's time.
                heldLong: (/** @type {any} */ thread, ms, instructions, from)=>log.debug(
                    'kernel.slice', '{0} held {1} us, {2} instructions from {3:x}',
                    thread.name ?? '?', Math.round(ms * 1000), instructions, from),
                // A turn's length in instructions where the run names none.
                quantum: config?.quantum ?? 100_000,
                // A quantum asked for is kept to the instruction: a test's, a profile's.
                turnMs: config?.quantum === undefined ? TURN_MS : undefined,
                quantumMs: config?.quantum === undefined ? QUANTUM_MS : undefined,
                leadMs: config?.quantum === undefined ? LEAD_MS : undefined,
                boostMs: config?.quantum === undefined ? BOOST_MS : undefined,
                // Where a process of several executors runs its ready threads:
                // spread, unless a debugging run concentrates them.
                placement: config?.placement === 'concentrate' || config?.placement === 'beside'
                    ? config.placement : null,
                needRule: { ...NEED_RULE, ...config?.needRule },
                fillerBeside: config?.fillerBeside,
                // The guest's Sleep reads it (`mirrorReady`).
                readyChanged: (/** @type {number} */ count)=>{
                    if (state.readyWord !== 0)
                    {
                        memory.writeU32(state.readyWord, count);
                    }
                },
                ids: config?.ids,
                // Where a stack pointer that left its stack lies: an overflow
                // stops the process before it reaches the engine's tables.
                regionAt: (/** @type {number} */ address)=>memory.find(address),
                backed: (/** @type {number} */ address)=>cpu.backed(address),
                hostAnswering: ()=>state.hostAnswering?.() === true,
                ...published(cpu, log),
            });
            log.metrics.onFrame(()=>state.scheduler.publish());
            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
            {
                log.metrics.onFrame(()=>{
                    frameWaits.closes(performance.now(), log.note);
                });
            }
            // The turns look too; a process whose every thread waits has none.
            state.needLook = setInterval(()=>state.scheduler.lookAtNeed(), NEED_LOOK_MS);
            state.needLook.unref?.();
            // Where the guest finds each handle's object, once kernel32 places
            // the table (`placeWords`); until then nothing is written.
            const handleWords = createHandleWords(
                (address, value)=>memory.writeU32(address, value),
                object=>state.sync?.owns(object) === true);
            // The words the guest answers events, mutexes and semaphores by, once
            // kernel32 places them (`placeWords`): a mutex's owner is the id
            // FS:[0x24] holds.
            const words = createSyncWords(/** @type {any} */ (memory),
                state.scheduler.liveThread, config?.run, ()=>cpu.posts());
            state.words = words;
            // The calls an executor answers by itself are in the scheduler's Rust.
            config?.run && cpu.posts()?.answeredBy(schedModuleOf(config.run.memory));
            /**
             * Where the tables of handles and of objects' words lie in the run's memory, for the
             * scheduler's Rust; where they lie in no one piece nothing is posted, and every call
             * is asked.
             *
             * @param {{ at: number, count: number }} handles
             * @param {{ at: number, count: number }} mutexes
             * @param {{ at: number, count: number }} events
             * @param {{ at: number, count: number }} semaphores  past the events', two words each
             */
            // cold: once a process.
            const placeTables = (handles, mutexes, events, semaphores)=>{
                const posts = cpu.posts();
                const { run } = config ?? {};
                if (run === undefined || events.at === 0 || !memory.ramInRun())
                {
                    return;
                }
                // And the word past the handles' that says something is posted.
                const pieces = [[handles.at, handles.count * 4 + 4],
                    [events.at, (events.count + semaphores.count * 2) * 4],
                    [mutexes.at, mutexes.count * 4]];
                // cold: once a process.
                const pins = pieces.map(([at, bytes])=>memory.pinnedRun(at, bytes, 'words'));
                // cold: once a process.
                const unpin = ()=>pieces.forEach(([at, bytes], index)=>
                    pins[index] >= 0 && memory.unpinRun(at, bytes, 'words'));
                // cold: once a process.
                if (pins.some(at=>at < 0))
                {
                    unpin();
                    return;
                }
                // A place is counted from the RAM's start, and the Rust from the run's.
                const wordAt = (/** @type {number} */ at)=>(memory.ramStart() + at) / 4;
                const placed = pinWords(run, words, { at: wordAt(pins[0]), count: handles.count }, [
                    { from: events.at, at: wordAt(pins[1]),
                        count: events.count + semaphores.count * 2,
                        kinds: [[SyncKind.EVENT, events.count],
                            [SyncKind.SEMAPHORE, semaphores.count]] },
                    { from: mutexes.at, at: wordAt(pins[2]), count: mutexes.count,
                        kinds: [[SyncKind.MUTEX, mutexes.count]] }], state.sync.queues());
                // cold: once a process.
                posts?.takenBy((/** @type {number} */ ring)=>
                    state.sync.takePosts(ring, placed.tables), placed.tables);
                state.sleeps = true;
                state.unpin = ()=>{
                    state.sleeps = false;
                    run.give(placed.at);
                    unpin();
                };
            };
            state.sync = createSyncObjects({ scheduler: state.scheduler,
                ...hostClock.virtual ? { wall: hostClock.now } : {},
                remote: config?.remoteObjects ?? null, words, run: config?.run });
            // A wait of this process on another's object, across a link,
            // ends there; the word comes back here. Every machine of a
            // worker hears every word on the link and takes its own: a child
            // started beside its parent there shares the link.
            state.unwake = config?.remoteObjects?.onWake?.((/** @type {number} */ threadId,
                /** @type {number} */ token)=>state.sync?.wakeRemote(threadId, token)) ?? null;
            state.handles = createHandleTable({ watch: handleWords, run: config?.run });
            state.handleWords = handleWords;
            state.readWord = (/** @type {number} */ address)=>memory.readU32(address);
            state.processes = createProcessTable(config?.ids, config?.run,
                config?.processDirectory);
            // Most machines never open a foreign process. Build the weak
            // identity index only on the first such lookup.
            /** @type {ReturnType<typeof observedProcesses> | undefined} */
            let observed;
            /** @param {number} id */
            const acrossProcess = id=>{
                const listed = config?.remoteObjects?.listed;
                if (!listed)
                {
                    return null;
                }
                observed ??= observedProcesses(listed, state.sync);
                return observed(id);
            };

            /**
             * Whether this instance is still open. A call still in flight when the
             * machine was disposed must not find the scheduler, the sync objects
             * or the handle table gone: it answers the harmless value below
             * rather than dereferencing what disposal took away.
             */
            const live = ()=>!state.disposed;
            /** The call `thread` stops in, its stub at its return.
             * @param {any} thread @param {number} esp */
            const noteCall = (thread, esp)=>{
                // A call made with no thread of the kernel's has nobody to be read.
                if (thread === null)
                {
                    return;
                }
                thread.callLeaves = cpu.eip();
                thread.callStack = esp;
            };
            /**
             * Whether a call of `thread`'s may begin a wait or take what it asks for: not one of a
             * thread that has ended, whose last call another executor may still be answering. None
             * is a poll of the host's own, of handles that answer any thread alike.
             *
             * @param {any} thread
             */
            const waits = thread=>live() && thread?.state !== ThreadState.TERMINATED;
            // Per-consumer notifications, not a new waiter for each thread.
            /** @type {((thread: any) => void)[]} */
            const endListeners = [];
            /** What a thread that ended slept by. @param {any} thread */
            const letSleeper = thread=>{
                if (thread.sleeper)
                {
                    state.sync?.unsleeper(thread.sleeper.row);
                    thread.sleeper = null;
                }
            };
            /** The kernel's `threadGone`. @param {any} thread */
            const threadGone = thread=>thread.state === ThreadState.TERMINATED
                && !state.scheduler.running(thread);
            /**
             * Whether a pooled stack's owner is done with it: a thread that has
             * ended and let it go, or a stack given back by name (a fiber's).
             *
             * @param {any} owner
             */
            const stackReleased = owner=>owner.released === true
                || (owner.releasesStack === true && threadGone(owner));

            current = state;
            return {
                ThreadState,
                WaitResult,
                // What a handle's word says (`placeWords`).
                HANDLE_WORD,
                MUTEX_TAG,
                EVENT_TAG,
                SEMAPHORE_TAG,

                /**
                 * Creates a thread, giving it a stack of its own.
                 *
                 * The stack is primed the way a call would leave it: the thread's
                 * parameter above the return address, and the return address itself
                 * pointing at the park loop -- so a thread that runs off the end of
                 * its start routine stops instead of returning into nothing.
                 *
                 * @param {Object} options
                 * @param {number} options.entry
                 * @param {number} [options.parameter]
                 * @param {number} [options.stackTop]  Overrides the pool, for the first thread.
                 * @param {number} [options.stackLimit]
                 *   The low end of that stack. Only meaningful beside `stackTop`;
                 *   a stack from the pool knows its own.
                 * @param {number} [options.stackSize]
                 *   The commit a caller asked for, which moves the reserve only
                 *   when it is as large as the default reserve.
                 * @param {number} [options.stackReserve]  The reserve a caller asked for.
                 * @param {number} [options.tebAddress]
                 * @param {string} [options.name]
                 * @param {number} [options.id]  The id the thread was promised
                 *   before it was made: a child's first thread has the one its
                 *   parent was told in PROCESS_INFORMATION.
                 * @param {number} [options.returnTo]
                 *   Where the start routine returns to. A thread that returns has
                 *   ended, and something has to notice: left at the park loop it
                 *   stays runnable for ever, is picked every turn, retires no
                 *   instructions, and keeps whatever it was holding. The default is
                 *   that loop, for a caller with nothing better -- but a caller
                 *   that can end the thread should pass somewhere that does.
                 * @param {number} [options.start]
                 *   The start routine, when `entry` is a routine that runs on the
                 *   new thread before it -- the loader telling the libraries of
                 *   the thread -- and then enters it: placed in the word above the
                 *   parameter for that routine to find, so the start routine is
                 *   entered with the stack it would have had as `entry`.
                 * @param {{ entry: number, block: number }} [options.first]
                 *   A process's first thread: its image's entry point and its
                 *   process block, which its context names before it runs.
                 * @returns {any} null once this instance is disposed -- there is
                 *     no scheduler left to give a thread to -- or when the pool has
                 *     no room for its stack, which is a thread that cannot be made
                 *     rather than a machine that has to stop.
                 */
                createThread({
                    entry, parameter = 0, stackTop, stackLimit, stackSize, stackReserve,
                    tebAddress, name, returnTo, id, start, first,
                })
                {
                    if (!live())
                    {
                        return null;
                    }
                    /** @type {number | undefined} */
                    let low = stackLimit;
                    try
                    {
                        state.scheduler.roomForThread();
                    }
                    catch (e){
                        if (roomDenied(e))
                        {
                            return null;
                        }
                        throw e;
                    }
                    let top = stackTop ?? 0;
                    /** @type {any} */
                    let slot = null;
                    // A stack from the pool unless the caller brought its own (the
                    // first thread runs on the one the process was given).
                    if (stackTop === undefined)
                    {
                        slot = stacks.allocate({ commit: stackSize, reserve: stackReserve },
                            stackReleased);
                        if (!slot)
                        {
                            cpu.cancelContext();
                            log.warn('kernel', 'no room in the stack pool for a thread'
                                + ' (commit {0}, reserve {1}): {2}', stackSize ?? 0,
                            stackReserve ?? 0, JSON.stringify(stacks.diagnostics()));
                            return null;
                        }
                        low = slot.base;
                        top = slot.base + slot.size;
                    }
                    // The translator stores through esp untested while no code
                    // lies on a stack; a caller that names no low end has the
                    // reserve a thread gets by default.
                    const base = low ?? Math.max(0, top - 0x100000);
                    // The stack's own top, which the thread block names as its
                    // base: the frame below starts a little under it.
                    const region = top;
                    cpu.noteStack(base, region - base);
                    // Sixteen rather than the eight the frame needs: a thread that
                    // returns pops its return address and then the stub it returns
                    // into pops again, and a stack pointer that lands exactly on
                    // the top of the region is outside it. The headroom keeps every
                    // pointer the thread can reach inside the memory it was given.
                    top -= 16;
                    const long = cpu.bits() === 64;
                    if (long)
                    {
                        // The x64 frame: the return address alone, with the 32
                        // bytes of home space a caller leaves above it, and RSP
                        // eight past a multiple of sixteen, as after a call; what it
                        // begins with goes in RCX and RDX (below).
                        top = (top & ~15) - 0x28;
                        memory.fillBytes(top, 0, 0x28);
                        memory.writeU32(top, returnTo ?? cpu.parkAddress());
                    }
                    else
                    {
                        if (start !== undefined)
                        {
                            memory.writeU32(top + 8, start);
                        }
                        memory.writeU32(top + 4, parameter);
                        memory.writeU32(top, returnTo ?? cpu.parkAddress());
                    }

                    const thread = state.scheduler.create({
                        entry,
                        stackTop: top,
                        stackBase: region,
                        stackLimit: low,
                        tebAddress: tebAddress ?? 0,
                        name,
                        id,
                    });
                    // The whole stack, mapped read-write as one region: the
                    // translator's stack window (`setContextStack`).
                    cpu.setContextStack(thread.context, base, region);
                    if (long)
                    {
                        // RCX the start routine and RDX its parameter, as Windows leaves
                        // them for RtlUserThreadStart (a first thread's: the image's entry
                        // point and its process block); entered at once, a routine finds
                        // its parameter in RCX.
                        const routine = first?.entry ?? start;
                        const given = first?.block ?? parameter;
                        const [rcx, rdx] = routine === undefined ? [given, 0] : [routine, given];
                        thread.context.reg32[1] = rcx | 0;
                        thread.context.reg32[2] = rdx | 0;
                        thread.context.reg32[5] = 0;
                        if (rcx >= 2 ** 32 || rdx >= 2 ** 32)
                        {
                            // Whole: a parameter or a start routine a 64-bit
                            // program keeps past 4 GiB is not its low dword.
                            const gpr = /** @type {bigint[]} */ ([]);
                            gpr[1] = BigInt(wholeAddress(rcx));
                            gpr[2] = BigInt(wholeAddress(rdx));
                            cpu.setContextLong(thread.context, { gpr });
                        }
                    }
                    else if (thread.context?.reg32)
                    {
                        // Where a new thread's context says it will go, as
                        // Windows' i386 start leaves it: EAX the start routine,
                        // EBX its parameter (a first thread's: the image's entry
                        // point and its process block).
                        thread.context.reg32[0] = (first?.entry ?? start ?? entry) | 0;
                        thread.context.reg32[3] = (first?.block ?? parameter) | 0;
                    }
                    thread.handle = state.handles.open('thread', thread);
                    if (start !== undefined)
                    {
                        // What a report names the thread by: its own routine,
                        // not the one every thread begins in.
                        thread.entry = start;
                    }
                    if (slot)
                    {
                        slot.owner = thread;
                    }
                    return thread;
                },

                /**
                 * A stack from the threads' pool for something that runs on a
                 * thread without being one -- a fiber -- made known to the
                 * translator as a thread's is. Given back with `releaseStack`,
                 * and taken back by the pool at its next allocation.
                 *
                 * @param {{ commit?: number, reserve?: number }} asked
                 * @returns {{ base: number, top: number, owner: { released: boolean } } | null}
                 *     null when the pool has no room
                 */
                allocateStack(asked){
                    const slot = live() ? stacks.allocate(asked, stackReleased) : null;
                    if (!slot)
                    {
                        return null;
                    }
                    slot.owner = { released: false };
                    cpu.noteStack(slot.base, slot.size);
                    return { base: slot.base, top: slot.base + slot.size, owner: slot.owner };
                },

                /** Names the stack the running thread goes on to, a fiber's.
                 * @param {number} low @param {number} high */
                nameStack: (low, high)=>cpu.nameStack(low, high),

                /** @param {{ owner: { released: boolean } }} stack */
                releaseStack(stack){
                    stack.owner.released = true;
                },

                /**
                 * Where a thread's stack comes from once the pool is full: the
                 * process's free address space, which win32 owns (`StackLender`).
                 *
                 * @param {import('./internal/stacks.js').StackLender} lender
                 */
                lendStacks(lender){
                    stacks.lend(lender);
                },

                /**
                 * Stops the running thread where it stands, and says where its stub
                 * would have returned to.
                 *
                 * The stub is about to execute a `ret`, so the return address on the
                 * stack is replaced with the park loop: the loop is a parking slot,
                 * not code to resume into. Where the thread goes instead is the
                 * caller's decision, and this returns what it needs to make it.
                 *
                 * @returns {number} the address the stub was going to return to
                 */
                holdThread(){
                    const esp = cpu.stackPointer();
                    const returnAddress = readReturn(esp);
                    noteCall(state.scheduler.current(), esp);
                    writeReturn(esp, cpu.parkAddress());
                    state.resumeLog.note('hold', `${state.scheduler.current()?.name}`,
                        returnAddress);
                    endTurnAtCall();
                    return returnAddress;
                },

                /**
                 * Stops the running thread and arranges for it to carry on exactly
                 * where it left off -- what a blocking wait and a terminating call
                 * both want.
                 *
                 * @param {any} thread
                 * @param {number} restingStack
                 *   Where the stub's `ret` leaves ESP. Given, the resume sets ESP
                 *   there rather than trusting the saved context, which may have
                 *   been taken before that `ret` ran.
                 */
                parkThread(thread, restingStack){
                    checkRegistersOwner(thread);
                    const esp = cpu.stackPointer();
                    thread.parkedReturn = readReturn(esp);
                    noteCall(thread, esp);
                    state.resumeLog.note('park', thread.name, thread.parkedReturn);
                    thread.resumeStack = restingStack;
                    thread.parkedInStub = true;
                    writeReturn(esp, cpu.parkAddress());
                    endTurnAtCall();
                },

                /**
                 * Says where a stopped thread continues when it next gets a turn.
                 *
                 * Applied inside the switch rather than here (§12.5): a saved
                 * context rewritten anywhere else would be ignored for the thread
                 * that is still on the CPU.
                 *
                 * @param {any} thread
                 * @param {Object} where
                 * @param {number} where.eip
                 * @param {number} [where.esp]           For a thread being sent somewhere new.
                 * @param {number} [where.returnValue]
                 * @param {Record<string, number>} [where.registers]
                 *        The others it continues with, for code that reads them
                 *        before it sets them. EAX here wins over `returnValue`.
                 */
                scheduleResume(thread, { eip, esp, returnValue = 0, registers }){
                    state.resumeLog.note('schedule', thread.name, eip);
                    thread.parkedReturn = eip;
                    thread.parkedInStub = false;
                    thread.resumeStack = esp ?? null;
                    const answer = registers?.eax ?? returnValue;
                    thread.waitWhole = typeof answer === 'bigint' ? answer : null;
                    thread.waitResult = typeof answer === 'bigint'
                        ? Number(BigInt.asUintN(32, answer)) : answer;
                    thread.resumeRegisters = registers ?? null;
                },
                currentThread: ()=>live() ? state.scheduler.current() : null,
                /** Whether the slice running on the process's own executor is the thread's.
                 * @param {any} thread */
                onSliceHere: thread=>live() && state.scheduler.onSliceHere(thread),
                /** Only page waits and faults, until shutdown cancels the caller's wait. */
                pumpMemory: ()=>live() ? state.scheduler.pumpMemory() : -1,
                /**
                 * The running thread's stack overflowed, an exception having no stack
                 * left to be dispatched on: the process stops on it.
                 */
                stackOverflowed: (/** @type {number} */ esp)=>{
                    if (live())
                    {
                        state.scheduler.stackOverflowed(esp);
                    }
                },
                /**
                 * Runs `fn` between turns with no thread on the CPU (the
                 * scheduler's `outside`).
                 *
                 * @template T
                 * @param {() => T} fn
                 * @returns {T}
                 */
                outside: fn=>state.scheduler.outside(fn),
                /**
                 * Guest code no slice ends inside (see the scheduler's
                 * `atomicCode`): a routine of the host's that writes what other
                 * threads read, and never waits.
                 *
                 * @param {number} address @param {number} length
                 */
                atomicCode: (address, length)=>{
                    if (live())
                    {
                        state.scheduler.atomicCode(address, length);
                    }
                },
                /**
                 * Whether the thread of a TEB runs nowhere and stands inside no `atomicCode`
                 * routine (the scheduler's `standsOutside`).
                 *
                 * @param {number} teb
                 */
                standsOutside: teb=>live() && state.scheduler.standsOutside(teb),
                /**
                 * How the guest's clock is brought up to the host's between turns,
                 * so a wait can come due inside a slice of many crossings.
                 *
                 * @param {() => void} refresh
                 */
                refreshClockWith(refresh){
                    state.refreshClock = refresh;
                },
                /**
                 * Milliseconds of guest time as a program asks for it by a call: the clock
                 * brought up to the host's first, which moves it alone and wakes nobody. Not
                 * for whoever the clock tells of its moves.
                 */
                timeNow(){
                    state.refreshClock?.();
                    return state.clock.virtualTime();
                },
                /** The guest's wall clock the same way, in milliseconds since 1970. */
                wallNow(){
                    state.refreshClock?.();
                    return state.clock.wallClock();
                },
                /**
                 * Whether another process of the run is running beside this
                 * one: while it answers true the clock is not moved to a
                 * deadline, and a timed wait is sat through in real time.
                 *
                 * @param {() => boolean} running
                 */
                othersRunningWith(running){
                    state.othersRunning = running;
                },
                /**
                 * How the scheduler tells a host call still to answer through
                 * the event loop -- not a caller parked on the guest's own
                 * message queue -- from none: a turn with nothing to run then
                 * leaves rather than wait for the other executors.
                 *
                 * @param {() => boolean} answering
                 */
                hostAnsweringWith(answering){
                    state.hostAnswering = answering;
                },
                threadCount: ()=>live() ? state.scheduler.count() : 0,
                /** Each thread's id, name and instructions so far (`app.debug.work`). */
                // cold: as frames stop.
                worked: ()=>live() ? state.scheduler.worked() : [],
                /** @param {'walk'} [mode]  synchronous read without a snapshot */
                threads: mode=>live()
                    ? mode === 'walk' ? state.scheduler.walk() : state.scheduler.all() : [],
                /**
                 * The processors the machine has: the process's executors,
                 * each a processor its threads may be pinned to.
                 *
                 * @returns {number}
                 */
                processors: ()=>cpu.processors(),
                /**
                 * The processor `thread` runs on now: the executor holding it.
                 *
                 * @param {any} thread
                 * @returns {number}
                 */
                processorOf: thread=>(live() ? state.scheduler.processorOf(thread) : 0),
                /** The processor time the process's threads have taken, in milliseconds. */
                processCpuMs: ()=>(live() ? state.scheduler.cpuMs() : 0),
                /** One thread's. @param {any} thread */
                threadCpuMs: thread=>(live() ? state.scheduler.cpuMs(thread) : 0),

                /** @param {number} address @param {number} id */
                writeThreadId: (address, id)=>memory.writeU32(address, id),

                /**
                 * Who runs the answers to the other executors' threads, each as its thread's:
                 * one is answered inside a call of another's, and whether a trap or a fault,
                 * its caller is its own.
                 *
                 * @param {(thread: any, reply: () => void) => void} run
                 */
                answerCrossingsBy: run=>{
                    if (live())
                    {
                        state.scheduler.answerCrossingsBy(run);
                    }
                },

                /**
                 * Runs one turn. Returns what happened rather than a count, so a
                 * caller can tell progress from an idle system from a finished one.
                 * Once this instance is disposed there is nothing to run.
                 */
                /**
                 * The calling thread's host call is answered by another process
                 * (`kernel32/cross-process.js`): its answer is a wait's end.
                 *
                 * @param {any} thread
                 */
                answeredElsewhere: (/** @type {any} */ thread)=>{
                    if (live())
                    {
                        state.scheduler.answeredElsewhere(thread);
                    }
                },
                /** @param {number} ticks @param {boolean} answered */
                noteHostAnswer: (ticks, answered)=>{
                    if (live())
                    {
                        state.scheduler.noteHostAnswer(ticks, answered);
                    }
                },
                /** @param {number} ms */
                noteHostTime: ms=>{
                    if (live())
                    {
                        state.scheduler.noteHostTime(ms);
                    }
                },
                runOnce: ()=>live()
                    ? state.scheduler.runOnce()
                    : { ran: null, instructions: 0, switched: false, elsewhere: false,
                        rung: undefined },

                /** The scheduler's own view, for a caller driving the machine. */
                diagnosticsSnapshot: ()=>live() ? state.scheduler.diagnostics() : {},
                /**
                 * Where the guest ran, by page of guest code, weighted by retired
                 * instructions. Addresses, because naming them needs the image map.
                 * A walk of every page: for a caller on this thread that asks
                 * once, not for a poll. The `kernel/pages` table is the same
                 * figures with no walk.
                 */
                pages: ()=>live() ? state.scheduler.pages() : {},
                /**
                 * Every synchronisation object ever made, one row each. Thousands
                 * in a running program, so asked for by name rather than carried
                 * in the diagnostics table.
                 */
                syncObjects: ()=>live() ? state.sync.diagnostics() : [],

                /**
                 * The soonest guest time a blocked thread is waiting for, or null.
                 *
                 * Whoever drives the machine needs it to tell two states apart that
                 * look identical from outside: nothing can run because nothing ever
                 * will, and nothing can run until a moment that is coming.
                 */
                nextDeadline: ()=>live() ? state.scheduler.nextDeadline() : null,
                /** When a call the host holds gives up. @param {any} thread @param {number} due */
                parkUntil: (thread, due)=>{
                    if (live())
                    {
                        state.scheduler.parkUntil(thread, due);
                    }
                },

                /**
                 * Settled when a thread waiting for a frame of its memory to come back
                 * (an image's block fetched again on this thread) may run again; null
                 * where none waits. The third state beside the two above: nothing can
                 * run until this thread's event loop brings what a thread waits for.
                 */
                framesComing: ()=>live() ? state.scheduler.framesComing() : null,
                /** Whether a thread no executor runs can run now. */
                threadReady: ()=>live() && state.scheduler.threadReady(),

                /** What the soonest deadline is a wait on, or null. */
                nextDeadlineOn: ()=>live() ? state.scheduler.nextDeadlineOn() : null,

                /**
                 * Forget host metadata when a thread stops accepting calls.
                 * This is not permission to recycle its memory: an executor
                 * can still be using it until threadGone reports true.
                 *
                 * @param {(thread: any) => void} listener
                 */
                onThreadEnd(listener){
                    endListeners.push(listener);
                },

                /**
                 * @param {any} thread @param {number} exitCode
                 * @param {boolean} [itself]  Whether the thread ended itself. By
                 *        default whether it is the one on the processor, which a
                 *        thread its own call ends only after that call was
                 *        suspended no longer is.
                 */
                exitThread(thread, exitCode, itself){
                    if (!live())
                    {
                        return;
                    }
                    const first = thread.state !== ThreadState.TERMINATED;
                    // A thread that ends itself gives its stack back; one ended
                    // by another thread does not, as Microsoft documents for
                    // TerminateThread -- whatever it left there stays readable.
                    thread.releasesStack = itself ?? thread === state.scheduler.current();
                    // A thread ended while it waited leaves the queues it stood
                    // in: the next signal would otherwise go to it and be lost
                    // to a live waiter.
                    state.sync.stopWaiting(thread);
                    thread.sleeper && state.sync.sleeperEnded(thread.sleeper.row);
                    // A thread that dies holding a mutex leaves whatever it protected
                    // half-written; the next owner has to be told (§ abandoned mutex).
                    state.sync.abandonMutexesOwnedBy(thread);
                    state.scheduler.terminate(thread, exitCode);
                    // And a thread is itself something a program waits on. Whoever
                    // joined it is released now and stays released: the object is
                    // signalled by having ended, not by handing anything over.
                    state.sync.releaseAll(thread);
                    if (first)
                    {
                        for (const listener of endListeners)
                        {
                            listener(thread);
                        }
                        // One out on another executor lets go as its slice is taken.
                        if (thread.seat?.get(PLACE.ON) === 0)
                        {
                            letSleeper(thread);
                        }
                    }
                },

                /**
                 * Whether a thread has ended and runs on no executor: nothing
                 * of it runs again, so what it was given -- its stack, its
                 * environment block -- may go to another. One ended by another
                 * goes on running on another executor until that one's slice
                 * ends. Asked when the next thread is made, as the stack pool
                 * asks, and not from the call that ends one: that still runs
                 * on the thread on its way out. A handle still open to it
                 * needs none of what it was given.
                 *
                 * @param {any} thread
                 * @returns {boolean}
                 */
                threadGone: thread=>!live() || threadGone(thread),

                /**
                 * Runs `work` when `thread`, about to park in a host call, is
                 * resumed, before it runs again: what the call writes only once
                 * its wait has ended (GetOverlappedResult's count), and what
                 * the call answers then: `work` is given the wait's answer and
                 * returns the call's. One at a time; a thread that parks again
                 * sets its own.
                 *
                 * @param {any} thread @param {(answer: number | bigint) => number | bigint} work
                 */
                /** The running thread shows a frame, by whichever API. */
                shows: ()=>frameWaits.shows(live() ? state.scheduler.current() : null),
                /** A call the host answered later is over, for what a long frame waited for.
                 * @param {any} thread @param {string} name
                 * @param {number} from @param {number} to  in host ms */
                callWaited: (thread, name, from, to)=>
                    frameWaits.ended(thread, name, 'the host', from, to),
                whenResumed: (/** @type {any} */ thread,
                    /** @type {(answer: number | bigint) => number | bigint} */ work)=>
                {
                    thread.whenResumed = work;
                },

                /**
                 * Settled once an event is set or a thread ends, taking nothing: for the
                 * host to wait on where a guest wait cannot park its thread (a host call
                 * already parked). Null for another process's object.
                 *
                 * @param {any} object @returns {Promise<void> | null}
                 */
                whenSignalled: object=>(live() ? state.sync.whenSignalled(object) : null),

                /**
                 * Suspends a thread: it keeps its state -- a wait stays a wait,
                 * deadline and all -- and gets no turn, and no object it waits on
                 * is handed to it, until it has been resumed as often.
                 *
                 * @param {any} thread
                 * @returns {number | null} the count before, or null when the
                 *     thread already carries the most suspensions it can
                 */
                suspendThread: thread=>live() ? state.scheduler.suspend(thread) : null,

                /**
                 * Runs `work` once, before the first slice any of the process's
                 * threads gets, on the scheduler's turn that gives it: what a
                 * process's loader leaves in it is there from its first
                 * instruction and not before. At once when a thread already ran.
                 *
                 * @param {() => void} work
                 */
                beforeFirstSlice: work=>{
                    if (live())
                    {
                        state.scheduler.beforeFirstSlice(work);
                    }
                },

                /**
                 * Stops a thread as a suspension does without counting in its
                 * suspend count (`scheduler.freeze`): a debuggee's freeze.
                 *
                 * @param {any} thread
                 */
                freezeThread: thread=>{
                    if (live())
                    {
                        state.scheduler.freeze(thread);
                    }
                },

                /**
                 * Undoes one `freezeThread`; a thread free again is handed what
                 * it waits on, as a resumed one is.
                 *
                 * @param {any} thread
                 */
                thawThread: thread=>{
                    if (live())
                    {
                        state.scheduler.thaw(thread);
                        if (!(thread.suspendCount > 0))
                        {
                            state.sync.retry(thread);
                        }
                    }
                },

                /**
                 * Brings a thread running on another of the process's executors
                 * back to it, its registers saved (`scheduler.settle`).
                 *
                 * @param {any} thread
                 * @returns {boolean} whether it runs nowhere now
                 */
                settleThread: thread=>!live() || state.scheduler.settle(thread),

                /**
                 * Answers the traps the other executors are waiting on, between
                 * turns (`scheduler.answerOthers`).
                 */
                answerExecutors: ()=>{
                    if (live())
                    {
                        state.scheduler.answerOthers();
                    }
                },

                /**
                 * Returns once every other executor running guest code has
                 * passed a barrier (`flushWrites`).
                 *
                 * @returns {true | Promise<true>}
                 */
                flushProcessWrites: ()=>flushWrites(cpu),

                /**
                 * Settles once the thread runs nowhere: what a caller that
                 * could not bring it back at once (`settleThread` false - it
                 * is answering another executor's call, which cannot wait for
                 * the others, or the thread's slice outlasted the wait) waits
                 * for, its own thread parked meanwhile. Asked again as another
                 * executor rings the process's bell (`onExecutorBell`).
                 *
                 * @param {any} thread
                 * @returns {Promise<void>}
                 */
                settledThread: (/** @type {any} */ thread)=>new Promise(resolve=>{
                    const look = ()=>{
                        if (!live() || state.scheduler.settle(thread))
                        {
                            resolve(undefined);
                            return;
                        }
                        onExecutorBell(cpu, look);
                    };
                    onExecutorBell(cpu, look);
                }),

                /** @param {any} thread @param {number} relative  as SetThreadPriority takes it */
                setThreadPriority: (thread, relative)=>
                    state.scheduler.setPriority(thread, relative),

                /**
                 * @param {any} thread
                 * @returns {number} the count before
                 */
                resumeThread(thread){
                    if (!live())
                    {
                        return 0;
                    }
                    const previous = state.scheduler.resume(thread);
                    if (previous === 1)
                    {
                        state.sync.retry(thread);
                    }
                    return previous;
                },

                /**
                 * @param {any} thread @param {string} [reason]
                 * @param {{ deadline?: number, result?: number }} [timed]
                 *   For a waiter the kernel does not hold a queue for -- a
                 *   completion port lives above this layer, and its wait still has
                 *   to expire in guest time like any other.
                 */
                block: (thread, reason, timed)=>{
                    if (waits(thread))
                    {
                        state.scheduler.block(thread, reason, timed);
                    }
                },
                /**
                 * @param {any} thread
                 * @param {number} [result]
                 *   What the blocked call answers. A waker outside the kernel's own
                 *   objects has no other way to say it: the thread resumes straight
                 *   into guest code with this value in EAX.
                 * @returns {boolean} whether the thread was blocked at all
                 */
                wake(thread, result){
                    if (!live())
                    {
                        return false;
                    }
                    // A thread not waiting keeps its answer: it is not this wake's.
                    if (result !== undefined && thread.state === ThreadState.BLOCKED)
                    {
                        thread.waitResult = result >>> 0;
                    }
                    return state.scheduler.wake(thread);
                },

                /**
                 * Told when a thread's timed wait ran out, so a queue kept outside
                 * the kernel can drop a thread that has stopped waiting.
                 *
                 * @param {(thread: any) => void} handler
                 * @param {{ readonly size: number }} [among]  where the handler looks for
                 *     the thread: not told while it is empty
                 */
                onTimeout: (handler, among)=>{
                    if (live())
                    {
                        state.scheduler.onTimeout(handler, among);
                    }
                },

                /**
                 * This process ends while another of the run still holds the
                 * object (a name both opened): its threads leave the object's
                 * queue and a mutex one of them holds is abandoned to the next
                 * waiter, as Windows does at a process's exit.
                 *
                 * @param {any} object
                 */
                forsake: (/** @type {any} */ object)=>{
                    if (live())
                    {
                        state.sync.forsake(object, ourThread(state));
                    }
                },

                createEvent: (/** @type {any} */ options)=>
                    live() ? state.sync.createEvent(options) : null,
                createMutex: (/** @type {any} */ options)=>
                    live() ? state.sync.createMutex(options) : null,
                createSemaphore: (/** @type {any} */ options)=>
                    live() ? state.sync.createSemaphore(options) : null,
                /**
                 * A waitable timer, whose due time the clock honours on its own.
                 *
                 * @param {any} options
                 */
                createTimer: (/** @type {any} */ options)=>
                    live() ? state.sync.createTimer(options) : null,
                /**
                 * @param {any} timer @param {number} due @param {number} period
                 * @param {((at: number) => void) | null} [fired]
                 */
                armTimer: (/** @type {any} */ timer, due, period, fired)=>
                    live() ? state.sync.armTimer(timer, due, period, fired) : false,

                /**
                 * Runs `wait` as an alertable wait: a block it makes may be ended
                 * early by `alert`. Anything it answers without blocking is its
                 * own answer.
                 *
                 * @template T
                 * @param {any} thread
                 * @param {() => T} wait
                 * @returns {T}
                 */
                alertably(thread, wait){
                    thread.enteringAlertable = true;
                    try
                    {
                        return wait();
                    }
                    finally
                    {
                        thread.enteringAlertable = false;
                    }
                },

                /** A thread asleep by itself on another executor looks whether it is to go on.
                 * @param {any} thread */
                rouse(thread){
                    thread.sleeper?.remote.rouse();
                },
                /**
                 * Ends an alertable wait early, with `result` as what the call that
                 * waited answers. A thread that is not blocked in an alertable wait
                 * is left alone.
                 *
                 * @param {any} thread
                 * @param {number} result
                 * @returns {boolean} whether the wait was ended
                 */
                alert(thread, result){
                    if (!live() || thread.state !== ThreadState.BLOCKED
                        || thread.alertable !== true)
                    {
                        return false;
                    }
                    state.sync.stopWaiting(thread);
                    thread.waitResult = result >>> 0;
                    return state.scheduler.wake(thread);
                },
                /** @param {any} timer */
                cancelTimer: (/** @type {any} */ timer)=>{
                    if (live())
                    {
                        state.sync.cancelTimer(timer);
                    }
                },
                /**
                 * @param {any} object
                 * @param {any} thread
                 * @param {{ deadline?: number, result?: number }} [timed]
                 */
                wait: (object, thread, timed)=>
                    waits(thread) ? state.sync.wait(object, thread, timed) : WaitResult.FAILED,
                /** @param {any} object @param {any} thread */
                poll: (object, thread)=>(waits(thread)
                    ? state.sync.poll(object, thread) : WaitResult.FAILED),

                /**
                 * Blocks a thread for a span of guest time and nothing else.
                 *
                 * The scheduler moves the clock forward when every thread is
                 * waiting on one, so a program that sleeps between frames costs the
                 * host nothing and still observes time passing.
                 *
                 * @param {any} thread @param {number} milliseconds
                 */
                sleep(thread, milliseconds){
                    if (!waits(thread))
                    {
                        return;
                    }
                    // From now: from the clock as last credited, a sleep ended early by
                    // what ran since, on the clock the program reads.
                    state.refreshClock?.();
                    slept.deadline = dueAfter(state.clock.virtualTime(), milliseconds);
                    state.scheduler.block(thread, sleepName(milliseconds), slept);
                },
                /**
                 * @param {any[]} objects @param {any} thread
                 * @param {{ deadline?: number, result?: number }} [timed]
                 */
                waitAll: (objects, thread, timed)=>
                    waits(thread) ? state.sync.waitAll(objects, thread, timed) : WaitResult.FAILED,
                /**
                 * @param {any[]} objects @param {any} thread
                 * @param {{ deadline?: number, result?: number }} [timed]
                 */
                waitAny: (objects, thread, timed)=>waits(thread)
                    ? state.sync.waitAny(objects, thread, timed)
                    : { index: -1, result: WaitResult.FAILED },
                /** @param {any[]} objects @param {any} thread */
                pollAny: (objects, thread)=>(waits(thread)
                    ? state.sync.pollAny(objects, thread)
                    : { index: -1, result: WaitResult.FAILED }),
                setEvent: (/** @type {any} */ object)=>{
                    if (live())
                    {
                        state.sync.setEvent(object);
                    }
                },
                resetEvent: (/** @type {any} */ object)=>{
                    if (live())
                    {
                        state.sync.resetEvent(object);
                    }
                },
                releaseMutex: (/** @type {any} */ object, /** @type {any} */ thread)=>
                    live() ? state.sync.releaseMutex(object, thread) : false,
                releaseSemaphore: (/** @type {any} */ object, /** @type {number} */ count)=>
                    live() ? state.sync.releaseSemaphore(object, count) : 0,

                /**
                 * Keeps a word for each handle below `count` at `table` in guest
                 * memory saying where its object's own word is
                 * (`handle-words.js`), from the handles already open on; and
                 * the objects' words (`sync-words.js`): `mutexCount` mutexes'
                 * at `mutexTable`, `eventCount` events' at `eventTable`, and
                 * `semaphoreCount` semaphores', two each, at `semaphoreTable`.
                 *
                 * @param {number} table @param {number} count
                 * @param {number} [mutexTable] @param {number} [mutexCount]
                 * @param {number} [eventTable] @param {number} [eventCount]
                 * @param {number} [semaphoreTable] @param {number} [semaphoreCount]
                 */
                placeWords: (table, count, mutexTable = 0, mutexCount = 0, eventTable = 0,
                    eventCount = 0, semaphoreTable = 0, semaphoreCount = 0)=>
                {
                    if (live())
                    {
                        placeTables({ at: table, count }, { at: mutexTable, count: mutexCount },
                            { at: eventTable, count: eventCount },
                            { at: semaphoreTable, count: semaphoreCount });
                        if (mutexTable !== 0 && mutexCount > 0)
                        {
                            state.words.attach(SyncKind.MUTEX, mutexTable, mutexCount);
                        }
                        if (semaphoreTable !== 0 && semaphoreCount > 0)
                        {
                            state.words.attach(SyncKind.SEMAPHORE, semaphoreTable, semaphoreCount);
                        }
                        // Before the handles' words: an object open already
                        // gets its word, and its handles point there.
                        if (eventTable !== 0 && eventCount > 0)
                        {
                            state.words.attach(SyncKind.EVENT, eventTable, eventCount);
                        }
                        handleWords.attach(table, count, state.handles.visit);
                    }
                },

                /**
                 * Whether the guest answers its events, mutexes and semaphores
                 * by itself (`placeWords`), switched as the program runs: off,
                 * every word of the table says nothing and the host keeps every
                 * object's word, so each wait, SetEvent, ResetEvent, ReleaseMutex
                 * and ReleaseSemaphore crosses into the host, as with
                 * `win32.handleWords: false`; on again, the words are written
                 * afresh from the handles open. A diagnostic: a fault that
                 * goes with the guest's own answers goes while they are off.
                 * Answers whether they are on.
                 *
                 * @param {boolean} on
                 */
                handleWords: (/** @type {boolean} */ on)=>{
                    if (!live())
                    {
                        return false;
                    }
                    // What is posted names its object by the handle's word.
                    cpu.takePosts();
                    if (on)
                    {
                        words.reattach();
                        handleWords.reattach(state.handles.visit);
                    }
                    else
                    {
                        handleWords.detach(state.handles.visit);
                        words.detach();
                    }
                    return handleWords.attached();
                },

                /** Has a handle's word name a file's row (`placeWords`).
                 * @param {number} handle @param {number} row
                 * @returns {number | null} where the word is */
                giveHandleWord: (handle, row)=>(live() ? handleWords.give(handle, row) : null),

                /** Whether another process of the run may be at work now. */
                othersRunning: ()=>state?.othersRunning?.() ?? false,

                /** How many ready threads a Sleep(0) could give its turn to. */
                readyNow: ()=>(live() ? state.scheduler.readyNow() : 0),

                /**
                 * Keeps the word at `address` in guest memory saying how many
                 * ready threads a Sleep(0) could give its turn to (the
                 * scheduler's `readyCount`): the guest's returns at once while
                 * it is zero.
                 *
                 * @param {number} address
                 */
                mirrorReady: address=>{
                    if (live())
                    {
                        state.readyWord = address >>> 0;
                        memory.writeU32(state.readyWord, state.scheduler.readyCount());
                    }
                },

                handles: {
                    /**
                     * @param {string} type @param {any} object
                     * @param {number | null} [access]  fewer rights than all
                     * @param {number} [flags]  HANDLE_FLAG_*
                     */
                    open: (type, object, access, flags)=>live()
                        ? state.handles.open(type, object, access, flags) : 0,
                    /** Room for one more handle, or the refusal (`createHandleTable`). */
                    room: ()=>live() && state.handles.room(),
                    /** @param {number} handle @param {number | null} access @param {number} flags */
                    replace: (handle, access, flags)=>live()
                        && state.handles.replace(handle, access, flags),
                    /**
                     * An object under a number chosen elsewhere: an inherited
                     * handle keeps its parent's number, rights and flags.
                     *
                     * @param {number} handle @param {string} type @param {any} object
                     * @param {number | null} [access] @param {number} [flags]
                     */
                    adopt: (handle, type, object, access, flags)=>live()
                        ? state.handles.adopt(handle, type, object, access, flags) : false,
                    /**
                     * The rights a handle was granted, null for all of them.
                     *
                     * @param {number} handle
                     */
                    access: handle=>live() ? state.handles.access(handle) : null,
                    /** HANDLE_FLAG_*, null for no handle. @param {number} handle */
                    flags: handle=>live() ? state.handles.flags(handle) : null,
                    /** @param {number} handle @param {number} mask @param {number} flags */
                    setFlags: (handle, mask, flags)=>live()
                        && state.handles.setFlags(handle, mask, flags),
                    /** @param {number} handle @param {string} [type] */
                    resolve: (handle, type)=>live() ? state.handles.resolve(handle, type) : null,
                    /** @param {number} handle @param {boolean} [ending]  the process's end */
                    close: (handle, ending)=>live() ? state.handles.close(handle, ending) : null,
                    /**
                     * What kind of object a handle names, without resolving it.
                     *
                     * Duplicating a handle has to make one of the same kind, and
                     * asking for the object to find that out would fail for a kind
                     * the caller did not name.
                     *
                     * @param {number} handle
                     */
                    typeOf: handle=>live() ? state.handles.typeOf(handle) : null,
                    /**
                     * Whether anything still holds a handle to this object. A
                     * Win32 name lives exactly as long as one does.
                     *
                     * @param {any} object
                     */
                    holds: object=>live() ? state.handles.holds(object) : false,
                    /** Every handle open, with its kind and object. */
                    size: ()=>(live() ? state.handles.size() : 0),
                    /** @param {Parameters<ReturnType<typeof createHandleTable>['visit']>[0]} each */
                    visit: each=>{
                        if (live())
                        {
                            state.handles.visit(each);
                        }
                    },
                },

                /**
                 * Child processes, as records. Nothing here runs one: a request is
                 * recorded, and whoever drives the machine starts it beside this
                 * process and says when it has ended.
                 */
                processes: {
                    /** The exit code a process still running reports. */
                    STILL_ACTIVE,
                    /**
                     * A record with the event its exit sets, which a wait on the
                     * process's handle waits on as on any object: signalled
                     * already for one that is over before it starts.
                     *
                     * @param {{ imagePath: string, commandLine: string,
                     *           suspended?: boolean, completed?: boolean }} options
                     */
                    create: options=>{
                        if (!live())
                        {
                            return null;
                        }
                        const record = state.processes.create(options);
                        record.exited = state.sync.createEvent({ runOwned: true,
                            manualReset: true,
                            signalled: record.completed, name: `process ${record.id}` });
                        return record;
                    },
                    /**
                     * A process of the run by id: this one's child, or one any
                     * other process on this thread started. Null for none.
                     *
                     * @param {number} id
                     */
                    find: (/** @type {number} */ id)=>{
                        if (!live())
                        {
                            return null;
                        }
                        return state.processes.find(id)
                            ?? config?.processDirectory?.get(id) ?? acrossProcess(id);
                    },
                    /**
                     * Every process of the run this thread's directory holds,
                     * whoever started it: a grandchild a child made is listed
                     * where a snapshot of the run is taken, as on Windows,
                     * where every process sees every other. A process in a worker of
                     * its own reads them of the run's table, as they stand now
                     * (`find` makes one a record). Empty without either.
                     *
                     * @param {'walk'} [mode]  synchronous read without a snapshot
                     */
                    run: mode=>{
                        const listed = !live() ? []
                            : config?.processDirectory?.values()
                                ?? config?.remoteObjects?.listed?.walk() ?? [];
                        return mode === 'walk' ? listed : [...listed];
                    },
                    pending: ()=>live() ? state.processes.pending() : null,
                    count: ()=>live() ? state.processes.count() : 0,
                    /** @param {'walk'} [mode]  synchronous read without a snapshot */
                    all: mode=>live()
                        ? mode === 'walk' ? state.processes.walk() : state.processes.all() : [],
                    /** @param {any} record */
                    finished: record=>live() ? state.processes.finished(record) : false,
                    /**
                     * A process taken up by a machine of its own while its
                     * parent goes on: no longer pending.
                     *
                     * @param {any} record
                     */
                    started: record=>live() ? state.processes.started(record) : undefined,
                    /**
                     * The child has exited with this code: what GetExitCodeProcess
                     * reads, and its event set, which wakes every wait on it.
                     *
                     * @param {any} record @param {number} code
                     */
                    finish: (record, code)=>{
                        if (!live() && !config?.processDirectory)
                        {
                            return;
                        }
                        record.exitCode = code >>> 0;
                        record.completed = true;
                        if (!record.exited)
                        {
                            return;
                        }
                        // The directory event can outlive its maker. Each
                        // waiter is woken by its own scheduler.
                        (live() ? state.sync : SETTLED_EVENTS).setEvent(record.exited);
                    },
                },

                clock: state.clock,
                hostClock,
            };
        },

        /** @returns {import('../../system/contract.js').ModuleDiagnostics} */
        diagnostics(){
            const instance = current;
            if (!instance || instance.disposed)
            {
                return { name: 'kernel', version: '0.1.0', status: 'created', metrics: {} };
            }
            return {
                name: 'kernel',
                version: '0.1.0',
                status: 'ready',
                metrics: {
                    ...instance.scheduler.diagnostics(),
                    ...instance.switcher.diagnostics(),
                    ...instance.stacks.diagnostics(),
                    // The threads' stacks are the guest's memory (`memory-zones.js`).
                    bytesHeld: { guest: { stacks: instance.stacks.diagnostics().stackBytesHeld } },
                    recentScheduled: instance.resumeLog.read((/** @type {string} */ what,
                        /** @type {string} */ name, /** @type {number} */ at)=>
                        `${what} ${name}@0x${(at >= 0 ? at : at >>> 0).toString(16)}`),
                    mixedParks: instance.mixedParks.slice(),
                    handles: instance.handles.figures(),
                    get sync(){
                        return instance.sync.summary();
                    },
                    get contended(){
                        return instance.sync.contended();
                    },
                    // The events the guest sets, resets and takes by itself:
                    // words given out, kept by the host now, and the hand-overs.
                    // A string: a report keeps the flat metrics only.
                    eventWords: JSON.stringify(instance.words?.diagnostics().event ?? {}),
                    semaphoreWords: JSON.stringify(instance.words?.diagnostics().semaphore ?? {}),
                    processes: instance.processes.diagnostics(),
                    time: instance.clock.diagnostics(),
                },
                whole: ()=>({
                    handles: instance.handles.diagnostics(),
                    // Each event as the guest and the host see it: the handle's word in
                    // the table, the event's own word and any unplaced state.
                    get events(){
                        return describeEvents(instance);
                    },
                }),
            };
        },

        async dispose(){
            if (current)
            {
                current.disposed = true;
                // What another process of the run still holds of this one's
                // objects keeps their state and nothing of this machine. A
                // process exit event already lives in the run's directory.
                // Its waiters from other machines stay on it.
                current.sync?.settleAll(ourThread(current), current.scheduler?.all() ?? []);
                current.unwake?.();
                current.unpin?.();
                clearInterval(current.needLook);
                current.handles?.dispose();
                current.processes?.dispose();
                current.scheduler?.dispose();
                current.clock?.dispose();
            }
            current = null;
        },
    };
}

/**
 * Where an exit event a gone process made is set: no machine's, and nothing
 * waits on this table itself - every thread waiting on such an event is woken
 * by its own scheduler (`sync.js`).
 */
const SETTLED_EVENTS = createSyncObjects({ scheduler: {
    block(){
        throw new Error('settled events: a wait here is a thread\'s own, never a block');
    },
    wake(){},
    onTimeout(){},
} });

/**
 * Whether a thread is this process's: a thread of another process on this
 * thread of the page carries its own scheduler (`threads.js`).
 *
 * @param {any} state
 * @returns {(thread: any) => boolean}
 */
function ourThread(state){
    const scheduler = state.scheduler;
    return thread=>Boolean(thread) && thread.scheduler === scheduler;
}

/** One graph's worth, for the boundary check and for a test that builds this layer alone. */
export const kernelModule = createKernelModule();
