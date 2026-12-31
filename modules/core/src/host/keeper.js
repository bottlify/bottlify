/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The log keeper: a worker that owns the log on behalf of the page.
 *
 * The engine publishes its journal, counters and tables into shared memory and
 * never answers a reader. Something has to drain that ring before it laps,
 * keep the history a live view reads back, work out the derived views -- the
 * frames, the profile, the attribution by module -- and hand records to
 * whoever subscribed. All of that used to sit on the page's main thread, next
 * to the code that composes the picture, and on an origin without shared
 * memory on the engine's own thread. This is that reader moved to a worker of
 * its own, so neither of those threads pays for logging at all.
 *
 * The keeper is handed a block (`attach`), follows it as records arrive, and
 * answers requests from what it kept; when the machine is rebuilt on a child's
 * image it is simply handed the next block and goes on. Its history is its
 * own ring, so a `drain` cursor taken before a replacement resolves in the
 * records the keeper already holds. A `recent` or `drain` read polls the
 * current block first, so a tail written since the last look -- the lines a
 * crash popup is built from -- is answered at once.
 *
 * Where processes run in workers of their own, each hands over its own tables
 * (`process`) and takes them back before it goes; the block is the journal of them all and the
 * tables of the program on the engine's thread. The derived views are of the one that presents.
 *
 * It is deliberately not a transport for the writer: a record never crosses as
 * a message on the way in. `attach` hands over memory, and the keeper reads it
 * where the engine wrote it. The page's reads come on a Cellar link the engine
 * placed in the run's memory. Its end is handed over once. Every block
 * follows on that link in order with reads, including the first one.
 */

import { WrongLayout, openLink } from '@bottlify/cellar';
import { linkSide } from '../system/run-link.js';
import { createLogReader, sumZones } from '../layers/log/reader.js';
import { journalPlaces } from './journal-places.js';
import { watchSleeps } from '../system/sleeps.js';
import { linkable } from './page-link.js';

/**
 * How long one wait for the next record lasts before the keeper looks whether it was
 * closed or handed another block: a wake, not a clock it reads by.
 */
const FOLLOW_BOUND_MS = 1000;
/** How many records one look may carry. */
export const MIRROR_LIMIT = 4000;
/** How many records the keeper holds when nobody named a capacity. */
export const MIRROR_CAPACITY = 4096;
/**
 * The most characters of records one answer carries: at three bytes each they are one record of
 * the link, which a bottle with no page free has no room to gather a longer one in.
 */
const ANSWER_CHARS = 80_000;
/** What a record takes beside its text and category, more than any. */
const RECORD_CHARS = 100;
/** Most rounds one poll may take before it waits again. */
const POLL_ROUNDS = 16;

/**
 * @typedef {Object} KeeperPort
 * @property {(message: any, transfer?: any[]) => void} postMessage
 * @property {((event: { data: any }) => void) | null} onmessage
 */

/**
 * @typedef {Object} KeeperOptions
 * @property {number} [capacity]   Records of history kept.
 * @property {boolean} [follow]  Whether the keeper reads the block as each record
 *     arrives (Cellar's wait on the journal); true by default. False reads only when
 *     a `keeper.poll` call on the link or a read asks, which a test drives.
 * @property {boolean} [records]  Whether it keeps the journal's records; true by default. False
 *     for a page's own reads of the tables, which lie in the run's memory (`JOURNAL_READS`).
 * @property {number} [limit]      Records one round may carry.
 */

/** The reads that take the journal's records: the rest are of tables, made where they are asked. */
export const JOURNAL_READS = new Set(['recent', 'drain', 'lost']);

/** @param {import('../layers/log/internal/journal.js').FormattedRecord} record */
const charsOf = record=>record.text.length + record.category.length + RECORD_CHARS;

/**
 * A count of records as asked. An answer to what is no number was the whole history.
 *
 * @param {unknown} asked @param {number} otherwise
 */
