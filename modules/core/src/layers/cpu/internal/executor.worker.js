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

import '../../../system/last-words.js';
import { watchSleeps } from '../../../system/sleeps.js';
import { joinedSpace } from '../../cache/module.js';
import { createCorkHost, loadHostEngine } from './cork-host.js';
import { storeClient } from './store-relay.js';
import { readPieces, sentIfRoom } from './store-writes.js';
import { answersInParts } from '../../../system/answer-parts.js';
import { linkSide } from '../../../system/run-link.js';
import { STILL_LOOK, restAfter } from '../../../system/still-look.js';
import { portTranslator, translatorInbox } from '../../../system/translator-loans.js';
import { ANSWER_BOUNDS_US, Bell, FRAME_CALLS, MOST_OF_SET, Said,
    Word, framesPrefix, lookFor,
    signalStopped, sinceUs } from './executor-channel.js';
import { bufferReaching, joined, openDoorbell, openWords } from '@bottlify/cellar';
import { ASLEEP, Asked, awaitedAnswers } from './awaited-answers.js';
import { CALL_QUEUED, LONG, OTHERS_WAIT, WANTED_BACK, openPosts } from './posts.js';
import { linkedTo } from '../../../system/rust-module.js';
import { MACHINE_MS, UPTIME_MS, dueAfter } from '../../../system/guest-time.js';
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
 * @property {import('../../../system/placed-words.js').PlacedWords} [posts]  the calls it makes
 *     and does not wait for (`posts.js`)
 * @property {WebAssembly.Module | null} [calls]  what answers them (`calls.rs`)
 * @property {import('../../../system/placed-words.js').PlacedWords} [awaitedAnswers]  the
 *     process's table of what was waited long for
 * @property {import('../engine.js').WasmInterpreterModule | null} [interpreter]
 * @property {boolean} [store]  the process answers for the run's translation store
 * @property {boolean} [paged]  the process has a page file, which its frames go out to as well
 * @property {{ space: string, name: string } | null} [known]  the pieces in the run's cache that
 *     say what it translated in the program's last run
 * @property {string} [records]  its record prefix when held in the same cache
 * @property {import('../../cache/module.js').Joined | null} [cache]  the run's cache as
 *     the process joined this executor to it, where it reads the records put there
 */

/** How long the executor waits in place for the next slice before its event loop does. */
const IDLE_MS = 2;
/** The longest it goes from slice to slice without a turn of its event loop while something it
 * waits for comes by one: a translator's answer, a module compiled, a timer of its translator's. */
const YIELD_MS = 4;
/** And while nothing it knows of does. A turn holds the program for a tenth of a millisecond and
 * more, and in steady play 250 a second brought nothing. */
const QUIET_MS = 50;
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
 * The longest a chain goes without asking its translator for what its interpreters found hot, and
 * has slices made in wasm between: asked after every slice, a quantum of 40 µs, it took a twelfth
 * of a lone thread's time on its own executor. What is hot and worth it is asked for in the slice.
 */
const FEED_MS = 4;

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
 * Where the executor's time went since it started, in milliseconds: in slices (`slicesMs`, with
 * `answerWaitMs`, its waits there for the process's answers, and `inChainYieldMs`, its event loop's
 * turns), and waiting for the next one (`idleMs`). `ends` counts why its slices ended. By
 * `ANSWER_BOUNDS_US` and past the last, `answerWaits` counts the answers by how long each took, so
 * how many a look before a sleep (`lookFor`) would have caught, and `takenAfter` the slices by how
 * long after the process gave one (`Word.GIVEN`) it was taken here.
 */
