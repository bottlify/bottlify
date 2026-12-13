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
import { createCorkHost } from './cork-host.js';
import { startGcNudge } from './gc-nudge.js';
import { storeClient } from './store-relay.js';
import { placeValue } from '../../../system/placed-bytes.js';
import { ANSWER_BOUNDS_US, Bell, Said, Word, lookFor } from './executor-channel.js';
import { joined, openWords } from '@bottlify/cellar';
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
 * @property {boolean} [store]  the process answers for the run's translation store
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
/** Workers of the run's pool lent to this executor, by token. @type {Map<number, any>} */
const lent = new Map();
/** Lent before the translator was up. @type {any[]} */
const lentWaiting = [];

/**
 * The translator's side of a worker the run's pool lent: the port's messages
 * are the worker's, and giving it back tells the worker it is done here.
 *
 * @param {MessagePort} port
 */
const portTranslator = port=>({
    post: (/** @type {any} */ message, /** @type {any[]} */ transfer)=>
        port.postMessage(message, transfer),
    onMessage: (/** @type {(data: any) => void} */ handler)=>{
        if ('on' in port && typeof /** @type {any} */ (port).on === 'function')
        {
            /** @type {any} */ (port).on('message', handler);
        }
        else
        {
            port.onmessage = event=>handler(event.data);
        }
        port.start?.();
    },
    // A lent worker that dies is the pool's to see; the port says nothing.
    onLost: ()=>{},
    terminate: ()=>{
        port.postMessage({ done: true });
        port.close();
    },
});
/** @typedef {import('../../../system/placed-bytes.js').PlacingRun} PlacingRun */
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
 * @type {((value: any) => void)[]}
 */
const reportsAsked = [];

/** The run's memory as this worker joined it, once it did. @type {PlacingRun | null} */
let placing = null;

/**
 * What its translator did and where its time went, for the process's account: encoded
 * and laid in a place of the run's memory, which the process reads and gives back. A
 * game's runs to hundreds of KB, past any record the link gathers.
 */
const report = ()=>(running === null || placing === null ? null : placeValue(placing,
    { ...running.cork().diagnostics(),
        spent: { ...spent, wallMs: performance.now() - spent.startedAt,
            waits: waits?.figures() ?? null },
        storeRecords: { ...storeRelay?.counts } }));

/** What the process asks of this worker on its link, beside its slices. */
const handlers = { worker: {
    diagnostics: ()=>(inGuest ? new Promise(resolve=>{
        reportsAsked.push(resolve);
    }) : report()),
} };

/**
 * The executor's side of its link, opened as the process attached it: its waits look
 * as long as the slices out say (`look`), and each send interrupts the process's own
 * slice too, which answers between its own turns.
 */
const calls = { look: ()=>0, interrupt: ()=>{} };

/**
 * @param {ExecutorStart} start
 * @param {import('@bottlify/cellar').MemoryHandle & { parent: import('@bottlify/cellar').Link }}
 *     here  the run's memory as this worker joined it, and its side of the link to the process
 */
