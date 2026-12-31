/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What stands when a program's frames stop: two lines a stop, one as it is `STALLED_MS` long and
 * one as it ends. Read on the page, whose thread waits for none of the run's: which thread sleeps
 * on which word, since when and whether that word has moved since - a wake that was lost - and
 * what lies unread in the rings between them (`system/sleeps.js` has the table).
 */

import { bufferReaching, ringBytes } from '@bottlify/cellar';
import { msBetween, openSleeps, stampNow } from '../system/sleeps.js';
import { openFrameClock } from './frame-clock.js';
import { askedOf, sayOver } from './stall-work.js';

export const STALLED_MS = 300;
/** A program shows this many frames in the second before a stop, or it is no game at play. */
const AT_PLAY = 5;
/** Or one told of ended no longer before it, and it is so long: a load stands again and again
 * with a frame or two between. */
const PLAYED_MS = 10_000;
const AGAIN_MS = 1000;
const LOOK_MS = 25;
/** With no frame counted for so long from the start, it says that it cannot tell of a stop. */
export const UNCOUNTED_MS = 20_000;
/** A ring by its layout word, whose upper three bytes are Cellar's (`ring.js`'s `RING_LAYOUT`),
 * and its counts: in fours of bytes but in a ring of bytes. */
const RING = { layout: 5, capacity: 6, mark: 0x524e47, bytes: 0x40,
    written: 16, read: 32, count: 0x3fffffff };

/** @typedef {import('../system/sleeps.js').Sleeper} Sleeper */
/** @typedef {import('../system/sleeps.js').Named} Named */

/**
 * @param {ReturnType<typeof openSleeps>} table
 * @returns {{ word: (place: number) => string, rings: () => string[] }}
 */
function placesOf(table){
    const named = table.named();
    /** @type {Map<string, number>} */
    const numbers = new Map();
    const labels = named.map(({ name })=>{
        const number = (numbers.get(name) ?? 0) + 1;
        numbers.set(name, number);
        return `${name} ${number}`;
    });
    const at = (/** @type {number} */ word)=>`0x${(word * 4).toString(16)}`;
    /** A word as its place in what holds it, the newest name first. @param {number} place */
    const word = place=>{
        if (place < 0)
        {
            return 'a word of its own';
        }
        let k = named.length - 1;
        while (k >= 0 && (place < named[k].from || place >= named[k].from + named[k].words))
        {
            k--;
        }
        return k < 0 ? `word ${at(place)}` : `word ${place - named[k].from} of ${labels[k]} (${
            at(place)})`;
    };
    const rings = ()=>{
        /** @type {string[]} */
        const found = [];
        const seen = new Set();
        // A transport allocation starts with its ring. Cellar links put
        // their second ring immediately after the first. Scanning every
        // word of guest memory instead faults in cold pages and can mistake
        // shader or texture bytes for a ring. Audio can have embedded rings.
        for (const [k, { from, words, name }] of [...named.entries()].reverse())
        {
            const end = from + words;
            let start = from;
            while (start + RING.read < end)
            {
                const layout = table.wordNow(start + RING.layout) ?? 0;
                const capacity = layout >>> 8 === RING.mark
                    ? table.wordNow(start + RING.capacity) ?? 0 : 0;
                const size = capacity >= 64 && capacity <= 1 << 30 && !(capacity & (capacity - 1))
                    ? ringBytes({ capacity }) / 4 : 0;
                if (!size || start + size > end)
                {
                    if (name !== 'sound')
                    {
                        break;
                    }
                    start += 2;
                    continue;
                }
                if (!seen.has(start))
                {
                    seen.add(start);
                    const left = Number(table.wordNow(start + RING.written))
                        - Number(table.wordNow(start + RING.read));
                    const bytes = (layout & RING.bytes) !== 0 ? left | 0 : (left & RING.count) * 4;
                    found.push(`${labels[k]}+${start - from}: ${bytes} bytes unread`);
                }
                start += size;
            }
        }
        return found.reverse();
    };
    return { word, rings };
}

/** @param {Sleeper} one @param {ReturnType<typeof placesOf>} places @param {number} now
 * @param {(place: number) => number | null} wordNow */
function standing(one, places, now, wordNow){
    const ms = (/** @type {number} */ since)=>`${msBetween(since, now).toFixed(0)} ms`;
    const moved = (/** @type {number} */ place, /** @type {number} */ seen)=>{
        const value = place < 0 ? seen : wordNow(place);
        return value === null ? 'which is not in this run\'s memory'
            : value === seen ? `still ${seen}` : `which moved from ${seen} to ${value}, unheard`;
    };
    if (one.place !== -1)
    {
        return `${one.thread} asleep ${ms(one.since)} on ${places.word(one.place)}, ${
            moved(one.place, one.seen)}, ${one.limit < 0 ? 'no limit' : `at most ${one.limit} ms`}`;
    }
    const last = one.how === '' ? 'never slept' : `awake ${ms(one.woke)}, since ${
        places.word(one.by)} (${one.how})`;
    // A wait on a word of its own is a turn of its event loop asked for (Cellar's `turnThen`).
    const loops = one.loops.map(({ place, seen, since })=>(place < 0
        ? `a turn asked for ${ms(since)} ago`
        : `${places.word(place)} for ${ms(since)}, ${moved(place, seen)}`));
    const heard = one.looped === 0 ? '' : `, its event loop heard a wait ${ms(one.looped)} ago`;
    return `${one.thread} ${last}${heard}${loops.length === 0 ? ''
        : `, has out: ${loops.join(' and ')}`}`;
}

