/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where each thread of a run sleeps, for one that does not: a run that stands still a second has
 * a thread asleep on a word nobody rang, and a report made once it goes on again shows nothing of
 * it. Asked for (`sleeps`), every thread writes the word it is about to sleep on into a table in
 * the run's memory, and the page, which never sleeps, reads it when no new frame comes
 * (`host/stall-watch.js`).
 *
 * Every blocking wait of the engine, Cellar's own included, is `Atomics.wait`, so that is what is
 * replaced on a watched thread, and `Atomics.waitAsync`; a run not asked has both as they are.
 */

import { viewsTo } from '@bottlify/cellar/advanced';
import { bufferNow } from './buffer-now.js';

/** What a thread is, by the number its slot has. */
export const ROLES = Object.freeze(['', 'engine', 'executor', 'graphics', 'process', 'keeper']);

/**
 * A thread's slot: the sleep it is in, PLACE its word from the memory's start and one more (0
 * awake, -1 a word of its own), what it SEEN there, SINCE when, through the short sleeps a long
 * wait is made of, and its LIMIT in ms, -1 for none; the last one over, HOW it ended (`ENDS`);
 * the longest since the page put LONG to 0; and LOOPS, the waits its event loop has out, a place,
 * what it saw and since when each, the last heard at LOOPED. Times are microseconds in 31 bits.
 */
export const SLOT = Object.freeze({ ROLE: 0, INDEX: 1, PLACE: 2, SEEN: 3, SINCE: 4, LIMIT: 5,
    WOKE: 6, BY: 7, FELL: 8, HOW: 9, LONG: 10, LONG_BY: 11, LONG_WOKE: 12,
    LONG_HOW: 13, LOOPED: 14, LOOPS: 15 });
const LOOPS = 4;
const LOOP_WORDS = 3;
const SLOT_WORDS = SLOT.LOOPS + LOOPS * LOOP_WORDS;
const SLOTS = 24;
export const ENDS = Object.freeze(['', 'ok', 'not-equal', 'timed-out']);
/** Places given names, the newest over the oldest: where from, how many words, and the name. */
const NAMES = 512;
const NAME_WORDS = 5;
const NAME_CHARS = 12;
const NEXT_NAME = 0;
const HEAD = 1;
export const TABLE_WORDS = HEAD + SLOTS * SLOT_WORDS + NAMES * NAME_WORDS;

/** A buffer no longer is a thread's own word, for a nap or a turn of its event loop: the run's
 * memory is a wasm memory's, of any length since it grew. */
const OWN_BYTES = 65535;

/** Microseconds now, in 31 bits. */
export const stampNow = ()=>Math.floor((performance.timeOrigin + performance.now()) * 1000
    % 2 ** 31);
/** The ms from one stamp to another, 0 for one a little ahead.
 * @param {number} from @param {number} to */
export const msBetween = (from, to)=>{
    const us = (to - from) & 0x7fffffff;
    return us > 0x7f000000 ? 0 : us / 1000;
};

/**
 * @typedef {{ memory: WebAssembly.Memory | SharedArrayBuffer, place?: any, attach?: any }} Run
 */

/** A table placed in the run, empty: its first byte. @param {Run} run @returns {number} */
export const placeSleeps = run=>run.place(TABLE_WORDS * 4, { name: 'sleeps' });

/** @param {Run['memory']} memory @param {number} at @returns {Int32Array} */
const tableOf = (memory, at)=>{
    const { ints } = viewsTo(memory, at + TABLE_WORDS * 4);
    return new Int32Array(ints.buffer, at, TABLE_WORDS);
};

/** The word of the run's memory, from its start and one more; -1 for one of the thread's own.
 * @param {Int32Array} words @param {number} word */
const placeOf = (words, word)=>(
    words.buffer.byteLength > OWN_BYTES ? words.byteOffset / 4 + word + 1 : -1);

/**
 * Has this thread say where it sleeps from now on, the places it makes said by name, and every
 * worker it attaches to the run handed the table (`extra.sleeps`).
 *
 * @param {Run} run @param {number} at @param {'engine' | 'executor' | 'graphics' | 'process'
 *     | 'keeper'} role @param {number} [index]
 */
export function watchSleeps(run, at, role, index = 0){
    const table = tableOf(run.memory, at);
    const slot = slotFor(table, ROLES.indexOf(role), index);
    if (run.place)
    {
        namePlaces(run, table);
    }
    if (run.attach)
    {
        handOn(run, at);
    }
    if (slot >= 0)
    {
        tellWaits(table, slot);
        if (typeof (/** @type {any} */ (Atomics)).waitAsync === 'function')
        {
            tellLoops(table, slot);
        }
    }
}

