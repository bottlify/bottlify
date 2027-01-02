/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createCorkHost, loadHostEngine } from './internal/cork-host.js';
import { packStretch, stretchRecorder } from './internal/stretch.js';
import { DEFAULT_INITIAL_STACK, DEFAULT_THUNK_BASE, defaultMemorySize,
    DEFAULT_THUNK_CAPACITY, MAX_EXECUTORS, processorsFor } from './machine.js';
import { placeTsc } from './internal/tsc.js';
import { ThreadRunsOn, mayWait, openAccount } from '@bottlify/cellar';
import { codeNudgesMade, releasedCode } from './internal/gc-nudge.js';
import { NO_EXECUTOR_ROOM, createBell, createRemoteExecutor } from './internal/executor.js';
import { WORK_WORDS, Word } from './internal/executor-channel.js';
import { STORE_SPACE } from './internal/store-relay.js';
import { ASLEEP, AWAITED_WORDS, awaitedAnswers } from './internal/awaited-answers.js';
import { POST_WORDS, openPosts } from './internal/posts.js';
import { UNBROKEN_WORDS, unbrokenTable } from './internal/unbroken.js';
import { wholeAddress } from '../../system/address.js';
import { placeWords } from '../../system/placed-words.js';
import { createWriteClock } from './internal/write-clock.js';
import { engineContractProblem } from './engine.js';
import { createThunkTable, FORWARD_SAVE } from './internal/thunks.js';
import { describeFault, hostFault } from './internal/faults.js';
import {
    clearGeneralRegisters, contextStore, freshThreadFpu, releaseContext, setContextEflags,
    setContextLong, setStackOf, setThreadBase, stackOf,
} from './internal/context.js';
import { floatImages, restoreFloatImages } from './internal/fpu-image.js';
import {
    SAMPLE_TABLE, createSampleTable, creditSample, topSamples,
} from './internal/samples.js';
import { fileNameOf } from './internal/translation-store.js';
import { readWaited } from '../../system/waited.js';
import { pieceOf, readPieces } from './internal/store-writes.js';
import { hostFailure, isStackSpent } from '../../system/host-stack.js';

/**
 * The translator's zone of the tab's memory: its modules and their compiled
 * code, and the tables past the guest's RAM (entry hash, call stacks, page
 * flags) every executor keeps; the functions it emitted are the run's cache's,
 * counted under its budget. Cork is given
 * what is left of it after the tables (`cacheBytes`) and lets its coldest
 * modules go to stay under that.
 */
export const TRANSLATION_ZONE_BYTES = 256 * 1024 * 1024;

/**
 * What an executor's worker costs the tab while it stands: its JavaScript
 * engine, the translator's state in it, its compiled code (`roadmap/decisions.md` A245).
 */
const EXECUTOR_BYTES = 12 << 20;

/** How long after an executor found no pages for its tables one is asked for again: chosen, the
 * window by which a process's need of one is judged. */
const ROOMLESS_MS = 1000;

/**
 * Whether the tab's account has room for one more executor's worker, taken on
 * the process's holder where it has: without it the process runs its threads
 * on the executors it has.
 *
 * @param {{ memoryBudget: import('../cache/account.js').RunAccounts,
 *     memoryHolder?: number }} settings
 */
const executorRoom = settings=>openAccount(settings.memoryBudget.tab,
    { holder: settings.memoryHolder }).take(EXECUTOR_BYTES, 'engine');

/** How long a process gone waits for its space to end, and how often it asks. */
const SPACE_END_MS = 10_000;
const SPACE_LOOK_MS = 4;

/**
 * Waits for a process's space to end, asked at later turns: a page's thread may not block,
 * and a leave another space holds is over in its own time. Asked, as nobody tells: a thread
 * leaves its section by one store that wakes no one, and no one of the process is left to
 * settle. One that never ends keeps its range, which would be another process's while the
 * space still wrote it: a loss, said.
 *
 * @param {{ endSpace: () => boolean }} host @param {(detail: string) => void} loss
 * @param {number} [withinMs]
 */
export async function spaceEnded(host, loss, withinMs = SPACE_END_MS){
    const from = performance.now();
    while (!host.endSpace())
    {
        if (performance.now() - from >= withinMs)
        {
            loss(`a process gone keeps its memory: its space had not ended in ${withinMs} ms`);
            return;
        }
        await new Promise(done=>setTimeout(done, SPACE_LOOK_MS));
    }
}

/**
 * How a process says what it made that did not happen (`loss`): a divergence
 * of kind loss where the run takes them, else an error in its journal; and a
 * take of the run's accounts refused once its cache made what room it could, or
 * the translator's taken past it (`past`), as one (`memoryRefused`), whichever
 * executor's it was.
 *
 * @param {any} config  the layer's
 * @param {any} log  the log layer's api
 */
export function accountLosses(config, log){
    /** The tab's kinds (`createRunAccount`): a refusal of one is the tab's, not the machine's. */
    const TAB_KINDS = new Set(['engine', 'translation']);
    /** @param {string} detail */
    const loss = detail=>{
        if (config?.divergence)
        {
            config.divergence('cpu', detail, 'loss');
        }
        else
        {
            log.error('cpu', detail);
        }
    };
    /**
     * @param {{ kind: string, bytes: number, used: number, limit: number | null,
     *     past?: boolean }} refusal
     */
    const memoryRefused = refusal=>loss(refusal.past
        ? `the translator holds ${refusal.bytes} bytes past the tab's memory`
            + ` (${refusal.used} of ${refusal.limit} held): nothing was left to let go`
            + ' for code the program runs'
        : `the ${TAB_KINDS.has(refusal.kind) ? 'tab' : 'machine'}'s memory has no room for`
            + ` ${refusal.bytes} bytes of`
            + ` ${refusal.kind} (${refusal.used} of ${refusal.limit} held): refused, as a`
            + ' machine out of memory refuses it');
    return { loss, memoryRefused };
}

/** How many openings of executors a report names, the first of the run. */
const OPENINGS_KEPT = 32;

/** How long an executor may take the program's code before a thread is put on it all the same:
 * the rest comes as that one runs. */
const WARM_MOST_MS = 2000;
/** And before the thread that fills the process's own moves there (`codeOn`): it runs well where it
 * is, and each region it had to take as it met it stood in its frames. How long that holds. */
const WARM_MOVE_MS = 10_000, CODE_HOLDS_MS = 3000;

/**
 * The guest instructions the process's executor may retire without its
 * translator being fed (`feedTranslator`) before a slice's end feeds it: about
 * what a frame retires. A frame feeds it otherwise, and a program that
 * presents none - a console program, a setup, a compiler - was fed only while
 * its interpreter still met new code: once all of it was translated, the
 * translator's own steps (the calls sampled for their callees, the copies of
 * blocks translated code keeps leaving for, the relinks) never ran again.
 */
const FEED_INSTRUCTIONS = 2 ** 24;

/**
 * cpu - the guest CPU and the channel the guest calls us through.
 *
 * The only layer that knows which engine is underneath. Everything above it
 * talks about running, stopping, registers, physical memory and traps.
 */

/** @param {any[]} remotes @param {number} index */
const executorAt = (remotes, index)=>{
    for (let at = 0; at < remotes.length; at++)
    {
        if (remotes[at].index === index)
        {
            return remotes[at];
        }
    }
    return null;
};

/**
 * Each executor's epoch in its place of `counts`; one gone counts none, as one never there.
 * Asked at a buffer's every unmap, so by index: a `for of` makes an object a step.
 *
 * @param {{ index: number, epoch?: () => number }[]} remotes @param {number[]} counts
 */
export const epochsOf = (remotes, counts)=>{
    for (let at = 0; at < counts.length; at++)
    {
        counts[at] = 0;
    }
    for (let at = 0; at < remotes.length; at++)
    {
        counts[remotes[at].index] = remotes[at].epoch?.() ?? 0;
    }
    return counts;
};

/** @param {any[]} remotes */
const retiredBy = remotes=>{
    let total = 0;
    for (let i = 0; i < remotes.length; i++)
    {
        total += remotes[i].retired?.() ?? 0;
    }
    return total;
};

/**
 * A lost executor's block stays readable. Count it until it closes,
 * or the total would fall when its worker goes.
 * @param {{ host: any, remotes: any[], lostRemotes: any[], retiredClosed: number }} instance
 */
const retiredEverywhere = instance=>instance.host.instructionCount()
    + retiredBy(instance.remotes) + retiredBy(instance.lostRemotes) + instance.retiredClosed;

/** @param {any[]} remotes @param {number} kind */
const workBy = (remotes, kind)=>{
    let total = 0;
    for (let i = 0; i < remotes.length; i++)
    {
        total += remotes[i].work?.(kind) ?? 0;
    }
    return total;
};

/**
 * What the executors beside the process's own did of a kind (`WORK_WORDS`), those closed and
 * lost among them: a program's main thread may run on any of them.
 *
 * @param {{ remotes: any[], lostRemotes: any[], workClosed: Map<number, number> }} instance
 * @param {number} kind
 */
export const workBeside = (instance, kind)=>workBy(instance.remotes, kind)
    + workBy(instance.lostRemotes, kind) + (instance.workClosed.get(kind) ?? 0);

/** What a zone's pool says when nothing here can measure it. */
const NOT_MEASURED = 'not measured';

/**
 * The bytes a translator's runtime holds of its modules, as its diagnostics
 * say them (`heldBytes`: one that several executors run is counted by one of them).
 * A runtime that does not say is not measured, not zero.
 *
 * @param {any} figures  the runtime's diagnostics, or null
 * @returns {number | string}
 */
const translationHeld = figures=>(typeof figures?.heldBytes === 'number'
    ? figures.heldBytes : NOT_MEASURED);

/**
 * The JS heap one record's place in the store's index takes (its name, its
 * offset, length and session, the map's entry), and one region's module name
 * there: estimated, from 200 000 such entries weighed by a collected heap
 * on V8 14.6 (141 and 109 bytes; V8 12.4 213 and 181, Chrome's compressed
 * pointers fewer).
 */
const STORE_PLACE_BYTES = 141;
const STORE_NEED_BYTES = 109;

/**
 * What the translations' store holds of the heap, as its figures say: its
 * index, estimated from its counts, and the compiled modules it keeps alive
 * for the run's other threads. A store that gives no counts is not measured.
 *
 * @param {any} stats  the store's `stats()`, or null
 * @returns {Record<string, number | string>}
 */
export const storeHeld = stats=>({
    storeIndex: typeof stats?.records === 'number'
        ? stats.records * STORE_PLACE_BYTES + (stats.regionsWithModule ?? 0) * STORE_NEED_BYTES
        : NOT_MEASURED,
    ...typeof stats?.heldModules?.bytes === 'number'
        ? { storeModules: stats.heldModules.bytes } : {},
});

/**
 * The JS heap cork's state of a process takes beside its modules, estimated
 * from its counts (`stateBytes` of its diagnostics, by kind); a runtime that
 * does not count it is not measured.
 *
 * @param {any} figures  the runtime's diagnostics, or null
 * @returns {number | string}
 */
const translationState = figures=>(typeof figures?.stateBytes?.total === 'number'
    ? figures.stateBytes.total : NOT_MEASURED);

/**
 * What a process's cpu holds of the tab's memory, by zone (`memory-zones.js`):
 * the translator's tables past the guest's RAM and the modules each
 * executor's runtime holds; of the heaps, the translations' store's index of
 * its records and the modules it keeps, and the state each runtime keeps of
 * its regions, both estimated from counts. An executor not yet answered is
 * not measured.
 *
 * @param {any} instance
 * @param {any} cork  the process's own runtime's diagnostics, or null
 * @param {any} store  the store's figures where they were asked, null where not
 */
const bytesHeldOf = (instance, cork, store)=>{
    /** @type {Record<string, number | string>} */
    const translation = {
        tables: instance.host?.engineBytes?.() ?? NOT_MEASURED,
        modules: translationHeld(cork),
    };
    /** @type {Record<string, number | string>} */
    const heaps = { translationState: translationState(cork) };
    for (const remote of instance.remotes)
    {
        const figures = instance.remoteFigures.get(remote.index) ?? null;
        translation[`executor ${remote.index}`] = translationHeld(figures);
        heaps[`translationState ${remote.index}`] = translationState(figures);
    }
    return { translation,
        heaps: { ...heaps, ...instance.store ? storeHeld(store) : {} } };
};

/** The long-mode general registers, in the encoding's order. */
const LONG_REGISTERS = Object.freeze(['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi',
    'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15']);

/** Where each general register sits in a saved context, in the processor's own order. */
const REGISTER_INDEX = Object.freeze({
    eax: 0, ecx: 1, edx: 2, ebx: 3, esp: 4, ebp: 5, esi: 6, edi: 7,
});

/**
 * What this layer publishes as numbers, once a frame: the counters the
 * diagnostics table carries at the top level.
 */
export const CPU_COUNTERS = [
    'running', 'instructions', 'traps', 'trapCapacity', 'eip', 'trapCrossings',
    // What the host wrote into guest memory, all told: which of our own calls
    // wrote most is the memory layer's (`frameWriter`).
    'hostWrittenBytes',
    // Where the interpreter ran, rather than only how much of it there was.
    // `interpretedSteps` is a count with no address attached, and a frame that
    // lost twenty milliseconds to the interpreter cannot be acted on until the
    // code is named. These two are the frame's, not the run's: the slice that
    // interpreted most since they were last published, and the address that
    // slice began at -- which a reader turns into a module through the regions
    // table, the way it already does for the scheduler's heaviest slice.
    'frameInterpreted', 'frameInterpretedAt',
];
const FRAME_INTERPRETED = CPU_COUNTERS.indexOf('frameInterpreted');
// The translator's own figures, when one is attached: regions live, regions
// discarded by a write, and the share of retired instructions it ran.
const CORK_AT = FRAME_INTERPRETED + 2;
// Shares in parts per million, a time in nanoseconds (`log.metrics`).
CPU_COUNTERS.push('cork.regions', 'cork.invalidations', 'cork.sharePpm',
    // And the frame's own: the share of its instructions the translator ran,
    // the time it spent translating in it, the times translated code came
    // back to the host in it -- what a heavy frame is read against.
    'cork.frameSharePpm', 'cork.frameTranslateNs', 'cork.frameLeaves');
// The reports asked of the other executors' workers over their links, each a
// round trip there: what a reader of the run's memory never needs to ask.
const EXECUTOR_REPORTS = CPU_COUNTERS.length;
// And those of them its link refused, each said in its executor's row.
const EXECUTOR_REPORTS_REFUSED = EXECUTOR_REPORTS + 1;
CPU_COUNTERS.push('executorReports', 'executorReportsRefused');

/**
 * What this layer holds of the heaps, which no account counts (`memory-zones.js`),
 * as a reader of the run's memory finds it: the translator's state and its store's
 * index are estimated by walking them (`diagnostics`), too dear to keep as they
 * change, and another executor's state is in its worker, so each says not measured.
 */
export const CPU_HEAPS = ['translationState', 'translationStore', 'executors'];

