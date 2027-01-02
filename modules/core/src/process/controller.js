/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { deadlineOf } from '@bottlify/cellar';
import { FIRST_PROCESS_ID } from './process-layout.js';
import { frameDrops } from '../frame-drops.js';
import { createInputRoute } from '../layers/input/route.js';
import { moduleKeyOf, readWholeFile } from './libraries.js';
import { liveDumpOf } from './live-dump.js';
import { jumpBytes, relocatablePrefix } from '../layers/loader/internal/hooks.js';
import { portTranslator } from '../host/pool/pool.js';
import { readProgramImage } from './system-host.js';
import { withZones } from '../memory-zones.js';
import { buffersTable } from '../system/buffers.js';
import { toBase64 } from '../system/base64.js';
import { captureTrace, formatTrace } from '../trace.js';
import {
    IDLE_LOOK_MS, SOUND_PUMP_MS, answerSoon, answeringWhile, idleWait, createWakeLists,
} from './run-waits.js';
import { HOST_MS, hostNow, readHost } from '../system/host-clock.js';
import { ROUND, idleRounds, reasonOf } from './idle-rounds.js';

/** What `run` rejects with once it was stopped: no failure, so no trace and no event. */
export const runStopped = ()=>Object.assign(new Error('the run was stopped'),
    { reason: 'stopped' });
/** What it rejects with once its time is over. @param {number | null} timeoutMs */
export const runLate = timeoutMs=>Object.assign(
    new Error(`program did not finish within ${timeoutMs} ms`), { reason: 'runaway' });

/**
 * A promise settled once, awaited for a microtask's turn: awaiting a value
 * that is not a promise makes one to await, at every turn.
 */
const SETTLED = Promise.resolve();
/** The promises between a parked caller's answer and its thread, at most: 2 to 4 were met. */
const ANSWER_TICKS = 4;

/** How many of the hottest sampled addresses a report carries the code around. */
const HOT_CODE_SAMPLES = 64;

/**
 * How long a report waits for the graphics worker's devices to say what they
 * counted: a worker that is far behind, or gone, leaves their tables as they
 * were rather than holding the report.
 */
const REPORT_WAIT_MS = 1000;

/** How many divergences a run's diagnostics list, in the order they were said. */
const DIVERGENCES_KEPT = 128;

/**
 * What a process is to whoever started it (`AppController`): run it, stop
 * it, read what it did, hear its events, look into it while it runs - the
 * object `createApp` hands back, over the machine `app.js` built.
 */

/**
 * @param {Record<string, any>} deps  the process's parts it reads, by the names `app.js`
 *     gives them; `blocks`, `fetched`, `fetching`, `mainModule` and
 *     `paused` asked for, since they are set as the process runs
 * @returns {any}  the AppController
 */
