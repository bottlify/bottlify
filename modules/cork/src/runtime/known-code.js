/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * known-code - the code a run translated, kept as what to translate in the next one before the
 * program asks for it (`roadmap/known-code.md`): where each region begins and at which x87 top,
 * the blocks that had run by then, and a sum of its bytes. No translation is kept: what is found
 * on the list is formed of the bytes that lie there now, and where they are others it is passed
 * over, so a list of another program, or cut short, costs a look and changes nothing.
 * cold: once a region, and while a translator has nothing else to do.
 */

import { FNV_OFFSET, FNV_PRIME } from '../hash.js';
import { ANY_TOP, keyOf } from './entries.js';
import { PAGE_MASK, PAGE_SHIFT, createPagedWords } from './paged-words.js';
import { endAt } from './region-words.js';

const FORMAT = 0x6b630002;
/** A piece's head: its format, how many rows, whether another follows; then the rows. */
const ROWS = 1, FOLLOWED = 2, ROWS_AT = 3;
/** A piece: one record of a megabyte found no room in a full arena, and the whole list went. */
const PIECE_WORDS = 16 << 10;
/** A row: where the region begins; its top, the runs it was not met in, how many starts and how
 * many spans; the sum; then the starts and the spans, from and to. */
const ENTRY = 0, SHAPE = 1, SUM = 2, HEAD = 3;
const IDLE_SHIFT = 4, STARTS_SHIFT = 8, SPANS_SHIFT = 20;
/** More blocks or spans than this and the region is not kept. */
const MOST_KEPT = 0x3ff;
/** What of a row's shape says how many. */
const MOST_PARTS = 0xfff;
/** What is kept in all: words, this run's first. */
const MOST_WORDS = 256 << 10;
/** Runs in a row that may not come to a row: the next one may be shorter. */
const IDLE_RUNS = 2;
/** How far past the last row the program came to the list is read, how many rows a call looks
 * at, and how often one whose bytes are not there yet is looked at again, and when. */
const AHEAD = 500, LOOKED_AT = 64, LOOKS = 20, AGAIN_MS = 1000;
/** By so many rows one after another it is told where the program has been: where it came to half
 * of them. */
const PASSED_OF = 64;
/** Bytes of wasm a byte of the program's code is, and of machine code a byte of wasm. */
const WASM_OF = 20;
export const MACHINE_OF = 4.5;