/**
 * How many frames of the run were shown, by its frame clock: whichever thread shows them ticks it,
 * where a page is told of none that the graphics worker shows in a canvas of its own. 0 until the
 * run has placed its clock.
 *
 * @param {WebAssembly.Memory} memory @param {number} at  the table, which has the clock's name
 * @returns {() => number}
 */
export function framesByClock(memory, at){
    const table = openSleeps(memory, at);
    /** @type {ReturnType<typeof openFrameClock> | null} */
    let clock = null;
    /** @type {number[]} */
    const times = [];
    let count = 0;
    return ()=>{
        if (clock === null)
        {
            const place = table.named().filter(({ name })=>name === 'clock').at(-1);
            if (place === undefined)
            {
                return 0;
            }
            clock = openFrameClock(new Uint8Array(bufferReaching(memory,
                (place.from + place.words) * 4), place.from * 4, place.words * 4));
        }
        count = clock.read(count, times);
        return count;
    };
}

/**
 * Watches a run's frames from the page, and answers what ends it. `at`: the table; `shown`: how
 * many frames reached the canvas; `work`: what the run's processes did till now, asked as a stop
 * is told of and as it ends; `now` and `every`: the page's clock and its timer.
 *
 * @param {{ memory: WebAssembly.Memory, at: number, shown: () => number,
 *     say: (line: string) => void, work?: import('./stall-work.js').AskWork,
 *     now?: () => number, every?: (look: () => void, ms: number) => () => void }} options
 * @returns {() => void}
 */
export function watchStalls({ memory, at, shown, say, work, now = ()=>performance.now(),
    every = (look, ms)=>{
        const timer = setInterval(look, ms);
        return ()=>clearInterval(timer);
    } })
{
    const table = openSleeps(memory, at);
    let count = shown();
    let shownAt = now();
    let lookedAt = now();
    /** When the last frames were shown. @type {number[]} */
    const lately = [];
    /** The stop told of: when its line was written, and the places as they were then.
     * `did`: what the program did till then, or why it was not told.
     * @type {import('./stall-work.js').Stop | null} */
    let stop = null;
    /** When a stop was last told of, as it ended. */
    let toldAt = -Infinity;
    const did = work ? askedOf(work) : null;
    const began = now();
    /** Whether a frame was ever counted, or that none was has been said. */
    let counted = false;
    let uncounted = false;
    const look = ()=>{
        const time = now();
        // The page itself held up is no stop of the run's.
        const late = time - lookedAt > STALLED_MS / 2;
        lookedAt = time;
        const frames = shown();
        if (!counted && !uncounted && frames === count && time - began >= UNCOUNTED_MS)
        {
            uncounted = true;
            say(`not measured: no frame counted in ${UNCOUNTED_MS / 1000} s, so no stop can be told`
                + ' of. Either none is shown yet, or they are shown where this cannot count them');
        }
        if (frames !== count)
        {
            if (uncounted && !counted)
            {
                say('frames are counted from here on: stops are told of');
            }
            counted = true;
            if (stop !== null)
            {
                toldAt = time;
                sayOver(stop, table.sleepers(), time - shownAt, did, say);
                stop = null;
            }
            count = frames;
            shownAt = time;
            lately.push(time);
        }
        while (lately.length > 0 && lately[0] < shownAt - 1000)
        {
            lately.shift();
        }
        if (stop === null && !late && time - shownAt >= STALLED_MS
            && (lately.length >= AT_PLAY
                || shownAt - toldAt <= PLAYED_MS && time - shownAt >= AGAIN_MS))
        {
            const stamp = stampNow();
            const all = table.sleepers();
            const places = placesOf(table);
            stop = { stamp, places, did: did?.() ?? null };
            table.since();
            say(`no new frame for ${(time - shownAt).toFixed(0)} ms, the last shown ${count}: ${
                all.map(one=>standing(one, places, stamp, table.wordNow)).join('; ')}. Rings: ${
                places.rings().join(', ') || 'none'}`);
        }
    };
    let failed = false;
    return every(()=>{
        try
        {
            failed || look();
        }
        catch (e){
            // Silent, it would say that nothing stopped.
            failed = true;
            say(`not measured from here on: the watch failed, ${/** @type {Error} */ (e).stack}`);
        }
    }, LOOK_MS);
}