function countOf(asked, otherwise){
    const count = asked ?? otherwise;
    if (typeof count !== 'number' || Number.isNaN(count))
    {
        throw new TypeError(`the journal is read by a number of records, not ${typeof asked}`);
    }
    return Math.max(0, count);
}

/**
 * A worker receives the run's link end over its port. A local keeper joins
 * directly. Both receive every block through the same link as the reads.
 *
 * @param {KeeperPort | null} port
 * @param {KeeperOptions} [options]
 */
export function serveKeeper(port, options = {}){
    const capacity = Math.max(1, Math.floor(options.capacity ?? MIRROR_CAPACITY));
    const keepsRecords = options.records ?? true;
    const following = keepsRecords && (options.follow ?? true);
    const limit = options.limit ?? MIRROR_LIMIT;

    /** The reader over the current block, or null before one is attached. */
    /** @type {ReturnType<typeof createLogReader> | null} */
    let reader = null;
    /** The tables of each process in a worker of its own, by its id, the last started last.
     * @type {Map<number,
     *     ReturnType<typeof createLogReader>>} */
    const processes = new Map();
    /** The next sequence the poll cursor reads from. */
    let cursor = 0;
    /** Records the engine lapped before a poll reached them, in total. */
    let lost = 0;
    /**
     * The keeper's own history, oldest first. A plain array rather than a ring:
     * it is written once per poll off the engine's thread, and a `drain` needs
     * to walk it from an arbitrary sequence.
     *
     * @type {import('../layers/log/internal/journal.js').FormattedRecord[]}
     */
    const history = [];

    /**
     * Kept in place, the oldest moved out: a look per record that arrives made a new
     * array twice.
     *
     * @param {import('../layers/log/internal/journal.js').FormattedRecord[]} records
     */
    const append = records=>{
        for (const record of records)
        {
            history.push(record);
        }
        if (history.length > capacity)
        {
            history.copyWithin(0, history.length - capacity);
            history.length = capacity;
        }
    };

    /**
     * Reads the current block forward as far as it can go in one look, keeping
     * the records. This is the only place the block is read; the timer, a
     * `poll` call, an `attach` and the journal
     * reads all come through here, and what they answer is what it kept.
     */
    const poll = ()=>{
        if (!reader || !keepsRecords)
        {
            return;
        }
        for (let round = 0; round < POLL_ROUNDS; round++)
        {
            const answer = reader.drain(cursor, limit);
            cursor = answer.next;
            if (answer.lost > 0)
            {
                lost += answer.lost;
            }
            if (answer.records.length === 0)
            {
                break;
            }
            append(answer.records);
            if (answer.records.length < limit)
            {
                break;
            }
        }
    };

    /**
     * The tables of the run's program: of the block's, whose program runs on the engine's
     * thread, and of the processes in workers, the one that presents - the most frames in
     * its table, the later of two alike.
     */
    const program = ()=>{
        let presenting = reader;
        let most = reader?.table('log', 'frames')?.used() ?? 0;
        for (const each of processes.values())
        {
            const frames = each.table('log', 'frames')?.used() ?? 0;
            if (frames >= most)
            {
                most = frames;
                presenting = each;
            }
        }
        return presenting;
    };

    /** What each has by zone, for the sum of a look: kept, as a page looks every few seconds. */
    /** @type {ReturnType<ReturnType<typeof createLogReader>['zones']>[]} */
    const zonesHeld = [];
    /** @param {ReturnType<typeof createLogReader>} each */
    const holdZones = each=>void zonesHeld.push(each.zones());
    const zones = ()=>{
        if (!reader)
        {
            return null;
        }
        zonesHeld.length = 0;
        holdZones(reader);
        processes.forEach(holdZones);
        return sumZones(zonesHeld);
    };

    /**
     * A read the page asked for, answered from the keeper's history for the
     * journal and from the current block for the derived views. `recent` and
     * `drain` poll first: a read is often the last look (a crash tail), so it
     * catches the current block up rather than answering one tick stale.
     *
     * @param {string} name
     * @param {unknown[]} args
     * @returns {unknown}
     */
    const answer = (name, args)=>{
        switch (name)
        {
            case 'recent':
            {
                // The newest records older than `before`, as many as one answer carries: who
                // asks for more asks again from the first of these (`remote.js` `log.recent`).
                const before = Number(args[1] ?? Infinity);
                before === Infinity && poll();
                const count = countOf(args[0], 100);
                const held = history.filter(record=>record.sequence < before);
                // The mirror holds what a live view scrolls; a tail longer
                // than it (a capture of a few frames of a call area) is read
                // off the shared block itself, whose ring the engine sized.
                const from = count > held.length && reader
                    ? reader.recent(count + (before === Infinity ? 0 : cursor - before))
                        .filter(record=>record.sequence < before) : held;
                let at = from.length;
                for (let chars = 0; at > 0 && from.length - at < count; at--)
                {
                    chars += charsOf(from[at - 1]);
                    if (chars > ANSWER_CHARS && at < from.length)
                    {
                        break;
                    }
                }
                return from.slice(at);
            }
            case 'drain':
                poll();
                return drain(countOf(args[0], 0), countOf(args[1], 1000));
            case 'lost':
                return lost;
            case 'frames':
                return program()?.frames(Number(args[0] ?? 240)) ?? [];
            case 'profile':
                return program()?.profile(Number(args[0] ?? 5)) ?? {
                    frames: 0, hostShare: 0, averageFrameMs: 0,
                    phases: [], worstFrames: [], recentFrames: [],
                };
            case 'counters':
                return program()?.counters(/** @type {string} */ (args[0])) ?? {};
            case 'rejected':
                return reader?.counters('log').rejected ?? 0;
            case 'zones':
                return zones();
            case 'table':
            {
                const table = program()?.table(/** @type {string} */ (args[0]),
                    /** @type {string} */ (args[1]));
                // cold: an instrument's look, once a report.
                return table
                    ? { columns: [...table.columns], rows: table.all(),
                        written: table.written(), used: table.used() }
                    : null;
            }
            case 'word':
                return program()?.word(Number(args[0])) ?? `#${args[0]}`;
            case 'threads':
                return program()?.threads() ?? [];
            case 'guestByModule':
                return program()?.guestByModule() ?? {};
            case 'live':
                return program()?.live() ?? null;
            default:
                throw new Error(`no such read: ${name}`);
        }
    };

    /**
     * The same, where a process may go as its tables are read: its memory is
     * another's then, its tables' heads say so, and the read is made again
     * without it.
     *
     * @param {string} name @param {unknown[]} args @returns {unknown}
     */
    const answerStanding = (name, args)=>{
        for (;;)
        {
            try
            {
                return answer(name, args);
            }
            catch (e){
                if (!(e instanceof WrongLayout) || !dropGone())
                {
                    throw e;
                }
            }
        }
    };
    /** Lets go of each process whose tables are no longer there: whether one was. */
    const dropGone = ()=>{
        const before = processes.size;
        for (const [id, each] of processes)
        {
            try
            {
                each.live();
                each.zones();
            }
            catch {
                processes.delete(id);
            }
        }
        return processes.size < before;
    };

    /**
     * The same answer the engine-side drain gave, from the keeper's history:
     * everything from `since`, where to resume, and how much between the two
     * was written over before this read. As many as one answer carries (`ANSWER_CHARS`).
     *
     * @param {number} since
     * @param {number} count
     */
    const drain = (since, count)=>{
        /** @type {import('../layers/log/internal/journal.js').FormattedRecord[]} */
        const taken = [];
        let chars = 0;
        for (const record of history)
        {
            if (record.sequence < since)
            {
                continue;
            }
            chars += charsOf(record);
            if (taken.length >= count || chars > ANSWER_CHARS && taken.length > 0)
            {
                break;
            }
            taken.push(record);
        }
        const oldest = history.length > 0 ? history[0].sequence : cursor;
        const from = taken.length > 0 ? taken[0].sequence : Math.max(since, oldest);
        const end = taken.length > 0 ? taken[taken.length - 1].sequence + 1 : from;
        return { records: taken, from, next: end,
            lost: Math.max(0, end - since - taken.length) };
    };

    /** @type {import('@bottlify/cellar').Link | null} */
    let link = null;
    let watched = false;
    /**
     * The tables of a process in a worker of its own, null as it goes.
     *
     * @param {number} id @param {unknown} places @param {any} memory  the run's
     */
    const process = (id, places, memory)=>{
        processes.delete(id);
        if (places)
        {
            processes.set(id, createLogReader({ memory: journalPlaces(places, memory) }));
        }
    };
    /** @param {unknown} places @param {number} sequenceBase @param {any} memory  the run's */
    const attach = (places, sequenceBase, memory)=>{
        // Drain the old journal once more before switching readers.
        poll();
        reader = createLogReader({ memory: journalPlaces(places, memory) });
        cursor = Math.max(cursor, reader.base?.() ?? 0, sequenceBase);
        poll();
        attached?.();
        attached = null;
    };
    /** @param {import('@bottlify/cellar').LinkEnd} end */
    const join = end=>{
        link?.close();
        processes.clear();
        const handlers = { keeper: {
            /** @param {string} name @param {unknown[]} args */
            request: (name, args)=>linkable(answerStanding(name, args ?? [])),
            poll,
            /** @param {number} id @param {unknown} places */
            process: (id, places)=>process(id, places, end.memory),
            /**
             * @param {unknown} places @param {number} sequenceBase
             * @param {number} [sleeps]  where it says what it sleeps on, where that is asked for
             */
            attach(places, sequenceBase, sleeps){
                sleeps && !watched && watchSleeps(end, sleeps, 'keeper');
                watched ||= Boolean(sleeps);
                attach(places, sequenceBase, end.memory);
            },
        } };
        const side = linkSide({ handlers, lost: detail=>console.error(
            `log keeper: ${detail}`) });
        link = side.open(openLink(end, side.handlers));
        link.serve().catch(e=>console.error('log keeper: the page\'s link stopped:'
            + ` ${String(e?.stack ?? e)}`));
    };
    if (port)
    {
        port.onmessage = ({ data })=>{
            if (data?.type === 'join')
            {
                join(data.link);
            }
        };
    }

    const state = { closed: false };
    /** @type {(() => void) | null} what the follow waits on before a block is handed */
    let attached = null;
    /** Reads the block as each record arrives, until the keeper closes. */
    const follow = async()=>{
        while (!state.closed)
        {
            if (reader === null)
            {
                await new Promise(resolve=>void (attached = ()=>resolve(undefined)));
                continue;
            }
            await reader.arrival(cursor, FOLLOW_BOUND_MS);
            if (!state.closed)
            {
                poll();
            }
        }
    };
    if (following)
    {
        follow().catch(e=>{
            // The reader's wait failed: said where the keeper's thread says things.
            console.error(`log keeper: following the journal failed: ${String(e?.stack ?? e)}`);
        });
    }

    return {
        join,
        attach,
        process,
        /** A read made on this thread, of tables alone: each answer is made for its asker.
         * @param {string} name @param {unknown[]} args */
        read: (name, args)=>linkable(answerStanding(name, args)),
        close(){
            state.closed = true;
            attached?.();
            if (port)
            {
                port.onmessage = null;
            }
            link?.close();
            // Of the run's memory, both: a keeper on the page's own thread is held as long
            // as the page holds its app, and the run's memory would be with it.
            link = null;
            reader = null;
        },
        poll,
    };
}