/** @param {object} state  the runtime's state (`state.js`) */
export function createKnownCode(state){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { settings, entries } = rt;

    /** Rows one after another in pages of the run. */
    const createRows = ()=>{
        const words = createPagedWords(settings.run);
        /** Where each begins. @type {number[]} */
        const starts = [];
        let length = 0;
        const get = (/** @type {number} */ at)=>words.pages[at >>> PAGE_SHIFT][at & PAGE_MASK];
        return {
            starts,
            get,
            length: ()=>length,
            /** @param {Uint32Array} row @param {number} [size] */
            add(row, size = row.length){
                words.reach(length + size);
                starts.push(length);
                for (let i = 0; i < size; i++, length++)
                {
                    words.pages[length >>> PAGE_SHIFT][length & PAGE_MASK] = row[i];
                }
            },
            /** The row's words from the list's. @param {number} at */
            sizeAt(at){
                const shape = get(at + SHAPE);
                return HEAD + (shape >>> STARTS_SHIFT & MOST_PARTS) + 2 * (shape >>> SPANS_SHIFT);
            },
            release(){
                words.release();
                starts.length = length = 0;
            },
        };
    };
    /** This run's regions, in the order they came. */
    const met = createRows();
    /** @type {Set<number>} */
    const metKeys = new Set();
    /** The last run's: read from `low`, the first not done with, to `AHEAD` past the last the
     * program came to. */
    let last = createRows();
    /** @type {Map<number, number>} */
    const places = new Map();
    /** Of each, the looks at it, `ASKED` once it is, `DONE` if it was there or is given up. */
    let looks = new Uint8Array(0);
    const DONE = 0xff, ASKED = 0xfe;
    let low = 0, reached = -1, at = 0, passBegan = -Infinity;
    /** The code of each in bytes. */
    let sizes = new Uint32Array(0);
    /** What was asked for and the program did not come to yet, by `weightOf`, when it was weighed,
     * and the first row past what is held for it: `knownHeld` of them, the nearest. */
    let waiting = 0, weighedAt = -Infinity, heldTo = 0;
    /** What of the process's `knownHeld` the other executors leave this one: a battle is fought on
     * one of them, and the others have little to wait for. */
    let most = settings.knownHeld;
    const share = ()=>{
        const others = rt.codeShared?.hasAhead(Math.ceil(waiting / 1024)) ?? 0;
        most = settings.knownHeld - others * 1024;
    };
    /** By `PASSED_OF` rows, whether the program came to half of them and more. */
    let passed = new Uint8Array(0);
    let changed = false;
    /** Told that there is more to keep. */
    let came = ()=>{};
    const figures = { listed: 0, noRoom: 0, asked: 0, came: 0, alike: 0, otherBytes: 0 };

    /** A row as it is made or looked at: each region that comes to stand makes one, and lists of
     * its starts and spans for that were a tenth of what an executor left to the collector. */
    const row = new Uint32Array(HEAD + 3 * MOST_KEPT);
    /** The bytes of the row's spans summed, as they lie now, into its `SUM`.
     * @param {number} first  where they begin in it @param {number} spans */
    const sumRow = (first, spans)=>{
        const read = rt.readsHere();
        let sum = FNV_OFFSET | 0;
        for (let k = first; k < first + 2 * spans; k += 2)
        {
            const to = endAt(row, k);
            for (let address = row[k]; address < to; address++)
            {
                sum = Math.imul(sum ^ read(address), FNV_PRIME);
            }
        }
        row[SUM] = sum;
    };
    /** Whether what the row of the last run's at `from` is of lies there now: one of more than is
     * kept was written by another. @param {number} from */
    const liesThere = from=>{
        const shape = last.get(from + SHAPE), size = last.sizeAt(from);
        if (size > row.length)
        {
            return false;
        }
        for (let i = 0; i < size; i++)
        {
            row[i] = last.get(from + i);
        }
        sumRow(HEAD + (shape >>> STARTS_SHIFT & MOST_PARTS), shape >>> SPANS_SHIFT);
        return row[SUM] === last.get(from + SUM);
    };
    /** Whether a translator has room for what nobody asked for yet, and the engine for its code:
     * half of it at the most, as the program's own code comes on top. */
    const mayAsk = ()=>{
        const used = settings.codeCount?.used?.() ?? 0;
        if (rt.heatWanted() !== 1
            || Number.isFinite(settings.codeRoom) && used * 2 >= settings.codeRoom)
        {
            return false;
        }
        if (rt.freeTranslator() === null)
        {
            // The host's pool lends one where it hears that one is wanted.
            rt.translatorReady() || rt.wantTranslator();
            return false;
        }
        return true;
    };
    /** The blocks of a row noted as run. @param {number} from @param {number} starts */
    const markSeen = (from, starts)=>{
        const marks = rt.seenPlace;
        if (marks !== null)
        {
            const bytes = new Uint8Array(rt.memory.buffer);
            for (let i = 0; i < starts; i++)
            {
                bytes[marks.at + (last.get(from + HEAD + i) >>> 2 & marks.mask)] ||= 1;
            }
        }
    };
    /** The row at `k` asked for, if what it is of lies there. @param {number} k */
    const ask = k=>{
        const from = last.starts[k];
        const entry = last.get(from + ENTRY), shape = last.get(from + SHAPE);
        const top = shape & 15;
        if (entries.entryOf(entry, top === ANY_TOP ? 0 : top) >= 0
            || rt.barrenHas(entry, top & 7))
        {
            return DONE;
        }
        if (!rt.translatable(entry) || !liesThere(from))
        {
            return ++looks[k] >= LOOKS ? DONE : looks[k];
        }
        // A region is formed of code that ran: that code did, the last time.
        markSeen(from, shape >>> STARTS_SHIFT & MOST_PARTS);
        rt.enqueue(entry, top & 7, 1);
        figures.asked++;
        waiting += weightOf(k);
        return ASKED;
    };
    /** What a row's region takes, in bytes of machine code. @param {number} k */
    const weightOf = k=>sizes[k] * WASM_OF * MACHINE_OF;
    /** Whether the program came to a row. @param {number} k */
    const cameTo = k=>rt.entered.ever(last.get(last.starts[k] + ENTRY));
    /** Whether it is past the rows around one: among those after them as well, or the half it is
     * still to come to would go as it comes. @param {number} k */
    const isPassed = k=>passed[k / PASSED_OF | 0] === 1 && passed[(k / PASSED_OF | 0) + 1] === 1;
    /** Notes where the program has been: a module goes whole, and a tenth of a list is not come to
     * in a run, so each of a load's had some row to wait for and stayed, all that ran in it too. */
    const notePassed = ()=>{
        for (let from = 0; from < looks.length; from += PASSED_OF)
        {
            const end = Math.min(looks.length, from + PASSED_OF);
            let there = 0;
            for (let k = from; k < end && passed[from / PASSED_OF] === 0; k++)
            {
                there += cameTo(k) ? 1 : 0;
            }
            passed[from / PASSED_OF] ||= Number(there * 2 >= end - from);
        }
    };
    /** Weighs what waits for the program, the nearest first: before `awaits` is asked. */
    const holdNearest = ()=>{
        notePassed();
        waiting = 0;
        heldTo = 0;
        // cold: once a second, as a relink begins and as what ran cold is let go of
        for (let k = 0; k < looks.length; k++)
        {
            waiting += looks[k] === ASKED && !isPassed(k) && !cameTo(k) ? weightOf(k) : 0;
            heldTo = waiting <= most ? k + 1 : heldTo;
        }
        share();
    };
    const over = ()=>{
        last.release();
        places.clear();
        looks = new Uint8Array(0);
        sizes = new Uint32Array(0);
        passed = new Uint8Array(0);
    };
    /** @param {(body: Uint8Array, n: number) => boolean} send */
    const sendAll = send=>{
        changed = false;
        const words = new Uint32Array(PIECE_WORDS);
        words[0] = FORMAT;
        let n = 0, length = ROWS_AT, all = 0;
        const sent = (/** @type {number} */ followed)=>{
            words[FOLLOWED] = followed;
            const body = new Uint8Array(words.buffer, 0, length * 4);
            changed = !send(body, n++) || changed;
            length = ROWS_AT;
            words[ROWS] = 0;
        };
        /** @param {ReturnType<typeof createRows>} rows @param {number} from
         * @param {number} shape  its second word */
        const take = (rows, from, shape)=>{
            const size = rows.sizeAt(from);
            if (all + size > MOST_WORDS)
            {
                return;
            }
            length + size > PIECE_WORDS && sent(1);
            for (let i = 0; i < size; i++)
            {
                words[length + i] = i === SHAPE ? shape : rows.get(from + i);
            }
            words[ROWS]++;
            length += size;
            all += size;
        };
        for (const from of met.starts)
        {
            take(met, from, met.get(from + SHAPE));
        }
        for (const from of last.starts)
        {
            const shape = last.get(from + SHAPE);
            const idle = (shape >>> IDLE_SHIFT & 15) + 1;
            if (!metKeys.has(keyOf(last.get(from + ENTRY), shape & 15)) && idle <= IDLE_RUNS)
            {
                take(last, from, shape + (1 << IDLE_SHIFT));
            }
        }
        sent(0);
    };

    return {
        /** A piece of what the last run kept (`kept`), the first before the others; what is no such
         * list is none. @param {Uint8Array} body @returns {boolean} whether another follows it */
        begin(body){
            const words = new Uint32Array(body.slice().buffer, 0, body.length >>> 2);
            if (words.length < ROWS_AT || words[0] !== FORMAT)
            {
                return false;
            }
            for (let from = ROWS_AT, k = 0; k < words[ROWS]; k++)
            {
                const shape = words[from + SHAPE];
                const size = HEAD + (shape >>> STARTS_SHIFT & MOST_PARTS)
                    + 2 * (shape >>> SPANS_SHIFT);
                if (!(from + size <= words.length))
                {
                    break;
                }
                // A piece that found no room is the run's before: its rows may be of others too.
                const key = keyOf(words[from], shape & 15);
                if (!places.has(key))
                {
                    places.set(key, last.starts.length);
                    last.add(words.subarray(from, from + size));
                }
                from += size;
            }
            const seen = looks, had = sizes;
            looks = new Uint8Array(last.starts.length);
            looks.set(seen);
            sizes = new Uint32Array(looks.length);
            sizes.set(had);
            // Looked at anew: a part of these rows is another with the next piece.
            passed = new Uint8Array(Math.ceil(looks.length / PASSED_OF));
            for (let k = had.length; k < sizes.length; k++)
            {
                const from = last.starts[k], next = from + last.sizeAt(from);
                const spans = last.get(from + SHAPE) >>> SPANS_SHIFT;
                for (let span = next - 2 * spans; span < next; span += 2)
                {
                    sizes[k] += last.get(span + 1) - last.get(span);
                }
            }
            figures.listed = looks.length;
            return words[FOLLOWED] === 1;
        },
        /**
         * Asks for what is next on the list, up to `room` of them.
         * @param {number} room @param {number} now  milliseconds
         */
        feed(room, now){
            if (low >= looks.length || !mayAsk())
            {
                return;
            }
            if (now - weighedAt >= AGAIN_MS)
            {
                weighedAt = now;
                holdNearest();
            }
            if (waiting >= most)
            {
                return;
            }
            // What the program came to by itself is how far it is.
            for (let k = Math.min(looks.length, reached + LOOKED_AT) - 1; k > reached; k--)
            {
                if (rt.entered.ever(last.get(last.starts[k] + ENTRY)))
                {
                    reached = k;
                }
            }
            const end = Math.min(looks.length, reached + 1 + AHEAD);
            if (at >= end)
            {
                if (now - passBegan < AGAIN_MS)
                {
                    return;
                }
                at = low;
                passBegan = now;
            }
            for (let looked = 0; looked < LOOKED_AT && room > 0 && at < end; at++)
            {
                if (looks[at] < ASKED)
                {
                    const asked = figures.asked;
                    looks[at] = ask(at);
                    room -= figures.asked - asked;
                    looked++;
                }
            }
            while (low < looks.length && looks[low] >= ASKED)
            {
                low++;
            }
        },
        /** A region came to stand. @param {import('./state.js').RegionRecord} record */
        published(record){
            const top = record.anyTop ? ANY_TOP : record.entryTop;
            const key = keyOf(record.entry, top);
            if (metKeys.has(key))
            {
                return;
            }
            metKeys.add(key);
            const spans = rt.facts.blocks(record.facts), { slots } = record;
            const starts = slots.length + rt.facts.closedCount(record.facts);
            if (starts > MOST_KEPT || spans > MOST_KEPT)
            {
                return;
            }
            row[ENTRY] = record.entry;
            row[SHAPE] = top | starts << STARTS_SHIFT | spans << SPANS_SHIFT;
            for (let i = 0; i < slots.length; i++)
            {
                row[HEAD + i] = entries.eipOf(slots[i]);
            }
            const size = rt.facts.copyParts(record.facts, row, HEAD + slots.length);
            sumRow(size - 2 * spans, spans);
            const k = places.get(key);
            if (k !== undefined)
            {
                figures.came++;
                figures[last.get(last.starts[k] + SUM) === row[SUM] ? 'alike' : 'otherBytes']++;
                if (looks[k] < ASKED && waiting >= most)
                {
                    figures.noRoom++;
                    rt.codeShared?.noRoom(1);
                }
                looks[k] = looks[k] === ASKED ? ASKED : DONE;
            }
            met.add(row, size);
            changed = true;
            came();
        },
        /** @param {() => void} tell  called each time there is more to keep */
        heard(tell){
            came = tell;
        },
        /** What the next run is to begin with, where more came since: this run's, then the last
         * one's it did not come to, in pieces of `PIECE_WORDS` at the most. One that was not taken
         * is sent again with the next that comes.
         * @param {(body: Uint8Array, n: number) => boolean} send  the bytes are its own only until
         *     it returns */
        kept(send){
            if (!changed)
            {
                return;
            }
            sendAll(send);
        },
        holdNearest,
        /**
         * Whether a region no entry reached yet is held for the program: code never entered is let
         * go of as a relink begins, and was not there for the battle after a film.
         * @param {import('./state.js').RegionRecord} record
         */
        awaits(record){
            const k = looks.length === 0 ? undefined
                : places.get(keyOf(record.entry, record.anyTop ? ANY_TOP : record.entryTop));
            return k !== undefined && k < heldTo && !isPassed(k)
                && !rt.entered.ever(record.entry);
        },
        /** A region let go of: one the program is still to come to is asked for again.
         * @param {import('./state.js').RegionRecord} record */
        gone(record){
            const k = looks.length === 0 ? undefined
                : places.get(keyOf(record.entry, record.anyTop ? ANY_TOP : record.entryTop));
            if (k !== undefined && looks[k] === ASKED && !isPassed(k) && !cameTo(k))
            {
                looks[k] = 0;
                low = Math.min(low, k);
            }
        },
        /** Room for so much machine code waiting for the program, as it was last weighed. */
        get room(){
            return most;
        },
        /** How often the process's program came to code of the list there was no room for. */
        noRoom: ()=>rt.codeShared?.noRoom(0) ?? figures.noRoom,
        figures: ()=>({ ...figures, met: met.starts.length, waiting }),
        /** The runtime ends. */
        release(){
            over();
            waiting = 0;
            share();
            met.release();
            metKeys.clear();
        },
    };
}
