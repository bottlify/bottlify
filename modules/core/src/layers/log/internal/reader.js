/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createJournalCursor, openJournalMemory, INLINE_TEMPLATE } from './shared-journal.js';
import { openAccount, openTable } from '@bottlify/cellar';
import { ACCOUNTED_ZONES, NOT_MEASURED, heldTable } from './metric-names.js';
import { Level, formatText, levelName } from './journal.js';
import { FRAME_DELTAS, NOTES_PER_FRAME, PhaseKind } from './profiler.js';

/** A frame's kinds, in the order the frame table stores them. */
const KINDS = [PhaseKind.HOST, PhaseKind.GUEST, PhaseKind.GPU, PhaseKind.PRESENT];
/** The page size the kernel credits instructions by. */
const PAGE = 0x10000;
/** What a layer's table of its pools of a zone is named by (`metrics.js`). */
const HELD = heldTable('');

/**
 * A row as a reader takes it: a column in nanoseconds (`...Ns`) as milliseconds
 * under its name in `...Ms`, one in millionths (`...Ppm`) as the number itself
 * under its name without it (`metrics.js`).
 *
 * @param {Record<string, number>} row
 * @returns {Record<string, number>}
 */
const readable = row=>{
    /** @type {Record<string, number>} */
    const out = {};
    for (const name in row)
    {
        const unit = name.slice(-3) === 'Ppm' ? 3 : name.slice(-2) === 'Ns' ? 2 : 0;
        out[unit === 0 ? name : unit === 2 ? `${name.slice(0, -2)}Ms` : name.slice(0, -3)]
            = unit === 0 ? row[name] : row[name] / 1e6;
    }
    return out;
};
/** A table's rows in use, readable. @param {import('@bottlify/cellar').TableMemory} descriptor */
const rowsOf = descriptor=>openTable(descriptor).all().map(readable);
/** A table's first row, readable. @param {import('@bottlify/cellar').TableMemory} descriptor */
const rowOf = descriptor=>readable(openTable(descriptor).row(0));

/**
 * The other side of the log: whoever reads it, on whatever thread they have.
 *
 * Built over the memory the engine writes into, not over messages from it.
 * The engine is never asked for a record, a frame or a counter again; it
 * publishes, and this drains, formats, and hands records to as many
 * subscribers as care to register, each for the topics and the level it
 * wants. A subscriber is a function; a topic is a category name; the history
 * is the ring itself, read by sequence, so `recent` and `drain` answer
 * exactly what the engine-side calls used to, without the engine.
 *
 * `poll()` is the one thing the owner of the thread has to call, as often as
 * it likes: nothing here schedules itself, because a page and a worker wait
 * differently and the reader should not know which it is on.
 */

/**
 * Which module an address is in, from the regions the memory layer publishes.
 *
 * Read once and searched per address, on this thread: naming the code a frame
 * was spent in is a reader's question, and the engine stores only the address.
 *
 * @param {Record<string, Record<string, import('@bottlify/cellar').TableMemory>>} tables
 * @param {{ word: (id: number) => string }} cursor
 * @returns {(address: number) => string | null}
 */
function regionNamer(tables, cursor){
    const descriptor = tables.memory?.regions;
    if (!descriptor)
    {
        return ()=>null;
    }
    const regions = rowsOf(descriptor)
        .map(row=>({ base: row.base, end: row.base + row.size, name: cursor.word(row.name) }))
        .sort((one, two)=>one.base - two.base);
    return address=>{
        let low = 0;
        let high = regions.length - 1;
        while (low <= high)
        {
            const middle = (low + high) >> 1;
            const region = regions[middle];
            if (address < region.base)
            {
                high = middle - 1;
            }
            else if (address >= region.end)
            {
                low = middle + 1;
            }
            else
            {
                return region.name;
            }
        }
        return null;
    };
}

/** How many of the cpu sampler's buckets `live` names, the heaviest. */
const LIVE_SAMPLES = 64;

