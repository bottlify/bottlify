/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The process's side of an executor in a worker of its own
 * (`executor.worker.js`): it asks for a slice and answers what the slice
 * raises, with the process's own host and handlers.
 *
 * A trap or a fault on another executor is answered as if it had happened on
 * this one: the process's state block and the other executor's swap places,
 * the handler runs - Win32, the kernel, whatever reads and writes "the
 * processor" through the host - and they swap back. A block is
 * every register, the flags and their record, x87 and SSE: what a handler
 * reads is the executor's, and what it writes reaches the executor before its
 * slice goes on. Guest memory is one for both, so arguments, structures and
 * stacks need no carrying.
 */

import { BELL_WORDS, Bell, LINK_BYTES, STATE_WORDS, Said, WORK_WORDS, Word, framesPrefix, lookFor,
    signalStopped, stampUs } from './executor-channel.js';
import { ThreadRunsOn, createDoorbell, frameName, openDoorbell, openWords, serveWhileWaiting }
    from '@bottlify/cellar';
import { sharedRecords } from './translation-store.js';
import { answerStoreAsks } from './store-relay.js';
import { callInParts } from '../../../system/answer-parts.js';
import { linkSide } from '../../../system/run-link.js';
import { openWorker } from '../../../system/open-worker.js';
import { translatorSender } from '../../../system/translator-loans.js';
import { reaching } from './cork-host.js';
import { toldFailure } from '../../../system/error-text.js';
import { placeWords } from '../../../system/placed-words.js';

/** A promise settled or failed once, by whichever comes first, and whether it is. */
const settledOnce = ()=>{
    let done = false;
    /** @type {() => void} */
    let settle = ()=>{};
    /** @type {(e: Error) => void} */
    let fail = ()=>{};
    /** @type {Promise<void>} */
    const promise = new Promise((resolve, reject)=>{
        settle = ()=>{
            done = true;
            resolve();
        };
        fail = e=>{
            done = true;
            reject(e);
        };
    });
    promise.catch(()=>{});
    return { promise, settle: ()=>settle(), fail: (/** @type {Error} */ e)=>fail(e),
        done: ()=>done };
};

/** The `code` of an opening refused as there are no pages for it now: asked again, it may open. */
export const NO_EXECUTOR_ROOM = 'NO_EXECUTOR_ROOM';

/** How long a worker whose loop has ended is given to let go of the run. Chosen, generously. */
const LEAVE_MS = 2000;
/** A pump of an executor's closed side that reads only why it failed (`failed`). */
const FAILED_ONLY = Object.freeze({ only: { executor: ['failed'] } });
/** An executor may be stopped on a memory access inside a guest critical section. */
const MEMORY_ONLY = Object.freeze({ only: { executor: ['held', 'fault'] } });
/** What an executor asks of the process's account alone, no thread of its put on the process. */
const ACCOUNT_ONLY = Object.freeze({ only: { executor: ['room', 'refused', 'evict', 'restore',
    'drop', 'warm', 'lost', 'departs'], frames: ['evict', 'restore', 'drop'] } });

/** How a step answers when nothing is run about it. @param {() => void} reply */
const DIRECT = reply=>reply();

/**
 * What a slice on another executor ended with.
 *
 * @typedef {Object} RemoteSlice
 * @property {number} instructions  retired
 * @property {boolean} halted
 * @property {boolean} [stopped]  an answer to one of its calls halted or stopped it
 * @property {any | null} fault  a fault no handler took, as the executor's host recorded it
 * @property {string} [lost]  why its worker went in the slice, which has what was held then
 */

/**
 * The word a process waits on for all its executors: each rings it at the end
 * of every turn of its own, so one wait covers every link.
 *
 * Its waits look longer before they sleep while the host has a core to spare
 * (`lookFor`). Placed in the run's memory, by `run.place`, for as long as its placer keeps it.
 *
 * @param {{ memory: WebAssembly.Memory | SharedArrayBuffer,
 *     place: (bytes: number, options?: { name?: string }) => number }} run
 */