const spent = { startedAt: 0, slicesMs: 0, answerWaitMs: 0, heldWaitMs: 0, faultWaitMs: 0,
    held: 0, idleMs: 0, slices: 0, traps: 0, posted: 0, sleeps: 0, sleptThrough: 0, sleptMs: 0,
    faults: 0, yieldMs: 0, feedMs: 0, asyncWaits: 0, inChainYieldMs: 0, inChainYields: 0,
    turnsBetween: 0,
    ends: { halted: 0, stopped: 0, faulted: 0, still: 0, released: 0, turned: 0, chained: 0 },
    answerWaits: new Array(ANSWER_BOUNDS_US.length + 1).fill(0), answerBoundsUs: ANSWER_BOUNDS_US,
    takenAfter: new Array(ANSWER_BOUNDS_US.length + 1).fill(0), takenAfterMs: 0 };

/** The longest a thread sleeps here by itself, in ms: the process may end a turn with everyone
 * asleep and its own clock to move, which it does for those it knows to wait. */
const SLEEP_MS = 20;
const INFINITE = 0xffffffff;
const WAIT_TIMEOUT = 0x102;
/** As many as a wait for a set has, or one more. */
const SET_ARGUMENTS = 4;
/** No address of a word. */
const NOWHERE = 1;
/** What is read of the guest's clock (`clock.rs`). */
const CLOCK_BYTES = (MACHINE_MS + 1) * 8;

/** What `answers` says where the call's answer is in its record, and where its thread is to sleep
 * (`calls.rs`). */
const [ANSWERED, SLEEPS, RESTS] = [1, 2, 3];
/** Where a 64-bit call's first arguments are at its trap, whose stub spends RDX. */
const LONG_ARGUMENTS = Object.freeze(['rcx', 'r11', 'r8', 'r9']);

/** The bucket of `ANSWER_BOUNDS_US` a wait is counted in. @param {number} us */
const underUs = us=>{
    let bucket = 0;
    while (bucket < ANSWER_BOUNDS_US.length && us > ANSWER_BOUNDS_US[bucket])
    {
        bucket++;
    }
    return bucket;
};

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

/** Where its time went. */
// cold: for a report
const spentNow = ()=>({ ...spent, wallMs: performance.now() - spent.startedAt,
    waits: waits?.figures() ?? null });

/** What its translator did and where its time went, for the process's account.
 * @param {boolean} [whole]  with what the regions are walked for */
const report = whole=>(running === null ? null : {
    ...executorAccount(whole ? running.corkDiagnostics() : running.corkFigures()),
    interpreterReused,
    leftInstructions: running.leftInstructions(),
    spent: spentNow(),
    storeRecords: { ...storeRelay?.counts } });

/**
 * Its side of the link to the process (`linkSide`): what the process asks of this worker
 * beside its slices, a report of a game's translator running to hundreds of KB.
 */
const inParts = answersInParts();
const side = linkSide({ handlers: { translator: loans.handlers, parts: inParts.handlers, worker: {
    diagnostics: async(/** @type {boolean} */ whole)=>inParts.answer(inGuest
        ? await new Promise(resolve=>{
            reportsAsked.push({ resolve, whole });
        }) : report(whole)),
    // In a slice too: a sum over what is kept of the slices before it.
    paceOver: ()=>running?.paceOver() ?? null,
    warm: (/** @type {number[]} */ list, /** @type {number} */ mostMs)=>warm(list, mostMs),
    // That it came is all it says (`sleeps`).
    rouse: ()=>{},
} }, lost: detail=>{
    if (opened !== null)
    {
        tellOpen(opened, 'executor', 'lost', [detail]);
    }
} });
/** How often regions asked for ahead are looked for, in ms: a batch takes some 40. */
const WARM_LOOK_MS = 10;
/** How many are out at once: a few batches. By all at once a batch waits for its slowest read. */
const WARM_AT_ONCE = 512;
/**
 * Takes the regions `list` names (`enteredLately`) before a thread runs them here, for `mostMs`
 * at most: how many are here, how many are not to be had, and the bytes of code made anew. One
 * not asked for by then comes as it is met.
 *
 * @param {number[]} list @param {number} mostMs
 * @returns {Promise<{ taken: number, refused: number, made: number }>}
 */