async function serve({ engineUrl, config, memory, state: stateBuffer, bell, unbroken, store,
    cache }, here)
{
    const link = here.parent;
    placing = here;
    storeRelay = storeClient({ call: (method, args)=>link.call('store', method, args),
        tell: (method, args)=>link.tell('store', method, args) });
    storeRelay.join(cache);
    const engine = await import(engineUrl);
    // The run's cache the translator keeps its functions in, read here in place.
    const kept = storeRelay?.kept() ?? null;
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
        },
        onLoss: (/** @type {string} */ detail)=>{
            across('lost', [detail]);
        },
        // The images its process mapped are read here, where their files lie in the run's
        // cache; a cold body is brought back by the process, which reaches the keeper.
        cacheSpace: cache ? (/** @type {string} */ name)=>joinedSpace(cache, name).space : null,
        warmBody: (/** @type {string} */ space, /** @type {string} */ key)=>
            across('warm', [space, key]) === true,
        // The process fetches what it is asked back: this thread waits for it by name.
        waitForBodies: true,
        cork: { ...config.cork,
            ...store === true && storeRelay !== null ? { store: storeRelay.store } : {},
            ...kept === null ? {} : { kept } } });
    running = host;
    for (const adapter of lentWaiting.splice(0))
    {
        host.cork().attachTranslator?.(adapter);
    }
    // This thread holds the guest's memory too (`gcNudge`, settled by the process).
    if (config.gcNudge)
    {
        startGcNudge(config.gcNudge);
    }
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
            const value = report();
            for (const resolve of reportsAsked.splice(0))
            {
                resolve(value);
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
    host.onTrap((/** @type {number} */ value)=>{
        const asked = performance.now();
        words.add(Word.EPOCH, 1);
        // The process's slice ends at its next back edge to answer (`afterSend`),
        // not at its next crossing or its end.
        link.request[0] = value;
        link.sendWords();
        link.waitWords();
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
        const flags = link.ask('executor', 'held', [address]);
        const ms = performance.now() - asked;
        noteWaited(ms);
        spent.heldWaitMs += ms;
        spent.held++;
        return (flags & Said.CLAIMED) !== 0;
    });
    host.onFault((/** @type {any} */ fault)=>{
        const asked = performance.now();
        const flags = link.ask('executor', 'fault', [fault]);
        const ms = performance.now() - asked;
        noteWaited(ms);
        spent.faultWaitMs += ms;
        spent.faults++;
        return (flags & Said.CLAIMED) !== 0;
    });
    // Its host stands, its state block laid out: the process may put a thread on it.
    link.tell('executor', 'built', []);
    // A turn of the event loop that waits for no timer (the doorbell's `turn`),
    // and the store's answers it let in taken from the link.
    const yieldTurn = async()=>{
        await link.bell.turn();
        link.pump();
    };
    let yieldedAt = performance.now();
    spent.startedAt = yieldedAt;
    /** The slice the process put on it, null while none. @type {Int32Array | null} */
    let run = null;
    /** Whether a slice came or the link ended: no idle wait then. */
    const ready = ()=>{
        run = link.takeWords();
        return run !== null || link.closed();
    };
    for (;;)
    {
        const idleFrom = performance.now();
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
                yieldedAt = performance.now();
            }
            run ??= link.takeWords();
        }
        if (performance.now() - yieldedAt >= YIELD_MS)
        {
            // Asked again and again without a pause: a turn of the event loop
            // all the same, now and then, or no translation would ever land.
            const yieldFrom = performance.now();
            await yieldTurn();
            yieldedAt = performance.now();
            spent.yieldMs += yieldedAt - yieldFrom;
        }
        if (run === null)
        {
            return;
        }
        const budget = run[0];
        const chained = performance.now();
        spent.idleMs += chained - idleFrom;
        spent.slices++;
        // A core of the host's taken from here to the slice's end, waits for the
        // process's answers included (`lookFor`).
        bellWords.add(Bell.RUNNING, 1);
        let retired = 0;
        // Slice after slice of the same thread while nothing else waits for
        // an executor (`goOn`), its stop, halt or fault ending it. The event
        // loop's turn due now and then is taken in between with the thread
        // kept: the slice's end would cost a round trip through the process,
        // which takes it only between its own turns -- a quarter of the
        // executor's time where nothing else waited (7-Zip's benchmark). What
        // throws here fails `serve`, which tells the process on the link.
        let fedAt = chained;
        for (;;)
        {
            retired += runSlice(budget);
            const now = performance.now();
            const go = bellWords.load(Bell.GO_ON);
            const end = host.halted() ? 'halted' : host.stopRequested() ? 'stopped'
                : host.fault() !== null ? 'faulted'
                    : go === 0 ? 'released'
                        : go === 2 && now - chained >= HOLD_MS ? 'turned'
                            : now - chained >= CHAIN_MS ? 'chained' : null;
            if (end !== null)
            {
                spent.ends[end]++;
                retired += end === 'released' || end === 'turned' || end === 'chained'
                    ? runOut() : 0;
                break;
            }
            if (now - yieldedAt >= YIELD_MS)
            {
                await yieldTurn();
                yieldedAt = performance.now();
                spent.inChainYieldMs += yieldedAt - now;
            }
            if (now - fedAt >= FEED_MS)
            {
                fedAt = now;
                host.formPending();
            }
        }
        spent.slicesMs += performance.now() - chained;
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
        // Taken now (`afterSend`), so this executor is given its next thread now.
        link.answerWords();
        // The executor's own feed, as the process's is once a frame: what its
        // interpreters found hot is formed while it waits for the next slice.
        const feedFrom = performance.now();
        host.formPending();
        spent.feedMs += performance.now() - feedFrom;
        words.store(Word.EMITTED, Math.round(host.cork().translatedHere?.() ?? 0));
    }
}

/** @param {(handler: (data: any) => void) => void} listen */
function bind(listen){
    // Before its own listener: the process's attach is the first message (Cellar's `joined`).
    joined({ handlers,
        calls: { spinMs: ()=>calls.look(), afterSend: ()=>calls.interrupt() } }).then(
        here=>serve(here.extra, here).catch(e=>{
            // Said on the link ahead of its close: the process reads why as it
            // finds the link closed.
            tellOpen(here.parent, 'executor', 'failed', [errorText(e)]);
            here.parent.close();
        }),
        e=>{
            // No link to say it on: thrown where the worker's runtime reports it, an
            // `error` its attach ends on.
            queueMicrotask(()=>{
                throw e;
            });
        });
    listen(data=>{
        if (data?.type === 'translator')
        {
            const adapter = portTranslator(data.port);
            lent.set(data.token, adapter);
            if (running === null)
            {
                lentWaiting.push(adapter);
            }
            else
            {
                running.cork().attachTranslator?.(adapter);
            }
        }
        else if (data?.type === 'recall')
        {
            const adapter = lent.get(data.token);
            lent.delete(data.token);
            const waiting = lentWaiting.indexOf(adapter);
            if (waiting >= 0)
            {
                lentWaiting.splice(waiting, 1);
                adapter.terminate();
            }
            else if (adapter !== undefined)
            {
                running?.cork().detachTranslator?.(adapter);
            }
        }
    });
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
