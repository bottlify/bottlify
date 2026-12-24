/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An executor of a process in a worker of its own: a cork host over the
 * process's shared memory, at the executor's own state page and tables
 * (`executorLayout`), running the slices the process's thread asks for.
 *
 * It has no handlers of its own. A trap or a fault is the process's to answer
 * -- Win32 and the kernel live there -- so it is asked across the link and the
 * slice waits, in the middle of the instruction that raised it, for the answer
 * (`executor-channel.js`). Between slices it waits without blocking, so the
 * translations its runtime asked for come back meanwhile.
 *
 * The same file runs under a page's `Worker` and Node's `worker_threads`.
 */

import { joinedSpace } from '../../cache/module.js';
import { createCorkHost, loadHostEngine } from './cork-host.js';
import { storeClient } from './store-relay.js';
import { linkSide } from '../../../system/run-link.js';
import { portTranslator, translatorInbox } from '../../../system/translator-loans.js';
import { ANSWER_BOUNDS_US, Bell, FRAME_CALLS, Said, Word, framesPrefix, lookFor, signalStopped }
    from './executor-channel.js';
import { bufferReaching, joined, openWords } from '@bottlify/cellar';
import { UNBROKEN_STEP, UNBROKEN_STEPS, unbrokenTable } from './unbroken.js';
import { errorText } from '../../../system/error-text.js';
import { tellOpen } from '../../../system/link-tell.js';

/**
 * What the process hands the executor as it attaches it (Cellar's `attach`, `extra`):
 * where the engine is, the host's configuration and the process's memory.
 *
 * @typedef {Object} ExecutorStart
 * @property {string} engineUrl
 * @property {Omit<import('./cork-host.js').CorkHostConfig, 'engine' | 'memory'>} config
 * @property {WebAssembly.Memory} memory
 * @property {import('../../../system/placed-words.js').PlacedWords} state  the words beside the
 *     link (`Word`), in the run's memory
 * @property {import('../../../system/placed-words.js').PlacedWords} bell  the process's words
 *     for all its executors' turns (`Bell`)
 * @property {import('../../../system/placed-words.js').PlacedWords} [unbroken]  the routines no
 *     slice ends inside
 * @property {import('../engine.js').WasmInterpreterModule | null} [interpreter]
 * @property {{ from: number, to: number }} [stale]  its own pages, where an executor before it
 *     left its state: names of functions in a table that went with its worker
 * @property {boolean} [store]  the process answers for the run's translation store
 * @property {string} [records]  its record prefix when held in the same cache
 * @property {import('../../cache/module.js').Joined | null} [cache]  the run's cache as
 *     the process joined this executor to it, where it reads the records put there
 */

/** How long the executor waits in place for the next slice before its event loop does. */
const IDLE_MS = 2;
/** The longest it goes from slice to slice without a turn of its event loop. */
const YIELD_MS = 4;
/**
 * The longest it keeps a thread past its slice without a word to the process,
 * while nothing waits for an executor (`goOn`): what the process knows of the
 * thread -- the time it took, the instructions it retired, which a slice's end
 * counts in a word -- is never older than this.
 */
const CHAIN_MS = 250;
/**
 * How long it keeps a thread past its slice while other ready threads wait
 * for an executor (`hold`), unless the process asks for it at once: its turn.
 */
const HOLD_MS = 1;
/**
 * The longest a chain goes without asking its translator for what its
 * interpreters found hot: asked after every slice, a quantum of 40 µs, it took
 * a twelfth of a lone thread's time on its own executor.
 */
const FEED_MS = 1;

/** The executor's host, once started. @type {any} */
let running = null;
let interpreterReused = false;
const loans = translatorInbox();
/** Its side of the link, whose diagnostics say its sends and sleeps, once started. @type {any} */
let waits = null;

/**
 * The run's translation store as this executor reaches it, through the process
 * (`store-relay.js`), with the run's cache where the process joined it to that.
 * Made once the worker is bound to its process.
 *
 * @type {ReturnType<typeof storeClient> | null}
 */