/**
 * The heaviest buckets of the cpu sampler's table (`cpu.samples`), by their
 * address: ranked here, on the reader's thread, from the counts the engine
 * stores as it credits them.
 *
 * @param {import('@bottlify/cellar').TableMemory | undefined} descriptor
 * @param {number} count
 * @returns {{ address: number, instructions: number }[]}
 */
function topBuckets(descriptor, count){
    if (!descriptor)
    {
        return [];
    }
    return rowsOf(descriptor).map(row=>({ address: row.address, instructions: row.instructions }))
        .sort((one, two)=>two.instructions - one.instructions).slice(0, count);
}

/**
 * @typedef {Object} Subscriber
 * @property {Set<string> | null} topics   Null for every topic.
 * @property {number} level
 * @property {(records: import('./journal.js').FormattedRecord[]) => void} sink
 */

/**
 * @typedef {Object} LogMemory
 * @property {import('./shared-journal.js').JournalBuffers} journal
 * @property {Record<string, Record<string, import('@bottlify/cellar').TableMemory>>} [tables]
 * @property {Record<string, Record<string, import('@bottlify/cellar').AccountMemory>>} [accounts]
 */

/**
 * A zone of the run's memory as a reader takes it: its bytes, or not measured;
 * by `<layer>.<pool>`, what each pool published of it; and the pools nothing
 * measured, which a zone's bytes do not hold.
 *
 * @typedef {{ bytes: number | string, pools: Record<string, number | string>,
 *     notMeasured: string[] }} ZoneFigures
 */

/**
 * @param {Object} options
 * @param {LogMemory} options.memory
 */