/** A thread's slot, empty: a free one, or that of a thread of the same name that is gone; -1 for
 * none. @param {Int32Array} table @param {number} role @param {number} index */
function slotFor(table, role, index){
    for (let n = 0; n < SLOTS; n++)
    {
        const slot = HEAD + n * SLOT_WORDS;
        if ((table[slot + SLOT.ROLE] === role && table[slot + SLOT.INDEX] === index)
            || Atomics.compareExchange(table, slot + SLOT.ROLE, 0, role) === 0)
        {
            table.fill(0, slot + SLOT.PLACE, slot + SLOT_WORDS);
            table[slot + SLOT.INDEX] = index;
            return slot;
        }
    }
    return -1;
}

/** @param {Run} run @param {number} at */
function handOn(run, at){
    const { attach } = run;
    run.attach = (/** @type {any} */ worker, /** @type {any} */ options)=>
        attach.call(run, worker, { ...options, extra: { ...options?.extra, sleeps: at } });
}

/** `Atomics.wait` said. @param {Int32Array} table @param {number} slot */
function tellWaits(table, slot){
    const { wait } = Atomics;
    let lastPlace = 0;
    let lastSeen = 0;
    let fell = 0;
    let goesOn = false;
    /** @type {any} */ (Atomics).wait = (/** @type {Int32Array} */ words,
        /** @type {number} */ word, /** @type {number} */ seen, ms = Infinity)=>
    {
        if (!(words instanceof Int32Array))
        {
            return wait(words, word, seen, ms);
        }
        const place = placeOf(words, word);
        // One wait sleeps a slice at a time: it began with the first.
        if (!goesOn || place !== lastPlace || seen !== lastSeen)
        {
            fell = stampNow();
        }
        lastPlace = place;
        lastSeen = seen;
        table[slot + SLOT.SEEN] = seen;
        table[slot + SLOT.SINCE] = fell;
        table[slot + SLOT.LIMIT] = ms < 2 ** 30 ? Math.ceil(ms) : -1;
        Atomics.store(table, slot + SLOT.PLACE, place);
        let how = 'timed-out';
        try
        {
            how = wait(words, word, seen, ms);
            return how;
        }
        finally
        {
            goesOn = how === 'timed-out';
            const woke = stampNow();
            const end = ENDS.indexOf(how);
            table[slot + SLOT.WOKE] = woke;
            table[slot + SLOT.BY] = place;
            table[slot + SLOT.FELL] = fell;
            table[slot + SLOT.HOW] = end;
            const us = msBetween(fell, woke) * 1000;
            if (us > table[slot + SLOT.LONG])
            {
                table[slot + SLOT.LONG_BY] = place;
                table[slot + SLOT.LONG_WOKE] = woke;
                table[slot + SLOT.LONG_HOW] = end;
                Atomics.store(table, slot + SLOT.LONG, us);
            }
            Atomics.store(table, slot + SLOT.PLACE, 0);
        }
    };
}

/** `Atomics.waitAsync` said. @param {Int32Array} table @param {number} slot */
function tellLoops(table, slot){
    const { waitAsync } = /** @type {any} */ (Atomics);
    /** The waits out, by their place in the slot. @type {number[]} */
    const out = new Array(LOOPS).fill(0);
    let asked = 0;
    /** @type {any} */ (Atomics).waitAsync = (/** @type {Int32Array} */ words,
        /** @type {number} */ word, /** @type {number} */ seen, ms = Infinity)=>
    {
        const answer = waitAsync(words, word, seen, ms);
        if (answer?.async === true)
        {
            const mine = ++asked;
            // A free place, or the one of the wait out the longest.
            const n = out.indexOf(0) >= 0 ? out.indexOf(0) : out.indexOf(Math.min(...out));
            out[n] = mine;
            const from = slot + SLOT.LOOPS + n * LOOP_WORDS;
            table[from + 1] = seen;
            table[from + 2] = stampNow();
            Atomics.store(table, from, placeOf(words, word));
            answer.value.then(()=>{
                table[slot + SLOT.LOOPED] = stampNow();
                if (out[n] === mine)
                {
                    out[n] = 0;
                    Atomics.store(table, from, 0);
                }
            });
        }
        return answer;
    };
}

/** What this thread places in the run said by name and length.
 * @param {Run} run @param {Int32Array} table */