let storeRelay = null;

/**
 * Where the executor's time went since it started, in milliseconds: in slices
 * (`slicesMs`, which holds `answerWaitMs`, waiting there for the process to
 * answer a trap or a fault, and `inChainYieldMs`, its event loop's turns while
 * it keeps the thread), and waiting for the next slice (`idleMs`) -- what tells
 * an executor kept running from one kept waiting on the process. `ends` counts
 * why its slices ended. `answerWaits` counts the answers by how long each took,
 * up to each of `ANSWER_BOUNDS_US` and past the last: how long a look before a
 * sleep (`lookFor`) would have caught how many of them.
 */
const spent = { startedAt: 0, slicesMs: 0, answerWaitMs: 0, heldWaitMs: 0, faultWaitMs: 0,
    held: 0, idleMs: 0, slices: 0, traps: 0,
    faults: 0, yieldMs: 0, feedMs: 0, asyncWaits: 0, inChainYieldMs: 0,
    ends: { halted: 0, stopped: 0, faulted: 0, released: 0, turned: 0, chained: 0 },
    answerWaits: new Array(ANSWER_BOUNDS_US.length + 1).fill(0), answerBoundsUs: ANSWER_BOUNDS_US };

/** Whether guest code runs here: a slice is on, perhaps waiting in a trap's answer. */
let inGuest = false;
/**
 * Diagnostics the process asked for while guest code ran - a trap's wait serves the link -
 * answered once that run is over, as between slices.
 * @type {{ resolve: (value: any) => void, whole: boolean }[]}
 */
const reportsAsked = [];

/**
 * Its translator's account as the process reads it, less the lists that grow with the code
 * translated - a block profile's `blockCounts` and `regionBytes`, `storeTrace`, the formed
 * calls and sampled sites of `prediction`: no reader takes them from another executor, and
 * they outgrow what its link carries.
 *
 * @param {Record<string, any>} cork
 */
const executorAccount = cork=>{
    const account = { ...cork, prediction: cork.prediction && { ...cork.prediction } };
    for (const [from, key] of [[account, 'blockCounts'], [account, 'regionBytes'],
        [account, 'storeTrace'], [account, 'writeWatch'],
        [account.prediction, 'formed'], [account.prediction, 'sites']])
    {
        delete from?.[key];
    }
    return account;
};

/** When what it took is looked at again for what ran of it, in ms from its opening. */
const TAKEN_LOOKS_MS = [10_000, 30_000];
/** What it took, asked what of it ran (`takeAhead`), when it had it, and the looks.
 * @type {{ entered: () => object, from: number, looks: object[] } | null} */
let took = null;
/** Looks at what ran of it where a look is due: between slices. @param {number} now */
const lookAtTaken = now=>{
    if (took !== null && took.looks.length < TAKEN_LOOKS_MS.length)
    {
        const after = TAKEN_LOOKS_MS[took.looks.length];
        if (now - took.from >= after)
        {
            took.looks.push({ after, ...took.entered() });
        }
    }
};
/** The longest it takes the process's regions before its first thread (`takeAhead`). */
const TAKE_AHEAD_MS = 3000;

/**
 * Takes the regions the process runs, by key: from the run's store, where the process's own
 * executor put them. No thread is on it yet, so nothing waits. Answers how long it took and
 * whether it has them all.
 *
 * @param {number[]} keys
 */
async function takeAhead(keys){
    const began = performance.now();
    const runtime = running.cork();
    running.catchUp();
    const taking = runtime.takeAhead(keys);
    // Its process closing it ends the taking: the space may be let go of between two turns.
    const closed = ()=>running === null || opened?.closed() !== false;
    while (!taking.settled() && performance.now() - began < TAKE_AHEAD_MS && !closed())
    {
        running.catchUp();
        running.formPending();
        await new Promise(resolve=>setTimeout(resolve, 1));
    }
    taking.end();
    took = { entered: taking.entered, from: performance.now(), looks: [] };
    return { ms: performance.now() - began, settled: taking.settled(),
        regions: runtime.counters().regions,
        // All that runs here, another executor's to pay for or not.
        held: runtime.counters().heldBytes + runtime.counters().heldElsewhereBytes };
}