/**
 * Another executor's row of the process's account, as its translator answered last, how long
 * ago, and the next report asked of it, unless one is out; it answers between its slices. One
 * refused is said in the row; one asked before and still out is `waiting`, with since when.
 *
 * @param {{ figures: any, remoteFigures: Map<number, any>, remoteAnswered: Map<number, number>,
 *     remoteUnanswered: Map<number, string>, remoteAsked: Map<number, number>,
 *     remoteWhole?: Map<number, number | null> }} instance
 * @param {any} remote @param {boolean} [whole]  with what its worker walks for, else its counts
 */
export function executorRow(instance, remote, whole = false){
    const { remoteAsked } = instance;
    const asked = remoteAsked.get(remote.index);
    const answered = whole ? instance.remoteWhole?.get(remote.index) ?? undefined
        : instance.remoteAnswered.get(remote.index);
    if (whole && answered === undefined)
    {
        instance.remoteWhole?.set(remote.index, null);
    }
    // Asked again only once it answered: looks more frequent than its answers would queue.
    if (asked === undefined)
    {
        instance.figures?.add(0, EXECUTOR_REPORTS, 1);
        remoteAsked.set(remote.index, performance.now());
        // A look at the counts while a whole report is wanted asks for that one.
        const all = whole || instance.remoteWhole?.get(remote.index) === null;
        remote.diagnostics(all).then((/** @type {any} */ value)=>{
            remoteAsked.delete(remote.index);
            instance.remoteAnswered.set(remote.index, performance.now());
            if (all)
            {
                instance.remoteWhole?.set(remote.index, performance.now());
            }
            // What a whole report walked for stays beside newer counts.
            const before = value === null ? null : instance.remoteFigures.get(remote.index);
            instance.remoteFigures.set(remote.index, all || !before ? value
                : { ...before, ...value });
            instance.remoteUnanswered.delete(remote.index);
        }, (/** @type {any} */ e)=>{
            remoteAsked.delete(remote.index);
            // A report its link refused is that report's, said in its row:
            // the executor and the run go on.
            instance.figures?.add(0, EXECUTOR_REPORTS_REFUSED, 1);
            // Its name and message: a stack says only where the answer was read.
            instance.remoteUnanswered.set(remote.index, `not answered: ${e instanceof Error
                ? `${e.name}: ${e.message}` : String(e)}`);
        });
    }
    const figures = instance.remoteFigures.get(remote.index);
    const unanswered = instance.remoteUnanswered.get(remote.index) ?? null;
    const out = `not answered yet: ${asked === undefined ? 'asked now, for the first time'
        : `asked ${Math.round(performance.now() - asked)} ms ago`},`
        + ` ${remote.busy?.() ? 'a slice out on it' : 'no slice out on it'}`;
    // What its slices retired is the process's to say, now, and
    // so is what the process's turns in their channel woke.
    const instructions = remote.retired?.() ?? null;
    const said = remote.waits?.() ?? null;
    return figures ? {
        index: remote.index,
        instructions,
        retired: figures.retired,
        translatedShare: figures.translatedShare,
        // Of `instructions`, by its words: known while a slice is out.
        interpreted: remote.work?.(Word.INTERPRETED) ?? null,
        regions: figures.regions,
        cacheHits: figures.cacheHits,
        cacheMisses: figures.cacheMisses,
        translateMs: figures.translateMs,
        workerBusyMs: figures.workerBusyMs,
        interpretedFrom: figures.interpretedFrom ?? null,
        // Why its own translator left code to its interpreter: the
        // process's figures say nothing of another executor's runtime.
        exitsByTarget: (figures.exitsByTarget ?? []).slice(0, 16),
        untranslatedBy: figures.untranslatedBy ?? null,
        refused: figures.refused ?? null,
        refusedWhy: figures.refusedWhy ?? null,
        spent: figures.spent,
        // How the store's records it asked for came to it: read in
        // the run's cache (`cacheHits`, `cachePut`) or copied across.
        storeRecords: figures.storeRecords ?? null,
        storeSent: remote.storeAnswers?.() ?? null,
        heldBytes: figures.heldBytes ?? null,
        evictions: figures.evictions ?? null,
        broughtBack: figures.broughtBack ?? null,
        // Its translator's whole account, as the process's own
        // `cork` above: what it formed, took from the store and left.
        cork: figures,
        said,
        // How old the figures above are, those walked for where the look is for the whole; and why
        // the last report asked was not answered, or that it is still out: they are the one before.
        answeredMsAgo: answered === undefined ? undefined
            : Math.round(performance.now() - answered),
        waiting: unanswered === null && (asked !== undefined || answered === undefined),
        unanswered: unanswered ?? (asked === undefined ? null : out),
        brief: remote.brief?.() ?? null,
    } : { index: remote.index, instructions, said, waiting: unanswered === null,
        brief: remote.brief?.() ?? null, answer: unanswered ?? out };
}

/**
 * The row an executor leaves when it is closed for having had no thread, or lost: what it
 * retired and why nothing newer is known of it, with what it said as it stopped, else the last
 * figures it answered, if any.
 *
 * @param {{ remoteFigures: Map<number, any> }} instance @param {any} remote
 * @param {string} [why]
 */
export function closedRow(instance, remote, why = 'closed, no thread on it any more'){
    const last = remote.lastReport?.() ?? undefined;
    const figures = last ?? instance.remoteFigures.get(remote.index);
    const answer = `${why}; ${figures === undefined ? 'never answered a report'
        : last ? 'as it stopped' : 'its last report is from before'}`;
    return { index: remote.index, closed: true, instructions: remote.retired?.() ?? null,
        said: remote.waits?.() ?? null, answer,
        ...figures === undefined ? {} : { retired: figures.retired, spent: figures.spent,
            cork: figures, unanswered: answer } };
}

/** The cpu layer's module for one graph; see `bringLayers`. */

/**
 * Whether the host's WebAssembly keeps every instance that imports a table
 * for as long as the table lives: V8 before 13 (Node.js 22) lists a table's
 * importers strongly, and each copies the table's dispatch entries, grown with
 * it. Every module cork instantiates imports its function table. Measured:
 * 2000 instances of a module importing an 8192-entry table hold 399 MB after
 * a collection on Node.js 22, 4 MB on 24 and 26 and in Chromium.
 */
