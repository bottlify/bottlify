/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { Level, createJournal, toLevel } from './internal/journal.js';
import {
    FRAME_COLUMNS, FRAME_MIRROR, PHASE_COLUMNS, PHASE_ROWS, PhaseKind, createProfiler,
} from './internal/profiler.js';
import { createMetrics } from './internal/metrics.js';

/**
 * log -- what the engine says about itself while it runs, and where its time
 * went.
 *
 * Two instruments over one kind of storage. The journal answers "what
 * happened", the profiler answers "how long did it take and whose time was it",
 * and both write into a ring of slots made once at startup. The journal is left
 * on in a build that ships; the profiler is left out of a production bundle.
 *
 * This layer requires nothing and reaches for nothing. The clock is injected
 * because the engine has its own notion of time and a test needs a clock it can
 * step by hand; the sinks are injected because where a line ends up -- a
 * console, a collector, a transport out of the worker -- is the decision of
 * whoever assembles the engine, not of the thing being logged. The run's memory
 * (`run`) is given too: the journal lies there, the run's for as long as it runs.
 *
 * Nothing the engine writes here is read back through the engine. The journal,
 * the frames, the phase rows and every layer's counters live in memory that
 * `memory()` hands out once, and a reader built over it -- on the page, in a
 * worker of its own -- reads and formats there. The calls that still answer
 * from this side (`recent`, `drain`, `frames`, `profile`) exist for the
 * thread that owns the engine and for the transition; each is a read of the
 * same memory, not a walk of anything else.
 */

/**
 * How many phases a diagnostics snapshot names.
 *
 * Enough that the run loop's own phases and the busiest host calls appear in
 * the same table: the question this instrument answers is which of the two the
 * time went to, and a list too short to hold both cannot answer it.
 */
const TOP_PHASES = 16;

/** The layer's own counters, in the order they are published. */
const REJECTED = 0;
const UNBALANCED = 1;

/** What is said of a slow frame's waits, by the longest, and the least of them worth it. */
const WAITS_TOLD = 6;
const WAIT_TOLD_MS = 5;
/** The notes that are times waited (`frame-waits.js`, the bridge's, the run loop's `idle-`).
 * @param {Record<string, number>} notes */
const waitsOf = notes=>{
    // cold: a report's.
    const waits = Object.entries(notes).filter(([name, ms])=>ms >= WAIT_TOLD_MS
        && /^idle-| waited: |^executors /.test(name)).sort((one, two)=>two[1] - one[1]);
    return waits.length === 0 ? '' : ` [${waits.slice(0, WAITS_TOLD) // cold: so
        .map(([name, ms])=>`${name} ${ms.toFixed(0)}ms`).join('; ')}]`; // cold: so
};

/** As many pages put out and straight back in a frame, and they are what it was held by. */
const PAGES_BACK_TOLD = 16;
/** @param {Record<string, number>} notes */
const pagesBackOf = ({ pagesBack = 0 })=>(pagesBack < PAGES_BACK_TOLD ? ''
    : ` [${pagesBack} pages put out and straight back: too few beside the other processes]`);

/** What `profile` answers with no profiler to ask: a closed machine, or a production bundle. */
const noProfile = ()=>({
    // Said, not left to the zeros below: a meter reading them took a build
    // that records no frames for a run that drew none.
    notMeasured: 'no frame record: the build has no diagnostics (a diagnostic build keeps one)',
    frames: 0,
    unbalanced: 0,
    imbalances: [],
    openPhases: 0,
    hostShare: 0,
    averageFrameMs: 0,
    averageGuestMs: 0,
    averageHostMs: 0,
    phases: [],
    worstFrames: [],
    slowestFrames: [],
    recentFrames: [],
});

/**
 * The run's profiler's frame and phase tables, in a place of exactly their
 * size that no process gives back: the run's close does.
 *
 * @param {any} run @param {number} frames  rows of the frame table
 * @param {(detail: string) => void} [refused]  told of a figure its tables refuse
 */
