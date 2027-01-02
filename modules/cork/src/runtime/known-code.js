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

import { FNV_OFFSET, fnv1aStep } from '../hash.js';
import { ANY_TOP, keyOf } from './entries.js';
import { PAGE_MASK, PAGE_SHIFT, createPagedWords } from './paged-words.js';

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
const MOST_PARTS = 0xfff;
/** What is kept in all: words, this run's first. */
const MOST_WORDS = 256 << 10;
/** Runs in a row that may not come to a row: the next one may be shorter. */
const IDLE_RUNS = 2;
/** How far past the last row the program came to the list is read, how many rows a call looks
 * at, and how often one whose bytes are not there yet is looked at again, and when. */
const AHEAD = 500, LOOKED_AT = 64, LOOKS = 20, AGAIN_MS = 1000;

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
            /** @param {ArrayLike<number>} row */
            add(row){
                words.reach(length + row.length);
                starts.push(length);
                for (let i = 0; i < row.length; i++, length++)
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
    /** Of each, the looks at it, `DONE` once it is asked for, there or given up. */
    let looks = new Uint8Array(0);
    const DONE = 0xff;
    let low = 0, reached = -1, at = 0, passBegan = -Infinity;
    let changed = false;
    /** Told that there is more to keep. */
    let came = ()=>{};
    const figures = { listed: 0, asked: 0, came: 0, alike: 0, otherBytes: 0 };

    /** @param {[number, number][]} spans */
    const sumOf = spans=>{
        const read = rt.readsHere();
        let sum = FNV_OFFSET;
        for (const [from, to] of spans)
        {
            for (let address = from; address < to; address++)
            {
                sum = fnv1aStep(sum, read(address));
            }
        }
        return sum >>> 0;
    };
    /** A list's spans of a row. @param {ReturnType<typeof createRows>} rows @param {number} from */
    const spansAt = (rows, from)=>{
        const shape = rows.get(from + SHAPE);
        const first = from + HEAD + (shape >>> STARTS_SHIFT & MOST_PARTS);
        return Array.from({ length: shape >>> SPANS_SHIFT }, (_, k)=>
            /** @type {[number, number]} */ ([rows.get(first + 2 * k), rows.get(first + 2 * k + 1)]));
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
        if (!rt.translatable(entry) || sumOf(spansAt(last, from)) !== last.get(from + SUM))
        {
            return ++looks[k] >= LOOKS ? DONE : looks[k];
        }
        // A region is formed of code that ran: that code did, the last time.
        markSeen(from, shape >>> STARTS_SHIFT & MOST_PARTS);
        rt.enqueue(entry, top & 7, 1);
        figures.asked++;
        return DONE;
    };
    const over = ()=>{
        last.release();
        places.clear();
        looks = new Uint8Array(0);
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
            const seen = looks;
            looks = new Uint8Array(last.starts.length);
            looks.set(seen);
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
                if (looks[at] !== DONE)
                {
                    const asked = figures.asked;
                    looks[at] = ask(at);
                    room -= figures.asked - asked;
                    looked++;
                }
            }
            while (low < looks.length && looks[low] === DONE)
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
            const spans = rt.facts.spans(record.facts);
            const starts = [...new Set([...record.slots.map(slot=>entries.eipOf(slot)),
                ...rt.facts.closed(record.facts)])];
            if (starts.length > MOST_PARTS || spans.length > MOST_PARTS)
            {
                return;
            }
            const sum = sumOf(spans);
            const k = places.get(key);
            if (k !== undefined)
            {
                figures.came++;
                figures[last.get(last.starts[k] + SUM) === sum ? 'alike' : 'otherBytes']++;
                looks[k] = DONE;
            }
            met.add([record.entry, top | starts.length << STARTS_SHIFT
                | spans.length << SPANS_SHIFT, sum, ...starts, ...spans.flat()]);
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
        figures: ()=>({ ...figures, met: met.starts.length }),
        /** The runtime ends. */
        release(){
            over();
            met.release();
            metKeys.clear();
        },
    };
}