export function createBell(run){
    // A doorbell every executor's link rings at the end of each turn of its
    // own, whether an executor may go on with its thread past a slice (1 on, 0
    // not, 2 for a turn's length: `goOn`, `hold`), and the slices out, which the
    // executors count (`Bell.RUNNING`).
    const placed = placeWords(run, BELL_WORDS, 'bell');
    const words = openWords(placed);
    const memory = createDoorbell({ memory: /** @type {SharedArrayBuffer} */ (words.view.buffer),
        at: placed.at + Bell.RUNG * 4 });
    const doorbell = openDoorbell(memory);
    const look = lookFor(words, /** @type {any} */ (globalThis).navigator?.hardwareConcurrency);
    return {
        /** Its words' place, which each executor's worker opens. */
        placed,
        /** Its words (`Bell`), as each executor's worker opens them over the same place. */
        words,
        /** The doorbell's memory, the process's side of each executor's link. */
        memory,
        /** The count now: what a wait is from. */
        rung: doorbell.seen,
        /**
         * Rings it from the process's side: an executor whose worker is gone
         * rings no more, and the process waiting on its turn would wait for good.
         */
        ring(){
            doorbell.ring();
        },
        /**
         * Waits until the bell rings past `seen`, at most `ms`.
         * @param {number} seen @param {number} [ms]
         */
        wait(seen, ms = Infinity){
            doorbell.wait(seen, ms, look());
        },
        /**
         * The same wait without blocking, for a caller whose other wake comes through the
         * event loop; Cellar's own promise, as a yield looks at the bell every few ms.
         *
         * @param {number} seen @param {number} ms
         * @param {{ asleep: boolean, ended: boolean }} [quit]  ends it at once (`quit`)
         * @returns {Promise<import('@bottlify/cellar').WaitEnd>}
         */
        waitAsync(seen, ms, quit){
            return doorbell.waitAsync(seen, ms, quit);
        },
        /**
         * Ends the wait `waitAsync` was handed `quit` for, at once.
         * @param {{ asleep: boolean, ended: boolean }} quit
         */
        quit(quit){
            doorbell.quit(quit);
        },
        /**
         * Whether no ready thread waits for an executor: then one whose slice
         * ends with its thread still running goes on with it, a slice after
         * another, without a word to the process -- which a round trip a
         * quantum cost as much as the quantum's own work.
         *
         * @param {boolean} on
         */
        goOn(on){
            words.store(Bell.GO_ON, on ? 1 : 0);
        },
        /**
         * Ready threads wait for an executor, none of them at once: one whose
         * slice ends with its thread still running goes on with it until it has
         * held it a turn (`HOLD_MS` in the executor worker), as a processor keeps a thread to
         * its quantum's end -- given back after every slice, a thread past the
         * executors cost a round trip through the process each quantum, and
         * four threads on two executors ran barely faster than on one.
         */
        hold(){
            words.store(Bell.GO_ON, 2);
        },
        /**
         * A sequentially consistent operation on memory every executor of the process
         * shares, changing nothing: the caller's stores before it are ordered before its
         * loads after it, on every thread (`flushWrites`).
         */
        fence(){
            words.add(Bell.RUNNING, 0);
        },
    };
}

/** How long a slice waited for with the event loop held may say nothing (`runSlice`). */
const SILENT_MS = 60_000;

/**
 * Opens executor `index` of the process whose first executor is `host`.
 *
 * @param {{ host: any, index: number, engineUrl: string,
 *     run: import('@bottlify/cellar').MemoryHandle,
 *     config: Omit<import('./cork-host.js').CorkHostConfig, 'engine' | 'memory' | 'executor'>,
 *     workerUrl?: URL, open?: typeof openWorker, bell?: ReturnType<typeof createBell>,
 *     unbroken?: import('../../../system/placed-words.js').PlacedWords,
 *     posts?: import('../../../system/placed-words.js').PlacedWords,
 *     calls?: WebAssembly.Module | null,
 *     awaitedAnswers?: import('../../../system/placed-words.js').PlacedWords,
 *     store?: import('../engine.js').TranslationStore | null,
 *     cache?: { join: import('../../cache/module.js').Join,
 *         space: import('../../cache/module.js').CacheSpace } | null,
 *     account: { room: ((bytes: number) => boolean) | null,
 *         refused: (refusal: any) => void,
 *         pageFile?: import('@bottlify/cellar').PageFile | null,
 *         warm?: (space: string, key: string) => boolean | string | Promise<void>,
 *         thread?: (id: number) => void,
 *         lost: (detail: string) => void, departs?: (detail: string) => void,
 *         keepKnown?: (body: Uint8Array, n: number) => void,
 *         known?: { space: string, name: string } | null },
 *     storeFailed: (detail: string) => void }} options
 *     host: the process's cork host, made for `config.executors`; run: the run's memory as
 *     the process's thread opened it, which attaches the executor's worker; open: how its
 *     worker is opened (`openWorker`, one a test watches); config: the
 *     configuration it was made with; bell: the one its executors share, when it waits on several;
 *     unbroken: the routines no slice ends inside (`unbroken.js`), the process's table;
 *     posts: the calls it makes and does not wait for (`posts.js`), and calls: what answers them;
 *     awaitedAnswers: the process's table of its long answers (`awaited-answers.js`);
 *     store: the run's translation store, which the executor's translator asks through here;
 *     cache: the run's cache as this process reaches it (`join`, and its `STORE_SPACE`
 *     space), where a record of the store the executor asks for is put once and read in place;
 *     account: what the executor's takes of the run's account ask across its link, as the
 *     process's own host does here (`memoryRoom`, `onMemoryRefused`, `pageFile`, `onLoss`):
 *     functions cross no worker, the link's calls do; `thread` is told its thread's id in the
 *     run's memory; storeFailed: a record of the store it
 *     asked for that was not written or read, said as a loss
 */