/** What its translator did and where its time went, for the process's account.
 * @param {boolean} [whole]  with what the regions are walked for */
const report = whole=>(running === null ? null : {
    ...executorAccount(whole ? running.corkDiagnostics() : running.corkFigures()),
    interpreterReused,
    taken: took && [...took.looks, took.entered()],
    spent: { ...spent, wallMs: performance.now() - spent.startedAt,
        waits: waits?.figures() ?? null },
    storeRecords: { ...storeRelay?.counts } });

/**
 * Its side of the link to the process (`linkSide`): what the process asks of this worker
 * beside its slices, a report of a game's translator running to hundreds of KB.
 */
const side = linkSide({ handlers: { translator: loans.handlers, worker: {
    diagnostics: (/** @type {boolean} */ whole)=>(inGuest ? new Promise(resolve=>{
        reportsAsked.push({ resolve, whole });
    }) : report(whole)),
    takeAhead: keys=>takeAhead(keys),
} }, lost: detail=>{
    if (opened !== null)
    {
        tellOpen(opened, 'executor', 'lost', [detail]);
    }
} });
/** That side, once the process attached this worker. @type {import('@bottlify/cellar').Link | null} */
let opened = null;

/**
 * The executor's side of its link, opened as the process attached it: its waits look
 * as long as the slices out say (`look`), and each send interrupts the process's own
 * slice too, which answers between its own turns.
 */
const calls = { look: ()=>0, interrupt: ()=>{} };

/**
 * The process's page file by numbers, asked across `link` (`FRAME_CALLS`).
 *
 * @param {import('@bottlify/cellar').Link} link
 * @returns {import('@bottlify/cellar').PageFileByFrame}
 */
function framesAcross(link){
    // A thread puts out one space's frames after another's: the last one's number is kept.
    let last = '';
    let space = 0;
    /** @param {string} prefix */
    const spaceOf = prefix=>{
        if (prefix !== last)
        {
            space = Number(prefix.split('/')[1]);
            if (framesPrefix(space) !== prefix)
            {
                throw new Error(`executor: ${prefix} names no space's frames`);
            }
            last = prefix;
        }
        return space;
    };
    return {
        evict: (prefix, frame, generation, at, length)=>link.ask('frames', 'evict',
            [spaceOf(prefix), frame, generation, at, length]) === 1,
        restore: (prefix, frame, generation, at, length)=>link.ask('frames', 'restore',
            [spaceOf(prefix), frame, generation, at, length]) === 1,
        drop: (prefix, frame, generation)=>link.ask('frames', 'drop',
            [spaceOf(prefix), frame, generation]),
    };
}

/**
 * @param {ExecutorStart} start
 * @param {import('@bottlify/cellar').MemoryHandle
 *     & { parent: import('@bottlify/cellar').Link, extra: ExecutorStart }}
 *     here  the run's memory as this worker joined it, and its side of the link to the process
 */
