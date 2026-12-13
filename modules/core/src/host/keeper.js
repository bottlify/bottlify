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
 * It is deliberately not a transport for the writer: a record never crosses as
 * a message on the way in. `attach` hands over memory, and the keeper reads it
 * where the engine wrote it. The page's reads come on a Cellar link the engine
 * placed in the run's memory, its end handed with the run's first block
 * (`page-link.js`); every block after it comes on that link too (`attachOver`),
 * so a read sent after a block is answered from it.
 */

import { openLink } from '@bottlify/cellar';
import { linkSide } from '../system/run-link.js';
import { createLogReader } from '../layers/log/reader.js';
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
/** Most rounds one poll may take before it waits again. */
const POLL_ROUNDS = 16;

/**
 * A block's places as the keeper's link carries them: each `{ buffer, at }` or
 * `{ memory, at }` of the run's memory, which the link lies in too, as a view of
 * none of its bytes at `at` - a range the link names, where it refuses the shared
 * memory itself - its other fields as they are (`blockOfRanges` undoes it). Made
 * once a block, as a process is rebuilt.
 *
 * @param {unknown} value @param {SharedArrayBuffer} memory  the link's memory now
 * @returns {unknown}
 */
const rangesOfBlock = (value, memory)=>{
    if (Array.isArray(value))
    {
        return value.map(item=>rangesOfBlock(item, memory));
    }
    if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value))
    {
        return value;
    }
    /** @type {Record<string, unknown>} */
    const out = {};
    const place = /** @type {Record<string, unknown>} */ (value);
    for (const [key, item] of Object.entries(place))
    {
        // Every place of a block lies in the run's memory; one that did not would
        // open on the keeper as no such primitive (`WrongLayout`), never quietly.
        if ((key === 'buffer' || key === 'memory') && typeof place.at === 'number'
            && ((typeof SharedArrayBuffer === 'function' && item instanceof SharedArrayBuffer)
                || item instanceof WebAssembly.Memory))
        {
            out.range = new Uint8Array(memory, place.at, 0);
            out.held = key;
        }
        else
        {
            out[key] = rangesOfBlock(item, memory);
        }
    }
    return out;
};

/**
 * A block from the ranges `rangesOfBlock` made of it, its places over the memory
 * the views came over.
 *
 * @param {unknown} value @returns {any}
 */
const blockOfRanges = value=>{
    if (Array.isArray(value))
    {
        return value.map(blockOfRanges);
    }
    if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value))
    {
        return value;
    }
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [key, item] of Object.entries(value))
    {
        if (key === 'range' && item instanceof Uint8Array)
        {
            out[/** @type {any} */ (value).held] = item.buffer;
        }
        else if (key !== 'held')
        {
            out[key] = blockOfRanges(item);
        }
    }
    return out;
};

/**
 * Hands the keeper the next block over its link (the page's side, opened over `end`),
 * in order with every read sent on it: a read sent after is answered from this block,
 * where a message beside the link could arrive after it.
 *
 * @param {import('@bottlify/cellar').Link} link @param {import('@bottlify/cellar').LinkEnd} end
 * @param {import('../layers/log/internal/reader.js').LogMemory} block
 * @param {number} sequenceBase @returns {Promise<void>}
 */
export function attachOver(link, end, block, sequenceBase){
    const memory = end.memory instanceof WebAssembly.Memory ? end.memory.buffer : end.memory;
    return link.call('keeper', 'attach', [rangesOfBlock(block, /** @type {SharedArrayBuffer} */ (
        memory)), sequenceBase]);
}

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
 * @property {number} [limit]      Records one round may carry.
 */

/**
 * Serves the keeper over a port, which hands it each block (`attach`) and the
 * run's link its reads come on: a worker's global scope, a `MessagePort`, or
 * anything shaped like either. It follows the block as records arrive; with
 * `follow: false` it reads only when a `poll` call or a read asks it to.
 *
 * @param {KeeperPort} port
 * @param {KeeperOptions} [options]
 * @returns {{ close: () => void, poll: () => void }}
 */