export async function createRemoteExecutor({ host, index, engineUrl, config, run,
    workerUrl = new URL('./executor.worker.js', import.meta.url), open = openWorker,
    bell = createBell(run), unbroken = undefined,
    awaitedAnswers = undefined, posts = undefined, calls: callsModule = null, store = null,
    cache = null, account,
    storeFailed })
{
    const room = host.makeRoomFor?.(index) ?? null;
    if (room === null && host.makeRoomFor !== undefined)
    {
        throw Object.assign(new Error(`executor ${index}: the machine's or the tab's memory has`
            + ' no room for its pages'), { code: NO_EXECUTOR_ROOM });
    }
    const memory = host.wasmMemory();
    if (typeof SharedArrayBuffer !== 'function' || !(memory.buffer instanceof SharedArrayBuffer))
    {
        throw new Error('executor: another executor needs the process\'s memory shared');
    }
    // Its words in the run's memory for its life (`Word`), given back once it is closed.
    /** @type {ReturnType<typeof placeWords> | null} */
    let words = null;
    /** @type {Awaited<ReturnType<typeof openWorker>>} */
    let worker;
    try
    {
        words = placeWords(run, STATE_WORDS);
        worker = await open(workerUrl, `executor e${index}`);
    }
    catch (e){
        words && run.give(words.at);
        host.giveRoomOf?.(index);
        throw e;
    }
    const statePlaced = words;
    const state = openWords(statePlaced);
    /** @type {string | null} */
    let failed = null;
    /**
     * The run's cache joined for its worker, which reads the records put in it
     * there: null where the process reaches no cache.
     */
    const joined = cache?.join() ?? null;
    /**
     * What the executor's translator asks of the run's store across the link
     * (`store-relay.js`).
     */
    const storeAsks = answerStoreAsks({ store,
        space: joined === null ? undefined : cache?.space,
        failed: storeFailed });
    /** Whether it joined the run (`attach`): a worker lost before is its attach's failure. */
    let ready = false;
    /**
     * Settled once its host stands - it lays out its own state block, which the process
     * writes a thread into only after - or once it fails or goes before.
     */
    const built = settledOnce();
    /** Whether the process ended it (`close`): its worker's exit is then no loss. */
    let closing = false;
    /** Its close, once asked. @type {Promise<void> | null} */
    let closed = null;
    /** What it last said of itself unasked (`tellInterpreted`).
     * @type {{ at: number, text: string } | null} */
    let brief = null;
    /** Its account as it stopped (`diagnostics`). @type {Record<string, any> | null} */
    let lastReport = null;
    worker.onMessage(data=>{
        if (data?.type === 'report')
        {
            lastReport = data.report;
        }
    });
    /** Why its worker went after it was ready, without the process ending it. @type {string | null} */
    let lost = null;
    /**
     * Told once of such a loss, when nothing of the process's is on it any
     * more: at once, or when the end of the slice out on it is taken.
     *
     * @type {((reason: string) => void)[]}
     */
    const goneListeners = [];
    const tellGone = ()=>{
        for (const listener of goneListeners.splice(0))
        {
            listener(/** @type {string} */ (lost));
        }
    };
    /** @type {Promise<void> | null} */
    let workerEnded = null;
    /** A worker ended by force: its place is nobody else's until its last turn is over.
     * @param {Promise<void>} ended */
    const byForce = ended=>ended.then(()=>{
        storeAsks.end();
        return worker.lastTurn();
    });
    /**
     * A failed worker may still be writing. Keep its rooms until termination,
     * even if nobody closes the lost executor. An exit or a failed attach
     * already ends the attachment.
     * @param {boolean} detached
     */
    const endWorker = detached=>workerEnded ??= byForce(detached
        ? worker.terminate() : run.end(worker.raw));
    /**
     * A worker closed on purpose lets go of the run itself, on its own thread, and is ended
     * with nothing to repair here. One that does not is ended by the run, which repairs, and
     * said, unless it went meanwhile: no event tells the run of that in a browser.
     */
    const leave = async()=>{
        const left = await run.leave(worker.raw, { withinMs: LEAVE_MS }).catch(
            (/** @type {any} */ e)=>e?.message ?? String(e));
        if (left !== null && !detachedDuringClose)
        {
            account.lost(`executor ${index} did not leave the run, and is ended: ${left}`);
        }
        workerEnded ??= left === null ? worker.terminate().then(()=>storeAsks.end())
            : byForce(run.end(worker.raw).catch(e=>{
                // Not gone: its rooms are its own, and none is given.
                if (e instanceof ThreadRunsOn)
                {
                    throw e;
                }
                return worker.terminate();
            }));
        await workerEnded;
    };
    /**
     * A slice out on a lost worker ends with the reason it went.
     * @param {string} reason @param {boolean} detached
     */
    const lose = (reason, detached)=>{
        if (!ready || closing || lost !== null)
        {
            return;
        }
        lost = reason;
        failed ??= reason;
        endWorker(detached).catch(error=>account.lost(
            `executor ${index} did not end: ${error?.message ?? error}`));
        bell.ring();
        if (!running)
        {
            tellGone();
        }
    };
    let detachedDuringClose = false;
    // A worker that fails to load or dies before it joined fails its attach. One that
    // dies after says nothing of its own: a slice out on it never ends, and the
    // process waiting on the bell waited for good with its thread. Its attach says it
    // gone in the run's memory either way.
    worker.onLost(reason=>{
        if (closing && workerEnded === null)
        {
            detachedDuringClose = true;
            signalStopped(state);
        }
        built.fail(new Error(reason));
        lose(reason, true);
    });
    const own = /** @type {Uint8Array} */ (host.block());
    // The two state blocks as words: an answer swaps them in place, so the
    // other executor's state is the process's for the handler and its own
    // goes back after, with no third copy of either in memory of our own.
    const ownWords = new Int32Array(own.buffer, own.byteOffset, own.length >> 2);
    const theirBase = host.executorBase(index);
    const theirBuffer = reaching(memory, theirBase + own.length);
    const theirBlock = new Uint8Array(theirBuffer, theirBase, own.length);
    const theirWords = new Int32Array(theirBuffer, theirBase, own.length >> 2);
    // The retired-instruction word in a block is the executor's, not the
    // thread's (`restoreBlockContext` leaves it where it is for the same
    // reason): swapped with the rest, the process's own count, folded in a
    // handler -- a frame presented inside another executor's call -- read the
    // other executor's word and jumped by its difference.
    const { counter, regs } = host.blockLayout();
    const counterWord = counter - regs >= 0 ? (counter - regs) >> 2 : -1;
    /** Swaps the two blocks but for the retired-instruction word. */
    const swap = ()=>{
        for (let i = 0; i < ownWords.length; i++)
        {
            if (i !== counterWord)
            {
                const word = ownWords[i];
                ownWords[i] = theirWords[i];
                theirWords[i] = word;
            }
        }
    };

    /**
     * Runs `handler` as if on this host, over the executor's block; answers the
     * reply's flags, what the handler did to the turn.
     *
     * @param {() => number | void} handler  answers flags of its own to add, if it has any
     */
    const answer = handler=>{
        swap();
        const halted = host.halted();
        const stopped = host.stopRequested();
        host.setHaltedFlag(0);
        host.setStopRequested(false);
        let flags = 0;
        try
        {
            flags = handler() ?? 0;
        }
        finally
        {
            flags |= (host.halted() ? Said.HALTED : 0) | (host.stopRequested() ? Said.STOPPED : 0);
            swap();
            host.setHaltedFlag(halted ? 1 : 0);
            host.setStopRequested(stopped);
        }
        return flags;
    };

    /** Whether a slice is out: started and its end not yet taken. */
    let running = false;
    /** Whether an answer halted or stopped the slice's thread: its end is coming, not yet taken. */
    let ending = false;
    /** What the slices taken so far retired, together. */
    const taken = { retired: 0 };
    /** Each of `WORK_WORDS` as last read, and what they came to, past a word's 2^32. */
    const told = WORK_WORDS.map(()=>({ word: 0, all: 0 }));
    /** The scheduler reads a slice before it starts another. @type {RemoteSlice} */
    const slice = { instructions: 0, halted: false, stopped: false, fault: null };
    /** What `step` runs its answers in, while it pumps the link. @type {(reply: () => void) => void} */
    let around = DIRECT;
    /** What an answer threw, thrown again from `step` once the executor is told. @type {unknown} */
    let thrown = null;
    /** The fault no handler took that the slice ends with, said before its end. @type {any} */
    let endFault = null;
    /**
     * Answers the executor with `handler` run inside `around`: the flags of the
     * reply. What it throws fails the executor's call, and `step` throws it too.
     *
     * @param {() => number} handler
     */
    const answerAround = handler=>{
        // The reply `around` runs is made once, the handler handed through
        // `answeringWith`: a crossing is answered thousands of times a second, and
        // two closures and their context each were garbage. `around` runs it
        // before it returns; an answer inside it puts its own handler back.
        const outer = answeringWith;
        answeringWith = handler;
        answered = 0;
        try
        {
            around(answerHandler);
        }
        catch (e){
            thrown ??= e;
            throw e;
        }
        finally
        {
            answeringWith = outer;
        }
        const flags = answered;
        ending ||= (flags & (Said.HALTED | Said.STOPPED)) !== 0;
        return flags;
    };
    /** The handler `answerAround` is answering with, and the flags it answered. */
    let answeringWith = /** @type {() => number} */ (()=>0);
    let answered = 0;
    const answerHandler = ()=>{
        answered = answer(answeringWith);
    };
    /** The trap a crossing raised, which `raiseTrapped` raises: one handler for every crossing. */
    let trapped = 0;
    const raiseTrapped = ()=>{
        host.raiseTrap(trapped);
        return 0;
    };
    /** A frame's bytes where they lie in the memory. @param {number} at @param {number} length */
    const frameView = (at, length)=>new Uint8Array(reaching(memory, at + length), at, length);
    /**
     * Its frames' page file asked by numbers (`FRAME_CALLS`), handed on so where the process's
     * takes them, else by the name and the view its keeper needs.
     *
     * @type {Record<string, (space: number, frame: number, generation: number, at: number,
     *     length: number) => number | void>}
     */
    const frameHandlers = {
        evict(space, frame, generation, at, length){
            const file = account.pageFile;
            const prefix = framesPrefix(space);
            return (file?.byFrame ? file.byFrame.evict(prefix, frame, generation, at, length)
                : file?.evict(frameName(prefix, frame, generation), frameView(at, length)))
                ? 1 : 0;
        },
        restore(space, frame, generation, at, length){
            const file = account.pageFile;
            const prefix = framesPrefix(space);
            return (file?.byFrame ? file.byFrame.restore(prefix, frame, generation, at, length)
                : file?.restore(frameName(prefix, frame, generation), frameView(at, length)))
                ? 1 : 0;
        },
        drop(space, frame, generation){
            const file = account.pageFile;
            const prefix = framesPrefix(space);
            file?.byFrame ? file.byFrame.drop(prefix, frame, generation)
                : file?.drop(frameName(prefix, frame, generation));
        },
    };
    // Two words a call each way: a slice's budget, answered with what it retired
    // and how it ended; a trap's value, answered with what the answer did to it.
    /** @type {import('@bottlify/cellar').Link} */
    let link;
    /** Its thread's, in the run's memory. @type {number} */
    let id;
    // Its values whose length no protocol bounds - a report, a record of the store - cross
    // in places of the run's memory (`linkSide`).
    const side = linkSide({ lost: detail=>account.lost(`executor ${index}: ${detail}`),
        handlers: { executor: {
            fault: (/** @type {any} */ record)=>answerAround(()=>(host.offerFault(record)
                ? Said.CLAIMED : 0)),
            // A held page this executor's thread found: waited out where the hold was made.
            held: (/** @type {number} */ address)=>(host.offerHeldPage?.(address)
                ? Said.CLAIMED : 0),
            room: (/** @type {number} */ bytes)=>account.room?.(bytes) ?? false,
            // Its frames' page file is the process's, a frame named by where it lies.
            evict: (/** @type {string} */ name, /** @type {number} */ at,
                /** @type {number} */ length)=>account.pageFile?.evict(name,
                frameView(at, length)) ?? false,
            restore: (/** @type {string} */ name, /** @type {number} */ at,
                /** @type {number} */ length)=>account.pageFile?.restore(name,
                frameView(at, length)) ?? false,
            drop: (/** @type {string} */ name)=>{
                account.pageFile?.drop(name);
            },
            // A cold body an image of the process is read from, brought back here.
            warm(/** @type {string} */ space, /** @type {string} */ key){
                const warmed = account.warm?.(space, key) ?? false;
                // Fetched again: answered once it is here or refused, which is looked at then.
                return typeof warmed === 'object'
                    ? warmed.then(()=>{
                        const now = account.warm?.(space, key) ?? false;
                        return typeof now === 'object' ? false : now;
                    }) : warmed;
            },
            departs: (/** @type {string} */ detail)=>account.departs?.(detail),
            lost: (/** @type {string} */ detail)=>{
                account.lost(detail);
            },
            known: (/** @type {Uint8Array} */ body, /** @type {number} */ n)=>{
                account.keepKnown?.(body, n);
            },
            brief: (/** @type {string} */ text)=>{
                // cold: a run under observation has it, every few seconds
                brief = { at: performance.now(), text };
            },
            refused: (/** @type {any} */ refusal)=>{
                account.refused(refusal);
            },
            ended: (/** @type {any} */ record)=>{
                endFault = record;
            },
            // Why it failed, said just before it closes its side.
            failed: (/** @type {string} */ message)=>{
                failed ??= message;
                lose(message, false);
            },
            built: ()=>built.settle(),
        }, frames: frameHandlers, store: storeAsks.handlers } });
    try
    {
        // A cold parent sends nothing. A warm one can pass the actual wasm
        // module beside the platform memory in the existing startup message.
        /** @param {import('../engine.js').WasmInterpreterModule | null} interpreter */
        const attach = interpreter=>run.attach(worker.raw, {
            extra: { engineUrl, memory, state: statePlaced, bell: bell.placed, unbroken,
                awaitedAnswers, posts, calls: callsModule, interpreter,
                paged: (account.pageFile ?? null) !== null,
                store: store !== null, cache: joined === null ? null : { shared: joined.shared },
                records: sharedRecords(store, joined), known: account.known ?? null,
                // Where its pages lie, and in a space its process's own range.
                // Its own opening of the run's memory is the one it joins with.
                config: { ...config, run: undefined, executor: index, ...room } },
            link: { capacity: LINK_BYTES, words: 2, bellA: bell.memory },
            handlers: side.handlers,
            calls: { words: (request, reply)=>{
                trapped = request[0] >>> 0;
                reply[0] = answerAround(raiseTrapped);
            }, onTellFailure: (e, target, method)=>account.lost(`executor ${index}: `
                + toldFailure(e, target, method)) } });
        const warm = host.compiledInterpreter?.() ?? null;
        try
        {
            ({ link, id } = await attach(warm));
        }
        catch (e){
            // A synchronous clone refusal delivered nothing. Cellar
            // withdrew the failed attachment, so the same worker can
            // receive the ordinary cold startup message.
            if (!warm || /** @type {any} */ (e)?.name !== 'DataCloneError')
            {
                throw e;
            }
            ({ link, id } = await attach(null));
        }
        account.thread?.(id);
        link = side.open(link);
        ready = true;
        // Its link is pumped here, not served: its `built` is handled as it comes.
        // A side that ended is pumped no more: a closed side refuses every call.
        while (!built.done())
        {
            await link.idleAsync(50, ()=>built.done() || link.closed());
            if (link.closed())
            {
                // What it told ahead of its close is read first: that it was built, and why it
                // failed since, which is then the loss of an executor there was.
                link.pump();
                built.done() || built.fail(new Error(failed ?? 'it closed its link'));
            }
        }
        await built.promise;
    }
    catch (e){
        // Its rooms stay taken where its thread runs on, and why it failed is said all the same.
        const runsOn = await endWorker(!ready).then(()=>false, over=>{
            if (over instanceof ThreadRunsOn)
            {
                account.lost(`executor ${index}: ${over.message}`);
                return true;
            }
            throw over;
        });
        if (!runsOn)
        {
            run.give(statePlaced.at);
            host.giveRoomOf?.(index);
        }
        throw Object.assign(new Error(`executor ${index}: ${failed ?? /** @type {any} */ (e)?.message ?? e}`,
            { cause: e }), { runsOn });
    }

    /**
     * Whether it is lost: its worker gone or failed, or its side of the link
     * closed - it failed, its word on the way - which is pumped no more, since a
     * closed side refuses every call.
     */
    const isLost = ()=>{
        if (lost === null && link.closed())
        {
            // Why, told just ahead of its close: read before it is lost, nothing else run.
            link.pump(FAILED_ONLY);
            lose(failed ?? 'it closed its link', false);
        }
        return lost !== null;
    };
    // An executor waits for the process's page file while it holds a frame busy (put out,
    // read back), and a thread of the process may wait for that very frame: every wait of
    // the process's thread answers what the executor asks of its account.
    const unserve = serveWhileWaiting(()=>{
        if (lost === null && !closing && !link.closed())
        {
            link.pump(ACCOUNT_ONLY);
        }
    }, { bell: bell.memory });
    const loans = translatorSender(link, worker);
    /**
     * What its worker answers on its link, between its runs of guest code. A slice out has its
     * side pumped by `step`; between slices nothing else does, so this pumps it, woken by the
     * bell every send to it rings.
     *
     * @template T @param {Promise<T>} asked @returns {Promise<T>}
     */
    const answerOf = async asked=>{
        const quit = { asleep: false, ended: false };
        let settled = false;
        const done = ()=>{
            settled = true;
            bell.quit(quit);
        };
        asked.then(done, done);
        for (;;)
        {
            if (settled)
            {
                return asked;
            }
            if (lost !== null || closing)
            {
                throw new Error(`executor ${index}: ${lost ?? 'closed'} before it answered`);
            }
            const seen = bell.rung();
            if (!running)
            {
                link.pump();
            }
            quit.ended = false;
            // cold: an answer asked for by a report, a stop or an opening.
            await bell.waitAsync(seen, Infinity, quit);
        }
    };
    const executor = {
        index,
        /**
         * Whether a slice is out -- or it can take none, its worker gone: a
         * scheduler holding its list for a turn finds it busy, not free.
         */
        busy: ()=>running || isLost(),
        /**
         * Whether an answer given to its slice halted or stopped the thread and
         * the slice's end has not been taken: the end is coming, and until it is
         * taken the thread's state is the executor's, not the process's.
         */
        ending: ()=>ending,
        /**
         * Starts a slice of at most `budget` instructions on the executor's
         * block, the thread it holds; `step` answers what it raises.
         *
         * @param {number} budget
         * @param {number} [thread]  its place, by word of the run's memory
         * @param {{ place: number, clock: number } | null} [sleeper]  by what its thread may be put
         *     to sleep there (`Word.SLEEPER`)
         */
        start(budget, thread = 0, sleeper = null){
            if (failed !== null)
            {
                throw new Error(`executor ${index}: ${failed}`);
            }
            if (running)
            {
                throw new Error(`executor ${index}: busy with a slice`);
            }
            running = true;
            state.store(Word.RETIRED, 0);
            state.store(Word.SLEPT, 0);
            state.store(Word.SLEEPER, sleeper === null ? 0 : sleeper.place);
            if (sleeper !== null)
            {
                state.store(Word.CLOCK, sleeper.clock);
            }
            link.request[0] = budget;
            state.view[Word.THREAD] = thread;
            stampUs(state.view, Word.GIVEN);
            try
            {
                link.sendWords();
            }
            catch (e){
                // Its side closed since the scheduler found it free: the slice ends
                // at the next step, as on a worker gone.
                if (!isLost())
                {
                    throw e;
                }
            }
        },
        /**
         * While the process waits for a guest critical section, answer only
         * memory requests. Leave traps, slice completion and failure reporting
         * to step. The scheduler supplies the same thread switch for faults.
         * @param {(reply: () => void) => void} answering
         */
        pumpMemory(answering){
            if (!running || ending || lost !== null || link.closed())
            {
                return 0;
            }
            const previous = around;
            around = answering;
            try
            {
                return link.pump(MEMORY_ONLY);
            }
            finally
            {
                around = previous;
            }
        },
        /**
         * Answers what the executor raised since the last step, if anything:
         * a trap or a fault, with `answering` run about the answer (the process
         * makes the executor's thread its current one there); the slice's end
         * as its record, once.
         *
         * @param {(reply: () => void) => void} [answering]
         * @returns {RemoteSlice | null}
         */
        step(answering = DIRECT){
            if (!running)
            {
                return null;
            }
            if (lost !== null)
            {
                // Its worker went: the slice ends here, with what the block holds.
                const instructions = executor.retiredSoFar();
                running = false;
                ending = false;
                taken.retired += instructions;
                tellGone();
                return { instructions, halted: false, fault: null, lost };
            }
            // Its traps and faults are answered here, by the link's handlers.
            around = answering;
            try
            {
                link.pump();
            }
            finally
            {
                around = DIRECT;
            }
            if (thrown !== null)
            {
                const e = thrown;
                thrown = null;
                throw e;
            }
            if (!link.answered())
            {
                // Its side closed under the slice: it ends now, as for a worker gone.
                return isLost() ? executor.step() : null;
            }
            running = false;
            slice.stopped = ending;
            ending = false;
            const instructions = link.answer[0] >>> 0;
            const flags = link.answer[1];
            const fault = (flags & Said.FAULTED) !== 0 ? endFault : null;
            endFault = null;
            taken.retired += instructions;
            slice.instructions = instructions;
            slice.halted = (flags & Said.HALTED) !== 0;
            slice.fault = fault;
            return slice;
        },
        /**
         * Runs a slice to its end, answering what it raises. It holds the event loop, by which
         * the word comes that a worker is gone: past `silentMs` with nothing rung it is over.
         *
         * @param {number} budget @param {number} [silentMs]
         * @returns {RemoteSlice}
         */
        runSlice(budget, silentMs = SILENT_MS){
            executor.start(budget);
            for (;;)
            {
                const seen = bell.rung();
                const ended = executor.step();
                if (ended !== null)
                {
                    return ended;
                }
                bell.wait(seen, silentMs);
                if (bell.rung() === seen)
                {
                    throw new Error(`executor ${index}: no word of its slice for ${silentMs} ms,`
                        + ' its worker gone or stuck');
                }
            }
        },
        /**
         * Runs `work` as if on this host, over the executor's block: how the
         * process puts a thread on it, or reads one off.
         *
         * @param {() => void} work
         */
        onBlock(work){
            answer(work);
        },
        /** The executor's block: the state of the thread it runs. */
        block: ()=>theirBlock,
        /** Its runs of guest code so far, odd while one is on (`Word.EPOCH`). */
        epoch: ()=>state.load(Word.EPOCH),
        /** Whether its thread sleeps there by itself, and how long it did in the slice out. */
        asleep: ()=>state.load(Word.ASLEEP) === 1,
        sleptMs: ()=>state.load(Word.SLEPT) / 1000,
        /** Has a thread that sleeps there look what became of its wait. */
        rouse(){
            running && lost === null && !link.closed() && link.tell('worker', 'rouse');
        },
        /** What the slice out has retired so far; 0 with none out (`Word.RETIRED`). */
        retiredSoFar: ()=>(running ? state.load(Word.RETIRED) >>> 0 : 0),
        /** The process's side of its link: what it sent, and the executor's sleeps it woke. */
        waits: ()=>link.figures(),
        /**
         * The processor it plays from its next slice, the one `cpuid` names
         * there (`Word.PLAYS`); undefined, its own.
         *
         * @param {number | undefined} processor
         */
        playProcessor(processor){
            state.store(Word.PLAYS, processor === undefined ? 0 : processor + 1);
        },
        /** What it has retired since it opened: the slices taken, and the one out so far. */
        retired: ()=>taken.retired + executor.retiredSoFar(),
        /**
         * What its interpreters or its translator did since it opened, at most a slice and
         * `FEED_MS` old. Zero in a build without diagnostics.
         *
         * @param {number} kind  one of `WORK_WORDS`
         */
        work(kind){
            const one = told[WORK_WORDS.indexOf(kind)];
            const word = state.load(kind) >>> 0;
            one.all += (word - one.word) >>> 0;
            one.word = word;
            return one.all;
        },
        /** What it said of itself at work, unasked: null where it is not to (`interpretedBy`). */
        // cold: for a report
        brief: ()=>(brief === null ? null : Object.assign(JSON.parse(brief.text),
            { agoMs: Math.round(performance.now() - brief.at) })),
        /**
         * Its translator's diagnostics, asked on its link.
         *
         * @param {boolean} [whole]  with what its regions are walked for, else its counts
         * @returns {Promise<Record<string, any> | null>}
         */
        diagnostics: (whole = true)=>answerOf(callInParts(link, 'worker', 'diagnostics', [whole])),
        /** What it ran since the last asking, and where most (`paceOver`). */
        paceOver: ()=>answerOf(link.call('worker', 'paceOver', [])),
        /**
         * Has it take the code at `list` (`enteredLately`) before a thread runs there, by whole
         * batches: the store answers one in some 40 ms however few are in it, and by sixteens a
         * game's thread waited 20 s for half its code. After `mostMs` the rest comes as it is met.
         *
         * @param {number[]} list @param {number} mostMs
         * @returns {Promise<{ listed: number, taken: number, refused: number, made: number }>}
         */
        async warm(list, mostMs){
            // Code is made by the state of the processor it is to run on, its stack's bounds and
            // its x87 precision: the thread's that runs now, as if it stood there already. Not over
            // one that does run there: it has a state of its own.
            if (!running)
            {
                theirBlock.set(host.block());
            }
            // cold: once an opening.
            return { listed: list.length / 2,
                // cold: the same.
                ...await answerOf(link.call('worker', 'warm', [list, mostMs])) };
        },
        lendTranslator: loans.lend,
        recallTranslator: loans.recall,
        /** The milliseconds its translator emitted on its own thread, ever. */
        translatedHere: ()=>state.load(Word.EMITTED),
        /** Why its worker went after it was ready, the process not ending it; null while it runs. */
        lost: ()=>lost,
        /**
         * Tells `listener` once if its worker goes after it was ready without the
         * process ending it (`close`), when nothing of the process's is on it any
         * more (a slice out on it ended by `step`); at once if that is so already.
         *
         * @param {(reason: string) => void} listener
         */
        onGone(listener){
            if (lost !== null && !running)
            {
                listener(lost);
                return;
            }
            goneListeners.push(listener);
        },
        /**
         * Ends the executor; resolved once its worker can no longer touch the
         * process's memory, which a later process may then be given. Rejected with Cellar's
         * `ThreadRunsOn` where its thread did not stop: nothing it had is given.
         * @returns {Promise<void>}
         */
        close(){
            if (closed === null)
            {
                closing = true;
                unserve();
                // What waits on the bell for it (`diagnostics`) waits no more.
                bell.ring();
                // Another worker's exit can be repaired before this one's identity is
                // fenced. Let this worker leave its locks before either repair needs them.
                closed = (async()=>{
                    if (workerEnded === null)
                    {
                        link.close();
                        await state.waitAsync(Word.STOPPED, 0);
                    }
                    await (workerEnded === null && !detachedDuringClose ? leave()
                        : endWorker(detachedDuringClose));
                    run.give(statePlaced.at);
                    host.giveRoomOf?.(index);
                })();
            }
            return closed;
        },
        /** What `diagnostics` would have said as it stopped; null before its close is over. */
        lastReport: ()=>lastReport,
        /** How the store's records this executor asked for crossed to it. */
        storeAnswers: ()=>({ ...storeAsks.counts }),
    };
    return executor;
}