async function serve({ engineUrl, config, memory, state: stateBuffer, bell, unbroken, store,
    cache, records, interpreter, stale }, here)
{
    if (stale !== undefined)
    {
        new Uint8Array(bufferReaching(memory, stale.to), stale.from, stale.to - stale.from).fill(0);
    }
    const link = side.open(here.parent);
    opened = link;
    const engine = await import(engineUrl);
    await loadHostEngine({ ...config, engine, run: here }, interpreter ?? null);
    storeRelay = storeClient({ call: (method, args)=>link.call('store', method, args),
        tell: (method, args)=>link.tell('store', method, args) }, engine.recordFrames);
    storeRelay.join(cache, records);
    // Its takes of the run's account ask the process across the link, which
    // asks the run's cache for room and says a refusal (`createRemoteExecutor`).
    const across = (/** @type {string} */ method, /** @type {any[]} */ args)=>
        link.ask('executor', method, args);
    const host = createCorkHost({ ...config, engine, memory, run: here,
        memoryRoom: (/** @type {number} */ bytes)=>across('room', [bytes]) === true,
        onMemoryRefused: (/** @type {any} */ refusal)=>{
            across('refused', [refusal]);
        },
        // Its frames go out and come back through the process's page file.
        pageFile: {
            evict: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>
                across('evict', [name, view.byteOffset, view.length]) === true,
            restore: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>
                across('restore', [name, view.byteOffset, view.length]) === true,
            drop: (/** @type {string} */ name)=>across('drop', [name]),
            byFrame: framesAcross(link),
        },
        onLoss: (/** @type {string} */ detail)=>{
            across('lost', [detail]);
        },
        // The images its process mapped are read here, where their files lie in the run's
        // cache; a cold body is brought back by the process, which reaches the keeper.
        cacheIndex: ()=>cache?.shared,
        cacheSpace: cache ? (/** @type {string} */ name)=>joinedSpace(cache, name).space : null,
        warmBody: (/** @type {string} */ space, /** @type {string} */ key)=>
            across('warm', [space, key]),
        // The process fetches what it is asked back: this thread waits for it by name.
        waitForBodies: true,
        cork: { ...config.cork,
            ...store === true && storeRelay !== null ? { store: storeRelay.store } : {} } });
    if (interpreter)
    {
        interpreterReused = host.reuseInterpreter(interpreter);
        here.extra.interpreter = null;
    }
    running = host;
    /** @type {Map<number, ReturnType<typeof portTranslator>>} */
    const lent = new Map();
    loans.start({
        lend(port, token){
            const adapter = portTranslator(port);
            const runtime = host.cork();
            if (!runtime.attachTranslator)
            {
                adapter.terminate();
                return;
            }
            lent.set(token, adapter);
            runtime.attachTranslator(adapter);
        },
        recall(token){
            const adapter = lent.get(token);
            if (adapter)
            {
                lent.delete(token);
                host.cork().detachTranslator?.(adapter);
            }
        },
    });
    const bellWords = openWords(bell);
    const routines = unbroken === undefined ? null : unbrokenTable(unbroken);
    // How long a wait looks before it sleeps: longer while the host has a core
    // to spare, which the slices out say (`Bell.RUNNING`).
    const look = lookFor(bellWords, /** @type {any} */ (globalThis).navigator?.hardwareConcurrency);
    calls.look = look;
    calls.interrupt = ()=>host.interruptProcess();
    const words = openWords(stateBuffer);
    waits = link;
    /**
     * A slice, its run of guest code counted (`Word.EPOCH`), what it retired
     * (`Word.RETIRED`), and the processor it plays (`Word.PLAYS`).
     * @param {number} budget
     */
    const runSlice = budget=>{
        const plays = words.load(Word.PLAYS);
        host.playProcessor(plays === 0 ? undefined : plays - 1);
        words.add(Word.EPOCH, 1);
        inGuest = true;
        const retired = host.runSlice(budget);
        inGuest = false;
        words.add(Word.EPOCH, 1);
        words.add(Word.RETIRED, retired);
        if (reportsAsked.length > 0)
        {
            for (const { resolve, whole } of reportsAsked.splice(0))
            {
                resolve(report(whole));
            }
        }
        return retired;
    };
    /**
     * A run that ended inside a routine no slice ends inside runs on to its
     * end, as on the process's own executor: the thread goes back to the
     * process next, and taken off in the middle of a record it would hold back
     * every record after it until it ran again.
     *
     * @returns {number} the instructions it ran
     */
    const runOut = ()=>{
        if (routines === null || routines.size() === 0)
        {
            return 0;
        }
        let retired = 0;
        for (let step = 0; step < UNBROKEN_STEPS && !host.halted() && !host.stopRequested()
            && host.fault() === null && routines.inside(host.eip()); step++)
        {
            retired += runSlice(UNBROKEN_STEP);
        }
        return retired;
    };
    /** A wait for the process's answer, in its own account. */
    const noteWaited = (/** @type {number} */ ms)=>{
        spent.answerWaitMs += ms;
        const us = Math.round(ms * 1000);
        let bucket = 0;
        while (bucket < ANSWER_BOUNDS_US.length && us > ANSWER_BOUNDS_US[bucket])
        {
            bucket++;
        }
        spent.answerWaits[bucket]++;
    };
    const waitForAnswer = ()=>link.waitWords();
    host.onTrap((/** @type {number} */ value)=>{
        const asked = performance.now();
        words.add(Word.EPOCH, 1);
        // The process's slice ends at its next back edge to answer (`afterSend`),
        // not at its next crossing or its end.
        link.request[0] = value;
        link.sendWords();
        host.outsideFrames(waitForAnswer);
        words.add(Word.EPOCH, 1);
        noteWaited(performance.now() - asked);
        spent.traps++;
        const flags = link.answer[0];
        if ((flags & Said.HALTED) !== 0)
        {
            host.halt();
        }
        if ((flags & Said.STOPPED) !== 0)
        {
            host.stop();
        }
    });
    // A held page is held by the process (`holdPages`): its wait is the process's.
    host.onHeldPage((/** @type {number} */ address)=>{
        const asked = performance.now();
        const flags = host.outsideFrames(()=>link.ask('executor', 'held', [address]));
        const ms = performance.now() - asked;
        noteWaited(ms);
        spent.heldWaitMs += ms;
        spent.held++;
        return (flags & Said.CLAIMED) !== 0;
    });
    host.onFault((/** @type {any} */ fault)=>{
        const asked = performance.now();
        const flags = host.outsideFrames(()=>link.ask('executor', 'fault', [fault]));
        const ms = performance.now() - asked;
        noteWaited(ms);
        spent.faultWaitMs += ms;
        spent.faults++;
        return (flags & Said.CLAIMED) !== 0;
    });
    // Its host stands, its state block laid out: the process may put a thread on it.
    link.tell('executor', 'built', []);
    // Keep clock readings across awaits without boxing them on every slice.
    const time = { idleFrom: 0, chained: 0, fedAt: 0, sliceEnd: 0, yieldedAt: performance.now() };
    spent.startedAt = time.yieldedAt;
    /** The slice the process put on it, null while none. @type {Int32Array | null} */
    let run = null;
    /** Whether a slice came or the link ended: no idle wait then. */
    const ready = ()=>{
        run = link.takeWords();
        return run !== null || link.closed();
    };
    for (;;)
    {
        time.idleFrom = performance.now();
        run = link.takeWords();
        for (let tries = 0; run === null && !link.closed(); tries++)
        {
            if (tries === 0)
            {
                // The process mostly asks again soon after a slice's end, and a
                // wake through the event loop costs more: a short wait in place first.
                link.idle(IDLE_MS, ready);
            }
            // `idleAsync`: the event loop goes on meanwhile, and the
            // translations the runtime asked for come back through it.
            else if (await link.idleAsync(Infinity, ready) !== 'handled')
            {
                spent.asyncWaits++;
                time.yieldedAt = performance.now();
            }
            run ??= link.takeWords();
        }
        if (performance.now() - time.yieldedAt >= YIELD_MS)
        {
            // Even a steady stream of requests must let translations arrive.
            const yieldFrom = performance.now();
            await link.bell.turn();
            link.pump();
            time.yieldedAt = performance.now();
            spent.yieldMs += time.yieldedAt - yieldFrom;
        }
        if (run === null)
        {
            return;
        }
        const budget = run[0];
        time.chained = performance.now();
        spent.idleMs += time.chained - time.idleFrom;
        spent.slices++;
        // A core of the host's taken from here to the slice's end, waits for the
        // process's answers included (`lookFor`).
        bellWords.add(Bell.RUNNING, 1);
        let retired = 0;
        // Keep the thread while no other one waits. Yield between slices so
        // translations can land without a round trip through the process.
        time.fedAt = time.chained;
        for (;;)
        {
            retired += runSlice(budget);
            time.sliceEnd = performance.now();
            const go = bellWords.load(Bell.GO_ON);
            const end = host.halted() ? 'halted' : host.stopRequested() ? 'stopped'
                : host.fault() !== null ? 'faulted'
                    : go === 0 ? 'released'
                        : go === 2 && time.sliceEnd - time.chained >= HOLD_MS ? 'turned'
                            : time.sliceEnd - time.chained >= CHAIN_MS ? 'chained' : null;
            if (end !== null)
            {
                spent.ends[end]++;
                retired += end === 'released' || end === 'turned' || end === 'chained'
                    ? runOut() : 0;
                break;
            }
            if (time.sliceEnd - time.yieldedAt >= YIELD_MS)
            {
                await link.bell.turn();
                link.pump();
                time.yieldedAt = performance.now();
                spent.inChainYieldMs += time.yieldedAt - time.sliceEnd;
            }
            if (time.sliceEnd - time.fedAt >= FEED_MS)
            {
                time.fedAt = time.sliceEnd;
                lookAtTaken(time.sliceEnd);
                host.formPending();
            }
        }
        spent.slicesMs += performance.now() - time.chained;
        const fault = host.fault();
        if (fault !== null)
        {
            // Said before the slice's end, which carries only words.
            link.ask('executor', 'ended', [fault]);
            host.clearFault();
        }
        bellWords.add(Bell.RUNNING, -1);
        link.reply[0] = retired;
        link.reply[1] = (host.halted() ? Said.HALTED : 0) | (fault !== null ? Said.FAULTED : 0);
        // Answer before forming code so the process can schedule the next thread.
        link.answerWords();
        // The executor's own feed, as the process's is once a frame: what its
        // interpreters found hot is formed while it waits for the next slice.
        const feedFrom = performance.now();
        lookAtTaken(feedFrom);
        host.formPending();
        spent.feedMs += performance.now() - feedFrom;
        words.store(Word.EMITTED, Math.round(host.cork().translatedHere?.() ?? 0));
    }
}