function keepsTableImporters(){
    const v8 = globalThis.process?.versions?.v8;
    return typeof v8 === 'string' && Number(v8.split('.')[0]) < 13;
}
export function createCpuModule(){
    /**
     * The instance this module object made last, for `diagnostics()` and
     * `dispose()`. Every graph is given module objects of its own
     * (`bringLayers`), so a child's graph built beside its parent's has
     * its own and neither one's going reaches the other's.
     *
     * The module contract puts both on the module rather than on the api, so
     * something outside a `create()` call has to be able to see in. That is
     * the only reason this exists, and it holds a reference rather than the
     * state itself -- the machine, the stub table and the fault record
     * belong to the closure `create()` returns, so a second instance in one
     * realm cannot take the first one's machine, and its own `boot()` does
     * not see the first one's machine when it asks whether it has already
     * booted.
     *
     * @type {any}
     */
    let current = null;

    return {
        name: 'cpu',
        version: '0.1.0',
        requires: /** @type {readonly string[]} */ (['log', 'cache']),

        /**
         * @param {any} config
         * @param {import('../../system/contract.js').ScopedModuleHost} moduleHost
         * @returns {Promise<any>}
         */
        async create(config, moduleHost){
            const log = moduleHost.requireApi('log');
            // The run's cache, where a translation another executor of the process
            // asks for is put once and read there in place (`createRemoteExecutor`).
            const cache = moduleHost.requireApi('cache');
            const { loss, memoryRefused } = accountLosses(config, log);
            /** What the program asked and is done otherwise. @param {string} detail */
            const departs = detail=>{
                config?.divergence ? config.divergence('cpu', detail) : log.warn('cpu', detail);
            };

            /**
             * Who is told the guest's memory grew (`onGrow`), kept from before
             * the machine boots.
             *
             * @type {((held: number) => void)[]}
             */
            const growListeners = [];
            /**
             * Everything this instance owns, and whether it is still open.
             *
             * The calls an api hands out close over this object rather than over
             * module-level bindings, because `create()` may run more than once in
             * one realm -- a process replacement does, and the plan for more than
             * one machine in a worker needs two at once -- so each run keeps its
             * own machine, stub table and fault record. `host`/`thunks` double
             * as the "has this instance booted" flag: `boot()`'s "already
             * booted" refusal and every method that needs a running machine
             * read them, and only them, never a different instance's.
             *
             * @type {{ host: any, thunks: any, running: boolean, tableWritten: boolean,
             *          memorySize: number,
             *          worstInterpreted: number, worstInterpretedAt: number,
             *          lastFault: any, disposed: boolean,
             *          samples: ReturnType<typeof createSampleTable>,
             *          cork: import('./engine.js').Runtime | null,
             *          corkFrame: { instructions: number, retired: number, translateMs: number,
             *              leaves: number },
             *          faultHandler: ((fault: any) => boolean) | null,
             *          heldPageHandler: ((address: number) => boolean) | null,
             *          roomWaitHandler: (() => boolean) | null,
             *          unbackedHandler: ((address: number, end: number) => void) | null,
             *          guestClock: (() => number) | null, creditGuest: (() => void) | null,
             *          baseBlock: Uint8Array | null, baseView: DataView | null,
             *          stacks: [number, number][], backs: [boolean, number, number, string?][],
             *          lent: import('./engine.js').TranslatorPort[], remotes: any[], ready: any[],
             *          coded: WeakMap<any, { asked: boolean, at: number }>,
             *          sinceFeed: number,
             *          openExecutor: ((index: number) => Promise<any>) | null,
             *          opening: Map<number, Promise<void>>, unopened: Set<number>,
             *          roomlessUntil: number,
             *          bell: ReturnType<typeof createBell> | null,
             *          contexts: ReturnType<typeof contextStore>,
             *          placed: { run: import('@bottlify/cellar').MemoryHandle, at: number }[],
             *          unbroken: ReturnType<typeof unbrokenTable> | null,
             *          posts: ReturnType<typeof openPosts> | null,
             *          awaitedAnswers: ReturnType<typeof awaitedAnswers> | null,
             *          beforeTrap: ((crossing: boolean) => boolean | void) | null,
             *          afterTrap: (() => void) | null,
             *          awaited: (() => boolean) | null, noRoom: number,
             *          remoteFigures: Map<number, any>, remoteUnanswered: Map<number, string>,
             *          remoteAnswered: Map<number, number>,
             *          remoteAsked: Map<number, number>, remoteWhole: Map<number, number | null>,
             *          closedRows: Map<number, any>,
             *          executorsRefused: string | null,
             *          executorsLost: string[], executorsUnopened: string[], lostRemotes: any[],
             *          loss: (detail: string) => void,
             *          writes: { host: any, clock: ReturnType<typeof createWriteClock> } | null,
             *          ranAtOnce: number,
             *          closing: Map<number, Promise<void>>, retiredClosed: number,
             *          runsOn: boolean,
             *          workClosed: Map<number, number>,
             *          opened: Record<string, any>[],
             *          closedIdle: number, closedUnused: number,
             *          stretches: ReturnType<typeof stretchRecorder> | null,
             *          store: any, engine: any
             *          figures: import('@bottlify/cellar').Table | null }}
             */
            const state = {
                host: null, stretches: null, thunks: null, running: false, tableWritten: false,
                // Its counters in the run's memory (`CPU_COUNTERS`), once registered.
                figures: null,
                // The engine module once loaded: its `writeStackBounds` names a thread's stack.
                engine: null,
                // The guest RAM's ceiling, set with the settings below.
                memorySize: 0,
                // The translations' store the run gave, for its figures.
                store: null,
                worstInterpreted: 0, worstInterpretedAt: 0,
                lastFault: null, disposed: false,
                samples: createSampleTable(log.metrics.table('cpu', 'samples', SAMPLE_TABLE)),
                cork: null,
                remotes: [],
                ready: [],
                coded: new WeakMap(),
                // How an executor past the process's own is opened, those being
                // opened, and those that failed to open: opened when a thread
                // wants one (`wantExecutor`), not all at the start.
                openExecutor: null,
                opening: new Map(),
                unopened: new Set(),
                // Until when none is opened, the last asked for having found no room for its pages.
                roomlessUntil: 0,
                // Those closed while idle (`closeExecutor`) whose workers are still going:
                // one is opened again at its index only once its worker is gone.
                closing: new Map(),
                // When each was asked for and was open, on the clock the run's frames are
                // timed by: what opening one costs a frame is read beside them.
                opened: [],
                // How many were closed while idle, and what they retired, still the process's.
                closedIdle: 0,
                closedUnused: 0,
                retiredClosed: 0,
                // Whether a thread of an executor ran on after it was ended: it may write yet.
                runsOn: false,
                workClosed: new Map(),
                // The timer that closes idle executors, while any is open.
                bell: null,
                // What the process placed in the run's memory for its life, given back
                // once its executors are gone.
                placed: [],
                contexts: contextStore(config?.run,
                    config?.run ? undefined : cache.space('cpu/contexts')),
                // The routines no slice ends inside, as every other executor reads them:
                // placed once the process has others.
                unbroken: null,
                posts: null,
                awaitedAnswers: null,
                beforeTrap: null,
                afterTrap: null,
                // Whether another executor waits for this one's answer (`awaitedBy`).
                awaited: null,
                // How often the program came to code of its last run there was no room for.
                noRoom: 0,
                // The other executors' translator figures, as each last answered.
                remoteFigures: new Map(),
                // And when that was.
                remoteAnswered: new Map(),
                // Why the last report asked of each was not answered, where it was not.
                remoteUnanswered: new Map(),
                // When the first report still out was asked of each.
                remoteAsked: new Map(),
                // When each last answered whole, null while that is wanted (`executorRow`).
                remoteWhole: new Map(),
                // The rows of those closed or lost and not opened again (`closedRow`).
                closedRows: new Map(),
                // Why fewer executors run than were asked, if they do.
                executorsRefused: null,
                // The executors whose worker went while the process ran, and why,
                // and the executors themselves, whose blocks still hold the
                // thread each ran last.
                executorsLost: [],
                // Why each executor that did not open did not: its threads take
                // turns on the others, and a reading of the cpu says so.
                executorsUnopened: [],
                lostRemotes: [],
                loss,
                // The most other executors this run's threads ran on at once.
                ranAtOnce: 0,
                // The write watch over the host's page marks, made at the first watch.
                writes: null,
                faultHandler: null,
                heldPageHandler: null,
                roomWaitHandler: null,
                unbackedHandler: null,
                // The guest's clock once the kernel gives it (`useGuestClock`).
                guestClock: null,
                creditGuest: null,
                // The state block `threadBase` last read, and its view.
                baseBlock: null,
                baseView: null,
                // The translator's figures at the last frame, for the frame's own columns.
                corkFrame: { instructions: 0, retired: 0, translateMs: 0, leaves: 0 },
                // The threads' stacks the kernel named, for a host made after it did.
                /** @type {[number, number][]} */
                stacks: [],
                // What the guest was given and gave back before the host was made, in
                // order (`back`, `unback`): the host backs it as it is made.
                backs: [],
                // Translators a pool lent before the translator was up, taken once it is.
                lent: [],
                // What the process's executor retired since its translator was last fed.
                sinceFeed: 0,
            };
            /**
             * Once a frame, or at the end of a slice once the guest has run a
             * frame's worth with none presented (`FEED_INSTRUCTIONS`): the
             * pending batch is instantiated - never inside a slice.
             */
            const feedTranslator = ()=>{
                if (!state.cork)
                {
                    return;
                }
                state.sinceFeed = 0;
                // What the guest retired, published here as well as once a frame:
                // a load presents no frame for seconds, and a reader waits on it.
                frameCounters.set(0, 1, retiredEverywhere(state));
                // Always: the translator queues candidates of its own (the
                // addresses it keeps leaving for) between feeds.
                state.host.formPending();
            };

            const frameCounters = log.metrics.counters('cpu', CPU_COUNTERS);
            state.figures = frameCounters;
            // The run's accounts, named where they lie for a reader to open in place.
            if (config?.memoryBudget)
            {
                log.metrics.account('cpu', 'machine', config.memoryBudget.machine);
                log.metrics.account('cpu', 'tab', config.memoryBudget.tab);
            }
            const heaps = log.metrics.held('cpu', 'heaps', CPU_HEAPS);
            /** No executor past the process's own holds nothing; one that does is in its worker. */
            const executorsHeld = ()=>heaps.set('executors',
                state.remotes.length === 0 ? 0 : NOT_MEASURED);
            executorsHeld();
            log.metrics.onFrame(()=>{
                if (!state.host)
                {
                    return;
                }
                frameCounters.set(0, 0, state.running ? 1 : 0);
                frameCounters.set(0, 1, retiredEverywhere(state));
                frameCounters.set(0, 2, state.thunks ? state.thunks.size : 0);
                frameCounters.set(0, 3, state.thunks ? state.thunks.capacity : 0);
                frameCounters.set(0, 4, state.host.eip());
                frameCounters.set(0, 5, state.host.trapCrossings());
                frameCounters.set(0, 6, state.host.hostWrittenBytes());
                feedTranslator();
                if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
                {
                    const noRoom = state.cork?.knownCode?.noRoom?.() ?? 0;
                    noRoom > state.noRoom && log.note('code of the last run without room',
                        noRoom - state.noRoom);
                    state.noRoom = noRoom;
                }
                if (state.cork)
                {
                    const cork = state.cork.counters();
                    frameCounters.set(0, CORK_AT, cork.regions);
                    frameCounters.set(0, CORK_AT + 1, cork.invalidations);
                    frameCounters.set(0, CORK_AT + 2, cork.translatedShare * 1e6);
                    const leaves = cork.exits.untranslated + cork.exits.budget + cork.exits.trap
                        + cork.exits.halt + cork.exits.fault + cork.exits.stale
                        + (cork.exits.interpreted ?? 0);
                    const instructions = state.host.instructionCount();
                    const last = state.corkFrame;
                    const ran = instructions - last.instructions;
                    frameCounters.set(0, CORK_AT + 3,
                        ran > 0 ? (cork.retired - last.retired) / ran * 1e6 : 0);
                    frameCounters.set(0, CORK_AT + 4, (cork.translateMs - last.translateMs) * 1e6);
                    frameCounters.set(0, CORK_AT + 5, leaves - last.leaves);
                    last.instructions = instructions;
                    last.retired = cork.retired;
                    last.translateMs = cork.translateMs;
                    last.leaves = leaves;
                }
                frameCounters.set(0, FRAME_INTERPRETED, state.worstInterpreted);
                frameCounters.set(0, FRAME_INTERPRETED + 1, state.worstInterpretedAt);
                state.worstInterpreted = 0;
                state.worstInterpretedAt = 0;
            });
            const settings = {
                // Half a gigabyte, because that is the order a program of this era
                // expects once it starts loading its own data. Two different things
                // run out, and both of them here: the address space, since system
                // modules are placed a megabyte apart and a game's own libraries
                // are megabytes each, and the memory itself, since a title loads
                // its textures, models and sound into the heap and asks for
                // hundreds of megabytes of it.
                memorySize: config?.memorySize ?? defaultMemorySize(),
                // What the guest may be given in all: the RAM and the page file
                // (`CorkHostConfig.commitLimit`).
                commitLimit: config?.commitLimit,
                // A space as large as the RAM or larger (`CorkHostConfig.space`), each frame
                // of it given a frame of the RAM as the guest is given it.
                space: config?.space,
                // The run's memory: with `space`, its frames pages of it (`runMemoryOf`).
                run: config?.run,
                // The run's accounts every process of the run takes its
                // memory from (`createRunAccount`); none bounds only each.
                memoryBudget: config?.memoryBudget,
                startup: config?.startup,
                memoryHolder: config?.memoryHolder,
                guestCharge: config?.guestCharge,
                // The translator's module, imported at boot for `cork`.
                engineUrl: config?.engineUrl ?? null,
                // The executors' worker script: the file beside this one by default.
                executorWorker: config?.executorWorker ?? null,
                knownAs: config?.knownAs ?? 'a program',
                /** @type {import('./engine.js').EngineConfig} */
                cork: config?.cork ?? {},
                // Addresses below this are no-access; zero closes none.
                closedBelow: config?.closedBelow ?? 0,
                // Ranges past RAM a read finds where an untested one does.
                readThrough: config?.readThrough ?? [],
                // And below this nothing runs, whatever reads and writes the
                // range answers.
                noExecuteBelow: config?.noExecuteBelow ?? 0,
                trapPort: config?.trapPort ?? 0xb077,
                entryVector: config?.entryVector ?? 0x7000,
                initialStack: config?.initialStack ?? DEFAULT_INITIAL_STACK,
                // Low, so that everything between here and the initial stack
                // pointer belongs to the stack. A program linked for a megabyte
                // needs a megabyte below that pointer, and the stubs sitting in
                // the middle of that span would cap it at less.
                thunkBase: config?.thunkBase ?? DEFAULT_THUNK_BASE,
                // Sixteen thousand stubs. Every import of every library takes one,
                // and so does every method of every COM interface a program asks
                // for -- which is unbounded in principle and in the low thousands
                // in practice.
                thunkCapacity: config?.thunkCapacity ?? DEFAULT_THUNK_CAPACITY,
                librarySlots: config?.librarySlots ?? 0,
                // Executors of the process: the process's own thread, and each
                // past the first a worker running its threads at once with the
                // others (`internal/executor.js`); under cork, and with the atomic
                // variant, which more than one needs. The kernel gives them the
                // threads (`executors`). The program is told it has a processor
                // for each (`processorsFor`).
                executors: Math.min(MAX_EXECUTORS, Math.max(1, config?.executors ?? 1)),
                // Before which none is opened, for a run that measures what one costs.
                executorsFrom: performance.now() + (config?.executorsAfterMs ?? 0),
                // 64 for an x86-64 process (`roadmap/x64.md`): cork's long-mode
                // state block and interpreter.
                bits: config?.bits === 64 ? /** @type {64} */ (64) : /** @type {32} */ (32),
                // An image past 4 GiB in a 64-bit space: the block its code lies in.
                ...(config?.bits === 64 && config?.codeBase ? { codeBase: config.codeBase,
                    ...config.hostAlias ? { hostAlias: config.hostAlias } : {} } : {}),
            };
            // Kept: the kernel asks it at every turn.
            let processors = processorsFor({ executors: settings.executors });
            state.memorySize = settings.memorySize;
            state.store = settings.cork?.store ?? null;
            /** The translator, on its way while the other layers are made; `boot` waits for it. */
            const engineComing = !settings.engineUrl ? null
                : import(settings.engineUrl).then(async engine=>{
                    await loadHostEngine({ ...settings, engine });
                    return engine;
                });
            engineComing?.catch(()=>{});
            /**
             * The run's memory as the process places what its threads share in it, for
             * its life: each place given back once its executors are gone (`dispose`).
             */
            const forLife = {
                get memory(){
                    return runOf().memory;
                },
                /** @param {number} bytes
                 * @param {{ wait?: boolean, name?: string }} [options]  as the run's `place` */
                place(bytes, options){
                    const run = runOf();
                    const at = run.place(bytes, options);
                    if (at >= 0)
                    {
                        state.placed.push({ run, at });
                    }
                    return at;
                },
            };
            /** @returns {import('@bottlify/cellar').MemoryHandle} */
            const runOf = ()=>{
                if (settings.run === undefined)
                {
                    throw new Error('cpu: what the process\'s threads share lies in the run\'s'
                        + ' memory, and none was given (`run`)');
                }
                return settings.run;
            };
            // The process's executor waits on the others with Atomics.wait,
            // which a page's window may not call even where it shares memory
            // (`--coi` with the engine on the page's thread): one, said so.
            if (settings.executors > 1 && !mayWait())
            {
                state.executorsRefused = `${settings.executors} asked, 1 run: `
                    + 'the engine\'s thread may not block (a page\'s window)';
                settings.executors = 1;
                processors = processorsFor({ executors: 1 });
                log.warn('cpu', `executors: ${state.executorsRefused}`);
            }
            if (settings.executors > 1)
            {
                state.unbroken = unbrokenTable(placeWords(forLife, UNBROKEN_WORDS));
                // Off, every call is asked and waited for: what the posts are gated against.
                state.posts = config?.posts === false ? null
                    : openPosts(placeWords(forLife, POST_WORDS));
                state.awaitedAnswers = import.meta.BOTTLIFY_DIAGNOSTICS === false ? null
                    : awaitedAnswers(placeWords(forLife, AWAITED_WORDS));
            }

            const takePosts = ()=>(state.posts !== null && state.posts.waiting()
                ? state.posts.take() : 0);
            /** @type {(id: number) => void} */
            let dispatch = ()=>{};

            /** Every entry point that needs a running machine goes through this. */
            const started = ()=>{
                if (!state.host)
                {
                    throw new Error('cpu: boot() must be called before the guest can run');
                }
                return state.host;
            };

            const takeHostFault = ()=>{
                if (state.lastFault === null && state.host
                    && typeof state.host.fault === 'function')
                {
                    state.lastFault = state.host.fault();
                }
            };

            /**
             * Whether executor `index` is open, or opens once asked for: not past the process's
             * executors, where it failed to open, nor where there is no room for one.
             *
             * @param {number} index
             */
            const canOpen = index=>{
                if (state.openExecutor === null || state.disposed
                    || !(index >= 1 && index < settings.executors)
                    || state.unopened.has(index) || performance.now() < settings.executorsFrom)
                {
                    return false;
                }
                // No room for one is none for another, until some is let go of.
                return state.opening.has(index) || executorAt(state.remotes, index) !== null
                    || performance.now() >= state.roomlessUntil;
            };
            /** Takes `remote` out of the process's executors. @param {any} remote */
            const forget = remote=>{
                const others = (/** @type {any} */ one)=>one !== remote;
                state.remotes = state.remotes.filter(others);
                state.ready = state.ready.filter(others);
            };
            /**
             * Opens `remote` to threads once it has the code the program ran lately: a game's main
             * thread put on one with none interpreted for three seconds and stood in frames of
             * half a second to one and a half. Until then only the memory and the write clock
             * know of it, and what would run on it runs where it is. At once where nothing ran
             * yet, as at the start, and where cores are named: a thread bound to one waits for it.
             *
             * @param {any} remote @param {{ index: number, asked: number, open: number }} opening
             */
            const warmUp = (remote, opening)=>{
                const list = config?.takeCode === false || config?.eagerExecutors === true ? []
                    : state.host?.enteredLately?.() ?? [];
                const ready = (/** @type {Record<string, any>} */ told)=>{
                    if (!state.remotes.includes(remote))
                    {
                        return;
                    }
                    // cold: once an opening.
                    state.ready = [...state.ready, remote].sort((a, b)=>a.index - b.index);
                    if (state.opened.length < OPENINGS_KEPT)
                    {
                        // cold: once an opening.
                        state.opened.push({ ...opening, ready: performance.now(), ...told });
                    }
                };
                if (list.length === 0 || !remote.warm)
                {
                    ready({ listed: 0, taken: 0, refused: 0, made: 0 });
                    return;
                }
                remote.warm(list, WARM_MOST_MS).then(ready, (/** @type {any} */ error)=>
                    ready({ listed: list.length / 2, taken: 0, refused: 0, made: 0,
                        failed: String(error?.message ?? error) }));
            };
            /** @param {any} remote @param {{ asked: boolean, at: number }} known */
            const takeCode = async(remote, known)=>{
                known.asked = true;
                try
                {
                    // cold: once an opening.
                    await remote.warm(state.host.enteredLately(), WARM_MOVE_MS);
                }
                catch {
                    // Its executor went: no thread goes there.
                }
                known.asked = false;
                known.at = performance.now();
            };
            /**
             * Whether executor `index` has the code the program runs lately, for a thread about to
             * move there; where not known, it is asked to take it, and says so a while later.
             * @param {number} index
             */
            const codeOn = index=>{
                const remote = executorAt(state.ready, index);
                if (config?.takeCode === false || !remote?.warm
                    || state.host?.enteredLately === undefined)
                {
                    return true;
                }
                const known = state.coded.get(remote) ?? { asked: false, at: -Infinity };
                state.coded.set(remote, known);
                if (performance.now() - known.at < CODE_HOLDS_MS)
                {
                    return true;
                }
                if (!known.asked)
                {
                    takeCode(remote, known);
                }
                return false;
            };
            /**
             * Opens executor `index` in a worker of its own: a few hundred
             * milliseconds later it is among `executors`. A process opens them as
             * its threads want them -- a program of one thread none, every child
             * of a launcher none it does not use -- where each cost a worker, its
             * engine and its translator at the start.
             *
             * @param {number} index
             * @returns {boolean} whether it is open or opening (`canOpen`)
             */
            const wantExecutor = index=>{
                const open = state.openExecutor;
                const can = canOpen(index);
                if (can && open !== null && !state.opening.has(index)
                    && !executorAt(state.remotes, index))
                {
                    openNow(index, open);
                }
                return can;
            };
            /**
             * Apart from the question, asked at every turn: a function with callbacks in it
             * makes their shared variables an object as it is entered, wherever it leaves.
             *
             * @param {number} index @param {NonNullable<typeof state.openExecutor>} open
             */
            const openNow = (index, open)=>{
                // One closed while idle opens again once its worker can touch nothing.
                const closing = state.closing.get(index) ?? Promise.resolve();
                const asked = performance.now();
                state.opening.set(index, closing.then(()=>open(index)).then(remote=>{
                    state.closedRows.delete(index);
                    state.opening.delete(index);
                    if (state.openExecutor !== open)
                    {
                        // The process went while it opened.
                        return remote.close();
                    }
                    state.remotes = [...state.remotes, remote]
                        .sort((a, b)=>a.index - b.index);
                    warmUp(remote, { index, asked, open: performance.now() });
                    executorsHeld();
                    // Its worker gone without the process ending it (the tab's
                    // memory, a crash): no thread is placed on it again, the one
                    // out on it comes back with its slice's end (`lost`), and
                    // it is not opened again for this process.
                    remote.onGone?.((/** @type {string} */ reason)=>{
                        forget(remote);
                        executorsHeld();
                        // Its block stays the process's to read the thread off.
                        state.lostRemotes.push(remote);
                        state.unopened.add(index);
                        state.host?.executorGone?.(index);
                        state.closedRows.set(index, closedRow(state, remote,
                            `its worker went (${reason})`));
                        state.executorsLost.push(`executor ${index}: ${reason}`);
                        loss(`executor ${index}'s worker went (${reason}): its threads`
                            + ' run on the others, the one it ran from its last state');
                    });
                    return undefined;
                }, (/** @type {any} */ error)=>{
                    state.opening.delete(index);
                    state.runsOn ||= error?.runsOn === true;
                    if (error?.code === NO_EXECUTOR_ROOM)
                    {
                        state.roomlessUntil = performance.now() + ROOMLESS_MS;
                        return;
                    }
                    state.unopened.add(index);
                    const why = String(error?.message ?? error);
                    state.executorsUnopened.push(why);
                    log.warn('cpu', `executor ${index} did not open: ${why}`);
                }));
            };
            /**
             * At least `count` executors past the process's own open or opening,
             * the lowest first (`wantExecutor`), as many as there are.
             *
             * @param {number} count
             * @returns {number} how many are open or opening
             */
            const wantExecutors = (/** @type {number} */ count)=>{
                let have = state.remotes.length + state.opening.size;
                for (let index = 1; index < settings.executors && have < count; index++)
                {
                    if (!state.opening.has(index) && !state.unopened.has(index)
                        && !executorAt(state.remotes, index)
                        && wantExecutor(index))
                    {
                        have++;
                    }
                }
                return have;
            };
            /**
             * Closes executor `remote`, which runs no thread: its threads run on the
             * others, or on it again once a thread wants it (`wantExecutor`). What it
             * retired stays counted, its translator's lend goes back with it, and so
             * does the tab's room it took to open.
             *
             * @param {any} remote
             */
            const closeExecutor = remote=>{
                const index = remote.index;
                forget(remote);
                executorsHeld();
                state.closedIdle++;
                state.closedUnused += remote.retired() === 0 ? 1 : 0;
                state.retiredClosed += remote.retired();
                for (const kind of WORK_WORDS)
                {
                    state.workClosed.set(kind, (state.workClosed.get(kind) ?? 0)
                        + (remote.work?.(kind) ?? 0));
                }
                state.closedRows.set(index, closedRow(state, remote));
                state.remoteFigures.delete(index);
                state.remoteAnswered.delete(index);
                state.remoteWhole.delete(index);
                state.remoteUnanswered.delete(index);
                state.remoteAsked.delete(index);
                state.closing.set(index, remote.close().then(()=>{
                    remote.lastReport?.() && state.closedRows.set(index, closedRow(state, remote));
                    state.host?.executorGone?.(index);
                    openAccount(settings.memoryBudget.tab, { holder: settings.memoryHolder })
                        .give(EXECUTOR_BYTES, 'engine');
                }, (/** @type {any} */ error)=>{
                    // Its worker may still reach the memory: its place is not used again.
                    state.unopened.add(index);
                    state.runsOn ||= error instanceof ThreadRunsOn;
                    log.warn('cpu', `executor ${index} did not close: ${error?.message ?? error}`);
                }).finally(()=>state.closing.delete(index)));
            };
            /**
             * Lets executor `index` go where no thread runs on it: the scheduler's word that it
             * is spare (`executor-need.js`).
             *
             * @param {number} index
             * @returns {boolean} whether it goes
             */
            const releaseExecutor = index=>{
                const remote = executorAt(state.remotes, index);
                if (!remote || remote.busy())
                {
                    return false;
                }
                closeExecutor(remote);
                return true;
            };
            /**
             * The most of the process's other executors its threads ran on at once, for the
             * report (the scheduler's count).
             *
             * @param {number} count
             */
            const ranOnExecutors = (/** @type {number} */ count)=>{
                state.ranAtOnce = Math.max(state.ranAtOnce, count);
            };

            /**
             * @param {any} [into]  the thread's last record, written over: a record
             *     is its thread's alone
             */
            const captureCurrentContext = into=>state.contexts.capture(started(), into);

            const activeFpu = ()=>started().fpu();
            const fpu = {
                /** @param {number} value */
                setResult: value=>activeFpu().setResult(value),
                /** @param {number} low @param {number} high */
                setWords: (low, high)=>activeFpu().setWords(low, high),
                /** @param {number} index */
                getWords: index=>activeFpu().getWords(index),
                /** @param {number} index */
                get: index=>activeFpu().get(index),
                pop: ()=>activeFpu().pop(),
                depth: ()=>activeFpu().depth(),
                controlWord: ()=>activeFpu().controlWord(),
                /** @param {number} word */
                setControlWord: word=>activeFpu().setControlWord?.(word),
                statusWord: ()=>activeFpu().statusWord?.() ?? 0,
                clearExceptions: ()=>activeFpu().clearExceptions?.(),
                // SSE's control and status register, the running thread's.
                mxcsr: ()=>started().readMxcsr() >>> 0,
                /** @param {number} word */
                setMxcsr: word=>started().writeMxcsr(word >>> 0),
                /**
                 * FNSAVE's and FXSAVE's images of a thread's x87 and SSE state
                 * (`fpu-image.js`): a stopped thread's from its context, the
                 * running thread's with none given.
                 *
                 * @param {any} [context]
                 */
                images: context=>floatImages(context ?? liveState()),
                /**
                 * Puts images back: into a stopped thread's context, or into
                 * the running thread with null.
                 *
                 * @param {any} context
                 * @param {import('./internal/fpu-image.js').FloatImages} images
                 */
                restore: (context, images)=>restoreFloatImages(context ?? liveState(), images),
            };
            /** The running thread's state block and its layout, live. */
            const liveState = ()=>{
                const host = started();
                return { block: host.block(), layout: host.blockLayout() };
            };

            // Memory registers its active call before or after boot.
            const trace = settings.cork.watchWrites?.length ? {
                writer: /** @type {() => string | null} */ (()=>null),
                overlaps: (/** @type {number} */ at, /** @type {number} */ length)=>
                    started().traced(at, length),
                write: (/** @type {number} */ at, /** @type {number} */ length,
                    /** @type {string} */ name, /** @type {() => boolean} */ store)=>
                    started().traceWrite(at, length, name, store),
            } : null;
            current = state;
            /**
             * The clock of the program's writes over one machine. Apart from `watchWrites`, which
             * every draw asks: JavaScriptCore makes the scope of a closure at each call.
             *
             * @param {any} host
             */
            const writeClockOf = host=>{
                /** @type {number[]} */
                const epochCounts = [];
                return createWriteClock({
                    // Every page, where the engine cannot say which.
                    take(first, last, out){
                        const count = host.takeWrites(first, last, out);
                        if (count !== null)
                        {
                            return count;
                        }
                        for (let page = first; page <= last; page++)
                        {
                            out[page - first] = page;
                        }
                        return last - first + 1;
                    },
                    // One list, filled again: the clock reads it at once.
                    epochs: ()=>epochsOf(state.remotes, epochCounts),
                }, forLife);
            };

            return {
                ...(trace ? { writeTrace: trace } : {}),
                layout: {
                    entryVector: settings.entryVector,
                    initialStack: settings.initialStack,
                    thunkBase: settings.thunkBase,
                    // Room for every stub this process will ever take, not just the
                    // ones taken before the table was first written.
                    thunkCapacity: settings.thunkCapacity,
                    // What anything placing an image has to fit inside. A base
                    // chosen without it is a guess about how much memory the
                    // machine was given, and a wrong guess writes past the end.
                    // Cork allocates its state block and tables beside the guest's
                    // full RAM, so nothing is carved out of it. A space larger than the
                    // RAM is what an image fits inside.
                    memorySize: settings.space ?? settings.memorySize,
                },

                /**
                 * Starts the selected engine.
                 *
                 * Separate from `create` on purpose: building the module graph should
                 * be cheap and should not load an engine, so that a consumer can
                 * inspect a build -- or run one with the guest never started --
                 * without paying for one.
                 *
                 * Throws if *this instance* has already booted. A different
                 * instance that has booted -- the one a process replacement is
                 * retiring, say -- has no bearing on this one: each keeps its own
                 * machine, and only its own.
                 *
                 * The translator module named by `engineUrl` supplies the host's own
                 * memory and runtime.
                 */
                async boot(){
                    if (state.host)
                    {
                        throw new Error('cpu: already booted');
                    }
                    state.lastFault = null;
                    if (engineComing === null)
                    {
                        throw new Error('cpu: engine "cork" needs an engineUrl');
                    }
                    const engineModule = await engineComing;
                    state.engine = engineModule;
                    const problem = engineContractProblem(engineModule, settings.engineUrl);
                    if (problem)
                    {
                        throw new Error(problem);
                    }
                    const several = settings.executors > 1;
                    if (keepsTableImporters())
                    {
                        log.warn('cpu', 'this host\'s WebAssembly (V8 before 13, Node.js 22)'
                            + ' keeps every module that imports a table while the table lives:'
                            + ' every module the translator made stays, and memory grows with'
                            + ' all the code the run ever translated. Node.js 24 or later lets'
                            + ' them go.');
                    }
                    const hostConfig = {
                        memorySize: settings.memorySize,
                        ...settings.commitLimit === undefined ? {}
                            : { commitLimit: settings.commitLimit },
                        ...settings.space === undefined ? {} : { space: settings.space },
                        ...settings.run === undefined ? {} : { run: settings.run },
                        trapPort: settings.trapPort,
                        entryVector: settings.entryVector,
                        initialStack: settings.initialStack,
                        thunkBase: settings.thunkBase,
                        // The translator stops forming while another executor waits for
                        // this one's answer (`awaitedBy`).
                        cork: { ...settings.cork,
                            ...several ? { atomic: true,
                                awaited: ()=>state.awaited?.() === true } : {} },
                        closedBelow: settings.closedBelow,
                        readThrough: settings.readThrough,
                        noExecuteBelow: settings.noExecuteBelow,
                        executors: settings.executors,
                        // One time-stamp counter for every executor (`useGuestClock`).
                        ...(several ? { tsc: placeTsc(forLife) } : {}),
                        translationZone: TRANSLATION_ZONE_BYTES,
                        // The machine's memory: each executor's translations held on
                        // the process's holder, given back with it.
                        memoryBudget: settings.memoryBudget,
                        memoryHolder: settings.memoryHolder,
                        guestCharge: settings.guestCharge,
                        bits: settings.bits,
                        ...(settings.codeBase ? { codeBase: settings.codeBase,
                            ...settings.hostAlias ? { hostAlias: settings.hostAlias } : {} }
                            : {}),
                    };
                    /**
                     * A body of the run's cache an image's frame is filled from, brought
                     * back for the thread that faulted on it: a cold one now, one no
                     * longer there asked of whoever makes it (`cache.bring`), for a later
                     * slice, or why it cannot be had. An executor asks it across its link
                     * (`createRemoteExecutor`).
                     *
                     * @param {string} space @param {string} key
                     */
                    const warmBody = (space, key)=>{
                        if (readWaited(cache.space(space), key, ()=>true) === true)
                        {
                            return true;
                        }
                        return cache.bring(space, key) ?? false;
                    };
                    /**
                     * The same, waited for here where another thread fetches it (a process
                     * in a worker, its bundle the run's thread's): a host call that touches
                     * the body cannot end its slice to wait. Null where this thread's event
                     * loop fetches it, nothing asked.
                     *
                     * @param {string} space @param {string} key
                     */
                    const bringBody = (space, key)=>{
                        const here = ()=>readWaited(cache.space(space), key, ()=>true) === true;
                        return here() || (cache.bringNow(space, key) ? here() : null);
                    };
                    /** What each executor of the program translated in its last run, and in this
                     * one for the next (cork's `known-code.js`): in the run's cache by the bottle,
                     * the program and the executor. */
                    const knownIn = `code/${hostConfig.cork?.bundleId}`;
                    const knownBodies = cache.space(knownIn, { disk: 'kept' });
                    const here = ()=>true;
                    const knownOf = (/** @type {number} */ index)=>`${settings.knownAs}/${index}`;
                    /** Where an executor's worker reads its own, brought back here; null for none.
                     * @param {number} index */
                    const knownAt = index=>(readPieces(knownBodies, knownOf(index), here) > 0
                        // cold: once an executor
                        ? { space: knownIn, name: knownOf(index) } : null);
                    let knownRefused = false;
                    /** @param {number} index @param {Uint8Array} body @param {number} n */
                    const keepKnown = (index, body, n)=>{
                        const kept = knownBodies.put(pieceOf(knownOf(index), n), body);
                        kept && config?.kept?.();
                        kept || knownRefused || departs('the cache has no room for what this run'
                            + ' translated: some of it is not kept for the next');
                        knownRefused ||= !kept;
                        return kept;
                    };
                    state.host = createCorkHost({ ...hostConfig, engine: engineModule,
                        // cold: once a process
                        keepKnown: (/** @type {Uint8Array} */ body, /** @type {number} */ n)=>
                            keepKnown(0, body, n),
                        ...(trace ? { writer: ()=>trace.writer() } : {}),
                        startup: settings.startup,
                        // Cold bodies of the run's cache let go for a take that
                        // does not fit; one refused even so is a loss. An
                        // executor asks both across its link (`createRemoteExecutor`).
                        memoryRoom: cache.room, onMemoryRefused: memoryRefused,
                        // A space's cold frames go to the run's cache (`pageFile`), and
                        // an image mapped from a file is read where it lies there.
                        pageFile: cache.pageFile, onLoss: loss, onDeparture: departs,
                        onRunLeft: (/** @type {string} */ detail)=>log.warn('cpu', detail),
                        onNoTables: (/** @type {string} */ detail)=>log.warn('cpu', detail),
                        onStacksTested: (/** @type {string} */ detail)=>log.warn('cpu', detail),
                        onHashFull: (/** @type {string} */ detail)=>log.warn('cpu', detail),
                        onStands: (/** @type {string} */ detail)=>log.warn('cpu', detail),
                        onSpace: config?.outlived?.space,
                        whileOutside: config?.whileOutside,
                        cacheSpace: (/** @type {string} */ name, /** @type {any} */ options)=>
                            cache.space(name, options), warmBody,
                        bringBody, needBodies: cache.need });
                    // cold: once a process
                    readPieces(knownBodies, knownOf(0), state.host.knownCode);
                    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && config?.stretch === true)
                    {
                        // What a bare host is made as to play it (`playStretch`).
                        const { memorySize, space, trapPort, entryVector, initialStack, thunkBase,
                            closedBelow, noExecuteBelow, bits, codeBase } = hostConfig;
                        state.stretches = stretchRecorder(state.host, engineModule, {
                            memorySize, space, trapPort, entryVector, initialStack, thunkBase,
                            closedBelow, noExecuteBelow, bits, codeBase,
                            // The routines the translator knows count as one instruction.
                            routines: hostConfig.cork.helpersAlso?.map(routine=>({ ...routine,
                                code: Array.from(routine.code) })) });
                    }
                    for (const listener of growListeners)
                    {
                        state.host.onGrow?.(listener);
                    }
                    if (several)
                    {
                        // What crosses to a worker is data: the translation store
                        // stays with the process's own executor, and another one's
                        // translator asks it through here (`createRemoteExecutor`),
                        // so a warm start is warm on every executor; anything else
                        // callable stays. The doorbell is the process's link's, rung
                        // for the process's own batches. A run's pool lends
                        // translators to the process's own executor alone
                        // (`translators: 0`): another one waiting for a lend would
                        // interpret all but what it emits inline while it loads, so it
                        // opens a translator of its own.
                        const cork = Object.fromEntries(Object.entries(hostConfig.cork)
                            .filter(([key, value])=>key !== 'store' && key !== 'doorbell'
                                && typeof value !== 'function'));
                        // Where the pool lends this process's executors workers
                        // too (`executorTranslators`), each waits for its lend,
                        // emitting on its own thread meanwhile, as the process's
                        // own executor does.
                        /** @type {{ add: (index: number, reach: any) => void,
                         *     remove: (index: number) => void } | null} */
                        const lending = cork.translators === 0
                            ? config?.executorTranslators ?? null : null;
                        if (cork.translators === 0 && lending === null)
                        {
                            cork.translators = 1;
                        }
                        const bell = createBell(forLife);
                        state.bell = bell;
                        const host = state.host;
                        const openOne = (/** @type {number} */ index)=>createRemoteExecutor({ host, index,
                            engineUrl: settings.engineUrl, bell, run: settings.run,
                            ...(settings.executorWorker
                                ? { workerUrl: new URL(settings.executorWorker) } : {}),
                            unbroken: state.unbroken?.placed,
                            awaitedAnswers: state.awaitedAnswers?.placed,
                            posts: state.posts?.placed, calls: state.posts?.rust() ?? null,
                            store: hostConfig.cork?.store ?? null,
                            cache: { join: cache.join, space: cache.space(STORE_SPACE) },
                            account: { room: cache.room, refused: memoryRefused,
                                pageFile: cache.pageFile, lost: loss, departs, warm: warmBody,
                                thread: config?.outlived?.thread,
                                known: knownAt(index),
                                // cold: once an executor
                                keepKnown: (/** @type {Uint8Array} */ body,
                                    /** @type {number} */ n)=>keepKnown(index, body, n) },
                            storeFailed: loss,
                            config: { ...hostConfig, cork } }).then(remote=>{
                            if (lending === null)
                            {
                                return remote;
                            }
                            lending.add(index, {
                                lend: (/** @type {MessagePort} */ port,
                                    /** @type {number} */ token)=>remote.lendTranslator(port, token),
                                recall: (/** @type {number} */ token)=>remote.recallTranslator(token),
                                demand: ()=>remote.translatedHere(),
                            });
                            const close = remote.close.bind(remote);
                            remote.close = ()=>{
                                lending.remove(index);
                                return close();
                            };
                            return remote;
                        });
                        state.openExecutor = async index=>{
                            if (!executorRoom(settings))
                            {
                                throw new Error('the tab\'s memory has no room for its worker');
                            }
                            try
                            {
                                return await openOne(index);
                            }
                            catch (e){
                                openAccount(settings.memoryBudget.tab,
                                    { holder: settings.memoryHolder })
                                    .give(EXECUTOR_BYTES, 'engine');
                                throw e;
                            }
                        };
                        if (config?.eagerExecutors === true)
                        {
                            wantExecutors(settings.executors - 1);
                            await Promise.all(state.opening.values());
                        }
                    }
                    state.cork = state.host.cork();
                    for (const adapter of state.lent.splice(0))
                    {
                        state.cork?.attachTranslator?.(adapter);
                    }
                    for (const [base, size] of state.stacks)
                    {
                        state.host.noteStack(base, size);
                    }
                    for (const [given, from, to, caller] of state.backs.splice(0))
                    {
                        if (!given)
                        {
                            state.host.unback?.(from, to, caller);
                        }
                        else if (state.host.back?.(from, to, caller) === false)
                        {
                            throw Object.assign(new Error(`cpu: the guest's memory cannot hold`
                                + ` 0x${from.toString(16)}-0x${to.toString(16)}, given before`
                                + ' the engine started'), { code: 'MACHINE_MEMORY' });
                        }
                    }
                    if (state.guestClock !== null)
                    {
                        state.host.useGuestClock(state.guestClock, state.creditGuest);
                    }
                    state.thunks = createThunkTable({
                        base: settings.thunkBase,
                        port: settings.trapPort,
                        long: settings.bits === 64,
                        // The same span the region is registered with, so the table
                        // refuses a slot rather than laying one outside it.
                        capacity: settings.thunkCapacity,
                        librarySlots: settings.librarySlots,
                    });
                    // Another executor's ask, at a back edge of this one's
                    // slice (`interruptProcess`): answered as at a crossing,
                    // and no crossing of this one's thread -- or put off to
                    // the next back edge where the scheduler says so.
                    state.host.onInterrupt?.(()=>{
                        const answered = state.beforeTrap?.(false) !== false;
                        state.afterTrap?.();
                        return answered;
                    });
                    state.host.onTrap((/** @type {number} */ id)=>{
                        // What the others posted came before this call (`internal/posts.js`).
                        takePosts();
                        // The thread ended meanwhile: nobody makes this call any more.
                        const answer = state.beforeTrap?.(true) === null ? undefined
                            : dispatch(id);
                        state.afterTrap?.();
                        return answer;
                    });
                    // Cork's tiers build a processor exception's record themselves
                    // and offer it here.
                    state.host.onFault?.((/** @type {any} */ fault)=>state.faultHandler?.(fault) === true);
                    state.host.onHeldPage?.((/** @type {number} */ address)=>
                        state.heldPageHandler?.(address) === true);
                    state.host.onRoomWait?.(()=>state.roomWaitHandler?.() === true);
                    state.host.onUnbacked?.((/** @type {number} */ address,
                        /** @type {number} */ end)=>state.unbackedHandler?.(address, end));
                },

                booted: ()=>state.host !== null,

                /**
                 * The processor exception that stopped the machine, or null.
                 *
                 * Asked after a run that ended without the program saying it had
                 * finished: from outside, a halted processor and a finished program
                 * look the same. Null once this instance is disposed, along with
                 * everything else it never booted.
                 */
                fault(){
                    if (!state.disposed)
                    {
                        takeHostFault();
                    }
                    return state.lastFault
                        && { ...state.lastFault, text: describeFault(state.lastFault) };
                },

                /**
                 * Stops the machine with a fault of the host's own naming, found
                 * by the same poll that finds a processor exception.
                 *
                 * Only the record: this is called from inside a trap, where the
                 * machine is still standing on the stub and will run its `ret`
                 * regardless. The caller sends that return into the park loop,
                 * whose `hlt` is what actually ends the slice. A no-op once this
                 * instance is disposed: there is no slice left for the record to
                 * explain.
                 *
                 * @param {Omit<Parameters<typeof hostFault>[0], 'vector' | 'errorCode'>} fault
                 */
                raiseFault(fault){
                    if (state.disposed)
                    {
                        return;
                    }
                    state.lastFault ??= hostFault(fault);
                },

                /**
                 * Who is offered a processor exception before it stops the
                 * machine. The handler runs inside the trap, with the processor
                 * standing in the vector's stub: it answers `true` only once it
                 * has sent the thread somewhere else to wait, since the stub
                 * itself goes on to nothing but a halt.
                 *
                 * @param {((fault: import('./internal/faults.js').GuestFault) => boolean) | null} handler
                 */
                onFault(handler){
                    state.faultHandler = handler;
                },

                /**
                 * A translation worker a pool lends this machine's translator:
                 * taken once the translator is up, or at once if it is.
                 *
                 * @param {import('./engine.js').TranslatorPort} adapter
                 * @returns {boolean}
                 */
                attachTranslator(adapter){
                    if (state.disposed)
                    {
                        return false;
                    }
                    if (state.cork === null)
                    {
                        state.lent.push(adapter);
                        return true;
                    }
                    return typeof state.cork.attachTranslator === 'function'
                        ? (state.cork.attachTranslator(adapter), true) : false;
                },

                /**
                 * The milliseconds this machine's translator emitted on its own
                 * thread, ever, and the times its work waited for a worker
                 * (`translatedHere` of the engine): a pool reads a
                 * rise as a process that wants a worker. Zero before the
                 * translator is up, or where it cannot say.
                 *
                 * @returns {number}
                 */
                translatedHere(){
                    return state.cork?.translatedHere?.() ?? 0;
                },

                /**
                 * The same worker asked back: it takes no batch from now on, and
                 * goes once the one it holds is answered.
                 *
                 * @param {import('./engine.js').TranslatorPort} adapter
                 */
                detachTranslator(adapter){
                    const waiting = state.lent.indexOf(adapter);
                    if (waiting >= 0)
                    {
                        state.lent.splice(waiting, 1);
                        adapter.terminate();
                        return;
                    }
                    state.cork?.detachTranslator?.(adapter);
                },

                /**
                 * The translation store as a seed a bundle can carry, kept to the
                 * records this translator's lookups can reach; null without a
                 * store that exports, or before the translator is up.
                 *
                 * @returns {Promise<Uint8Array | null>}
                 */
                async exportTranslations(){
                    const store = /** @type {any} */ (settings.cork?.store);
                    const select = state.cork?.seedRecords;
                    if (typeof store?.exportSeed !== 'function' || typeof select !== 'function')
                    {
                        return null;
                    }
                    return store.exportSeed({
                        select: (/** @type {[string, Uint8Array][]} */ records)=>
                            select(records, fileNameOf),
                    });
                },

                /**
                 * Stops the machine on a processor exception that was offered to
                 * the program and not taken -- reported exactly as one that was
                 * never offered, because to a reader it is the same failure.
                 *
                 * @param {import('./internal/faults.js').GuestFault} fault
                 */
                stopWithFault(fault){
                    if (state.disposed || !state.host)
                    {
                        return;
                    }
                    state.lastFault ??= fault;
                    state.host.stop();
                },

                run(){
                    state.running = true;
                    started().run();
                    takeHostFault();
                },

                stop(){
                    state.running = false;
                    if (state.host)
                    {
                        state.host.stop();
                    }
                },

                /** @param {number} address @param {number} length */
                readPhysical: (address, length)=>started().readPhysical(address, length),
                /** @param {number} address @param {number} length */
                writablePhysical: (address, length)=>started().writablePhysical(address, length),
                /** @param {number} address @param {number} length */
                contiguousPhysical: (address, length)=>
                    started().contiguousPhysical(address, length),
                /** @param {Uint8Array} bytes @param {number} address */
                viewStands: (bytes, address)=>started().viewStands(bytes, address),
                layoutEpoch: ()=>started().layoutEpoch(),
                /** @param {number} address @param {number} length */
                snapshotPhysical: (address, length)=>started().readPhysical(address, length, true),
                /** @type {import('../../system/port.js').FoldBytes} */
                foldPhysical: (address, length, take, seed)=>
                    started().foldPhysical(address, length, take, seed),
                /** @type {import('../../system/port.js').FoldRuns} */
                foldRuns: (address, length, take, seed)=>
                    started().foldRuns(address, length, take, seed),
                /**
                 * Bytes copied into `into` at `at`, with no region check (the
                 * memory layer's checks the span first) and no view made of them.
                 *
                 * @param {number} address @param {number} length
                 * @param {Uint8Array} into @param {number} at
                 */
                readInto: (address, length, into, at)=>
                    started().readInto(address, length, into, at),
                /** @param {number} address @param {Uint8Array} bytes */
                writePhysical: (address, bytes)=>started().writePhysical(address, bytes),
                /** @type {import('../../system/port.js').WriteFrom} */
                writePhysicalFrom: (address, bytes, from, length)=>
                    started().writePhysical(address, bytes, from, length),
                /** @type {import('../../system/port.js').WriteInto} */
                writePhysicalInto: (address, length, make, preserve)=>
                    started().writePhysicalInto(address, length, make, preserve),
                /** @param {number} address @param {number} length  bytes in the RAM, taken as written */
                wrote: (address, length)=>started().wrote(address, length),
                /** @param {number} address */
                readU32: address=>started().readU32(address),
                /**
                 * Dwords, signed, into an array, with no region check: the
                 * memory layer's span read, which checks the span first.
                 *
                 * @param {number} address @param {number} count
                 * @param {number[]} into @param {number} at
                 */
                readU32sInto: (address, count, into, at)=>
                    started().readU32sInto(address, count, into, at),
                /** @param {number} address */
                readF32: address=>started().readF32(address),
                /** @param {number} address @param {Uint8Array} bytes */
                writeData: (address, bytes)=>started().writeData(address, bytes),
                /** @param {number} to @param {number} from @param {number} length */
                moveData: (to, from, length)=>started().moveData(to, from, length),
                /** @param {number} address @param {number} value @param {number} length */
                fillData: (address, value, length)=>started().fillData(address, value, length),
                /** @param {number} address @param {number} value  a dword into data */
                writeU32Data: (address, value)=>started().writeU32Data(address, value),
                /** @type {import('../../system/port.js').StoreWords} */
                storeWords: (address, count, a, b, c, d)=>
                    started().storeWords(address, count, a, b, c, d),
                /** @param {string} name */
                readReg32: name=>started().readReg32(name),
                /**
                 * EAX..EDI as a view in the encoding's order, for a caller
                 * that reads and writes them on every crossing; null when the
                 * engine keeps them nowhere a view can reach. A view that
                 * reads empty is stale -- the memory grew -- and is asked for
                 * again.
                 *
                 * @returns {Int32Array | null}
                 */
                registerFile: ()=>started().registerFile?.() ?? null,
                /**
                 * The guest's RAM as a view, byte 0 at address 0, for a caller that
                 * reads it on every crossing and checks its own spans; null when the
                 * engine keeps it nowhere a view can reach. One that reads empty or
                 * detached is stale and is asked for again.
                 *
                 * @param {number} [end]  exclusive end after frame translation
                 * @param {boolean} [byPlace]  the caller looks up each address's place (`placed`)
                 * @returns {Uint8Array | null}
                 */
                ramView: (end = 0, byPlace = false)=>started().ramView?.(end, byPlace) ?? null,
                /**
                 * Words of the RAM lent to the engine to store in at any time, past every
                 * write this layer is told of (the memory layer's `wordsOver`).
                 *
                 * @param {number} address @param {number} length
                 */
                wordsLent: (address, length)=>state.host?.wordsLent?.(address, length),
                /** Lets go the modules this thread's translator holds, for a tool: how many. */
                letGoModules: ()=>state.host?.cork().letGoModules?.() ?? 0,
                /**
                 * What was run till now, and how: instructions, those interpreted among them, the
                 * addresses that wait for a translation, and the ms waited for pages
                 * (`app.debug.work`). Each executor's, but the waits, which are this one's.
                 */
                worked: ()=>{
                    if (!state.host || state.disposed)
                    {
                        throw new Error(state.disposed ? 'the process is over'
                            : 'the process is only starting');
                    }
                    const figures = state.host.corkFigures?.() ?? null;
                    // cold: as frames stop.
                    return { instructions: retiredEverywhere(state),
                        interpreted: (figures?.interpreted ?? 0)
                            + workBeside(state, Word.INTERPRETED),
                        waiting: figures?.waiting ?? 0,
                        roomMs: state.host.roomWaits?.()?.ms ?? 0 };
                },
                /**
                 * What each executor ran since this was last asked, and the region most of its
                 * time went to: of the slices that made no call and were hardly interpreted
                 * (`region-pace.js`), timed from the first asking on.
                 */
                // cold: as frames stop.
                paceOver: async()=>{
                    const asked = [state.host?.paceOver?.() ?? null];
                    for (const remote of state.remotes)
                    {
                        asked.push(remote.paceOver());
                    }
                    const told = [];
                    // cold: as frames stop.
                    for (const answer of await Promise.allSettled(asked))
                    {
                        // One that ended meanwhile has nothing to tell.
                        answer.status === 'fulfilled' && answer.value !== null
                            && told.push(answer.value);
                    }
                    return told;
                },
                /** A frame was presented: marked in a stretch being recorded. */
                presented: ()=>state.host?.presented?.(),
                /**
                 * Records a stretch of the run (`internal/stretch.js`), for a run begun with
                 * `cpu.stretch`, on one executor and the guest's own clock. `post`: where the
                 * record goes as one body, of which this then answers the size alone.
                 *
                 * @param {{ instructions: number, from?: number, proof?: number,
                 *     post?: string }} asked
                 */
                stretch: async({ post, ...asked })=>{
                    if (state.stretches === null)
                    {
                        throw new Error('stretch: this run began without cpu.stretch');
                    }
                    const record = await state.stretches.record(asked);
                    const { instructions, presents, ms } = record.header;
                    if (post === undefined)
                    {
                        return { instructions, presents, ms, record };
                    }
                    const body = new Blob(/** @type {BlobPart[]} */ (packStretch(record)));
                    const answer = await fetch(post, { method: 'POST', body });
                    if (!answer.ok)
                    {
                        throw new Error(`stretch: the record was not taken: ${answer.status}`);
                    }
                    return { instructions, presents, ms, bytes: body.size };
                },
                /** @param {number} address */
                placed: address=>started().placed?.(address) ?? address,
                framesAt: ()=>started().framesAt?.() ?? -1,
                frameCount: ()=>started().frameCount?.() ?? 0,
                /** How far past where the frame table counts from the RAM's view begins. */
                ramStart: ()=>started().ramStart?.() ?? 0,
                /** @param {number} at @param {number} length @param {unknown} [other] */
                shareFrames: (at, length, other)=>
                    state.host?.shareFrames?.(at, length, other) ?? null,
                /**
                 * `work` done for a report: it reads what is in memory, and waits for no page.
                 *
                 * @template T @param {() => T} work @returns {T}
                 */
                look: work=>(state.host?.look ? state.host.look(work) : work()),
                /**
                 * `work` with this thread outside its section of the space, so what it
                 * puts out is free at once: no guest memory may be borrowed meanwhile.
                 *
                 * @template T @param {() => T} work @returns {T}
                 */
                outsideFrames: work=>(state.host?.outsideFrames
                    ? state.host.outsideFrames(work) : work()),
                /** The host's `keepFrames`. @param {number} low @param {number} high */
                keepFrames: (low, high)=>state.host?.keepFrames?.(low, high) ?? null,
                /** @param {number} length @param {number} count */
                makeRuns: (length, count)=>state.host?.makeRuns?.(length, count) === true,
                /** What may still be committed (`CorkHost.commitRoom`). @returns {number | null} */
                commitRoom: ()=>state.host?.commitRoom?.() ?? null,
                /**
                 * @param {number} at @param {number} length @param {unknown} pages
                 * @param {(reason: string) => void} [refused]
                 */
                takeFrames: (at, length, pages, refused)=>
                    state.host?.takeFrames?.(at, length, pages, refused) ?? null,
                ramInRun: ()=>started().ramInRun?.() === true,
                /** @param {number} low @param {number} high */
                pin: (low, high)=>started().pinRange?.(low, high) ?? true,
                /** @param {number} low @param {number} high */
                pinRun: (low, high)=>started().pinRun?.(low, high) ?? true,
                /** @param {number} low @param {number} high */
                unpinRun: (low, high)=>state.host?.unpinRun?.(low, high),
                /**
                 * Makes the guest's memory hold [from, to), which the guest is given:
                 * grown to where it grows; false where it could not.
                 *
                 * @param {number} from @param {number} to @param {string} [caller]
                 * @param {number[]} [given]  filled with the spans of frames it was given now,
                 *     zeroed: where each begins and ends, upwards
                 * @returns {boolean}
                 */
                back: (from, to, caller, given)=>{
                    if (state.host)
                    {
                        return state.host.back?.(from, to, caller, given) ?? true;
                    }
                    if (to > (settings.space ?? settings.memorySize))
                    {
                        return false;
                    }
                    state.backs.push([true, from, to, caller]);
                    return true;
                },
                /**
                 * Gives back the frames of the RAM under the whole frames of [from, to),
                 * which nothing of the guest's holds any longer.
                 *
                 * @param {number} from @param {number} to @param {string} [caller]
                 */
                unback: (from, to, caller)=>(state.host ? state.host.unback?.(from, to, caller)
                    : state.backs.push([false, from, to, caller])),
                /**
                 * The program's word about its memory's whole frames of [from, to)
                 * (`CorkHost.hint`): false only where a reclaim found contents gone.
                 *
                 * @param {'discard' | 'offer' | 'reclaim' | 'pageIn'} kind
                 * @param {number} from @param {number} to
                 */
                hint: (kind, from, to)=>state.host?.hint?.(kind, from, to) ?? true,
                /**
                 * Maps [from, to) as an image read from its file where it lies in the
                 * run's cache, on every executor (`CorkHost.mapFile`). False where the
                 * memory cannot, and nothing is backed.
                 *
                 * @param {number} from @param {number} to
                 * @param {import('./internal/cork-host.js').MappedFile} image
                 * @param {boolean} [whole]  an image the program runs
                 */
                mapFile: (from, to, image, whole)=>
                    state.host?.mapFile?.(from, to, image, whole) === true,
                /**
                 * A source's frames touching [from, to) made the program's own
                 * (`CorkHost.own`): false where there is no commit for them.
                 *
                 * @param {number} from @param {number} to @param {boolean} [written]
                 */
                own: (from, to, written)=>state.host?.own?.(from, to, written) !== false,
                /**
                 * Bytes the guest was given -- a heap's reach, a commit, an image, a
                 * stack -- taken from the machine's memory (`machineMemory`); false
                 * where it has no room, and the allocation that asked fails.
                 *
                 * @param {number} bytes
                 * @returns {boolean}
                 */
                chargeGuest: bytes=>state.host?.chargeGuest?.(bytes) ?? true,
                /** Bytes the guest was given back. @param {number} bytes */
                giveGuest: bytes=>state.host?.giveGuest?.(bytes),
                /** The RAM the guest's memory holds now. @returns {number} */
                ramHeld: ()=>state.host?.ramHeld?.() ?? settings.memorySize,
                /**
                 * Whether the guest's memory is a space larger than its RAM, whose
                 * frames are backed as the guest is given them (`back`).
                 */
                backsByFrame: ()=>state.host?.backsByFrame?.() === true,
                /**
                 * Called with the RAM held each time the guest's memory grows.
                 *
                 * @param {(held: number) => void} listener
                 */
                onGrow: listener=>{
                    growListeners.push(listener);
                    state.host?.onGrow?.(listener);
                },
                /** @param {string} name @param {number} value */
                writeReg32: (name, value)=>started().writeReg32(name, value),
                /**
                 * Where the running thread's stack is, whole: ESP, or RSP, which a
                 * 64-bit program puts past 4 GiB as it likes. No other place reads
                 * or sets it (`check-stack-pointer`).
                 *
                 * @returns {number}
                 */
                stackPointer: ()=>(settings.bits === 64 ? Number(started().readReg64('rsp'))
                    : started().readReg32('esp') >>> 0),
                /** @param {number} address */
                setStackPointer(address){
                    if (settings.bits === 64)
                    {
                        started().writeReg64('rsp', BigInt(address));
                    }
                    else
                    {
                        started().writeReg32('esp', address);
                    }
                },
                /** Where a saved thread's is. @param {any} context */
                stackOf: context=>stackOf(context),
                /** The register width: 64 for an x86-64 process. @returns {32 | 64} */
                bits: ()=>settings.bits,
                /**
                 * A long-mode register whole (rax..r15, rip).
                 *
                 * @param {string} name @returns {bigint}
                 */
                readReg64: name=>started().readReg64(name),
                /** @param {string} name @param {boolean} high */
                readRegHalf: (name, high)=>started().readRegHalf(name, high),
                /** @param {string} name @param {bigint} value */
                writeReg64: (name, value)=>started().writeReg64(name, value),
                /** @param {string} name @param {number} low @param {number} high */
                writeRegHalves: (name, low, high)=>started().writeRegHalves(name, low, high),
                /**
                 * One XMM register's four lanes, low first, as their bit
                 * patterns: where an x64 call passes a float argument.
                 *
                 * @param {number} index @returns {Uint32Array}
                 */
                readXmm: index=>started().readXmm(index),
                /**
                 * Sets an XMM register's lanes: where an x64 call answers a
                 * float or a double, in XMM0.
                 *
                 * @param {number} index @param {Uint32Array} words
                 */
                writeXmm: (index, words)=>started().writeXmm(index, words),
                /**
                 * The instruction at `address`, decoded at the process's width off the bytes
                 * `read` answers; one `refused` where there is none.
                 *
                 * @param {(at: number) => number} read @param {number} address
                 */
                instructionAt: (read, address)=>started().instructionAt(read, address),
                /**
                 * A long-mode thread's state whole, as it stands on the
                 * processor: the sixteen general registers, the flags, the
                 * XMM registers and MXCSR -- what an x64 CONTEXT is made of.
                 * `xmm` is the state block's own bytes, valid until the thread
                 * runs: a caller that keeps them copies them.
                 *
                 * @returns {{ gpr: bigint[], eflags: number, xmm: Uint8Array, mxcsr: number }}
                 */
                longState(){
                    const host = started();
                    return {
                        gpr: LONG_REGISTERS.map(name=>/** @type {bigint} */ (host.readReg64(name))),
                        eflags: host.readReg32('eflags') >>> 0,
                        xmm: host.xmmBytes(),
                        mxcsr: host.readMxcsr() >>> 0,
                    };
                },

                /**
                 * Takes a stub slot and returns the trap id it raises together with
                 * the guest address that raises it. Stubs are laid out contiguously,
                 * so the table has to be written into guest memory once every
                 * function is registered.
                 *
                 * What the id means is not this layer's business -- it emits the
                 * stub and reports the number.
                 *
                 * @param {string} name
                 * @param {number} popBytes
                 * @param {Object} [options]
                 * @param {boolean} [options.preserveResult]  For a stub reached by a `ret`.
                 * @returns {{ id: number, address: number }}
                 */
                registerTrap(name, popBytes, options){
                    started();
                    const taken = state.thunks.register(name, popBytes, options);
                    // Written straight into the guest when the table is already
                    // there. Registration never stops -- a COM interface published
                    // when a program first asks for it takes a slot per method --
                    // and a slot whose bytes were never written is sixteen zeroes
                    // that a guest will happily execute.
                    if (state.tableWritten)
                    {
                        state.thunks.writeSlot(taken.id, started().writePhysicalInto);
                    }
                    return taken;
                },

                /**
                 * The stubs `place` registers, taken from a library's own slots
                 * (`thunks.js` `within`).
                 *
                 * @template T @param {number} from @param {number} to
                 * @param {() => T} place @returns {T}
                 */
                trapsWithin: (from, to, place)=>(started(), state.thunks)
                    .within(from, to, place),

                /**
                 * The stub table, to be written at `layout.thunkBase`.
                 *
                 * Reserve `layout.thunkCapacity` bytes for it rather than the
                 * length of what comes back: slots taken later are written in
                 * place, and a region sized to the table as it stands today would
                 * put every one of them outside the address space.
                 *
                 * @returns {Uint8Array}
                 */
                thunkImage(){
                    started();
                    state.tableWritten = true;
                    return state.thunks.image();
                },
                /** @param {import('../../system/port.js').WriteInto} write */
                writeThunks(write){
                    started();
                    state.thunks.writeInto(write);
                    state.tableWritten = true;
                },
                /**
                 * The bytes of the stub at a guest address, null for none.
                 *
                 * @param {number} address
                 * @returns {Uint8Array | null}
                 */
                stubAt(address){
                    started();
                    return state.thunks.stubAt(address);
                },
                /** Where a terminating call returns to instead of into its caller. */
                parkAddress: ()=>state.thunks.parkAddress,

                /** The rows of the executors closed or lost; after `dispose`, of every one there
                 * was, each with its last account. */
                // cold: read once, as the process is taken down
                executorsGone: ()=>[...state.closedRows.values()],

                /** @param {(id: number) => void} handler */
                onTrap(handler){
                    dispatch = handler;
                },

                /**
                 * The process's executors past its own, each running a thread at
                 * once with the others: empty where there is one.
                 *
                 * @returns {any[]}
                 */
                executors: ()=>state.ready,
                /**
                 * The processor this executor plays from its next instruction,
                 * the one `cpuid` names; undefined, its own (the kernel's trade).
                 *
                 * @param {number | undefined} processor
                 */
                playProcessor: (/** @type {number | undefined} */ processor)=>{
                    state.host?.playProcessor?.(processor);
                },
                canOpen: (/** @type {number} */ index)=>canOpen(index),
                wantExecutor: (/** @type {number} */ index)=>wantExecutor(index),
                releaseExecutor: (/** @type {number} */ index)=>releaseExecutor(index),
                codeOn: (/** @type {number} */ index)=>codeOn(index),
                /** Whether they open as they are needed, not all at the start. */
                executorsByNeed: ()=>config?.eagerExecutors !== true,
                ranOnExecutors: (/** @type {number} */ count)=>ranOnExecutors(count),
                /**
                 * The processors the program is told the machine has: one for
                 * each of its executors, the process's own among them -- known
                 * from the start, before the others are made.
                 */
                processors: ()=>processors,
                /** `work` as one step beside the guest's split locks (`CorkHost.lockHeld`). */
                lockHeld: (/** @type {() => any} */ work)=>(state.host?.lockHeld
                    ? state.host.lockHeld(work) : work()),
                /** The word their turns ring: one wait for all of them. */
                executorBell: ()=>state.bell,
                /**
                 * Each other executor's count of its runs of guest code
                 * (`Word.EPOCH`), odd while one is on: every change of it is a
                 * sequentially consistent operation on that executor's thread.
                 *
                 * @returns {number[]}
                 */
                executorEpochs: ()=>state.remotes.map((/** @type {any} */ remote)=>
                    remote.epoch?.() ?? 0),
                /**
                 * Whether the other executors' asks end this one's slice at
                 * its next back edge (`interruptProcess`) rather than waiting
                 * for its next crossing or its slice's end: a slice here may
                 * then be long while they run.
                 */
                interruptible: ()=>state.host?.interruptible === true,
                /**
                 * A routine of the host's no slice is to end inside (the
                 * kernel's `atomicCode`), told to every executor: one that
                 * ends a thread's run inside it runs the thread on to its end.
                 *
                 * @param {number} address @param {number} length
                 */
                noteUnbroken(address, length){
                    if (state.unbroken !== null && !state.unbroken.add(address, length))
                    {
                        log.warn('cpu', `unbroken routines past ${state.unbroken.size()}:`
                            + ` 0x${(address >>> 0).toString(16)} is the process's`
                            + ' executor\'s alone');
                    }
                },
                /** Does what the other executors posted and did not wait for (`posts.js`): how
                 * many. Before another's call is answered, and before a thread is chosen. */
                takePosts,
                /** The calls posted, null where the process runs on this thread alone. */
                posts: ()=>state.posts,
                /** What the executors waited long for this thread to answer, by its trap or
                 * `Asked`; null where the process runs on this thread alone. */
                awaitedAnswers: ()=>state.awaitedAnswers?.rows()
                    .filter(({ asked })=>asked < ASLEEP) ?? null, // cold: a report's
                /** What the executors waited for since the last asking (`since`), `asleep` where
                 * nobody was asked. @param {((asked: number, ms: number, asleep: boolean) => void)
                 *     | null} visit */
                awaitedSince: visit=>state.awaitedAnswers?.since(visit),
                /** Those of them that hold a frame, one by one. */
                longAnswers: ()=>state.awaitedAnswers?.latest() ?? [],
                /**
                 * Tells this executor's translator when another executor waits
                 * for this one's answer: it stops forming at the next region and
                 * goes on once the answer is given.
                 *
                 * @param {(() => boolean) | null} check
                 */
                awaitedBy(check){
                    state.awaited = check;
                },

                /**
                 * Who is told of every crossing into the host before it is
                 * answered: the scheduler, which answers the other executors'
                 * traps there while this one's thread runs. Told too at
                 * another executor's ask inside a slice (`onInterrupt`),
                 * `crossing` false: the thread here made no call, and an
                 * answer of false there puts the ask off to the guest's next
                 * back edge.
                 *
                 * @param {((crossing: boolean) => boolean | void) | null} handler
                 * @param {(() => void) | null} [after]  told once either is answered
                 */
                beforeTrap(handler, after = null){
                    state.beforeTrap = handler;
                    state.afterTrap = after;
                },

                /**
                 * Runs `work` with executor `index`'s state as the processor's:
                 * a thread put on it or taken off it, through this layer as ever.
                 *
                 * @param {number} index @param {() => void} work
                 */
                onExecutor(index, work){
                    // A lost one too: the thread it ran last is read off its block.
                    const remote = executorAt(state.ready, index)
                        ?? executorAt(state.lostRemotes, index);
                    if (!remote)
                    {
                        throw new Error(`cpu: no executor ${index}`);
                    }
                    remote.onBlock(work);
                },
                /**
                 * A fault another executor took that no handler did: the
                 * processor's fault, as one of its own would be.
                 *
                 * @param {any} fault
                 */
                remoteFault(fault){
                    state.lastFault ??= fault;
                },

                /** The work the last slice did past the instructions it retired. */
                sliceWork: ()=>state.host?.sliceWork() ?? 0,
                /**
                 * Whether the thread on the processor goes round and waits for another's write
                 * (`internal/still-loop.js`), `most` instructions of it run to tell.
                 *
                 * @param {number} most
                 */
                standsStill: most=>state.host?.standsStill?.(most) ?? false,
                /** Instructions the last `standsStill` ran. */
                stillRan: ()=>state.host?.stillRan?.() ?? 0,

                /**
                 * Runs at most `maxInstructions` and reports how many were retired.
                 *
                 * This is the scheduler's unit of progress. It is bounded by guest
                 * instructions rather than wall clock, so the preemption point does
                 * not move with host speed. Granularity is one page: the JIT compiles
                 * per 4 KiB page and a slice runs to the end of the page it is in.
                 *
                 * @param {number} maxInstructions
                 * @returns {number}
                 */
                runSlice(maxInstructions){
                    state.running = true;
                    const machine = started();
                    let instructions = 0;
                    try
                    {
                        instructions = machine.runSlice(maxInstructions) >>> 0;
                    }
                    catch (e){
                        // A range error the slice could not get past: the host's
                        // stack spent -- translated code's calls nest on it
                        // (`callDepth`), and `f(...list)` of a long list is told so too -- or
                        // memory refused. Nothing the program
                        // did faulted, so it is not offered a handler: the run
                        // stops as on a double fault, at the eip the machine holds.
                        if (!(e instanceof RangeError))
                        {
                            throw e;
                        }
                        const eip = machine.eip();
                        // The engine's own limit, not the program's: the wasm frames
                        // that held the registers are gone, so it cannot go on, but
                        // it is reported as the loss it is, with whose it was.
                        const name = isStackSpent(e) ? 'host stack exhausted' : 'double fault';
                        state.lastFault ??= hostFault({ vector: 8, name, errorCode: 0, eip,
                            detail: `${name} at 0x${eip.toString(16).padStart(8, '0')}: ${
                                hostFailure(e)}` });
                        // Nothing more may run: the next slice would only walk
                        // into the same error.
                        machine.halt();
                    }
                    // Folds the machine's word into the count before it can wrap.
                    machine.foldCount();
                    takeHostFault();
                    // One counter read and one comparison per slice, so that a
                    // frame can name the code the interpreter was in. The slice is
                    // already thousands of times more expensive than this.
                    const ran = machine.takeInterpreted();
                    if (ran > state.worstInterpreted)
                    {
                        state.worstInterpreted = ran;
                        state.worstInterpretedAt = machine.sliceStart();
                    }
                    // Where the slice left the guest, weighted by what it retired
                    // getting there -- the only boundary this layer owns. Only a
                    // slice that ran its whole budget is a sample: it stopped
                    // wherever the guest happened to be. One that ended early
                    // stopped where the guest asked to -- a wait it parked in, a
                    // halt -- and crediting that place with everything the slice
                    // retired charged a frame's hot loop to the call ending it.
                    // Always on, because the whole point is never having to
                    // reproduce a heavy frame under a second run just to find out
                    // where it went: a register read and a table update a slice,
                    // measured to leave the guest phase's ms/frame unchanged.
                    if (instructions >= maxInstructions)
                    {
                        creditSample(state.samples, machine.eip(), instructions);
                    }
                    state.sinceFeed += instructions;
                    if (instructions > 0 && (settings.cork.feed === 'slice'
                        || state.sinceFeed >= FEED_INSTRUCTIONS))
                    {
                        feedTranslator();
                    }
                    return instructions;
                },

                /**
                 * What the slice just ended waits for, taken once: the commit of the bytes
                 * of a frame of the program's memory its access found not here, which come
                 * through this thread's event loop (an image's block fetched again). The
                 * scheduler parks the thread on it; null where the slice waits for nothing.
                 *
                 * @returns {Promise<boolean> | null}
                 */
                frameComing: ()=>state.host?.frameComing?.() ?? null,

                /**
                 * The guest's clock, which `rdtsc` counts from here on. Each move is
                 * published for the process's other executors: their counter is the same.
                 *
                 * @param {() => number} readMs  milliseconds of guest time
                 * @param {(listener: (times?: import('../../system/guest-time.js').ClockReading)
                 *     => void) => void} [whenMoved]  called on each clock move
                 * @param {() => void} [credit]  moves the clock up to the host's
                 */
                useGuestClock(readMs, whenMoved, credit){
                    state.guestClock = readMs;
                    state.creditGuest = credit ?? null;
                    if (typeof state.host?.useGuestClock === 'function')
                    {
                        state.host.useGuestClock(readMs, state.creditGuest);
                    }
                    whenMoved?.(times=>state.host?.publishGuestClock?.(times));
                },

                /**
                 * The guest's clock as the time-stamp counter has it, in milliseconds: never
                 * behind a count the program was told, as the clock last credited may be. For
                 * what the program reads both by a call and by `rdtsc`.
                 *
                 * @param {Float64Array} into @param {number} at  where it is put
                 */
                readTimeStamp(into, at){
                    if (state.host?.readTimeStamp)
                    {
                        state.host.readTimeStamp(into, at);
                        return;
                    }
                    into[at] = state.guestClock?.() ?? 0;
                },

                /**
                 * Where the guest's memory counts the milliseconds of its clock: moved on
                 * by whichever executor reads the time-stamp counter.
                 *
                 * @param {{ words: Int32Array, at: number[] }} at
                 */
                mirrorTicks: at=>started().mirrorTicks?.(at),

                /**
                 * On `clock: 'virtual'`, the milliseconds the program's instructions so
                 * far are; null on the machine's clock.
                 *
                 * @returns {number | null}
                 */
                virtualNow: ()=>(settings.cork?.clock !== 'virtual' ? null
                    : state.host?.virtualNow?.() ?? 0),

                /** @returns {any} the running thread's full CPU state */
                captureContext: captureCurrentContext,
                prepareContext: ()=>state.contexts.prepare(started()),
                cancelContext: state.contexts.cancel,
                releaseContext,

                /**
                 * The TEB the registers on the processor run under (FS's base, GS's in
                 * long mode): whose registers they are.
                 *
                 * @returns {number}
                 */
                threadBase(){
                    const host = started();
                    const block = /** @type {Uint8Array} */ (host.block());
                    const layout = host.blockLayout();
                    if (block !== state.baseBlock)
                    {
                        state.baseBlock = block;
                        state.baseView = new DataView(block.buffer, block.byteOffset,
                            block.byteLength);
                    }
                    const view = /** @type {DataView} */ (state.baseView);
                    return layout.bits === 64 ? Number(view.getBigUint64(layout.gsBase, true))
                        : layout.fsBase >= 0 ? view.getUint32(layout.fsBase, true) >>> 0 : 0;
                },

                /**
                 * Points a saved context at where a parked thread should carry on,
                 * with the value its blocking call is about to return.
                 *
                 * A thread that blocked did not stop at a random place: its stub was
                 * redirected to the park loop and its real return address kept aside,
                 * because the loop is a parking slot, not code the thread should
                 * resume into. This puts it back on the road.
                 *
                 * A stack pointer comes with it when the thread is being sent
                 * somewhere it has not been -- into a guest callback, whose frame the
                 * host built below where the thread stopped. A wait resumes on its
                 * own stack and leaves it alone.
                 *
                 * A frame pointer and the rest come with it only when the thread
                 * is sent into code that reads them before it sets them: a funclet
                 * of an exception handler addresses its parent's locals through
                 * EBP, and the block a handler continues at expects every register
                 * the handler chose -- EFLAGS among them, whole, as the context
                 * record a handler edits carries them.
                 *
                 * @param {any} context
                 * @param {Object} options
                 * @param {number} options.eip
                 * @param {number | bigint} options.returnValue
                 * @param {number | null} [options.esp]
                 * @param {Record<string, number> | null} [options.registers]
                 */
                resumeContextAt(context, { eip, returnValue, esp = null, registers = null }){
                    context.eip = eip;
                    // A quadword the host answers whole (a bigint), or a dword.
                    const low = typeof returnValue === 'bigint'
                        ? Number(BigInt.asIntN(32, returnValue)) : returnValue | 0;
                    context.reg32[0] = low; // EAX
                    // A 64-bit thread's RAX whole: the quadword's high half, or
                    // a dword sign-extended as a dword the host answers is
                    // meant -- what a call answered at once gets (the bridge):
                    // a restore writes the low dword alone, and the high one
                    // left was whatever RAX held at the call.
                    if (context.layout?.bits === 64 && context.block instanceof Uint8Array)
                    {
                        new DataView(context.block.buffer, context.block.byteOffset,
                            context.block.byteLength).setUint32(context.layout.regs + 4,
                            typeof returnValue === 'bigint'
                                ? Number(BigInt.asUintN(32, returnValue >> 32n))
                                : low < 0 ? 0xffffffff : 0, true);
                    }
                    if (registers !== null)
                    {
                        for (const [name, value] of Object.entries(registers))
                        {
                            if (name === 'eflags')
                            {
                                setContextEflags(context, value);
                                continue;
                            }
                            if (name === 'long')
                            {
                                setContextLong(context, /** @type {any} */ (value));
                                continue;
                            }
                            // The x87 and SSE state a context record carried
                            // (`fpu.restore`), put back with the rest.
                            if (name === 'float')
                            {
                                restoreFloatImages(context, /** @type {any} */ (value));
                                continue;
                            }
                            const index = REGISTER_INDEX[/** @type {keyof typeof REGISTER_INDEX} */
                                (name)];
                            if (index !== undefined)
                            {
                                context.reg32[index] = value | 0;
                            }
                        }
                    }
                    if (esp !== null)
                    {
                        setStackOf(context, esp);
                    }
                    context.inHlt = 0;
                },

                /**
                 * Restores a thread, including the base of its TEB.
                 *
                 * The TEB address is a parameter rather than something the caller sets
                 * beforehand, so that resuming a thread without moving FS to that
                 * thread's TEB is not expressible (§12.5).
                 *
                 * @param {any} context
                 * @param {number} threadBase
                 */
                restoreContext(context, threadBase){
                    setThreadBase(context, threadBase);
                    started().restoreContext(context);
                },

                /**
                 * A context for a thread that has not run yet: the current CPU state
                 * as a template -- segments and the rest of the process environment
                 * -- positioned at its own entry point and stack, with the
                 * floating-point environment a new thread starts with.
                 *
                 * @param {Object} options
                 * @param {number} options.entry
                 * @param {number} options.stackTop
                 * @returns {any}
                 */
                newContext({ entry, stackTop }){
                    const context = captureCurrentContext();
                    freshThreadFpu(context);
                    // A long-mode thread starts from clear registers: the
                    // template's upper halves are its creator's, which the
                    // dword view below would leave in place.
                    clearGeneralRegisters(context);
                    context.eip = entry;
                    setStackOf(context, stackTop);
                    context.reg32[5] = stackTop; // EBP
                    // A thread begins with interrupts enabled and no other
                    // flag, as GetThreadContext reads a new thread on Windows;
                    // the template's are its creator's.
                    if (context.block)
                    {
                        setContextEflags(context, 0x202);
                    }
                    context.inHlt = 0;
                    return context;
                },

                /**
                 * Names a thread's stack, `[low, high)`, in its context: the
                 * translator keeps the stack's frame delta for accesses through
                 * esp inside it (`roadmap/mmu.md`, decisions B13). The context
                 * carries it from switch to switch with the rest of the block.
                 *
                 * @param {any} context @param {number} low @param {number} high
                 */
                setContextStack(context, low, high){
                    const { block, layout } = context;
                    if (!(block instanceof Uint8Array))
                    {
                        return;
                    }
                    state.host?.nameStack?.(low, high,
                        new DataView(block.buffer, block.byteOffset, block.byteLength), layout);
                },

                /** The running thread's own, where it moves to another: a fiber's.
                 * @param {number} low @param {number} high */
                nameStack(low, high){
                    state.host?.nameStack?.(low, high);
                },

                /**
                 * Registers of a saved 64-bit context set whole: a thread's
                 * parameter or start routine past 4 GiB, which the dword view
                 * (`reg32`) cannot carry.
                 *
                 * @param {any} context
                 * @param {import('./internal/context.js').LongRegisters} long
                 */
                setContextLong: (context, long)=>setContextLong(context, long),

                /**
                 * A thread's stack: the translator stores through esp untested while
                 * no translated code lies on one (cork's `looseStacks`).
                 *
                 * @param {number} base @param {number} size
                 */
                noteStack(base, size){
                    const at = wholeAddress(base);
                    state.stacks.push([at, size]);
                    state.host?.noteStack?.(at, size);
                },
                /**
                 * Has every store through esp tested from now on, on each executor:
                 * one where no memory lies faults at once, as any other does.
                 *
                 * @param {string} said  why, for the report
                 */
                testStacks: said=>state.host?.testStacks?.(said),
                /**
                 * Watch before reading so `take` includes later writes by the
                 * host and every executor. With no watch, read the whole range.
                 * @param {number} address @param {number} length
                 * @param {boolean} [whole]  Give the latest write tick for readers that
                 *     always take the full range.
                 * @returns {import('./internal/write-clock.js').WriteWatch | number | null}
                 */
                watchWrites(address, length, whole = false){
                    const host = state.host;
                    if (typeof host?.takeWrites !== 'function')
                    {
                        return null;
                    }
                    let writes = state.writes;
                    if (writes === null || writes.host !== host)
                    {
                        writes = state.writes = { host, clock: writeClockOf(host) };
                    }
                    return whole ? writes.clock.lastWrite(address, length)
                        : writes.clock.watch(address, length);
                },
                /**
                 * Bytes another thread wrote into guest memory in place: a watch
                 * of their pages finds them written.
                 *
                 * @param {number} address @param {number} length
                 */
                markWritten(address, length){
                    state.host?.markWritten?.(wholeAddress(address), length);
                },
                /**
                 * Opens or closes pages to the program (the host's `pageAccess`):
                 * false where the engine does not fault a read of a closed page,
                 * and then nothing changes.
                 *
                 * @param {number} address @param {number} length @param {boolean} open
                 * @returns {boolean}
                 */
                pageAccess: (address, length, open)=>
                    state.host?.pageAccess?.(address, length, open) ?? false,
                /** Follows the calling thread from this host call on (the host's `watchThread`).
                 * @param {any} thread @returns {boolean} */
                watchThread: thread=>state.host?.watchThread?.(thread) === true,
                /** @param {any} thread */
                unwatchThread: thread=>state.host?.unwatchThread?.(thread),
                /**
                 * The program closed pages of its own to a read, meaning to be told of one:
                 * where translated reads test no page (`flatSpace`), they do from now on.
                 */
                readsDenied: ()=>{
                    state.host?.readsDenied?.();
                },
                /**
                 * Holds whole pages from the program's accesses while another
                 * thread reads them where they lie, or lets them go (the host's
                 * `holdPages`): true, or why they cannot be held, and none is.
                 *
                 * @param {number} address @param {number} length @param {boolean} hold
                 * @returns {true | string}
                 */
                holdPages: (address, length, hold)=>
                    state.host?.holdPages?.(address, length, hold) ?? 'no pages to hold',
                /**
                 * Whether every store into the range tests its pages (the host's
                 * `storesTested`): not a thread's stack while stores through esp go
                 * untested, where a hold would not stop them.
                 *
                 * @param {number} address @param {number} length
                 * @returns {boolean}
                 */
                storesTested: (address, length)=>
                    state.host?.storesTested?.(address, length) ?? true,
                /**
                 * Whether any page of the range is held (the host's `pagesHeld`).
                 *
                 * @param {number} address @param {number} length
                 * @returns {boolean}
                 */
                pagesHeld: (address, length)=>state.host?.pagesHeld?.(address, length) ?? false,
                /**
                 * Who waits out the hold an access of the program found, on any
                 * executor: answers whether the page is open again, the access
                 * then made once more.
                 *
                 * @param {((address: number) => boolean) | null} handler
                 */
                onHeldPage(handler){
                    state.heldPageHandler = handler;
                },
                /**
                 * Who is asked at each look of a wait for pages of the run what of them is lent
                 * to another thread: pinned till it is read there (`readsOut`).
                 *
                 * @param {(() => boolean) | null} handler
                 */
                onRoomWait(handler){
                    state.roomWaitHandler = handler;
                },
                /**
                 * Who is told of a host write where the space has nothing backed, before a
                 * byte is stored, and raises the program's fault where it is one.
                 *
                 * @param {((address: number, end: number) => void) | null} handler
                 */
                onUnbacked(handler){
                    state.unbackedHandler = handler;
                },
                /** Whether an address has memory behind it. @param {number} address */
                backed: address=>state.host?.backed?.(Math.floor(address / 0x10000)) !== false,
                /** The bytes of [from, to) that lie in memory now (the host's); 0 with none up.
                 * @param {number} from @param {number} to */
                inMemory: (from, to)=>state.host?.inMemory?.(from, to) ?? 0,
                /**
                 * Where a read the engine does not test finds `address` in RAM (the
                 * host's `wrappedAddress`); null before the engine is up or from one
                 * that does not say.
                 *
                 * @param {number} address
                 * @returns {number | null}
                 */
                wrappedAddress: address=>state.host?.wrappedAddress?.(address) ?? null,

                instructionCount: ()=>{
                    started();
                    return retiredEverywhere(state);
                },
                compiledModules: ()=>started().compiledModules()
                    + workBeside(state, Word.MODULES),
                interpretedSteps: ()=>started().interpretedSteps()
                    + workBeside(state, Word.INTERPRETED),
                /**
                 * Milliseconds the translators have spent on the executors' threads, all told:
                 * forming, lookup, emitting, encoding, storing, instantiating and
                 * publishing regions, which a slice pays for inside the guest's
                 * time. Null where it is not measured: no translator, or its
                 * `timings` off, whose clock then reads zero.
                 */
                translateMs: ()=>{
                    const counters = state.cork?.counters?.();
                    return counters?.timed ? counters.translateMs
                        + workBeside(state, Word.TRANSLATED) / 1000 : null;
                },
                /**
                 * Times translated code has left for the runtime, all told: at a
                 * target it had no translation for, or out of budget. 0 with no
                 * translator.
                 */
                translatedExits: ()=>{
                    const exits = state.cork?.counters?.().exits;
                    return (exits ? exits.untranslated + exits.budget : 0)
                        + workBeside(state, Word.EXITS);
                },
                hostWrittenBytes: ()=>started().hostWrittenBytes(),
                /**
                 * An engine's own account of where the guest ran, by address and
                 * weighted by instructions, kept between start and stop by an
                 * engine that keeps one (`app.guestProfile`).
                 */
                profile: {
                    /** The profiler build's counts, null without one. */
                    instructionStats: ()=>started().instructionStats(),
                    available: ()=>started().profile.available(),
                    /**
                     * @param {{ keepCode?: boolean }} [options]
                     *     `keepCode` leaves the warm code alone, which is how a
                     *     release build says where the interpreter ran: see the
                     *     cpu layer's own note on it.
                     */
                    start: options=>started().profile.start(options),
                    stop: ()=>started().profile.stop(),
                    read: ()=>started().profile.read(),
                },
                eip: ()=>started().eip(),
                forwardSave: FORWARD_SAVE,

                /**
                 * The floating-point stack, for whoever answers a call that returns
                 * a double. Handed out before the guest starts and reached through
                 * a getter, so that an assembling caller can wire it at build time,
                 * before the machine it reaches is made.
                 */
                fpu,
            };
        },

        /** @returns {import('../../system/contract.js').ModuleDiagnostics} */
        diagnostics(){
            const instance = current;
            if (!instance || !instance.host)
            {
                return {
                    name: 'cpu', version: '0.1.0', status: 'created',
                    metrics: {},
                };
            }
            // The translator's own counts, with what its host adds -- the
            // interpreter tier's reads, instructions no tier carries -- or
            // null when none is attached.
            const cork = instance.cork ? instance.host?.corkFigures?.()
                ?? (instance.cork.figures ?? instance.cork.diagnostics)() : null;
            return {
                name: 'cpu',
                version: '0.1.0',
                status: 'ready',
                metrics: {
                    executorsRefused: instance.executorsRefused,
                    /** Calls left by other executors and done here (`internal/posts.js`). */
                    posted: instance.posts?.done() ?? 0,
                    /** Those an executor answered by itself (`calls.rs`), by what they are. */
                    answeredByExecutors: instance.posts?.answered() ?? null,
                    /** How often and how long their threads slept there by themselves: those of
                     * `wait` and `waitSet` above and the ones the process was asked to end. */
                    sleepsByExecutors: instance.posts?.sleeps().count ?? 0,
                    /** Why waits went to the process after all, how often each. */
                    waitsAsked: instance.posts?.refusals() ?? null,
                    sleptByExecutorsMs: instance.posts?.sleeps().ms ?? 0,
                    executorsLost: instance.executorsLost,
                    executorsUnopened: instance.executorsUnopened,
                    // The pages of those open, and how often there were none for one.
                    executorRoom: instance.host?.executorRoom?.() ?? null,
                    // The executors asked for and not open yet, by index: a worker
                    // takes some tens of milliseconds to open, and more on a busy
                    // machine, so one asked for at a run's start may still be
                    // opening when a short run ends.
                    executorsOpening: [...instance.opening.keys()],
                    // Those let go as spare (`executor-need.js`), and the most this run's
                    // threads ran on at once.
                    executorsClosed: instance.closedIdle,
                    // Of them, those no thread ever ran on.
                    executorsUnused: instance.closedUnused,
                    executorsOpened: [...instance.opened],
                    executorsRanAtOnce: instance.ranAtOnce,
                    // Collections brought forward on this thread for translated
                    // code let go (`releasedCode`), every process's on it together.
                    codeNudges: codeNudgesMade(),
                    // The machine's memory every process takes its memory from, as
                    // the run holds it now, and the grows refused this process; null
                    // where the run has none (`machineMemory`).
                    machineMemory: instance.host?.machineMemory?.() ?? null,
                    // The tab's account beside it: the engine's parts and the
                    // translator's modules, which take nothing of the machine's.
                    tabMemory: instance.host?.tabMemory?.() ?? null,
                    // The guest's memory: the RAM it may reach, what the memory holds of
                    // it now.
                    guestMemory: instance.host?.ramHeld ? { ceiling: instance.memorySize,
                        held: instance.host.ramHeld(),
                        inRun: instance.host.ramInRun?.() === true,
                        ...instance.host.ramGiven?.() }
                        : null,
                    running: instance.running,
                    instructions: retiredEverywhere(instance),
                    traps: instance.thunks ? instance.thunks.size : 0,
                    trapCapacity: instance.thunks ? instance.thunks.capacity : 0,
                    // How many traps the host has answered since boot, so a
                    // program stuck in a trap is visible as a count that grows
                    // with the turns.
                    trapCrossings: instance.host.trapCrossings(),
                    // The other executors' asks that ended a run of this one's
                    // translated code at a back edge.
                    interrupts: instance.host.interrupts?.() ?? null,
                    ports: instance.host.ports ? instance.host.ports() : null,
                    // Under cork, the last slices: where each began and ended and what
                    // it retired, so a run that makes no progress says where it sits.
                    recent: instance.host.recentSlices ? instance.host.recentSlices() : null,
                    recentStarts: instance.host.recentStarts ? instance.host.recentStarts() : null,
                    // The instructions the interpreter has no code for, by opcode.
                    leftInstructions: instance.host.leftInstructions?.() ?? null,
                    // Where the guest is right now. A thread that spins in guest
                    // code makes no host call, so nothing else in this report can
                    // say what it is doing; sampled repeatedly from outside, this
                    // one number names the loop.
                    eip: instance.host.eip(),
                    // And the frame it is in: the current thread's registers,
                    // which the kernel's saved contexts do not hold for it.
                    registers: typeof instance.host.readReg32 === 'function'
                        ? ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'].map(name=>
                            `${name}=${(instance.host.readReg32(name) >>> 0).toString(16)}`)
                            .join(' ')
                        : 'not measured',
                    cork,
                    // What this layer holds of the tab's memory, by zone
                    // (`memory-zones.js`).
                    bytesHeld: bytesHeldOf(instance, cork, null),
                    // The other executors' translators, as each answered last: read, each is
                    // asked again.
                    get executors(){
                        return instance.remotes.map((/** @type {any} */ remote)=>
                            executorRow(instance, remote));
                    },
                    // Those closed or lost and not opened again, as each was then.
                    executorsGone: [...instance.closedRows.values()],
                },
                whole: ()=>{
                    const report = instance.cork ? instance.host?.corkDiagnostics?.()
                        ?? instance.cork.diagnostics() : null;
                    const store = instance.store?.stats?.() ?? null;
                    return {
                        cork: report,
                        // The space's frames (Cellar's figures): resident, paged out, the
                        // evictions that failed and the faults answered later.
                        frames: instance.host?.framesFigures?.() ?? null,
                        // Beside the frames, not in them: a process's end is told by the
                        // numbers of a metric's fields, no deeper (`diagnosticsSummary`).
                        roomWaits: instance.host?.roomWaits?.() ?? null,
                        fileMappings: instance.host?.fileMappings?.() ?? null,
                        // The translations' store: what its opening found, kept and swept.
                        store,
                        bytesHeld: bytesHeldOf(instance, report, store),
                        // Where every slice since boot has gone, by address bucket.
                        // `top` is reported by the bucket's own address rather than by
                        // rank, so two readings are compared bucket by bucket. A page
                        // reads the same without asking (`log.guestByModule`).
                        samples: {
                            slices: instance.samples.slices,
                            overflow: instance.samples.overflow,
                            top: topSamples(instance.samples, 64),
                        },
                        executors: instance.remotes.map((/** @type {any} */ remote)=>
                            executorRow(instance, remote, true)),
                    };
                },
            };
        },

        async dispose(){
            if (current)
            {
                // The translator's own bookkeeping -- a directory store's index --
                // lands before the machine goes away, so the next run finds this
                // one's regions in it. Awaiting also keeps a put in flight from
                // rejecting after the store is gone.
                try
                {
                    await current.cork?.flush?.();
                }
                finally
                {
                    current.host?.release();
                }
                // The process's code goes with it: this thread's full collection
                // is brought forward as for code its translator let go.
                releasedCode(current.cork?.counters?.()?.heldBytes ?? 0);
                if (current.host)
                {
                    current.host.stop();
                }
                // Every executor's worker gone before the machine is. One still
                // opening closes itself once open.
                current.openExecutor = null;
                const opened = await Promise.allSettled([...current.opening.values(),
                    ...current.closing.values()]);
                const closes = await Promise.allSettled([...current.remotes,
                    ...current.lostRemotes].map(remote=>remote.close()));
                /** An executor whose thread runs on writes the process's memory: none is given. */
                let runsOn = current.runsOn || opened.some(one=>one.status === 'rejected'
                    && one.reason instanceof ThreadRunsOn);
                for (const close of closes)
                {
                    if (close.status === 'fulfilled')
                    {
                        continue;
                    }
                    if (!(close.reason instanceof ThreadRunsOn))
                    {
                        throw close.reason;
                    }
                    runsOn = true;
                    current.loss(`the process's memory stays taken: ${close.reason.message}`);
                }
                for (const remote of current.remotes)
                {
                    current.closedRows.set(remote.index,
                        closedRow(current, remote, 'closed with its process'));
                }
                current.remotes = [];
                current.ready = [];
                current.lostRemotes = [];
                // The RAM's frames it held go back to the run's account, its executors gone.
                if (!runsOn)
                {
                    current.contexts.close();
                    if (current.host)
                    {
                        current.host.giveBackAll();
                        await spaceEnded(current.host, current.loss);
                    }
                    for (const { run, at } of current.placed.splice(0))
                    {
                        run.give(at);
                    }
                }
                current.bell = null;
                current.host = null;
                current.thunks = null;
                current.running = false;
                current.stretches?.end();
                current.tableWritten = false;
                current.worstInterpreted = 0;
                current.worstInterpretedAt = 0;
                current.lastFault = null;
                current.samples.buckets.clear();
                current.disposed = true;
            }
            current = null;
        },
    };
}

/** One graph's worth, for the boundary check and for a test that builds this layer alone. */
export const cpuModule = createCpuModule();