function namePlaces(run, table){
    const { place } = run;
    run.place = (/** @type {number} */ bytes, /** @type {{ name?: string }} */ options)=>{
        const at = place.call(run, bytes, options);
        const text = String(options?.name ?? '').slice(0, NAME_CHARS).padEnd(NAME_CHARS, '\0');
        const entry = HEAD + SLOTS * SLOT_WORDS
            + ((Atomics.add(table, NEXT_NAME, 1) >>> 0) % NAMES) * NAME_WORDS;
        table[entry] = at / 4;
        table[entry + 1] = Math.ceil(bytes / 4);
        for (let word = 0; word < 3; word++)
        {
            table[entry + 2 + word] = [0, 1, 2, 3].reduce((bits, k)=>
                bits | (text.charCodeAt(word * 4 + k) & 0xff) << k * 8, 0);
        }
        return at;
    };
}

/**
 * @typedef {{ thread: string, place: number, seen: number, since: number, limit: number,
 *     woke: number, by: number, fell: number, how: string, looped: number,
 *     loops: { place: number, seen: number, since: number }[], longMs: number, longBy: number,
 *     longWoke: number, longHow: string
 * }} Sleeper  `place` and `by`: words from the memory's start, -1 awake,
 *     -2 a word of its own; `loops`: the waits its event loop has out, `looped` when the last
 *     was heard, 0 for never
 * @typedef {{ name: string, from: number, words: number }} Named
 */

/**
 * The table as another thread reads it.
 *
 * @param {Run['memory']} memory @param {number} at
 */
export function openSleeps(memory, at){
    const table = tableOf(memory, at);
    // Looking for ring headers can read millions of words. A shared view
    // stays valid after growth. Only ask for a new buffer at its boundary.
    let words = viewsTo(memory, at + TABLE_WORDS * 4).ints;
    /** @returns {Sleeper[]} */
    const sleepers = ()=>Array.from({ length: SLOTS }, (_, n)=>HEAD + n * SLOT_WORDS)
        .filter(from=>Atomics.load(table, from) !== 0).map(from=>{
            const word = (/** @type {number} */ of)=>Atomics.load(table, from + of);
            const index = word(SLOT.INDEX);
            const placeAt = (/** @type {number} */ of)=>(word(of) === -1 ? -2 : word(of) - 1);
            return { thread: `${ROLES[word(SLOT.ROLE)]}${index > 0 ? ` ${index}` : ''}`,
                place: placeAt(SLOT.PLACE), seen: word(SLOT.SEEN), since: word(SLOT.SINCE),
                limit: word(SLOT.LIMIT), woke: word(SLOT.WOKE), by: placeAt(SLOT.BY),
                fell: word(SLOT.FELL), how: ENDS[word(SLOT.HOW)] ?? '', looped: word(SLOT.LOOPED),
                loops: Array.from({ length: LOOPS }, (_, n)=>SLOT.LOOPS + n * LOOP_WORDS)
                    .filter(of=>word(of) !== 0).map(of=>({ place: placeAt(of),
                        seen: word(of + 1), since: word(of + 2) })),
                longMs: word(SLOT.LONG) / 1000, longBy: placeAt(SLOT.LONG_BY),
                longWoke: word(SLOT.LONG_WOKE), longHow: ENDS[word(SLOT.LONG_HOW)] ?? '' };
        });
    /** The places named, the newest last. @returns {Named[]} */
    const named = ()=>{
        const next = Atomics.load(table, NEXT_NAME) >>> 0;
        return Array.from({ length: Math.min(next, NAMES) }, (_, k)=>{
            const entry = HEAD + SLOTS * SLOT_WORDS
                + ((next - Math.min(next, NAMES) + k) % NAMES) * NAME_WORDS;
            const name = [0, 1, 2].flatMap(word=>[0, 1, 2, 3].map(byte=>
                table[entry + 2 + word] >>> byte * 8 & 0xff)).filter(Boolean);
            return { name: String.fromCharCode(...name), from: table[entry],
                words: table[entry + 1] };
        });
    };
    return { sleepers, named,
        /** The longest sleeps are looked for from now on. */
        since: ()=>{
            for (let n = 0; n < SLOTS; n++)
            {
                Atomics.store(table, HEAD + n * SLOT_WORDS + SLOT.LONG, 0);
            }
        },
        /** A word of the run as it is now, null for one past its end: a thread may sleep on a word
         * of another run's memory, which its place does not tell. @param {number} index */
        wordNow: index=>{
            if (index < 0)
            {
                return null;
            }
            if (index >= words.length)
            {
                const end = (index + 1) * 4;
                // cold: at a growth
                if (end > bufferNow(memory).byteLength)
                {
                    return null;
                }
                words = viewsTo(memory, end).ints;
            }
            return Atomics.load(words, index);
        } };
}