export function processController(deps){
    const {
        allocateFromHeap, blocksSeen, bridge, bundleReads,
        clock, clockSource, core, cpu, creditClock, disposed, events, fail, filesystem, film,
        filmAudio, filmSoundOwedMs, findModule, foreground, glCounters, gone, guestHeld,
        heapBase, idlers,
        image, input, installWatch, journal, jsSampler, kernel, layerTraces, leftOutAt64,
        lentTranslators, logSinks, mainThread, memory, missingCalls, modules,
        nextDeadlineMs, nextTimerDue,
        options, ownsTranslationStore, pacing, pauseRun, reportDivergence, resumeRun,
        sessionFigures, showVideoFrame, soundOutput, stopSaving, systemLibraries, translationStore,
        wasDisposed, watches, win32, windowsLibraries, machine,
    } = deps;
    // Asked for: set after this controller is made.
    const { blocks, fetched, fetching, mainModule, paused } = deps;
    /** The run cache's channels answered between turns (`run-cache.js` answerAsked). */
    const cacheAsked = options.cache?.answerAsked ?? null;
    /** The graphics layer's rings played between turns, where the build has the layer. */
    const drainRings = core.modules.some((/** @type {{ name: string }} */ module)=>
        module.name === 'graphics') ? core.api('graphics').drainRings ?? null : null;
    /**
     * The volume as the embedder sees it from outside: through no process's
     * view of it (a 32-bit process's file system redirection on a 64-bit
     * Windows), and a child's image at the path its parent resolved.
     *
     * @template T @param {() => T} fn @returns {T}
     */
    const outside = fn=>(filesystem.unredirected ? filesystem.unredirected(fn) : fn());
    const rounds = idleRounds();
    /** Whether `stop` was asked of the run under way. */
    const stopAsked = { value: false };
    /**
     * Every layer's table, or one layer's, and `whole` with what takes a walk (`core.js`). The
     * zones' sums last (`memory-zones.js`), over what this thread holds.
     *
     * One layer asked for builds that table alone, the zones excepted, which sum every other: a
     * launcher reading a layer's counters every second while a program loaded built every
     * layer's, a twenty-fifth of the thread the program ran on.
     *
     * @param {string | undefined} layer @param {boolean} whole
     */
    const tablesOf = (layer, whole)=>{
        const only = layer === undefined || layer === 'zones' ? null : layer;
        const asked = (/** @type {string} */ name)=>only === null || only === name;
        const tables = [
            ...core.diagnostics(only, whole),
            // The run's windows, where this thread keeps them (`manager.js`).
            ...options.system?.windows?.manager && asked('windows') ? [{ name: 'windows',
                status: 'ready', metrics: options.system.windows.manager.diagnostics() }]
                : [],
            ...asked('js') ? [{
                name: 'js',
                version: '0.1.0',
                status: 'ready',
                metrics: jsSampler?.snapshot()
                ?? { measured: false, reason: 'off: the sampleJs option' },
            }] : [],
            ...asked('app') ? [{
                name: 'app',
                version: '0.1.0',
                status: 'ready',
                metrics: {
                    ...events.diagnostics(),
                    bundle: {
                        ...bundleReads, distinct: blocksSeen.size,
                        ahead: blocks()?.ahead() ?? 0,
                        refetched: blocks()?.refetched().blocks ?? 0,
                        refetchedBytes: blocks()?.refetched().bytes ?? 0,
                        ranges: blocks()?.ranges().requests ?? 0,
                        rangeBytes: blocks()?.ranges().bytes ?? 0,
                        // zstd blocks decoded for guest reads, and the time it took:
                        // a bundle mounted on this thread's; one a process in a
                        // worker reads across its link decodes on the system's.
                        decoded: blocks()?.decoded?.().blocks ?? 0,
                        decodedBytes: blocks()?.decoded?.().bytes ?? 0,
                        decodeMs: Math.round(blocks()?.decoded?.().ms ?? 0),
                        // Compressed blocks a thread of their own unpacked, how often
                        // it was opened, and lost (`unpacker.js`).
                        unpacked: blocks()?.unpacked?.() ?? null,
                        // What was read of the session laid under C:, where
                        // there is one (`session-source.js`); the pieces it
                        // keeps are the run's cache's (`spaces.session`).
                        ...blocks()?.sessionReads ? { session: blocks().sessionReads() } : {},
                    },
                    // What the run's session was written with: a program that changes a
                    // byte of a large file has all of it written (`storage.js`).
                    saved: sessionFigures(),
                    film: { ...film },
                    // Which of the program's own code the machine is spent on
                    // is not here: the kernel publishes its page counts and the
                    // memory layer its regions, and whoever reads them sums and
                    // sorts on their own thread. A table computed on this one
                    // is a reader's work done by the program.
                    unimplementedCalls: Object.fromEntries(missingCalls),
                    // What was said as a divergence, the first of them: a
                    // consumer that listened for none has no other record of
                    // what this build accepted and did not do, and the journal
                    // has long since let go of a line said once.
                    divergences: [...reportDivergence.divergences].slice(0, DIVERGENCES_KEPT),
                    // And every loss -- a draw, a frame, data that did not
                    // happen -- with how many times it came: an error the
                    // journal let go of is still here.
                    losses: Object.fromEntries([...reportDivergence.losses]
                        .slice(0, DIVERGENCES_KEPT)),
                    // The system exports a 64-bit process has no x86-64 of.
                    leftOutAt64,
                    // The guest-to-guest calls a watch was put in front of, by label.
                    watches: [...watches.keys()],
                    // How many calls a site kernel issued through `frame.gl`,
                    // read beside the bridge's own per-hook rows: these calls
                    // never cross the bridge, so they are not in `hooks` at all.
                    kernelGlCalls: glCounters.calls,
                    // How many processes run at once (`concurrency.js`).
                    concurrency: options.concurrency ?? 1,
                    // What a pacing that counts said of the run: in the workers
                    // mode, the page's messages read between turns, the yields
                    // to the event loop, and the sleeps on the doorbell.
                    pacing: /** @type {any} */ (pacing).counts?.() ?? null,
                    // The run loop's rounds that ran nothing, by why (`idle-rounds.js`).
                    idleRounds: rounds.report(),
                    idleRow: rounds.longest(),
                    // What the program holds of its RAM. The run's cache, the bundle's
                    // blocks in it, is a kind of the run's account, counted there once.
                    bytesHeld: { guest: guestHeld() },
                    // Where the program's heap began (`options.heapBase`).
                    heapBase,
                },
            }] : []];
        // The buffers of a megabyte or more (`system/buffers.js`), this
        // thread's and the graphics worker's, which its devices' answers carry.
        if (asked('buffers'))
        {
            const graphics = tables.find(table=>table.name === 'graphics');
            tables.push(buffersTable(graphics?.metrics?.worker?.buffers ?? undefined));
        }
        return only === null ? withZones(tables) : tables;
    };
    return {
        /** Where the program was mapped and where it starts. */
        image,

        /**
         * Runs the program to completion, one scheduler turn at a time.
         *
         * Turns rather than a free-running machine: a turn is where a thread
         * can be preempted, where a blocked one is put back on the road, and
         * where "nothing can run" becomes visible instead of looking like work.
         *
         * @param {Object} [runOptions]
         * @param {number} [runOptions.maxTurns]
         *     Turns in which the guest ran something, for a caller that wants an endless
         *     program ended; no limit unless it is named. A turn that ran nothing
         *     is the machine waiting -- on a fetch, on a timer -- and waiting
         *     is not the work this bounds: with a yield every turn, a wait of
         *     a few seconds is tens of thousands of such turns.
         * @param {number | null} [runOptions.timeoutMs]
         *     Wall milliseconds the run may take, whatever it did with them.
         *     The bound for a program that only waits: the turn budget never
         *     runs out on a machine that does nothing, so a caller that needs
         *     a windowed program with an empty queue to come back at all
         *     bounds it here.
         * @returns {Promise<number>} the guest's exit code
         */
        async run({ maxTurns = Infinity, timeoutMs = null } = {}){
            stopAsked.value = false;
            let worked = 0;
            /** When the run began and the sound was last pumped, and the clock as read: cells, as a
             * fraction in a variable of this function is an object each time it moves. */
            const times = new Float64Array([performance.now(), -Infinity, 0]);
            const [BEGAN, PUMPED, AT] = [0, 1, 2];
            const readClock = pacing.now === undefined || pacing.now === hostNow ? ()=>{
                times[AT] = HOST_MS[0];
            } : ()=>{
                times[AT] = pacing.now();
            };
            // Read at the top of a turn, where a bounded wait has just
            // returned: a machine sleeping between looks overruns by one
            // look at most.
            const expired = ()=>{
                if (timeoutMs === null)
                {
                    return false;
                }
                readHost();
                return HOST_MS[0] - times[BEGAN] >= timeoutMs;
            };
            // How many turns in a row have retired nothing. This is what tells
            // a machine waiting on its own next instruction from one waiting on
            // the host, which are the same shape from here and want opposite
            // waits.
            let spun = 0;
            const sharedViews = options.system?.sharedViews ?? null;
            const turnProcess = options.processId ?? FIRST_PROCESS_ID;
            /**
             * The process's other executors' bell as the last turn left it
             * without waiting for them, a call waiting on the host: the idle
             * wait ends on its ring too. Null otherwise.
             * @type {number | null}
             */
            let othersRung = null;
            const noteLook = ()=>{
                idlers.looked[0] = clock.virtualTime();
            };
            // What a turn hands the pacing, kept for the run and filled in
            // place: a record, an array and closures a turn were garbage at
            // thousands of turns a second.
            /** @type {import('../app-options.js').YieldPending} */
            const pending = { suspended: 0, fetching: 0, idlers: 0, spun: 0 };
            const wakes = createWakeLists();
            const until = { timer: false, sleep: false, deadlineMs: /** @type {number | null} */ (null),
                wakes: wakes.list() };
            const idle = { ...pending, others: false, ready: false, runnable: false };
            const guest = { instructions: 0 };
            /** What the wait under way was handed to end it, by its reason (`idle-rounds.js`).
             * @type {number} */
            let wake;
            const answered = answerSoon(bridge, wasDisposed);
            const answerExecutors = ()=>kernel.answerExecutors?.();
            /** The executors' bell the yields answer on, and how (`answeringWhile`). */
            let answeringBell = null;
            /** @type {ReturnType<typeof answeringWhile> | null} */
            let answering = null;
            /**
             * The name a wait's time is noted under, by its phase, the call on
             * the host it waited for and whether the others ran: made once each.
             * @type {Map<string, Map<string, string[]>>}
             */
            const noteNames = new Map();
            /** @param {string} phase @param {string} call @param {boolean} others */
            const noteName = (phase, call, others)=>{
                let byCall = noteNames.get(phase);
                if (byCall === undefined)
                {
                    byCall = new Map();
                    noteNames.set(phase, byCall);
                }
                let names = byCall.get(call);
                if (names === undefined)
                {
                    const named = call === '' ? phase : `${phase} ${call}`;
                    names = [named, `${named} others`];
                    byCall.set(call, names);
                }
                return names[others ? 1 : 0];
            };
            while (worked < maxTurns && !expired() && !wasDisposed() && !stopAsked.value)
            {
                if (paused())
                {
                    await paused().gate;
                }

                // A turn is a phase, and everything inside it is a phase of its
                // own. Not decoration: a region nobody opened a phase around
                // measures nothing, so unaccounted time reads as no cost at all
                // and the largest item in a run can be the one item nobody
                // bracketed. `turn` is what the rest is checked against -- the
                // sum of its occurrences is the run -- and its own self time is
                // the loop's overhead and nothing else.
                journal.begin('turn', journal.PhaseKind.HOST);
                // The views this process shares with another are brought up
                // to what the other wrote in its turns.
                sharedViews?.enter(turnProcess);
                try
                {
                    // What passed since the last slice ended -- the yield, the
                    // pump, the cursors, the polls -- is the program's time as
                    // much as the slice was, and it is credited before the
                    // sound is pumped so that a cursor read there is current.
                    // The machine's clock is read by this, as a slice begins and as it ends,
                    // and no more (`HOST_MS`): each read is an object, and a turn asked nine
                    // times. Not here: an async function makes one of what it holds.
                    creditClock();
                    win32.turns?.();

                    // So that a host function suspended on a guest callback goes on
                    // between turns. Only while a call is suspended: an await is some
                    // 270 bytes a turn, and what else waits on a promise has the next
                    // yield, a few milliseconds off; those parked on an empty queue are
                    // let look below. A phase of its own, as what the resumed call does
                    // is this turn's cost.
                    journal.begin('microtasks', journal.PhaseKind.HOST);
                    if (bridge.suspended() > idlers.parked)
                    {
                        await SETTLED;
                    }
                    journal.end('microtasks');

                    // A suspended call waiting on the guest can resume below. Only
                    // one waiting on the host needs a trip to the event loop.
                    const queued = idlers.parked;
                    idlers.asking = queued;
                    // A call running guest code it called back -- a window procedure,
                    // a COM method a server's message window dispatches -- is not
                    // one: counted, a server compiling under such a call went to
                    // the event loop every turn and waited there longer than it ran.
                    const onHost = Math.max(0, bridge.waitingOnHost() - queued);
                    pending.suspended = onHost;
                    pending.fetching = fetching();
                    pending.idlers = queued;
                    pending.spun = spun;
                    const turnYield = pacing.yield(pending);
                    // Top up before a yield can drain the ring. A machine waiting
                    // for a deadline can turn tens of thousands of times a second.
                    // Pumping a full ring each turn took 8 % of a game's thread.
                    const sound = soundOutput();
                    if (sound)
                    {
                        readClock();
                        if (times[AT] - times[PUMPED] >= SOUND_PUMP_MS)
                        {
                            times[PUMPED] = times[AT];
                            journal.begin('pump', journal.PhaseKind.HOST);
                            sound.pump();
                            journal.end('pump');
                        }
                    }
                    if (turnYield)
                    {
                        win32.rests?.();
                        journal.begin('yield', journal.PhaseKind.HOST);
                        const bell = cpu.executorBell?.() ?? null;
                        if (bell !== answeringBell)
                        {
                            answeringBell = bell;
                            answering = bell?.waitAsync
                                ? answeringWhile(bell, answerExecutors) : null;
                        }
                        answering?.begin();
                        try
                        {
                            await turnYield;
                            clock.hostAnswered();
                            pacing.resumed?.();
                        }
                        finally
                        {
                            answering?.end();
                        }
                        journal.end('yield');
                    }

                    // And devices that keep a cursor are moved on, whether or not
                    // the guest asked anything. A program is entitled to hand a
                    // buffer to a device and then spin on the flag the device sets
                    // in it -- the flag is the contract, and a real device honours
                    // it from its own clock. A cursor advanced only when the guest
                    // calls in is a cursor that never advances for such a program,
                    // and the spin is then forever: the machine is running, the
                    // clock is running, and the one thing that would end it is
                    // waiting for a call that will not come.
                    journal.begin('waveTick', journal.PhaseKind.HOST);
                    win32.waveTick?.();
                    journal.end('waveTick');

                    // And a film, for the same reason: nothing inside the guest
                    // advances one. A program that plays a cinematic hands the
                    // graph a file and then sits in its message loop until it is
                    // told the film ended.
                    journal.begin('videoTick', journal.PhaseKind.HOST);
                    showVideoFrame(win32.videoTick?.(clockSource(), filmSoundOwedMs(),
                        filmAudio?.play));
                    journal.end('videoTick');

                    // And what the run's cache was asked from another thread is answered:
                    // a graphics worker's hold waits for it, and this thread reaches its
                    // event loop only between turns that yield.
                    cacheAsked?.();

                    // And a device's command ring holding much is played now, as
                    // a host call would play it, so a frame reaches the graphics
                    // worker in parts as the program draws it.
                    if (drainRings)
                    {
                        journal.begin('ring-drain', journal.PhaseKind.HOST);
                        drainRings();
                        journal.end('ring-drain');
                    }

                    // And a turn is also when anything waiting for something to
                    // arrive -- a message loop with an empty queue -- gets to look
                    // again. Taken as a batch: a waiter that goes back to waiting
                    // must not be released twice by its own turn.
                    if (idlers.parked > 0)
                    {
                        journal.begin('idlers', journal.PhaseKind.HOST);
                        noteLook();
                        idlers.look();
                        await SETTLED;
                        // One that did not park again has its answer, a few promises from its
                        // thread: slept on, each MsgWaitForMultipleObjects cost a second sleep.
                        for (let tick = 0; tick < ANSWER_TICKS && idlers.parked < queued
                            && !kernel.threadReady(); tick++)
                        {
                            await SETTLED;
                        }
                        journal.end('idlers');
                    }

                    // Still waiting after being let look, or a host call
                    // suspended on something outside the microtask queue -- a
                    // fetch, a file read -- means the machine has nothing to do
                    // until the host gets a turn. A microtask does not give it
                    // one, so this is the one place the loop hands it back.
                    //
                    // Through the unclamped yield while the guest is still
                    // getting work done, and on a timer once it has stopped.
                    // A program sitting in its own message loop takes this
                    // branch on most turns while running perfectly well, and a
                    // zero timeout is clamped to four milliseconds and more once
                    // they nest -- so this branch, the one for a machine with
                    // nothing to do, was the largest cost in a run by far,
                    // bigger than every host call and all the emulation
                    // together. The timer is kept for the case it is right for,
                    // which is a machine that really can do nothing until the
                    // host answers.
                    // A host answer can land during the yield. Only the fetch count is
                    // sampled again here, after the queued callers have had their look.
                    idle.fetching = fetching();
                    idle.idlers = queued;
                    idle.suspended = onHost;
                    idle.spun = spun;
                    idle.others = othersRung !== null;
                    // What came by now - an answer in the yield, a message a caller found -
                    // rang before the wait: its thread is ready, and nothing would end the
                    // wait but the look. Not twice running for one that then ran nothing.
                    idle.runnable = kernel.threadReady();
                    idle.ready = spun > 0 && !idle.ready && idle.runnable;
                    const wait = idleWait(idle);
                    if (wait)
                    {
                        journal.begin(wait.phase, journal.PhaseKind.HOST);
                        creditClock();
                        // A caller sitting on an empty message queue is waiting
                        // for two things: something posted from outside, which
                        // nobody can predict, and a timer of its own, whose due
                        // time is written down in the queue. Moving the clock to
                        // it -- never past the host's, as everywhere else -- is
                        // the difference between finding out and looking to see.
                        // Looking cost several thousand clamped timeouts a run.
                        const due = wait.timer && fetching() === 0
                            ? nextTimerDue() : null;
                        if (due !== null && clock.skipTo(due))
                        {
                            journal.end(wait.phase);
                            continue;
                        }
                        // Whichever comes first: the range request answering,
                        // or the timer coming round again.
                        //
                        // Not the request alone, however much cheaper that
                        // reads. A thread waiting on the network is not the
                        // only thread there is, and waiting for the answer
                        // stops the machine for the whole of a request that can
                        // take four seconds -- measured at two and a half times
                        // the wall clock of looking again and finding work.
                        //
                        // And a host call answering ends the wait at once:
                        // when every thread is parked on the host, that is
                        // the only event that can put one back on the
                        // processor, and sleeping through it costs the whole
                        // of the look interval for every call the guest makes.
                        wakes.none();
                        wake = ROUND.WOKEN;
                        if (fetched() && wait.timer)
                        {
                            wake = ROUND.FETCH;
                            wakes.add(fetched());
                        }
                        if (wait.timer && bridge.suspended() > 0)
                        {
                            wake = ROUND.CALL;
                            wakes.add(bridge.answered());
                        }
                        if (wait.timer && othersRung !== null)
                        {
                            wake = ROUND.OTHERS;
                            wakes.add(cpu.executorBell().waitAsync(othersRung, IDLE_LOOK_MS));
                        }
                        until.timer = wait.timer;
                        until.sleep = wait.timer;
                        until.deadlineMs = nextDeadlineMs();
                        until.wakes = wakes.list();
                        win32.rests?.();
                        rounds.waited(reasonOf(await pacing.wait(until), until.deadlineMs, wake,
                            wait.timer));
                        clock.hostAnswered();
                        // This time passed for the guest too, and it is the only
                        // time nothing credits. A thread suspended on a host call
                        // is parked on `hlt` and still counts as runnable, so the
                        // scheduler never reaches the branch that moves the clock
                        // to the next deadline -- and the clock is otherwise
                        // credited only for turns the guest actually ran. A
                        // machine that idles for most of its wall time then holds
                        // its own clock nearly still, and every timed wait in the
                        // guest waits far longer than it asked for: a sleep, a
                        // timeout, a WM_TIMER, a wave cursor. The wait that would
                        // end the idling is itself the thing the idling stops
                        // from expiring. In full: a wait this long was asked
                        // for, and a cap here would make it end early.
                        creditClock(Infinity);
                        journal.end(wait.phase);
                        // The frame's idle time by what it waited on: a call on
                        // the host by name, the process's other executors.
                        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
                        {
                            journal.note(noteName(wait.phase,
                                onHost > 0 ? bridge.lastSuspended() : '',
                                othersRung !== null), journal.measured());
                        }
                    }

                    // Disposed while the turn waited above: there is no machine to run, and
                    // what is left of one would be read as a program all of whose threads ended.
                    if (wasDisposed())
                    {
                        continue;
                    }

                    // What the machine's state says before it is given another
                    // slice: a failed host call, a pending replacement, an exit,
                    // a fault. Each is a call across a layer boundary and there
                    // are four of them per turn, so they are worth a phase of
                    // their own rather than an unmeasured constant.
                    journal.begin('poll', journal.PhaseKind.HOST);
                    const failure = bridge.failure();
                    const code = win32.exitCode();
                    const fault = cpu.fault();
                    journal.end('poll');

                    if (failure)
                    {
                        throw fail('host-call', failure);
                    }

                    if (code !== null)
                    {
                        events.emit('exit', { code });
                        return code;
                    }

                    // A processor exception stops the machine rather than raising
                    // anything: the report cannot be thrown from where it is
                    // noticed, so it is left here to be found. Checked before the
                    // next turn, because from outside a halted processor and a
                    // program that finished look exactly alike.
                    if (fault)
                    {
                        const error = new Error(fault.text);
                        Object.assign(error, { code: 'GUEST_FAULT', fault });
                        throw fail('guest-fault', error);
                    }

                    let step;
                    try
                    {
                        // The one measurement that separates emulation from our
                        // own code. Host calls trap out from inside this and open
                        // their own phase, so what is left as this phase's self
                        // time is the guest actually executing -- which is the
                        // number every question about speed starts from.
                        journal.begin('guest', journal.PhaseKind.GUEST);
                        step = kernel.runOnce();
                        // Where the guest stood when its slice ran out. Sampled
                        // here because this is the only boundary the host owns: a
                        // program that decides something inside its own code makes
                        // no call to record, and the instruction pointer is the
                        // only thing that says which code that was.
                        if (options.sample && step.ran)
                        {
                            // With what the turn actually retired. A sample per
                            // turn weights every thread the same, and a parked
                            // one retires two instructions and a busy one a
                            // hundred thousand -- so an unweighted profile
                            // reads as though the machine spends its life in
                            // the park loop.
                            options.sample(cpu.eip(), step.instructions ?? 1);
                        }
                    }
                    catch (e){
                        // A fault inside the guest, or inside a host function
                        // answering it. Either way the program cannot be told, and
                        // the state that explains it is about to be lost.
                        journal.end('guest');
                        throw fail('guest', e);
                    }
                    guest.instructions = step.instructions ?? 0;
                    journal.end('guest', guest);

                    // A slice that ended on a host call: an answer due in a few
                    // microtasks -- a host call running guest code builds its
                    // frame a promise or two later -- is let arrive now. The loop
                    // otherwise awaits only when nothing is ready, and a thread
                    // parked on an answer already made waited until every other
                    // thread had nothing to do.
                    if (step.ran?.awaitingHost && bridge.answeredSoon(step.ran))
                    {
                        const { ran } = step;
                        const ticks = await answered(ran);
                        if (wasDisposed())
                        {
                            continue;
                        }
                        kernel.noteHostAnswer?.(ticks, !ran.awaitingHost);
                    }

                    // A turn spent waiting on the process's other executors is
                    // the guest at work there, not a machine with nothing to do:
                    // counted as a spin, every one went round the event loop and,
                    // with a thread in GetMessage, slept on a timer while the
                    // others waited for their traps to be answered.
                    const empty = step.instructions === 0 && step.worked === 0 && !step.elsewhere;
                    spun = empty ? spun + 1 : 0;
                    rounds.turned(empty, step.ran !== null);
                    othersRung = step.elsewhere && step.rung !== undefined ? step.rung : null;

                    // The guest ran for real, so its clock moves. Nothing else in
                    // the engine does this, and without it the clock only ever
                    // advanced when a program waited -- so a program that does not
                    // wait sees no time pass at all. That is not a small error: a
                    // frame loop concludes its frame took no time, a timed wait
                    // never expires, and a device whose cursor runs on the clock
                    // never finishes a buffer, which strands a program spinning on
                    // the flag that buffer would have set.
                    //
                    // Credited from the host's wall clock rather than from retired
                    // instructions, because what a program is measuring is how long
                    // its own work took, and on a machine this slow that really is
                    // the wall time. A slow machine is a slow machine; a machine
                    // where no time passes is a broken one.
                    // Its mirrors in the guest's memory hear of it as the next turn begins.
                    creditClock(undefined, !step.ran, false);

                    if (step.ran || step.elsewhere)
                    {
                        clock.guestRan();
                    }
                    if (step.ran)
                    {
                        worked++;
                    }
                    // A turn whose threads all ran on the process's other
                    // executors is no idle machine: it came back for the clock
                    // and the event loop, theirs still running.
                    if (!step.ran && !step.elsewhere)
                    {
                        // Nothing ready is not the same as nothing to wait
                        // for. A thread parked on a host call that has not
                        // answered is deliberately not a candidate -- that is
                        // what lets the scheduler move the clock -- so a turn
                        // where only such threads exist means the machine is
                        // waiting on us, and the wait above is where that is
                        // paid for.
                        if (bridge.waitingOnHost() > 0 || fetching() > 0 || idlers.parked > 0)
                        {
                            continue;
                        }
                        // A call whose guest code runs and waits in the kernel
                        // -- a ServiceMain under StartServiceCtrlDispatcher, a
                        // callback that waits on an event -- waits as its
                        // thread does, and the wait above does not count it:
                        // passed over here too, the loop turned round the
                        // event loop without sleeping for as long as it waited.
                        const nested = bridge.suspended() > 0;
                        // Or every thread is in a timed wait and the clock has
                        // caught up with the host's, so the only thing left to
                        // do is let real time reach the deadline. That is a
                        // machine waiting, not a machine stuck, and the two look
                        // identical from here without asking.
                        const waitingOnTime = kernel.nextDeadline() !== null
                            || (win32.queue?.()?.nextTimerDue?.() ?? null) !== null;
                        if (waitingOnTime)
                        {
                            journal.begin('idle-deadline', journal.PhaseKind.HOST);
                            wakes.none();
                            until.sleep = true;
                            // A jump of the clock's that waits for the host's answers waits for
                            // one turn of the event loop, no longer.
                            until.deadlineMs = clock.heldBack() ? 0 : nextDeadlineMs();
                            // A window timer nobody reads the messages for is no deadline:
                            // only a look, later, sees that somebody does.
                            until.timer = until.deadlineMs === null;
                            until.wakes = wakes.list();
                            win32.rests?.();
                            rounds.waited(reasonOf(await pacing.wait(until), until.deadlineMs,
                                ROUND.WOKEN));
                            clock.hostAnswered();
                            journal.end('idle-deadline');
                            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
                            {
                                journal.note(noteName('idle-deadline',
                                    kernel.nextDeadlineOn?.() ?? 'timer', false),
                                journal.measured());
                            }
                            continue;
                        }
                        // Or another process of the run is running beside this
                        // one, and what every thread here waits on -- a child's
                        // exit, an object it sets -- is its to answer; or a
                        // thread waits inside a call, on what whoever sets
                        // its object answers.
                        // A thread may wait too for a frame of its memory that this
                        // thread's event loop brings back (`framesComing`).
                        const coming = kernel.framesComing?.() ?? null;
                        if (options.othersRunning?.() || nested)
                        {
                            journal.begin('idle-host-wait', journal.PhaseKind.HOST);
                            wakes.none();
                            if (coming !== null)
                            {
                                wakes.add(coming);
                            }
                            until.timer = true;
                            until.sleep = true;
                            until.deadlineMs = null;
                            until.wakes = wakes.list();
                            rounds.waited(reasonOf(await pacing.wait(until), null, ROUND.WOKEN));
                            journal.end('idle-host-wait');
                            journal.note(nested ? 'idle-host-wait inside a call'
                                : 'idle-host-wait other process', journal.measured());
                            continue;
                        }
                        if (coming !== null)
                        {
                            journal.begin('idle-frame', journal.PhaseKind.HOST);
                            await coming;
                            journal.end('idle-frame');
                            continue;
                        }
                        // Either everything finished without the program exiting,
                        // or every thread is waiting on something no one will
                        // signal -- and the diagnostics name what.
                        const waiting = kernel.diagnosticsSnapshot().waiting;
                        if (waiting.length > 0)
                        {
                            throw fail('deadlock',
                                new Error(`deadlock: ${waiting.join('; ')}`));
                        }
                        throw fail('no-threads',
                            new Error('every thread ended without the process exiting'));
                    }
                }
                finally
                {
                    sharedViews?.leave(turnProcess);
                    // A process that ended shares nothing from here on.
                    if (sharedViews && (win32.exitCode() !== null || cpu.fault()))
                    {
                        sharedViews.forget(turnProcess);
                    }
                    journal.end('turn');
                }
            }
            if (disposed.value)
            {
                throw gone();
            }
            if (stopAsked.value)
            {
                throw runStopped();
            }
            throw fail('runaway', worked < maxTurns ? runLate(timeoutMs)
                : new Error(`program did not finish within ${maxTurns} turns`));
        },

        /** The program's first thread. */
        mainThread,

        /**
         * The run as a session that can be replayed, when one was recorded.
         *
         * Everything `replaySession` needs and nothing else: the order of
         * events at the bridge, and the threads with the stacks they were
         * given. Written to a file, this is a failure that took a person a
         * minute of clicking turned into a test that runs in a second.
         */
        /** @returns {{ threads: any[], events: any[] }} */
        recordedSession(){
            const recorded = bridge.recorded();
            const named = new Set(recorded.map((/** @type {any} */ one)=>one.thread));
            return {
                threads: kernel.threads()
                    .filter((/** @type {any} */ one)=>named.has(one.name))
                    .map((/** @type {any} */ one)=>({
                        name: one.name, stackBase: one.stackBase, stackLimit: one.stackLimit,
                    })),
                events: recorded,
            };
        },

        /**
         * Stops handing out turns without ending anything; `resume` continues
         * from the same place, since no thread's state was touched.
         */
        pause: pauseRun,
        resume: resumeRun,
        /** Ends the run at its next turn, a paused one too: `run` rejects as `stopped`. */
        stop(){
            stopAsked.value = true;
            resumeRun();
            cpu.stop();
        },

        /**
         * Answers a message box the page was shown. A program's own boxes are
         * dialogs on its desktop, answered there as a person answers them, and
         * the engine's own notice waits on nothing -- so no box is ever
         * standing here to be answered.
         *
         * @param {number} id   The id the `message-box` event carried.
         * @param {number} button
         * @returns {boolean} Whether a box was standing under that id: never.
         */
        answerMessageBox(id, button){
            void id;
            void button;
            return false;
        },

        /**
         * Watches, answers, or swallows something the program did.
         *
         * Handlers run in registration order and the first to return anything
         * other than `undefined` decides and stops the rest -- so observing and
         * intercepting are the same mechanism, and a handler that returns
         * nothing has not intervened.
         *
         * What is emitted today: `output` ({ handle, text }) for a write to a
         * standard handle, `debug` ({ text }) for the program's own tracing,
         * `error` ({ reason, error }) for a failure the program cannot see,
         * and `exit` ({ code }) when it ends.
         *
         * @param {string} name
         * @param {(payload: any) => any} handler
         * @returns {() => void} stops this handler
         */
        on: (name, handler)=>events.on(name, handler),
        /** @param {string} name @param {(payload: any) => any} handler */
        off: (name, handler)=>events.off(name, handler),

        /**
         * An engine's own account of where the guest ran, by address, weighted
         * by the instructions retired there, for an engine that keeps one.
         * Cork keeps none here (`available` answers false): its block profile
         * (`cork.blockProfile`) is a diagnostic run's.
         */
        guestProfile: {
            /**
             * An engine's event counters by name and retired instructions by
             * opcode since it started; null where it keeps none.
             */
            instructionStats: ()=>core.api('cpu').profile?.instructionStats() ?? null,
            available: ()=>Boolean(core.api('cpu').profile?.available()),
            /** @param {{ keepCode?: boolean }} [how] Kept code makes
             * the account the interpreter's own instructions. */
            start: how=>Boolean(core.api('cpu').profile?.start(how)),
            stop: ()=>core.api('cpu').profile?.stop(),
            /**
             * @returns {{ entries: { address: number, instructions: number, hits: number }[],
             *     dropped: number } | null}
             */
            read: ()=>core.api('cpu').profile?.read() ?? null,
        },

        /**
         * The journal: everything the engine reported, in one ordered stream.
         *
         * Every event the engine emits is written here as it happens, under its
         * own name as the category, so a reader that wants the whole story does
         * not have to know the names in advance and subscribe to each. That is
         * the point of it: a program's behaviour is the interleaving, and three
         * separate views of three kinds of event cannot be interleaved after
         * the fact.
         *
         * `drain(since, limit)` reads forward and says where to resume, which
         * is what a live view polls with; `recent(count)` reads the tail
         * without moving anything, which is what a snapshot of a failure wants.
         * `setLevel` decides how much is kept, per category.
         */
        log: {
            /**
             * A record from outside the engine, into the same journal: what
             * the host's own GPU device reported about a frame, which a reader
             * of the run's log must see beside the frame it dropped.
             *
             * @param {'error' | 'warn' | 'info'} level
             * @param {string} category @param {string} text
             */
            write: (level, category, text)=>core.api('log')[level](category, '{0}', text),
            /** @param {number} [since] @param {number} [limit] */
            drain: (since, limit)=>core.api('log').drain(since, limit),
            /** @param {number} [count] */
            recent: count=>core.api('log').recent(count),
            /** The journal this machine writes into, for the next process of the run to share. */
            journal: ()=>core.api('log').journal?.() ?? null,
            profiler: ()=>core.api('log').profiler?.() ?? null,
            /** @param {string} category @param {string | number} level */
            setLevel: (category, level)=>core.api('log').setLevel(category, level),
            /** @param {string | number} level */
            setDefaultLevel: level=>core.api('log').setDefaultLevel(level),
            /**
             * The topics a reader can switch on, for one offering a filter.
             * Named here rather than discovered from what has been logged, so a
             * filter can offer a topic before anything in it has happened.
             *
             * Most are the areas a host call is filed under; `input.press` is
             * not a call at all but the other end of the same question -- what
             * arrived from outside, as against what the program asked.
             */
            areas: ()=>[
                ...['cpu', 'gpu', 'audio', 'video', 'input', 'net', 'com', 'hook']
                    .map(area=>`call.${area}`),
                'input.press',
                'input.message',
            ],

            /**
             * Where a frame's time went: every phase by self time, the slowest
             * frames, and the share of each that was ours rather than the
             * guest's.
             *
             * @param {number} [worst] How many of the slowest frames to name.
             */
            profile: worst=>core.api('log').profile(worst),

            /** @param {number} [count] The most recent frames, one row each. */
            frames: count=>core.api('log').frames(count),

            /**
             * The last `count` frames' drops, each told why, and the rates of
             * the slowest frames (`frame-drops.js`).
             *
             * @param {number} [count]
             */
            drops: count=>frameDrops(core.api('log').frames(count ?? 1000)),

            /**
             * The journal's block and every layer's tables, for a reader on
             * another thread. Handed over once: everything above is then read
             * there, out of this memory, and this thread is never asked for a
             * record, a frame or a counter again.
             *
             * @returns {import('../layers/log/internal/reader.js').LogMemory}
             */
            memory: ()=>core.api('log').memory(),
        },

        /** @param {(handle: number, text: string) => void} sink */
        attachLog(sink){
            /** @param {any} payload */
            const handler = payload=>{
                sink(payload.handle, payload.text);
            };
            logSinks.set(sink, handler);
            events.on('output', handler);
        },
        /** @param {(handle: number, text: string) => void} sink */
        detachLog(sink){
            const handler = logSinks.get(sink);
            if (handler)
            {
                events.off('output', handler);
                logSinks.delete(sink);
            }
        },

        /**
         * Puts a message in the guest's queue: a keystroke, a mouse move, a
         * request to close. This is the seam the input layer will post through,
         * and the way a test drives a program that is waiting for a user.
         *
         * @param {{ hwnd?: number, message: number, wParam?: number, lParam?: number }} message
         */
        post(message){
            win32.queue().post({
                hwnd: message.hwnd ?? foreground(),
                message: message.message,
                wParam: message.wParam ?? 0,
                lParam: message.lParam ?? 0,
            });
        },

        /**
         * Input, which a program reads two ways at once: `attach` listens to
         * the viewport the game draws into and turns what happens there into
         * both a window message and a change of DirectInput state.
         *
         * `send` is the same road without a browser on it, for a test or a
         * recorded session; `poll` reads what has no events of its own -- a
         * gamepad -- and belongs on whatever already runs once a frame, since
         * a scheduler turn is far too often to ask.
         */
        input: {
            /** @param {any} canvas @param {{ pointerLock?: boolean }} [inputOptions] */
            attach: (canvas, inputOptions)=>input.attach(canvas, inputOptions),
            detach: ()=>input.detach(),
            /** @param {any} event */
            send: event=>input.send(event),
            poll: ()=>input.poll(),
            showKeyboard: ()=>input.showKeyboard?.() ?? false,
            hideKeyboard: ()=>input.hideKeyboard?.(),
            keyboardShown: ()=>input.keyboardShown?.() ?? false,
            route: ()=>createInputRoute(event=>input.send(event)),
            // Where the cursor is: where a locked pointer points
            // (`inputRecipient`), which no event of the page says.
            cursor: ()=>input.cursor?.() ?? null,
        },

        /**
         * A window on the running machine, for a tool that has to look at it.
         *
         * Deliberately narrow and read-only: what a diagnostic needs is to see
         * what a program was given, and everything else it might ask for is
         * already an event or a diagnostics counter.
         */
        debug: {
            /**
             * Every layer's table, or one layer's, with all of it (`diagnostics` has the counts
             * alone): for a tool that takes what it costs, tens of milliseconds of the
             * program's thread in a game.
             *
             * @param {string} [layer]
             */
            tables: layer=>tablesOf(layer, true),
            /**
             * A copy: the tool keeps what it read after the program runs on.
             *
             * @param {number} address @param {number} length
             */
            read: (address, length)=>memory.readBytes(address >>> 0, length),
            /**
             * Lets go every translated module of a paused program, which comes back from the
             * store as it runs on: what they cost is what a collection then gives back.
             * Answers how many went.
             */
            letGoModules: ()=>core.api('cpu').letGoModules(),
            /**
             * What the program did till now, to be held against a later answer: instructions by
             * thread, those interpreted, how often it called each function of the host, and what
             * each executor ran since the last such answer (`paces`, a promise: they answer
             * between slices). A fraction of a millisecond. This process alone: `app.debug.work`
             * asks each of the run's (`work-now.js`), as a page's watch does when frames stop
             * (`sleeps`).
             */
            // cold: as frames stop.
            work: ()=>({ at: performance.now(), ...core.api('cpu').worked(),
                threads: core.api('kernel').worked(), calls: bridge.called(),
                paces: core.api('cpu').paceOver() }),
            /**
             * A program of the volume started beside this one, as its
             * CreateProcess would start it: the child's process id, or null.
             *
             * @param {string} commandLine
             */
            start: commandLine=>core.api('win32').launch(String(commandLine)),
            /**
             * The calls the guest made through Direct3D's command rings, which
             * no call log shows: kept from now on for the last `count` of them,
             * 0 to stop; answers what was kept.
             *
             * @param {number} [count]
             */
            ringTrace: count=>core.api('graphics').ringTrace?.(count) ?? [],
            /**
             * What plays the Direct3D 8 and 9 command rings and where the time goes:
             * `true` counts from now on, `false` stops; answers the lines so far.
             *
             * @param {boolean} [on]
             */
            ringPlay: on=>core.api('graphics').ringPlay?.(on) ?? [],
            /**
             * Which pieces of the program's memory lent to the graphics worker need not have been:
             * as `ringPlay`, and never beside it, as it costs time of its own.
             *
             * @param {boolean} [on]
             */
            lendPlay: on=>core.api('graphics').lendPlay?.(on) ?? [],
            /**
             * Which of Direct3D 8's and 9's buffers the program writes after its draws read them,
             * and under what lock: as `ringPlay`, and the frames are slower while it counts.
             *
             * @param {boolean} [on]
             */
            bufferRules: on=>core.api('graphics').bufferRules?.(on) ?? [],
            /**
             * A stretch of the run recorded, to be run again with nothing of the engine
             * around it (the cpu layer's `stretch`; a run begun with `cpu.stretch`).
             *
             * @param {{ instructions: number, from?: number, proof?: number, post?: string }} asked
             */
            stretch: asked=>core.api('cpu').stretch(asked),
            /**
             * The draw check (`graphics.checkDraws`) switched on or off as the
             * program runs: from the moment it is on, each draw recorded for
             * the graphics worker from a buffer compares the bytes it reads
             * with what the worker was sent of them; the report's
             * `drawChecks` has an entry for each time it was turned on.
             * Answers whether it is on.
             *
             * @param {boolean} on
             */
            checkDraws: on=>core.api('graphics').checkDraws?.(on === true) ?? false,
            /**
             * Whether the guest answers waits on events, mutexes and semaphores,
             * SetEvent, ResetEvent, ReleaseMutex and ReleaseSemaphore by itself
             * (`win32.handleWords`),
             * switched as the program runs: off, every one crosses into the
             * host. Answers whether the guest answers them.
             *
             * @param {boolean} on
             */
            handleWords: on=>core.api('kernel').handleWords?.(on !== false) ?? false,
            /**
             * Keeps the functions named -- `'ShowWindow,PeekMessage'`, '' none --
             * out of the bridge's ring of recent calls from now on, so that what
             * a program did around one moment is still there to read when an
             * idle loop of a few calls would have pushed it out. Answers the
             * functions it matched.
             *
             * @param {string} [names]
             */
            callRingSkip: (names = '')=>bridge.skipInRing?.(String(names).split(',')) ?? [],
            /**
             * Whether a system library this build makes exports a name, or a
             * number when there is no name: what an import table is checked
             * against without running the program (tools/bundles/import-audit.mjs).
             * Null for a library this build does not make.
             *
             * @param {string} dll @param {string | null} name @param {number | null} [ordinal]
             */
            exported: async(dll, name, ordinal = null)=>{
                const module = systemLibraries.has(moduleKeyOf(dll)) ? findModule(dll) : null;
                if (!module)
                {
                    return null;
                }
                await modules.bring(module);
                return (name !== null ? module.addressOf(name)
                    : module.addressOfOrdinal(ordinal ?? -1)) !== null;
            },
            /**
             * The desktop the window manager paints into, or null before any
             * window has drawn: for a tool that writes the screen to a file.
             *
             * @returns {{ width: number, height: number, pitch: number,
             *     bytes: Uint8Array } | null}
             */
            desktop: ()=>{
                const surface = core.api('graphics').gdiDrawing().desktop();
                return surface
                    ? { width: surface.width, height: surface.height, pitch: surface.pitch,
                        bytes: surface.bytes.subarray(surface.offset,
                            surface.offset + surface.pitch * surface.height) }
                    : null;
            },
            /** Every live window, children included, as the window manager lists them. */
            windows: ()=>win32.windows(),
            ...liveDumpOf(options.device?.link, {
                pause: pauseRun,
                resume: resumeRun,
                paused: ()=>paused() !== null,
            }),
            /** @param {string} name */
            register: name=>cpu.readReg32(name),
            eip: ()=>cpu.eip(),
            /**
             * Every image mapped so far and where: for a tool that watches a
             * routine in a library the program imported, which was mapped
             * before the run and so never announced itself as loaded.
             *
             * @returns {{ name: string, base: number, size: number }[]}
             */
            modules: ()=>[...modules.nameHolders()].map(module=>({
                // The program's own image by its file, which is the name a
                // tool asks for it by; its record's own name is a stand-in.
                name: module === mainModule()
                    ? String(mainModule().path).split(/[\\/]/).pop() ?? module.name
                    : module.name,
                base: module.base,
                size: module.size ?? 0,
                // A system module laid out whose bytes nothing asked for yet.
                placed: module.placed !== false,
            })),
            /**
             * Which image an address belongs to, or null: a stack of return
             * addresses is a list of numbers until each is given its module.
             *
             * @param {number} address
             */
            moduleAt: address=>{
                const at = address >>> 0;
                for (const module of modules.nameHolders())
                {
                    if (at >= module.base && at < module.base + (module.size ?? 0))
                    {
                        return { name: module.name, base: module.base, offset: at - module.base };
                    }
                }
                return null;
            },
            /**
             * A watch in front of a routine nothing imports, so a call the
             * program makes into its own code appears in the trace with its
             * arguments and its answer.
             *
             * The routine's opening instructions, whose lengths the caller
             * read off a disassembly, move to a trampoline that ends in a
             * jump back, and the entry becomes a jump into a watch stub whose
             * target is the trampoline. They must hold no relative branch. A
             * diagnostic, and a rewrite of the program's code: for a run
             * under observation, never for one that is meant to be faithful.
             *
             * @param {number} address
             * @param {{ label: string, argBytes?: number, sig?: string, lengths: number[],
             *     strings?: (number | string)[] }} how
             */
            hook: (address, { label, argBytes, lengths, strings = [] })=>{
                const displaced = lengths.reduce((sum, n)=>sum + n, 0);
                const at = address >>> 0;
                const region = memory.find(at);
                if (!region)
                {
                    throw new Error(`hook: nothing is mapped at 0x${at.toString(16)}`);
                }
                if (!relocatablePrefix(memory.window(at, displaced), lengths))
                {
                    throw new Error(`hook: the first ${displaced} bytes at 0x${at.toString(16)}`
                        + ' cannot be moved (too few, or a relative branch among them)');
                }
                const trampoline = allocateFromHeap(displaced + 5);
                memory.copyBytes(trampoline, at, displaced);
                memory.writeBytes(trampoline + displaced,
                    jumpBytes(trampoline + displaced, at + displaced));
                const stub = installWatch(label, argBytes, trampoline, strings);
                const patch = new Uint8Array(displaced).fill(0x90);
                patch.set(jumpBytes(at, stub));
                // Opened for the write and put back exactly as it was: an image
                // whose data the program writes is mapped writable, and leaving
                // it read-only would fault the program's next store.
                const before = region.access;
                memory.protect(region.name, memory.Access.READ_WRITE_EXECUTE);
                memory.writeBytes(at, patch);
                memory.protect(region.name, before);
                return { stub, trampoline };
            },
        },

        /**
         * The sound this process is making, for whoever is playing it.
         *
         * `memory()` is what goes to an audio worklet: shared memory, so the
         * two sides never wait for each other -- `{ table }` when this
         * process has a shared table, `{ control, samples }` when it has the
         * engine backend's ring instead. `ring()`/`table()` are the live
         * object itself, for a caller on this same thread (this process's own
         * `run` below calls `pump` once a scheduler turn; a test harness
         * without shared memory reads `ring()` directly).
         */
        audio: {
            /** The output made where it does not stand yet: its memory, or null where no room. */
            open: ()=>core.api('audio').openOutput()?.memory ?? null,
            /** What the output's slots need of this thread now: a gone process's closed. */
            settle: ()=>core.api('audio').output()?.settle(),
            /** Null until the program opened a sound device. */
            table: ()=>core.api('audio').output()?.table ?? null,
            memory: ()=>core.api('audio').output()?.memory ?? null,
            /** Lets go of the output's memory, where this process made it: it goes. */
            release: ()=>core.api('audio').output()?.release?.(),
            format: ()=>core.api('audio').format(),
        },

        /**
         * The decoder this machine uses, for the process that takes its place.
         *
         * A machine is a process; the decoder is not. Handed on, the rebuilt
         * machine's first cinematic does not wait for a second instantiation
         * of the same binary, and nothing outside the machine that wants one
         * decoder for the run has to reach into a module to find it.
         */
        media: {
            instance: ()=>core.api('media').instance?.() ?? null,
        },

        /** The registry the program reads and writes; it outlives the process. */
        registry: ()=>win32.registry(),

        /**
         * The libraries this build synthesises as Windows' own, by file name
         * (`windowsLibraries`): what a bottle does not carry out of system32.
         *
         * @returns {string[]}
         */
        systemLibraries: ()=>[...windowsLibraries],

        /**
         * The session: everything the program has written, and the way to put
         * files in from outside.
         */
        session: {
            /**
             * Every file, a file with more than one name under each of them:
             * what a reader that keeps no links -- a bottle -- takes.
             *
             * @returns {{ path: string, bytes: Uint8Array }[]}
             */
            export: ()=>filesystem.export(undefined, { everyName: true }),
            /** @returns {string[]} The empty directories it made, which `export` cannot carry. */
            directories: ()=>filesystem.exportDirectories(),
            /**
             * @param {{ path: string, bytes?: Uint8Array, delete?: boolean }[]} changes
             * @param {{ quiet?: boolean }} [how]
             */
            apply: (changes, how)=>filesystem.apply(changes, how),
            /** @returns {number} */
            generation: ()=>filesystem.generation(),
            /** @param {number} mark */
            changesSince: mark=>filesystem.changesSince(mark),
            /**
             * Whether another process's session is on the same drives as this
             * one's: the run's, where what one writes the other reads.
             *
             * @param {any} other
             */
            shares: other=>filesystem.runVolume() !== null
                && other?.runVolume?.() === filesystem.runVolume(),
            /** The run's drives this session is on, or null for this process's own. */
            runVolume: ()=>filesystem.runVolume(),
        },

        /**
         * The volume as the program sees it, read from outside while it runs:
         * a directory's entries and a file's bytes, the bundle, the system
         * volume and what the program wrote alike.
         */
        files: {
            /**
             * @param {string} path
             * @returns {{ name: string, path: string, directory: boolean, size: number,
             *     modified: number }[]}
             */
            list: path=>outside(()=>filesystem.list(path)).map((/** @type {any} */ entry)=>({
                name: entry.name, path: entry.path, directory: entry.directory === true,
                size: entry.size ?? 0, modified: entry.modified ?? 0 })),
            /**
             * The whole file, the bundle's blocks not fetched yet fetched first
             * (`readWholeFile`): read directly, a file of a lazily read bundle
             * threw on its first missing block. Null for no file.
             *
             * @param {string} path
             * @returns {Promise<Uint8Array | null>}
             */
            // Opened before its first wait, so through no view.
            read: path=>outside(()=>readWholeFile(filesystem, blocks(), path)),
            /**
             * A directory made from outside, as a person makes one in Explorer
             * beside the running program: what an installer expects to find
             * and a disc or an earlier step did not leave.
             *
             * @param {string} path
             * @returns {boolean} true when it was made, false when it was there.
             */
            createDirectory: path=>outside(()=>filesystem.createDirectory(path)),
            /**
             * A file or a directory with everything in it, removed from outside: a
             * setting the program saved and would read back, taken away so it asks
             * again.
             *
             * @param {string} path
             * @returns {boolean} true when there was something to remove.
             */
            remove: path=>outside(function remove(at = path){
                const entry = filesystem.stat(at);
                if (!entry)
                {
                    return false;
                }
                if (entry.directory)
                {
                    for (const child of filesystem.list(at))
                    {
                        remove(child.path);
                    }
                    filesystem.removeDirectory(at);
                }
                else
                {
                    filesystem.deleteFile(at);
                }
                return true;
            }),
            /**
             * A file written whole from outside, replacing one of that name.
             *
             * @param {string} path @param {Uint8Array} bytes
             */
            write: (path, bytes)=>{
                const handle = outside(()=>filesystem.open(path,
                    { read: false, write: true, disposition: 'create-always' }));
                if (!handle)
                {
                    throw new Error(`${path} could not be created`);
                }
                try
                {
                    // Between two turns of the program: none of its memory is lent.
                    filesystem.write(handle, bytes, true);
                }
                finally
                {
                    filesystem.close(handle);
                }
            },
        },

        /**
         * What the translator has made of this bundle's code, as the seed a
         * bundle carries (`attachTranslations`); null without a translating
         * engine or a store. Asked before `dispose`, which takes the
         * translator away.
         *
         * @returns {Promise<Uint8Array | null>}
         */
        exportTranslations: ()=>cpu.exportTranslations(),

        /**
         * A worker of the run's translation pool, lent to this process: the
         * port is the process's end of the worker's, and the token names it
         * when the pool asks for it back (`recallTranslator`). A machine whose
         * engine takes none tells the worker so at once.
         *
         * @param {MessagePort} port @param {number} token
         */
        lendTranslator(port, token){
            const adapter = portTranslator(port);
            if (cpu.attachTranslator(adapter))
            {
                lentTranslators.set(token, adapter);
            }
            else
            {
                adapter.terminate();
            }
        },

        /**
         * The milliseconds the translator emitted on this process's own
         * thread, ever: what it did with no worker to send a batch to.
         */
        translatedHere: ()=>cpu.translatedHere?.() ?? 0,

        /** @param {number} token */
        recallTranslator(token){
            const adapter = lentTranslators.get(token);
            if (adapter !== undefined)
            {
                lentTranslators.delete(token);
                cpu.detachTranslator(adapter);
            }
        },

        exitCode: ()=>win32.exitCode(),

        /**
         * A child that ran beside this process has exited with this code: the
         * threads waiting on it wake. The screen is the run's presenter's to
         * compose again, from the pictures of the processes left.
         *
         * @param {any} request @param {number} code
         */
        childExited(/** @type {any} */ request, /** @type {number} */ code){
            win32.childExited(request, code);
        },

        /**
         * An event a child this process debugs reported, answered once the
         * debugger continues it (`debug-events.js`).
         *
         * @param {any} request
         * @param {import('../layers/win32/kernel32/debug-events.js').DebugReport} report
         * @returns {Promise<number>}
         */
        debugEvent: (/** @type {any} */ request, /** @type {any} */ report)=>
            win32.debugEvent(request, report),

        /**
         * Ends this process from outside, as its parent's TerminateProcess
         * does: the run sees the code at the machine's next turn.
         *
         * @param {number} code
         */
        terminate: (/** @type {number} */ code)=>win32.terminate(code),

        /**
         * A call its parent makes in this process, between its turns.
         *
         * @param {import('../layers/win32/kernel32/cross-process.js').CrossCall} call
         */
        answerCall: (/** @type {any} */ call)=>win32.answerCall(call),

        /**
         * A file off this process's volume, waited for if it is not here yet.
         * How the caller reads a child's image before this process -- and the
         * volume with it -- is torn down.
         *
         * @param {string} path
         */
        readImage: (path, worker = false)=>outside(()=>readProgramImage(filesystem, blocks(),
            path, machine, worker, options.cache?.reader, options.run)),

        // What the layers count: asked while a program plays, so nothing that grows is walked
        // for it (`ModuleDiagnostics`); a report has the rest.
        diagnostics: (/** @type {string | undefined} */ layer)=>tablesOf(layer, false),
        executorsGone: ()=>cpu.executorsGone?.() ?? [],

        /**
         * Where the machine is standing, right now, asked from outside.
         *
         * The same report a failure carries, except that nothing has failed. A
         * run that stops without stopping -- a call that never answers, a
         * window procedure that never returns -- produces no error to attach a
         * trace to, and the call log is no help either: a call is written when
         * it returns, so the one holding everything is the one call absent from
         * it. This is the only way to see it.
         *
         * @returns {string}
         */
        trace: ()=>formatTrace(captureTrace({ cpu, memory, kernel, bridge,
            traced: ()=>layerTraces.slice() })),

        /**
         * Everything the engine can say about the run in one answer, for a
         * report a person saves with one click: every layer's diagnostics,
         * the phase profile and the last frames, where the machine stands, and
         * the guest's code around the addresses it spent itself at -- the bytes
         * a question about the translator's code for them is answered from.
         * A request, not for polling: it reads guest memory and describes
         * every layer. What it reads of the program is what is in memory (the cpu
         * layer's `look`): one that stands still may stand for want of a page.
         *
         * The devices drawing in the graphics worker answer what they are
         * asked a message later, so they are asked once and waited for --
         * no longer than `REPORT_WAIT_MS` -- before the tables are read: read
         * at once, the first report of a run would say nothing of them.
         */
        async report(){
            /** @template T @param {() => T} work @returns {T} */
            const look = work=>(cpu.look ? cpu.look(work) : work());
            // Whole, as the look asks the devices drawing in the worker.
            look(()=>tablesOf(undefined, true));
            // A sender owns its deadline so it can also retire the waiter on
            // timeout. Racing its promise here left that waiter on a silent ring.
            if (core.modules.some((/** @type {{ name: string }} */ module)=>
                module.name === 'graphics'))
            {
                await core.api('graphics').answered(deadlineOf(REPORT_WAIT_MS));
            }
            const diagnostics = look(()=>tablesOf(undefined, true));
            const cpuTable = diagnostics.find((/** @type {any} */ table)=>table.name === 'cpu');
            /** @type {{ address: number, instructions: number }[]} */
            const top = cpuTable?.metrics?.samples?.top ?? [];
            /** @type {Set<number>} */
            const pages = new Set();
            for (const sample of top.slice(0, HOT_CODE_SAMPLES))
            {
                // The page the address is on and the one after: a region the
                // translator formed there runs on past the page's end.
                pages.add((sample.address & ~0xfff) >>> 0);
                pages.add(((sample.address & ~0xfff) + 0x1000) >>> 0);
            }
            /** @type {{ address: number, base64: string }[]} */
            const hotCode = [];
            for (const page of [...pages].sort((left, right)=>left - right))
            {
                try
                {
                    hotCode.push({ address: page,
                        base64: look(()=>toBase64(memory.window(page, 0x1000))) });
                }
                catch {
                    // A page nothing is mapped at, the sample in code the program has
                    // since let go of, or one that is not in memory.
                }
            }
            const log = core.api('log');
            return {
                diagnostics,
                profile: log.profile(20),
                frames: log.frames(240),
                trace: this.trace(),
                hotCode,
            };
        },
        dispose(){
            disposed.value = true;
            // What the program wrote last is saved now rather than after it
            // settles: the machine it was written on is about to go.
            const saved = stopSaving();
            // Before the graph goes: the background filler would otherwise go
            // on asking for blocks nobody can put anywhere. A run's bundle is
            // the run's to stop, after its last process. After the last save, which
            // may read what a file of the bundle's still has there.
            if (!options.system)
            {
                saved.finally(()=>blocks()?.stop());
            }
            jsSampler?.stop();
            filmAudio?.close();
            return core.dispose().finally(async()=>{
                // The machine is gone once its store's last records are
                // written and the file let go of.
                if (ownsTranslationStore)
                {
                    await translationStore?.close?.();
                }
            });
        },
    };
}