export function createLogReader({ memory }){
    const cursor = createJournalCursor(openJournalMemory(memory.journal));
    const tables = memory.tables ?? {};
    const accounts = memory.accounts ?? {};
    /** @type {Subscriber[]} */
    const subscribers = [];
    // A block that took over from another starts above zero; those sequences
    // are this reader's history, not records it was lapped past.
    let next = cursor.base();
    let lost = 0;

    /**
     * @param {import('./shared-journal.js').DecodedRecord} record
     * @returns {import('./journal.js').FormattedRecord}
     */
    const detach = record=>{
        const message = record.template === INLINE_TEMPLATE
            ? record.inline
            : cursor.word(record.template);
        return {
            sequence: record.sequence,
            time: record.time,
            level: record.level,
            levelName: levelName(record.level),
            category: cursor.word(record.topic),
            message,
            args: record.args,
            text: formatText(message, record.args),
        };
    };

    /**
     * The records from `from` up to but not including `to`, formatted, with
     * how many of them were gone by the time they were reached.
     *
     * @param {number} from @param {number} to
     */
    const collect = (from, to)=>{
        /** @type {import('./journal.js').FormattedRecord[]} */
        const records = [];
        let gone = 0;
        for (let sequence = from; sequence < to; sequence++)
        {
            const record = cursor.read(sequence);
            if (record)
            {
                records.push(detach(record));
            }
            else
            {
                gone++;
            }
        }
        return { records, gone };
    };

    return {
        Level,

        /**
         * @param {string | string[]} topics   Category names, or `'*'` for all.
         * @param {(records: import('./journal.js').FormattedRecord[]) => void} sink
         * @param {{ level?: number }} [options]  The least severe level delivered.
         * @returns {() => void} unsubscribes
         */
        subscribe(topics, sink, options = {}){
            const wanted = topics === '*' ? null
                : new Set(Array.isArray(topics) ? topics : [topics]);
            /** @type {Subscriber} */
            const subscriber = { topics: wanted, level: options.level ?? Level.TRACE, sink };
            subscribers.push(subscriber);
            return ()=>{
                const at = subscribers.indexOf(subscriber);
                if (at >= 0)
                {
                    subscribers.splice(at, 1);
                }
            };
        },

        /**
         * Reads what has been written since the last poll and hands it out.
         *
         * @param {number} [limit]  At most this many records in one poll.
         * @returns {{ delivered: number, lost: number }}
         */
        poll(limit = 4096){
            const oldest = cursor.oldest();
            if (next < oldest)
            {
                lost += oldest - next;
                next = oldest;
            }
            const to = Math.min(cursor.written(), next + limit);
            const { records, gone } = collect(next, to);
            lost += gone;
            next = to;
            if (records.length > 0)
            {
                for (const subscriber of subscribers)
                {
                    const batch = subscriber.topics === null && subscriber.level >= Level.TRACE
                        ? records
                        : records.filter(record=>record.level <= subscriber.level
                            && (subscriber.topics === null
                                || subscriber.topics.has(record.category)));
                    if (batch.length > 0)
                    {
                        subscriber.sink(batch);
                    }
                }
            }
            return { delivered: records.length, lost: lost };
        },

        /** Records the poll cursor was lapped past, in total. */
        lost: ()=>lost,

        /**
         * The sequence this block's first record gets. A keeper following a
         * replacement starts its own cursor here rather than counting the
         * earlier sequences as lapped.
         */
        base: ()=>cursor.base(),

        /**
         * Settles once record `sequence` is written (true), or after `timeoutMs`
         * (false): what a reader that follows the journal waits on, in place of a clock.
         *
         * @param {number} sequence @param {number} timeoutMs @returns {Promise<boolean>}
         */
        arrival: (sequence, timeoutMs)=>cursor.arrival(sequence, timeoutMs),

        /** @param {number} [count] */
        recent(count = 100){
            const written = cursor.written();
            const from = Math.max(cursor.oldest(), written - Math.max(0, count));
            return collect(from, written).records;
        },

        /**
         * Everything since a sequence, with where to resume -- the same
         * answer the engine used to give, read here instead.
         *
         * @param {number} [since] @param {number} [limit]
         */
        drain(since = 0, limit = 1000){
            const start = Math.max(since, cursor.oldest());
            const end = Math.min(cursor.written(), start + Math.max(0, limit));
            const { records, gone } = collect(start, end);
            return { records, from: start, next: end, lost: start - since + gone };
        },

        /** @param {number} id A dictionary id, as a table stores a name. */
        word: id=>cursor.word(id),

        /**
         * A layer's table by name, or null if the layer publishes no such thing.
         *
         * @param {string} layer @param {string} name
         */
        table(layer, name){
            const descriptor = tables[layer]?.[name];
            return descriptor ? openTable(descriptor) : null;
        },

        /**
         * A layer's counters as a record, the shape a diagnostics table used
         * to carry them in.
         *
         * @param {string} layer
         * @returns {Record<string, number>}
         */
        counters(layer){
            const descriptor = tables[layer]?.counters;
            return descriptor ? rowOf(descriptor) : {};
        },

        /**
         * The run's memory by zone, read where it lies (`memory-zones.js`): an
         * accounted zone as its account holds it now, any other as the sum of
         * the pools the layers published of it, each pool nothing measured
         * named in `notMeasured`. A zone nobody published is not measured.
         *
         * @returns {Record<string, ZoneFigures>}
         */
        zones(){
            /** @type {Record<string, ZoneFigures>} */
            const zones = {};
            for (const [zone, [account, kind]] of Object.entries(ACCOUNTED_ZONES))
            {
                const placed = accounts.cpu?.[account];
                const bytes = placed ? openAccount(placed).figures().kinds?.[kind]?.bytes
                    : undefined;
                zones[zone] = { bytes: typeof bytes === 'number' ? bytes : NOT_MEASURED,
                    pools: {}, notMeasured: [] };
            }
            for (const [layer, named] of Object.entries(tables))
            {
                for (const [name, descriptor] of Object.entries(named))
                {
                    if (!name.startsWith(HELD))
                    {
                        continue;
                    }
                    const zone = name.slice(HELD.length);
                    const into = zones[zone]
                        ??= { bytes: NOT_MEASURED, pools: {}, notMeasured: [] };
                    const table = openTable(descriptor);
                    const [bytes, measured] = [table.row(0), table.row(1)];
                    for (const pool of table.columns)
                    {
                        const key = `${layer}.${pool}`;
                        into.pools[key] = measured[pool] === 1 ? bytes[pool] : NOT_MEASURED;
                        if (measured[pool] !== 1)
                        {
                            into.notMeasured.push(key);
                        }
                        else if (!(zone in ACCOUNTED_ZONES))
                        {
                            into.bytes = (typeof into.bytes === 'number' ? into.bytes : 0)
                                + bytes[pool];
                        }
                    }
                }
            }
            return zones;
        },

        /**
         * The profiler's frames, oldest first, in the shape `log.frames`
         * answered them -- read from the frame table, names looked up here.
         *
         * @param {number} [count]
         */
        frames(count = 240){
            const table = tables.log?.frames;
            // A production bundle builds no profiler, so there is no table to read.
            if (import.meta.BOTTLIFY_DIAGNOSTICS === false || !table)
            {
                return [];
            }
            const rows = rowsOf(table);
            const named = regionNamer(tables, cursor);
            const from = Math.max(0, rows.length - count);
            return rows.slice(from).map((row, at)=>{
                /** @type {Record<string, number>} */
                const notes = {};
                for (let i = 0; i < NOTES_PER_FRAME; i++)
                {
                    if (row[`note${i}`] >= 0)
                    {
                        notes[cursor.word(row[`note${i}`])] = row[`amount${i}`];
                    }
                }
                // The mirrored counters are cumulative where they are written,
                // so a frame's own figure is the step from the row before it.
                // The oldest row on the ring has no predecessor and reports
                // nothing rather than its whole run's total, and a counter that
                // went backwards -- a machine restarted under the reader --
                // reports nothing rather than a negative count.
                const before = rows[from + at - 1] ?? null;
                /** @type {Record<string, number>} */
                const counters = {};
                for (const entry of FRAME_DELTAS)
                {
                    counters[entry.column] = before
                        ? Math.max(0, row[entry.column] - before[entry.column])
                        : 0;
                }
                return {
                    index: row.index,
                    startedAt: row.startedAtMs,
                    ms: row.frameMs,
                    byKind: Object.fromEntries(KINDS.map(kind=>[kind, row[`${kind}Ms`]])),
                    sampled: Object.fromEntries(KINDS.map(kind=>[kind,
                        row[`sampled${kind[0].toUpperCase()}${kind.slice(1)}Ms`]])),
                    hostShare: row.hostShare,
                    longest: { name: cursor.word(row.longest), ms: row.longestMs },
                    // With the rate it managed, in instructions per second:
                    // one slow quantum is what most stalls are made of, and a
                    // count and a duration side by side do not say so.
                    longestGuest: { ms: row.longestGuestMs,
                        instructions: row.longestGuestInstructions,
                        rate: row.longestGuestMs > 0
                            ? row.longestGuestInstructions / row.longestGuestMs * 1000 : 0 },
                    waits: row.waits,
                    compiles: row.compiles,
                    idleMs: row.idleMs,
                    instructions: counters.retired,
                    counters,
                    // Whose instructions they were, and the code the frame's
                    // heaviest slice began in.
                    thread: {
                        name: row.thread >= 0 ? cursor.word(row.thread) : null,
                        instructions: row.threadInstructions,
                        at: row.threadAt,
                        module: named(row.threadAt),
                    },
                    // What fell out of translated code: the heaviest single
                    // interpreted stretch and the address it began at, named.
                    interpreted: {
                        worst: row.interpretedWorst,
                        at: row.interpretedAt,
                        module: named(row.interpretedAt),
                    },
                    // What the host put into guest memory, and which of our own
                    // calls put most of it there. `bytes` is every write the
                    // cpu layer made; `busiestBytes` only those that came through
                    // the memory layer, so a large gap between the two says a
                    // writer is going round it.
                    wrote: {
                        bytes: counters.hostWrittenBytes,
                        busiest: row.writer >= 0 ? cursor.word(row.writer) : null,
                        busiestBytes: row.writerBytes,
                    },
                    notes,
                };
            });
        },

        /**
         * The profile `log.profile` answered: every phase by self time, the
         * worst frames, and the share the thresholds watch.
         *
         * @param {number} [worst]
         */
        profile(worst = 5){
            const recent = this.frames();
            let totalMs = 0;
            let hostMs = 0;
            for (const frame of recent)
            {
                totalMs += frame.ms;
                hostMs += frame.byKind.host + frame.sampled.host;
            }
            const phases = tables.log?.phases ? rowsOf(tables.log.phases) : [];
            return {
                frames: tables.log?.frames ? openTable(tables.log.frames).written() : 0,
                hostShare: totalMs > 0 ? hostMs / totalMs : 0,
                averageFrameMs: recent.length > 0 ? totalMs / recent.length : 0,
                phases: phases
                    .map(row=>({ name: cursor.word(row.name), kind: KINDS[row.kind] ?? 'host',
                        count: row.count, totalMs: row.totalMs, selfMs: row.selfMs,
                        worstMs: row.worstMs }))
                    .sort((one, two)=>two.selfMs - one.selfMs),
                worstFrames: [...recent].sort((one, two)=>two.ms - one.ms).slice(0, worst),
                recentFrames: recent,
            };
        },

        /**
         * Which of the program's own code the machine is spent on: the
         * kernel's instructions by page, summed by the region each page is
         * in. The walk and the sort happen here, on this thread, over the
         * arrays the engine only ever adds to.
         *
         * @returns {Record<string, number>} region name to instructions, heaviest first
         */
        guestByModule(){
            const pages = tables.kernel?.pages ? openTable(tables.kernel.pages) : null;
            if (!pages)
            {
                return {};
            }
            const regions = tables.memory?.regions ? rowsOf(tables.memory.regions) : [];
            /** @type {Map<string, number>} */
            const byName = new Map();
            let region = 0;
            for (let page = 0; page < pages.rows; page++)
            {
                const instructions = pages.get(page, 0);
                if (instructions === 0)
                {
                    continue;
                }
                const address = page * PAGE;
                // Regions are published lowest first and pages are walked
                // upwards, so the region cursor only ever moves forward.
                while (region < regions.length
                    && address >= regions[region].base + regions[region].size)
                {
                    region++;
                }
                const hit = region < regions.length && address >= regions[region].base
                    ? regions[region] : null;
                // The last row is where the kernel puts an address outside
                // guest memory altogether, which no region can name.
                const name = page === pages.rows - 1 ? 'elsewhere'
                    : hit ? cursor.word(hit.name) : 'unmapped';
                byName.set(name, (byName.get(name) ?? 0) + instructions);
            }
            return Object.fromEntries([...byName].sort((one, two)=>two[1] - one[1]));
        },

        /**
         * Who writes into guest memory, over the whole run: the name a write
         * was charged to, the bytes and the count, heaviest first. The sort
         * and the name lookup happen here, on this thread.
         *
         * @returns {{ name: string, bytes: number, writes: number }[]}
         */
        writers(){
            const table = tables.memory?.writers;
            if (!table)
            {
                return [];
            }
            return rowsOf(table)
                .filter(row=>row.writes > 0)
                .map(row=>({ name: cursor.word(row.name), bytes: row.bytes,
                    writes: row.writes }))
                .sort((one, two)=>two.bytes - one.bytes);
        },

        /**
         * What a view that follows a run reads once a second, in one answer:
         * every figure cumulative since the engine started, so a view takes
         * two and subtracts. Read from the tables the layers fill once a frame
         * (`docs/core/api.md`, `log.live`); a layer that publishes nothing
         * leaves its part empty or null, never zero.
         */
        live(){
            const cpu = tables.cpu?.counters ? rowOf(tables.cpu.counters) : null;
            const graphics = tables.graphics?.counters ? rowOf(tables.graphics.counters) : null;
            const last = tables.graphics?.lastFrame ? rowsOf(tables.graphics.lastFrame) : [];
            return {
                instructions: cpu ? cpu.instructions : null,
                // Every phase, not a top few: what no phase covered is the wall
                // time less all of them, which a top few would overstate.
                phases: tables.log?.phases ? rowsOf(tables.log.phases)
                    .map(row=>({ name: cursor.word(row.name), kind: KINDS[row.kind] ?? 'host',
                        count: row.count, selfMs: row.selfMs })) : [],
                threads: this.threads().map((/** @type {any} */ thread)=>({ id: thread.id,
                    name: thread.name, instructions: thread.instructions, state: thread.state })),
                regions: tables.memory?.regions ? rowsOf(tables.memory.regions)
                    .map(row=>({ name: cursor.word(row.name), base: row.base, size: row.size }))
                    : [],
                samples: topBuckets(tables.cpu?.samples, LIVE_SAMPLES),
                hooks: tables.bridge?.hooks ? rowsOf(tables.bridge.hooks)
                    .map(row=>({ name: cursor.word(row.name), calls: row.calls, ms: row.hookMs }))
                    : [],
                graphics: graphics && {
                    shown: graphics.shown,
                    shownBy: tables.graphics?.shownBy ? Object.fromEntries(
                        rowsOf(tables.graphics.shownBy)
                            .map(row=>[cursor.word(row.name), row.count])) : {},
                    device: graphics.device === 1 ? { draws: graphics.draws,
                        gpuFrames: graphics.gpuFrames, gpuMs: graphics.gpuMs } : null,
                    lastFrame: last[0] ?? null,
                    worker: graphics.worker === 1 ? { batches: graphics.workerBatches,
                        readSelfMs: graphics.workerReadSelfMs,
                        sweepMs: graphics.workerSweepMs } : null,
                },
            };
        },

        /**
         * The kernel's threads as the table holds them, names and states as
         * words.
         */
        threads(){
            const table = tables.kernel?.threads;
            if (!table)
            {
                return [];
            }
            return rowsOf(table).map(row=>({
                ...row,
                name: cursor.word(row.name),
                state: ['ready', 'running', 'blocked', 'terminated'][row.state] ?? '?',
                boosted: row.boosted === 1,
                waitingOn: row.waitingOn >= 0 ? cursor.word(row.waitingOn) : null,
            }));
        },
    };
}

/**
 * The zones of a run whose layers publish in several places, a process each:
 * an accounted zone is the run's, whoever names its account, and what else a
 * zone holds is the sum of every process's pools.
 *
 * @param {Record<string, ZoneFigures>[]} each
 * @returns {Record<string, ZoneFigures>}
 */
export function sumZones(each){
    /** @param {number | string | undefined} one @param {number | string} two */
    const sum = (one, two)=>(typeof one !== 'number' ? two
        : typeof two === 'number' ? one + two : one);
    /** @type {Record<string, ZoneFigures>} */
    const all = {};
    for (const zones of each)
    {
        for (const [zone, { bytes, pools, notMeasured }] of Object.entries(zones))
        {
            const into = all[zone] ??= { bytes: NOT_MEASURED, pools: {}, notMeasured: [] };
            into.bytes = zone in ACCOUNTED_ZONES && typeof into.bytes === 'number'
                ? into.bytes : sum(into.bytes, bytes);
            for (const [pool, held] of Object.entries(pools))
            {
                into.pools[pool] = sum(into.pools[pool], held);
            }
            into.notMeasured = [...new Set([...into.notMeasured, ...notMeasured])];
        }
    }
    return all;
}