export function serveKeeper(port, options = {}){
    const capacity = Math.max(1, Math.floor(options.capacity ?? MIRROR_CAPACITY));
    const following = options.follow ?? true;
    const limit = options.limit ?? MIRROR_LIMIT;

    /** The reader over the current block, or null before one is attached. */
    /** @type {ReturnType<typeof createLogReader> | null} */
    let reader = null;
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
        if (!reader)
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
                poll();
                const count = Math.max(0, Number(args[0] ?? 100));
                // The mirror holds what a live view scrolls; a tail longer
                // than it (a capture of a few frames of a call area) is read
                // off the shared block itself, whose ring the engine sized.
                if (count > history.length && reader)
                {
                    return reader.recent(count);
                }
                return history.slice(Math.max(0, history.length - count));
            }
            case 'drain':
                poll();
                return drain(Number(args[0] ?? 0), Number(args[1] ?? 1000));
            case 'lost':
                return lost;
            case 'frames':
                return reader ? reader.frames(Number(args[0] ?? 240)) : [];
            case 'profile':
                return reader ? reader.profile(Number(args[0] ?? 5)) : {
                    frames: 0, hostShare: 0, averageFrameMs: 0,
                    phases: [], worstFrames: [], recentFrames: [],
                };
            case 'counters':
                return reader ? reader.counters(/** @type {string} */ (args[0])) : {};
            case 'zones':
                return reader ? reader.zones() : null;
            case 'table':
            {
                const table = reader?.table(/** @type {string} */ (args[0]),
                    /** @type {string} */ (args[1]));
                return table
                    ? { columns: table.columns, rows: table.all(),
                        written: table.written(), used: table.used() }
                    : null;
            }
            case 'word':
                return reader ? reader.word(Number(args[0])) : `#${args[0]}`;
            case 'threads':
                return reader ? reader.threads() : [];
            case 'guestByModule':
                return reader ? reader.guestByModule() : {};
            case 'live':
                return reader ? reader.live() : null;
            default:
                throw new Error(`no such read: ${name}`);
        }
    };

    /**
     * The same answer the engine-side drain gave, from the keeper's history:
     * everything from `since`, where to resume, and how much between the two
     * was written over before this read.
     *
     * @param {number} since
     * @param {number} count
     */
    const drain = (since, count)=>{
        /** @type {import('../layers/log/internal/journal.js').FormattedRecord[]} */
        const taken = [];
        for (const record of history)
        {
            if (record.sequence >= since && taken.length < count)
            {
                taken.push(record);
            }
        }
        const oldest = history.length > 0 ? history[0].sequence : cursor;
        const from = taken.length > 0 ? taken[0].sequence : Math.max(since, oldest);
        const end = taken.length > 0 ? taken[taken.length - 1].sequence + 1 : from;
        return { records: taken, from, next: end,
            lost: Math.max(0, end - since - taken.length) };
    };

    /** @param {any} message */
    const receive = message=>{
        switch (message.type)
        {
            case 'attach':
            {
                // One last look at the block being left, so its newest records
                // are in the history before the reader over it is dropped.
                poll();
                reader = createLogReader({ memory: message.memory });
                const base = reader.base?.() ?? 0;
                cursor = Math.max(cursor, base, Number(message.sequenceBase ?? 0));
                poll();
                attached?.();
                attached = null;
                return;
            }
            default:
                return;
        }
    };

    /**
     * The page's end of the keeper's link, opened at the first block that hands it:
     * the page's reads (`keeper.request`) and a test's manual clock (`keeper.poll`).
     *
     * @type {import('@bottlify/cellar').Link | null}
     */
    let link = null;
    const handlers = { keeper: {
        /** @param {string} name @param {unknown[]} args */
        request: (name, args)=>linkable(answer(name, args ?? [])),
        poll: ()=>{
            poll();
        },
        /** The next block (`attachOver`). @param {unknown} ranges @param {number} sequenceBase */
        attach: (ranges, sequenceBase)=>{
            receive({ type: 'attach', memory: blockOfRanges(ranges), sequenceBase });
        },
    } };
    port.onmessage = ({ data })=>{
        // The block first: serving a link answers the calls already waiting in it
        // at once, and those reads are about the block this message hands.
        receive(data);
        if (data?.type === 'attach' && data.link)
        {
            // A run's link: the one before it is let go of, with its run.
            link?.close();
            // As core opens every link of the run (`linkSide`): this thread holds no part of
            // the run's memory, so it reads what is placed there and places nothing.
            const side = linkSide({ handlers, lost: detail=>console.error(
                `log keeper: ${detail}`) });
            link = side.open(openLink(data.link, side.handlers));
            // Said where the keeper's thread says things: the page's reads go unanswered.
            link.serve().catch(e=>console.error('log keeper: the page\'s link stopped:'
                + ` ${String(e?.stack ?? e)}`));
        }
    };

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
        close(){
            state.closed = true;
            attached?.();
            port.onmessage = null;
            link?.close();
        },
        poll,
    };
}