const warm = async(list, mostMs)=>{
    const host = /** @type {ReturnType<typeof createCorkHost>} */ (running);
    const until = performance.now() + mostMs;
    const told = { taken: 0, refused: 0, made: 0 };
    host.followProgram();
    /** Those out, as `list` has them. @type {number[]} */
    let out = [];
    /** @param {number} entry @param {number} top */
    const look = (entry, top)=>{
        const here = host.warm(entry, top);
        if (here === null)
        {
            out.push(entry, top);
        }
        else
        {
            told[here ? 'taken' : 'refused']++;
        }
    };
    /** Let go of between two looks, its memory is another's (`left`). */
    const isLeft = ()=>running !== host;
    for (let next = 0; !isLeft();)
    {
        const asked = out;
        out = [];
        for (let at = 0; at < asked.length; at += 2)
        {
            look(asked[at], asked[at + 1]);
        }
        for (; next < list.length && out.length < WARM_AT_ONCE * 2; next += 2)
        {
            look(list[next], list[next + 1]);
        }
        if (out.length === 0 || performance.now() >= until)
        {
            told.made = host.newCodeBytes();
            return told;
        }
        host.formPending();
        // cold: once an opening.
        await new Promise(resolve=>setTimeout(resolve, WARM_LOOK_MS));
    }
    return told;
};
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
async function serve({ engineUrl, config, memory, state: stateBuffer, bell, unbroken,
    awaitedAnswers: awaitedPlaced, posts: postsPlaced, calls: callsModule = null, store, paged,
    cache, records,
    interpreter, known = null }, here)
{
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
    const words = openWords(stateBuffer), bellWords = openWords(bell);
    const host = createCorkHost({ ...config, engine, memory, run: here,
        // cold: once an executor
        counted: { memory: /** @type {WebAssembly.Memory} */ (words.place.memory), state: words.view, epoch: Word.EPOCH, retired: Word.RETIRED, plays: Word.PLAYS,
            bell: bellWords.view, go: Bell.GO_ON },
        memoryRoom: (/** @type {number} */ bytes)=>across('room', [bytes]) === true,
        onMemoryRefused: (/** @type {any} */ refusal)=>{
            across('refused', [refusal]);
        },
        // Its frames go out and come back through the process's page file, where it has one: one
        // named where there is none had every wait for room try to put frames out to it.
        pageFile: paged !== true ? null : {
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
        onDeparture: (/** @type {string} */ detail)=>{
            across('departs', [detail]);
        },
        // cold: once an executor
        keepKnown: sentIfRoom((body, n)=>void across('known', [body, n]),
            // cold: once an executor
            detail=>void across('departs', [detail])),
        tellInterpreted: (/** @type {Record<string, any>} */ brief)=>{
            across('brief', [JSON.stringify(Object.assign(brief, { spent: spentNow() }))]);
        },
        // The images its process mapped are read here, where their files lie in the run's
        // cache; a cold body is brought back by the process, which reaches the keeper.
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
    // cold: once an executor
    known && cache && readPieces(joinedSpace(cache, known.space).space, known.name, host.knownCode);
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
    const routines = unbroken === undefined ? null : unbrokenTable(unbroken);
    // How long a wait looks before it sleeps: longer while the host has a core
    // to spare, which the slices out say (`Bell.RUNNING`).
    const look = lookFor(bellWords, /** @type {any} */ (globalThis).navigator?.hardwareConcurrency);
    calls.look = look;
    calls.interrupt = ()=>host.interruptProcess();
    waits = link;
    /**
     * A slice, or many until `slicesUntil` or something else is to be done, counted by the host
     * (`counted`).
     * @param {number} budget @param {boolean} many
     */
    const runSlices = (budget, many)=>{
        inGuest = true;
        const retired = host.runSlices(budget, many);
        inGuest = false;
        if (reportsAsked.length > 0)
        {
            for (const { resolve, whole } of reportsAsked.splice(0))
            {
                resolve(report(whole));
            }
        }
        return retired;
    };
    /** Says what its interpreters and its translator did so far (`WORK_WORDS`). */
    const tellWork = ()=>{
        if (import.meta.BOTTLIFY_DIAGNOSTICS === false)
        {
            return;
        }
        const counters = host.cork().counters();
        words.store(Word.INTERPRETED, host.interpretedSteps() | 0);
        words.store(Word.MODULES, counters.modules | 0);
        words.store(Word.TRANSLATED, counters.translateUs);
        words.store(Word.EXITS, counters.exits.untranslated + counters.exits.budget | 0);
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
            retired += runSlices(UNBROKEN_STEP, false);
        }
        return retired;
    };
    const awaited = awaitedPlaced === undefined ? null : awaitedAnswers(awaitedPlaced);
    /** A wait for the process's answer, in its own account. @param {number} asked  a trap, or of
     * `Asked` @param {number} ms */
    const noteWaited = (asked, ms)=>{
        const us = Math.round(ms * 1000);
        spent.answerWaitMs += ms;
        spent.answerWaits[underUs(us)]++;
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
        {
            awaited?.note(asked, us);
        }
    };
    const waitForAnswer = ()=>link.waitWords();
    const posts = postsPlaced === undefined ? null : openPosts(postsPlaced);
    const processBell = openDoorbell({ index: bell.at / 4 + Bell.RUNG,
        buffer: /** @type {SharedArrayBuffer} */ (bellWords.view.buffer) });
    const ring = (postsPlaced?.at ?? 0) / 4;
    const call = stateBuffer.at / 4 + Word.THREAD;
    /** Answers the call in the record by the table beside the ring, or has the process asked; the
     * sleep of a thread it put in a queue.
     * @type {Record<'answers' | 'sleeps_on' | 'sleep_ends', (...at: number[]) => number>} */
    const { answers, sleeps_on: sleepsOn, sleep_ends: sleepEnds } = callsModule === null
        ? { answers: ()=>0, sleeps_on: ()=>0, sleep_ends: ()=>0 }
        : /** @type {any} */ (linkedTo(here.memory, callsModule));
    /** A dword of the call being made, whole at 64 bits. @param {number} at  which argument
     * @param {number} to  where its two words go */
    const putArgument = (at, to)=>{
        const { view } = words;
        if (host.bits() === 64)
        {
            if (at === LONG_ARGUMENTS.length)
            {
                // The one past the registers, a dword: above the return address and their homes.
                const high = host.readRegHalf('rsp', true) >>> 0;
                view[to] = host.readU32(high * 2 ** 32 + (host.readRegHalf('rsp', false) >>> 0)
                    + 8 + at * 8);
                view[to + 1] = 0;
                return;
            }
            view[to] = host.readRegHalf(LONG_ARGUMENTS[at], false);
            view[to + 1] = host.readRegHalf(LONG_ARGUMENTS[at], true);
            return;
        }
        view[to] = host.readU32((host.readReg32('esp') >>> 0) + 4 + at * 4);
        view[to + 1] = 0;
    };
    /** The handles of the set the call waits for, where they are few. What cannot be read is no handle, and the process's to answer. */
    const putSet = ()=>{
        const { view } = words;
        const long = host.bits() === 64;
        const from = (view[Word.ARGUMENTS + 2] >>> 0)
            + (long ? (view[Word.ARGUMENTS + 3] >>> 0) * 2 ** 32 : 0);
        const count = Math.min(view[Word.ARGUMENTS] >>> 0, MOST_OF_SET);
        for (let at = 0; at < count; at++)
        {
            view[Word.SET + at] = host.readU32(from + at * (long ? 8 : 4));
        }
    };
    /** The sleep under way: until when, and since; and till when of the guest's time. */
    const sleep = new Float64Array(3);
    const isWanted = ()=>bellWords.load(Bell.GO_ON) !== 1;
    /** Where the word of queued calls lies, for a wait they end; 0 for one they do not, and
     * `NOWHERE` for one they do while it is not known. */
    let endedBy = 0;
    const isCalled = ()=>endedBy === NOWHERE || endedBy !== 0 && host.readU32(endedBy) !== 0;
    const isOver = ()=>isWanted() || sleepsOn(words.load(Word.SLEEPER)) === 0
        || isCalled();
    /** Asleep till its row says otherwise, its thread is wanted back or its time is over, serving
     * the process's asks as any wait does. */
    const sleepHere = ()=>{
        for (let now = sleep[1]; now < sleep[0] && !isOver(); now = performance.now())
        {
            link.idle(sleep[0] - now, isOver);
        }
    };
    /** How long from now a wait of `ms` of the guest's lasts: till the whole millisecond of its
     * clock it is over at (`dueAfter`), by the clock as the process last moved it.
     * @param {number} ms */
    const lastsFor = ms=>{
        const at = words.load(Word.CLOCK) * 4;
        const clock = clockAt?.byteOffset === at ? clockAt
            : clockAt = new Float64Array(bufferReaching(here.memory, at + CLOCK_BYTES), at,
                CLOCK_BYTES / 8);
        // Its moment is counted from 1970, as every thread can.
        const now = clock[UPTIME_MS]
            + Math.max(0, sleep[1] + performance.timeOrigin - clock[MACHINE_MS]);
        sleep[2] = dueAfter(now, ms);
        return sleep[2] - now;
    };
    /** @type {Float64Array | null} */
    let clockAt = null;
    /**
     * A wait, in whose objects' queues its thread is, slept through here: its answer is its
     * caller's. False where the process is to be asked, for as long as is left of it.
     * @param {number} last  which argument says how long
     * @param {number} timeout  what it answers where its time is over
     */
    const sleeps = (last, timeout)=>{
        const sleeper = words.load(Word.SLEEPER);
        const ms = words.view[Word.ARGUMENTS + last * 2] >>> 0;
        sleep[1] = performance.now();
        const lasts = ms === INFINITE ? Infinity : lastsFor(ms);
        sleep[0] = sleep[1] + Math.min(lasts, SLEEP_MS);
        words.store(Word.ASLEEP, 1);
        words.add(Word.EPOCH, 1);
        bellWords.add(Bell.RUNNING, -1);
        host.outsideFrames(sleepHere);
        bellWords.add(Bell.RUNNING, 1);
        words.add(Word.EPOCH, 1);
        words.store(Word.ASLEEP, 0);
        const handed = sleepEnds(ring, sleeper);
        host.timePassed();
        const slept = performance.now() - sleep[1];
        words.add(Word.SLEPT, Math.round(slept * 1000));
        const through = handed !== 0 || slept >= lasts;
        spent.sleeps++;
        spent.sleptMs += slept;
        posts?.slept(words.view[Word.TRAP], slept, through);
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
        {
            awaited?.note(ASLEEP + words.view[Word.TRAP], Math.round(slept * 1000));
        }
        if (through)
        {
            const answer = handed !== 0 ? handed - 1 : timeout;
            spent.sleptThrough++;
            host.bits() === 64 ? host.writeRegHalves('rax', answer, 0)
                : host.writeReg32('eax', answer);
            return true;
        }
        const go = bellWords.load(Bell.GO_ON);
        posts?.refused(isCalled() ? CALL_QUEUED : go === 1 ? LONG
            : go === 2 ? OTHERS_WAIT : WANTED_BACK);
        if (ms !== INFINITE)
        {
            // The process is asked for the rest of it. Beside the call: what its program gave it
            // is there to be seen in a thread that is stopped, as it gave it.
            words.view[Word.UNTIL] = sleep[2] | 0;
            words.view[Word.UNTIL + 1] = sleep[2] / 2 ** 32;
        }
        return false;
    };
    /** Whether the call of trap `value` was answered here, by the table of those that are
     * (`calls.rs`); else the process is asked. @param {number} value */
    const answered = value=>{
        const count = posts === null ? -1 : posts.argumentsOf(value);
        if (count < 0)
        {
            return false;
        }
        const { view } = words;
        view[Word.TRAP] = value;
        view[Word.ANSWER] = 0;
        for (let at = 0; at < count; at++)
        {
            putArgument(at, Word.ARGUMENTS + at * 2);
        }
        const isSet = count >= SET_ARGUMENTS;
        isSet && putSet();
        const said = answers(ring, call);
        if (said !== ANSWERED)
        {
            if (said !== SLEEPS && said !== RESTS)
            {
                const why = view[Word.ANSWER];
                why !== 0 && posts?.refused(why);
                return false;
            }
            // The Ex calls have one more, whether a queued call ends the wait.
            const last = said === RESTS ? 0 : isSet ? SET_ARGUMENTS - 1 : 1;
            endedBy = count > last + 1 && view[Word.ARGUMENTS + (last + 1) * 2] !== 0
                ? /** @type {NonNullable<typeof posts>} */ (posts).queuedAt() || NOWHERE : 0;
            return sleeps(last, said === RESTS ? 0 : WAIT_TIMEOUT);
        }
        host.bits() === 64
            ? host.writeRegHalves('rax', view[Word.ANSWER], view[Word.ANSWER + 1])
            : host.writeReg32('eax', view[Word.ANSWER]);
        if (/** @type {NonNullable<typeof posts>} */ (posts).waiting())
        {
            processBell.ring();
            calls.interrupt();
        }
        spent.posted++;
        return true;
    };
    host.onTrap((/** @type {number} */ value)=>{
        if (answered(value))
        {
            return;
        }
        const asked = performance.now();
        words.add(Word.EPOCH, 1);
        // The process's slice ends at its next back edge to answer (`afterSend`),
        // not at its next crossing or its end.
        link.request[0] = value;
        link.sendWords();
        host.outsideFrames(waitForAnswer);
        words.add(Word.EPOCH, 1);
        words.view[Word.UNTIL] = words.view[Word.UNTIL + 1] = 0;
        noteWaited(value, performance.now() - asked);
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
        noteWaited(Asked.HELD, ms);
        spent.heldWaitMs += ms;
        spent.held++;
        return (flags & Said.CLAIMED) !== 0;
    });
    host.onFault((/** @type {any} */ fault)=>{
        const asked = performance.now();
        const flags = host.outsideFrames(()=>link.ask('executor', 'fault', [fault]));
        const ms = performance.now() - asked;
        noteWaited(Asked.FAULT, ms);
        spent.faultWaitMs += ms;
        spent.faults++;
        return (flags & Said.CLAIMED) !== 0;
    });
    // Its host stands, its state block laid out: the process may put a thread on it.
    link.tell('executor', 'built', []);
    // Keep clock readings across waits without boxing them on every slice.
    const time = { idleFrom: 0, chained: 0, fedAt: 0, sliceEnd: 0, yieldFrom: 0,
        yieldedAt: performance.now(), lookedAt: 0 };
    spent.startedAt = time.yieldedAt;
    /** The slice the process put on it, null while none. @type {Int32Array | null} */
    let run = null;
    /** Whether a slice came or the link ended: no idle wait then. */
    const ready = ()=>{
        run = link.takeWords();
        return run !== null || link.closed();
    };
    /** What the loop goes on with after a wait. @type {'look' | 'take' | 'chain'} */
    let stage = 'look';
    /** Its looks for the slice to come, that slice's budget and what its chain retired. */
    let tries = 0;
    let retired = 0;
    let budget = 0;
    /** @returns {boolean} whether a slice came or the link ended: else `goOn` is called later */
    const found = ()=>{
        if (tries === 0)
        {
            time.idleFrom = performance.now();
        }
        run ??= link.takeWords();
        while (run === null && !link.closed())
        {
            if (tries++ === 0)
            {
                // The process mostly asks again soon after a slice's end, and a
                // wake through the event loop costs more: a short wait in place first.
                link.idle(IDLE_MS, ready);
            }
            else
            {
                // On the event loop, which goes on meanwhile: the translations the
                // runtime asked for come back through it.
                const end = link.idleThen(ready, awoken, failed);
                if (end === null)
                {
                    return false;
                }
                end !== 'handled' && waited();
            }
            run ??= link.takeWords();
        }
        tries = 0;
        return true;
    };
    const waited = ()=>{
        spent.asyncWaits++;
        time.yieldedAt = performance.now();
    };
    const awoken = ()=>{
        waited();
        goOn();
    };
    /** After a turn of the event loop, `from` when it began: how long it was. */
    const turned = (/** @type {number} */ from)=>{
        link.pump();
        time.yieldedAt = performance.now();
        return time.yieldedAt - from;
    };
    /** Whether the event loop is to have its turn. What came over the link is served without one.
     * @param {number} now */
    const loopDue = now=>{
        if (now - time.lookedAt < YIELD_MS)
        {
            return false;
        }
        time.lookedAt = now;
        if (now - time.yieldedAt >= QUIET_MS || host.awaits())
        {
            return true;
        }
        link.pump();
        return false;
    };
    const turnedBetween = ()=>{
        spent.yieldMs += turned(time.yieldFrom);
        spent.turnsBetween++;
        goOn();
    };
    const turnedInChain = ()=>{
        spent.inChainYieldMs += turned(time.sliceEnd);
        spent.inChainYields++;
        feed();
        goOn();
    };
    const feed = ()=>{
        if (time.sliceEnd - time.fedAt >= FEED_MS)
        {
            time.fedAt = time.sliceEnd;
            host.formPending();
            tellWork();
        }
    };
    const begin = (/** @type {Int32Array} */ slice)=>{
        budget = slice[0];
        run = null;
        time.chained = performance.now();
        const after = sinceUs(words.view, Word.GIVEN);
        spent.takenAfter[underUs(after)]++;
        spent.takenAfterMs += after / 1000;
        spent.idleMs += time.chained - time.idleFrom;
        spent.slices++;
        // A core of the host's taken from here to the slice's end, waits for the
        // process's answers included (`lookFor`).
        bellWords.add(Bell.RUNNING, 1);
        retired = 0;
        // Keep the thread while no other one waits. Yield between slices so
        // translations can land without a round trip through the process.
        time.fedAt = time.chained;
        still = false;
        stillRest = stillMissed = 0;
    };
    /** Whether the slice ended as its thread only waits for another's write, the slices till it is
     * looked at for that again, and how many the last look asked. */
    let still = false;
    let stillRest = 0;
    let stillMissed = 0;
    /** Whether the thread, a slice of it run out while another waits for an executor, only goes
     * round until one of them writes (`still-loop.js`): it is given up at once. */
    const lookStill = ()=>{
        if (host.halted() || host.stopRequested() || host.fault() !== null || --stillRest > 0
            || routines !== null && routines.inside(host.eip()))
        {
            return false;
        }
        const stands = host.standsStill(STILL_LOOK);
        retired += host.stillRan();
        stillMissed = stillRest = stands ? 0 : restAfter(stillMissed);
        return stands;
    };
    /** @returns {boolean} whether the chain ended: else `goOn` is called later */
    const chain = ()=>{
        for (;;)
        {
            host.slicesUntil[0] = Math.min(time.lookedAt + YIELD_MS, time.fedAt + FEED_MS,
                time.chained + CHAIN_MS);
            const ran = runSlices(budget, true);
            retired += ran;
            const go = bellWords.load(Bell.GO_ON);
            // Only while others wait for an executor: one wanted back is given up whatever it does.
            still = go === 2 && ran >= budget && lookStill();
            time.sliceEnd = performance.now();
            const end = host.halted() ? 'halted' : host.stopRequested() ? 'stopped'
                : host.fault() !== null ? 'faulted'
                    : still ? 'still' : go === 0 ? 'released'
                        : go === 2 && time.sliceEnd - time.chained >= HOLD_MS ? 'turned'
                            : time.sliceEnd - time.chained >= CHAIN_MS ? 'chained' : null;
            if (end !== null)
            {
                spent.ends[end]++;
                retired += end === 'released' || end === 'turned' || end === 'chained'
                    ? runOut() : 0;
                return true;
            }
            if (loopDue(time.sliceEnd))
            {
                link.bell.turnThen(turnedInChain);
                return false;
            }
            feed();
        }
    };
    const finish = ()=>{
        spent.slicesMs += performance.now() - time.chained;
        const fault = host.fault();
        if (fault !== null)
        {
            // Said before the slice's end, which carries only words.
            link.ask('executor', 'ended', [fault]);
            host.clearFault();
        }
        bellWords.add(Bell.RUNNING, -1);
        tellWork();
        link.reply[0] = retired;
        link.reply[1] = (host.halted() ? Said.HALTED : 0) | (fault !== null ? Said.FAULTED : 0)
            | (still ? Said.STILL : 0);
        // Answer before forming code so the process can schedule the next thread.
        link.answerWords();
        // The executor's own feed, as the process's is once a frame: what its
        // interpreters found hot is formed while it waits for the next slice.
        const feedFrom = performance.now();
        host.formPending();
        spent.feedMs += performance.now() - feedFrom;
        words.store(Word.EMITTED, Math.round(host.cork().translatedHere?.() ?? 0));
    };
    /** The loop until it waits: whether the link ended, no slice to come. */
    const step = ()=>{
        for (;;)
        {
            if (stage === 'look')
            {
                if (!found())
                {
                    return false;
                }
                stage = 'take';
                const now = performance.now();
                if (loopDue(now))
                {
                    // Even a steady stream of requests must let translations arrive.
                    time.yieldFrom = now;
                    link.bell.turnThen(turnedBetween);
                    return false;
                }
            }
            if (stage === 'take')
            {
                if (run === null)
                {
                    return true;
                }
                begin(run);
                stage = 'chain';
            }
            if (!chain())
            {
                return false;
            }
            finish();
            stage = 'look';
        }
    };
    /** @type {(value?: unknown) => void} */
    let ended = ()=>{};
    /** @type {(error: unknown) => void} */
    let failed = ()=>{};
    // One function goes on after every wait: an `await` makes promises and a context at each,
    // thousands of times a second.
    const goOn = ()=>{
        try
        {
            step() && ended();
        }
        catch (e){
            failed(e);
        }
    };
    await new Promise((resolve, reject)=>{
        ended = resolve;
        failed = reject;
        goOn();
    });
}

/** @param {(handler: (data: any) => void) => void} listen
 * @param {(data: any) => void} say  a message to the process, past the link */
function bind(listen, say){
    // Before its own listener: the process's attach is the first message (Cellar's `joined`).
    const watched = (/** @type {any} */ here)=>{
        const { sleeps, config } = here.extra;
        sleeps && watchSleeps(here, sleeps, 'executor', config.executor);
        return serve(here.extra, here);
    };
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
        here=>watched(here).catch(e=>{
            // Said on the link ahead of its close: the process reads why as it
            // finds the link closed.
            tellOpen(opened ?? here.parent, 'executor', 'failed', [errorText(e)]);
            here.parent.close();
        }).finally(()=>{
            // Its last account, the link closed: how a slice cut short by the end is counted.
            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && running !== null)
            {
                say({ type: 'report', report: report(false) });
            }
            signalStopped(openWords(here.extra.state));
        }),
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
    }, message=>scope.postMessage(message));
}
else
{
    const { parentPort, isMainThread } = await import('node:worker_threads');
    if (!isMainThread && parentPort)
    {
        bind(handler=>parentPort.on('message', handler),
            message=>parentPort.postMessage(message));
    }
}