const runTables = (run, frames, refused = ()=>{})=>{
    const shapes = {
        frames: { rows: frames, columns: FRAME_COLUMNS },
        phases: { rows: PHASE_ROWS, columns: PHASE_COLUMNS },
    };
    const lasting = createMetrics(run, refused);
    return {
        frames: lasting.table('log', 'frames', shapes.frames),
        phases: lasting.table('log', 'phases', shapes.phases),
    };
};

/** The log layer's module for one graph; see `bringLayers`. */
export function createLogModule(){
    /**
     * The instance this module object made last, for `diagnostics()` and
     * `dispose()`. Every graph is given module objects of its own
     * (`bringLayers`), so a child's graph built beside its parent's has
     * its own and neither one's going reaches the other's.
     *
     * The module contract puts both on the module rather than on the api, so
     * something outside a `create()` call has to be able to see in. That is
     * the only reason this exists, and it holds a reference rather than the
     * state itself -- the journal belongs to the closure `create()` returns,
     * so a second instance in one realm cannot take the first one's ring.
     * Disposing marks the instance closed, so a call still in flight when the
     * machine went away answers nothing instead of dereferencing what is
     * gone.
     *
     * @type {any}
     */
    let current = null;

    return {
        name: 'log',
        version: '0.1.0',
        requires: /** @type {readonly string[]} */ ([]),

        /**
         * @param {any} config
         * @returns {Promise<any>}
         */
        async create(config){
            /**
             * Everything this instance owns, and whether it is still open.
             *
             * The calls an api hands out close over this object rather than over
             * module-level bindings, because `create()` may run more than once in
             * one realm -- a process replacement does, and the plan for more than
             * one machine in a worker needs two at once -- so each run keeps its
             * own ring.
             *
             * @type {{ journal: any, profiler: any, registry: any, issues: string[],
             *     disposed: boolean }}
             */
            const state = {
                journal: null,
                profiler: null,
                registry: null,
                issues: [],
                disposed: false,
            };
            let now = config?.now;
            if (typeof now !== 'function')
            {
                // Rather than reaching for a clock this layer is not allowed to
                // know about. Every duration then reads as zero, which is visible
                // and reported, instead of plausible and wrong.
                now = ()=>0;
                state.issues.push(
                    'No clock was configured: timestamps and durations are all zero.');
            }

            /** @type {Record<string, number>} */
            const categories = {};
            for (const [name, level] of Object.entries(config?.categories ?? {}))
            {
                categories[name] = toLevel(level);
            }

            // A journal handed in is the run's: a process started beside another,
            // or in place of it, writes into the one its first process made, so a
            // run has one journal, one clock and one order of records whatever
            // it starts. Its sinks are its maker's and are not added again.
            const shared = config?.journal ?? null;
            if (!config?.run)
            {
                throw new Error('log: the journal and the tables lie in the run\'s memory, and'
                    + ' none was given (`run`)');
            }
            const journal = shared ?? createJournal({
                run: config.run,
                now,
                capacity: config?.capacity,
                bytes: config?.bytes,
                dictionary: config?.dictionary,
                level: config?.level === undefined ? undefined : toLevel(config.level),
                categories,
                sequenceBase: config?.sequenceBase,
            });
            state.journal = journal;
            // A figure a table refuses is said in the journal, once a cell.
            const refused = (/** @type {string} */ detail)=>journal.write(Level.ERROR, 'log', detail);
            const registry = createMetrics(config.run, refused);
            state.registry = registry;
            const own = registry.counters('log', ['rejected', 'unbalancedPhases']);
            // The profiler and its tables are a measurement nothing the machine
            // does reads, so a production bundle leaves them out of itself
            // (`import.meta.BOTTLIFY_DIAGNOSTICS`); a reader then finds no frames.
            // A profiler made here is the run's (a later process is handed it), so
            // its tables lie in a place of their own that this process's going
            // leaves to the run; a process handed one publishes that one's.
            const tables = import.meta.BOTTLIFY_DIAGNOSTICS === false ? null
                : config?.profiler ? config.profiler.tables ?? null
                    : runTables(config.run, config?.frames ?? 240, refused);
            if (tables)
            {
                registry.adopt('log', 'frames', tables.frames);
                registry.adopt('log', 'phases', tables.phases);
            }
            // The profiler is given the *host's* clock, not the guest's.
            //
            // A journal entry is stamped with guest time, because that is the time
            // the program itself would quote. A phase is measured to answer how
            // long something took us, and the guest's clock is credited in lumps
            // from wall time as the scheduler runs -- so measuring against it says
            // a slice took whatever the guest was credited, not what it cost. Read
            // that way, a run of ten minutes reports sixty-eight milliseconds.
            // `performance.now` where there is one, because `Date.now` moves in
            // whole milliseconds: a phase entered tens of thousands of times reads
            // as a column of zeroes and ones, which is a distribution rather than a
            // measurement, and the short phases are exactly the ones it ruins.
            //
            // A profiler handed in is the run's, as the journal is: what is measured
            // is the output - the frames and the sound the machine gives - and a
            // launcher's game, started beside it, presents into the one the run
            // began with, its clock from the machine's start, not the process's.
            const profiler = config?.profiler
                ?? (import.meta.BOTTLIFY_DIAGNOSTICS !== false && tables ? createProfiler({
                    now: config?.wallClock ?? (typeof performance === 'undefined'
                        ? ()=>Date.now()
                        : ()=>performance.now()),
                    frames: config?.frames,
                    tables,
                    run: config.run,
                    intern: journal.intern,
                    word: journal.word,
                }) : null);
            state.profiler = profiler;
            registry.onFrame(()=>{
                own.set(0, REJECTED, journal.rejected());
                own.set(0, UNBALANCED, profiler?.unbalanced() ?? 0);
            });

            /**
             * Where each of a frame's mirrored columns is read from. Resolved at
             * the first frame rather than here: the layers whose counters a frame
             * carries are created after this one, so there is nothing to find yet.
             * A column no layer answers is reported and reads as zero, rather
             * than changing the row's layout under the reader.
             */
            let mirrored = false;
            const resolveMirror = ()=>{
                mirrored = true;
                /** @type {(import('@bottlify/cellar').Table | null)[]} */
                const rows = [];
                /** @type {number[]} */
                const indices = [];
                for (const entry of FRAME_MIRROR)
                {
                    const table = registry.find(entry.layer, 'counters');
                    const index = table ? table.columns.indexOf(entry.counter) : -1;
                    rows.push(index >= 0 ? table : null);
                    indices.push(index >= 0 ? index : 0);
                    if (index < 0)
                    {
                        state.issues.push(`No ${entry.layer} counter named "${entry.counter}":`
                            + ` every frame reports ${entry.column} as zero.`);
                    }
                }
                profiler?.mirror(rows, indices);
            };

            for (const sink of shared ? [] : config?.sinks ?? [])
            {
                journal.addSink(sink);
            }

            /**
             * Whether this instance is still open. A call that was in flight when
             * the machine was disposed must not find the journal gone: the contract
             * of a writer that never waits and never throws holds after disposal
             * too, so every call answers empty rather than dereferencing what is
             * gone.
             */
            const live = ()=>!state.disposed;

            /**
             * @param {number} level
             * @returns {(category: string, message: string,
             *            a?: any, b?: any, c?: any, d?: any) => void}
             */
            const at = level=>(category, message, a, b, c, d)=>{
                if (!live())
                {
                    return;
                }
                journal.write(level, category, message, a, b, c, d);
            };

            current = state;
            return {
                Level,
                PhaseKind,

                error: at(Level.ERROR),
                warn: at(Level.WARN),
                info: at(Level.INFO),
                debug: at(Level.DEBUG),
                trace: at(Level.TRACE),

                /**
                 * @param {number} level @param {string} category @param {string} message
                 * @param {any} [a] @param {any} [b] @param {any} [c] @param {any} [d]
                 */
                write: (level, category, message, a, b, c, d)=>{
                    if (!live())
                    {
                        return;
                    }
                    journal.write(level, category, message, a, b, c, d);
                },

                /** @param {string} category @param {number} level */
                enabled: (category, level)=>live() && journal.enabled(category, level),
                /** The journal itself, for a machine built beside this one to write into. */
                journal: ()=>journal,
                /** The profiler this log measures with: the run's, for the next process. */
                profiler: ()=>profiler,
                /** Moves with every level change: an `enabled` answer holds until it does. */
                revision: ()=>(live() ? journal.revision() : -1),
                /**
                 * The revision as a one-element cell, for a caller that
                 * checks it on every host call without a call in here.
                 *
                 * @returns {Int32Array}
                 */
                revisionCell: ()=>journal.revisionCell(),
                /** @param {string} category @param {unknown} level */
                setLevel: (category, level)=>{
                    if (live())
                    {
                        journal.setLevel(category, toLevel(level));
                    }
                },
                /** @param {unknown} level */
                setDefaultLevel: level=>{
                    if (live())
                    {
                        journal.setDefaultLevel(toLevel(level));
                    }
                },
                /** @param {string} category */
                levelOf: category=>live() ? journal.levelOf(category) : Level.OFF,

                /** @param {(records: any[]) => void} sink @returns {() => void} removes it */
                addSink: sink=>live() ? journal.addSink(sink) : (()=>{}),
                flush: ()=>live() ? journal.flush() : 0,
                /** @param {number} [count] */
                recent: count=>live() ? journal.recent(count) : [],
                /** @param {string} text @returns {number} its id in the journal's dictionary */
                intern: text=>live() ? journal.intern(text) : -1,

                /**
                 * Where the layers publish their figures, and what a reader
                 * elsewhere needs to find them. A layer registers at create and
                 * writes in place from then on.
                 */
                metrics: registry,

                /**
                 * Everything a reader elsewhere is built over: the journal's block,
                 * every layer's tables and the accounts they name. Made once, after
                 * every layer has registered, and handed across a thread boundary as it is.
                 *
                 * @returns {import('./internal/reader.js').LogMemory}
                 */
                memory: ()=>({ journal: journal.memory(), tables: registry.describe(),
                    accounts: registry.accounts() }),
                /**
                 * @param {number} [since] @param {number} [limit]
                 * @returns {any}
                 */
                drain: (since, limit)=>live()
                    ? journal.drain(since, limit)
                    : { records: [], from: 0, next: 0, lost: 0 },
                templates: ()=>live() ? journal.templates() : [],

                /** @param {string} name @param {string} [kind] */
                begin: (name, kind)=>{
                    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && live())
                    {
                        profiler?.begin(name, kind);
                    }
                },
                /**
                 * @param {string} [name] @param {{ instructions?: number }} [detail]
                 */
                end: (name, detail)=>{
                    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && live())
                    {
                        profiler?.end(name, detail);
                    }
                },
                /** What the last phase to end took; 0 where phases are not timed. */
                measured: ()=>(import.meta.BOTTLIFY_DIAGNOSTICS !== false && live()
                    ? profiler?.measured() ?? 0 : 0),
                /** @param {number} [count] */
                compiled: count=>{
                    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && live())
                    {
                        profiler?.compiled(count);
                    }
                },
                /** @param {string | (() => string)} name @param {number} amount */
                note: (name, amount)=>{
                    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && live())
                    {
                        profiler?.note(name, amount);
                    }
                },
                /** How long the frame under way is open, ms: what made a long one is worth a note. */
                openFor: ()=>(import.meta.BOTTLIFY_DIAGNOSTICS !== false && live()
                    ? profiler?.openFor() ?? 0 : 0),
                beginFrame: ()=>{
                    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && live())
                    {
                        profiler?.beginFrame();
                    }
                },
                // The one moment on the engine thread when figures nobody keeps
                // as they run are copied into their tables -- before the frame's
                // own row is written, so that the row carries the counters as they
                // stand at its close rather than as they stood at the one before.
                // The samplers run whether or not a profiler is built: the cpu
                // layer's feeds the translator.
                endFrame: (copy = true)=>{
                    if (!live())
                    {
                        return null;
                    }
                    registry.sample();
                    if (import.meta.BOTTLIFY_DIAGNOSTICS === false || profiler === null)
                    {
                        return null;
                    }
                    if (!mirrored)
                    {
                        resolveMirror();
                    }
                    return profiler.endFrame(copy);
                },
                /** @param {number} [count] */
                frames: count=>(import.meta.BOTTLIFY_DIAGNOSTICS !== false && live()
                    ? profiler?.frames(count) ?? [] : []),
                /** @param {number} [worst] */
                profile: worst=>(import.meta.BOTTLIFY_DIAGNOSTICS !== false && live() && profiler
                    ? profiler.snapshot(worst) : noProfile()),
            };
        },

        /** @returns {import('../../system/contract.js').ModuleDiagnostics} */
        diagnostics(){
            const instance = current;
            if (!instance || instance.disposed)
            {
                return { name: 'log', version: '0.1.0', status: 'created', metrics: {} };
            }
            const profile = import.meta.BOTTLIFY_DIAGNOSTICS !== false && instance.profiler
                ? instance.profiler.snapshot(3) : null;
            if (profile === null)
            {
                // A production bundle's: the journal alone, whose count a process
                // replacement carries on from.
                return {
                    name: 'log', version: '0.1.0', status: 'ready',
                    metrics: { journal: instance.journal.diagnostics() },
                    issues: [...instance.issues],
                };
            }
            return {
                name: 'log',
                version: '0.1.0',
                status: 'ready',
                metrics: {
                    journal: instance.journal.diagnostics(),
                    // The share the thresholds watch, kept where a snapshot will
                    // find it without anyone having to ask for a profile.
                    hostShare: profile.hostShare,
                    frames: profile.frames,
                    averageFrameMs: profile.averageFrameMs,
                    averageGuestMs: profile.averageGuestMs,
                    averageHostMs: profile.averageHostMs,
                    unbalancedPhases: profile.unbalanced,
                    // Which ones, for the first few: a count says the accounting is
                    // wrong somewhere, a name says where.
                    imbalances: profile.imbalances,
                    // The run's slowest frames, each with what held it longest: what
                    // a freeze was made of, long after the ring of recent frames
                    // has moved past it.
                    slowFrames: profile.slowestFrames.map((/** @type {any} */ frame)=>
                        `#${frame.index} ${frame.ms.toFixed(0)}ms`
                        + ` at=${(frame.startedAt / 1000).toFixed(1)}s`
                        + ` host=${frame.byKind.host.toFixed(0)}`
                        + ` guest=${frame.byKind.guest.toFixed(0)}`
                        + ` longest=${frame.longest.name}:${frame.longest.ms.toFixed(0)}`
                        + ` slice=${frame.longestGuest.ms.toFixed(0)}ms`
                        + `/${frame.longestGuest.instructions}${waitsOf(frame.notes)}`
                        + pagesBackOf(frame.notes)),
                    topPhases: profile.phases.slice(0, TOP_PHASES).map((/** @type {any} */ row)=>
                        `${row.name} ${row.kind} x${row.count} self=${row.selfMs.toFixed(3)}`
                        + ` worst=${row.worstMs.toFixed(3)}`),
                    // Every phase's self time together, the top sixteen's and the
                    // rest's: wall time minus this is time no phase accounted for,
                    // which the top sixteen alone would overstate.
                    phasesSelfMs: profile.phases.reduce((/** @type {number} */ sum,
                        /** @type {any} */ row)=>sum + row.selfMs, 0),
                },
                issues: [...instance.issues],
            };
        },

        async dispose(){
            if (current)
            {
                current.disposed = true;
                // The process's tables go with it; the run's profiler's stay.
                current.registry?.dispose();
            }
            current = null;
        },
    };
}

/** One graph's worth, for the boundary check and for a test that builds this layer alone. */
export const logModule = createLogModule();