/** @param {(handler: (data: any) => void) => void} listen */
function bind(listen){
    // Before its own listener: the process's attach is the first message (Cellar's `joined`).
    const served = joined({ handlers: side.handlers,
        // Asked to leave once the loop has ended (`Word.STOPPED`): no slice is run after.
        left: async()=>{
            await served;
            // Its translator ended first: a browser stops this thread some time after it is asked
            // to, and by then these pages are the next executor's.
            running?.release();
            running?.leaveSpace();
            running = null;
        },
        calls: { methods: FRAME_CALLS, spinMs: ()=>calls.look(),
            afterSend: ()=>calls.interrupt() } }).then(
        here=>serve(here.extra, here).catch(e=>{
            // Said on the link ahead of its close: the process reads why as it
            // finds the link closed.
            tellOpen(opened ?? here.parent, 'executor', 'failed', [errorText(e)]);
            here.parent.close();
        }).finally(()=>signalStopped(openWords(here.extra.state))),
        e=>{
            // No link to say it on: thrown where the worker's runtime reports it, an
            // `error` its attach ends on.
            queueMicrotask(()=>{
                throw e;
            });
        });
    listen(loans.receive);
}

if (typeof self !== 'undefined' && typeof (/** @type {any} */ (self)).postMessage === 'function')
{
    const scope = /** @type {any} */ (self);
    bind(handler=>{
        scope.onmessage = (/** @type {{ data: any }} */ event)=>handler(event.data);
    });
}
else
{
    const { parentPort, isMainThread } = await import('node:worker_threads');
    if (!isMainThread && parentPort)
    {
        bind(handler=>parentPort.on('message', handler));
    }
}
