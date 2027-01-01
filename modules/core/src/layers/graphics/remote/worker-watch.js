/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the graphics worker did while the program's thread waited for it. The program's thread
 * raises a word in the run's memory as it begins to wait, when nobody could answer it; the played
 * side looks at that word between two calls, and while it is up writes down each stretch of a
 * millisecond or more: which call it was in, or that it was in none. With the word down a call
 * costs one load, and no clock is read.
 */

import { bufferReaching } from '@bottlify/cellar';

const WAITING = 0;
/** The stretches written so far, whose last `KEPT` are there. */
const WRITTEN = 1;
/** Microseconds of the waits so far, whatever a stretch's length: in calls, with nothing to read,
 * and with something to read and no reading it yet. They wrap; a wait takes a difference. */
const PLAYED = 2;
const IDLE = 3;
const HELD = 4;
const WORDS = 5;
const HEAD_BYTES = 64;
const KEPT = 64;
/** A stretch: when it ended and how long it was, its short calls, its name's length and text. */
const STRETCH_BYTES = 80;
const NAME_AT = 24;
const NAME_MOST = STRETCH_BYTES - NAME_AT;
export const WATCH_BYTES = HEAD_BYTES + KEPT * STRETCH_BYTES;

/** A wait worth keeping, and how many of the longest are. Chosen. */
const LONG_MS = 20;
const LONGEST = 10;

/** @typedef {{ did: string, ms: number, short: number }} Stretch  `short`: calls under 1 ms in it */
/**
 * @typedef {{ for: string, ms: number, bytes: number, stashed: number,
 *     spent: { played: number, idle: number, held: number, untold: number },
 *     stash: Record<string, number>, worker: Stretch[] }} LongWait
 *     `stash` the bytes the stash held as the wait began, by what lent them; `spent` the whole
 *     wait in milliseconds, short stretches with the long: in calls, with nothing to read, held
 *     from reading, and `untold`, what was under way as it began and as it ended
 */

/** @param {WebAssembly.Memory | SharedArrayBuffer} memory @param {number} at */
const viewsOf = (memory, at)=>{
    const buffer = memory instanceof WebAssembly.Memory ? bufferReaching(memory, at + WATCH_BYTES)
        : memory;
    return { words: new Int32Array(buffer, at, WORDS),
        bytes: new Uint8Array(buffer, at, WATCH_BYTES),
        data: new DataView(buffer, at, WATCH_BYTES) };
};
/** @param {number} number */
const placeOf = number=>HEAD_BYTES + (number % KEPT) * STRETCH_BYTES;

/**
 * The played side's.
 *
 * @param {WebAssembly.Memory | SharedArrayBuffer} memory @param {number} at
 * @param {() => number} now  the clock both threads read
 */
export function watchPlayed(memory, at, now){
    const { words, bytes, data } = viewsOf(memory, at);
    /** When the stretch before ended, 0 for none: a variable's times would be made a number each. */
    const last = new Float64Array(1);
    let short = 0;
    return {
        /**
         * A call ended, or what comes between two.
         *
         * @param {string} name @param {string} [kind]
         */
        did(name, kind = ''){
            if (words[WAITING] === 0)
            {
                last[0] = 0;
                return;
            }
            const ended = now();
            // The first since the word went up began before it: how long ago nobody wrote down.
            const ms = last[0] === 0 ? -1 : ended - last[0];
            last[0] = ended;
            if (ms > 0)
            {
                Atomics.add(words, kind === '' ? PLAYED : name === '' ? IDLE : HELD,
                    Math.round(ms * 1000));
            }
            if (ms >= 0 && ms < 1)
            {
                short++;
                return;
            }
            const number = words[WRITTEN];
            const place = placeOf(number);
            data.setFloat64(place, ended, true);
            data.setFloat64(place + 8, ms, true);
            data.setInt32(place + 16, short, true);
            // Names of calls: a byte a character.
            const written = Math.min(NAME_MOST, kind.length + name.length);
            for (let k = 0; k < written; k++)
            {
                bytes[place + NAME_AT + k] = k < kind.length ? kind.charCodeAt(k)
                    : name.charCodeAt(k - kind.length);
            }
            data.setInt32(place + 20, written, true);
            short = 0;
            Atomics.store(words, WRITTEN, (number + 1) | 0);
        },
    };
}

/**
 * The waiting side's.
 *
 * @param {WebAssembly.Memory | SharedArrayBuffer} memory @param {number} at
 * @param {() => number} now  the clock both threads read
 */
export function watchWaits(memory, at, now){
    const { words, bytes, data } = viewsOf(memory, at);
    /** @type {LongWait[]} */
    const longest = [];
    let long = 0;
    /** What the three words held as the wait under way began: one waits at a time. */
    const before = new Int32Array(WORDS);
    /** @param {number} word */
    const since = word=>(Atomics.load(words, word) - before[word] >>> 0) / 1000;
    /** @param {number} ms  the wait's */
    const spentOf = ms=>{
        const played = since(PLAYED);
        const idle = since(IDLE);
        const held = since(HELD);
        const tenth = (/** @type {number} */ of)=>Math.round(of * 10) / 10;
        // cold: once a wait long enough to be kept.
        return { played: tenth(played), idle: tenth(idle), held: tenth(held),
            untold: tenth(Math.max(0, ms - played - idle - held)) };
    };
    /**
     * @param {number} from  the first stretch @param {number} began  when the wait did
     * @returns {Stretch[]}
     */
    const stretches = (from, began)=>{
        const to = Atomics.load(words, WRITTEN);
        /** @type {Stretch[]} */
        const did = to - from > KEPT ? [{ did: `(${to - from - KEPT} stretches before, not kept)`,
            ms: -1, short: 0 }] : [];
        for (let number = Math.max(from, to - KEPT); number < to; number++)
        {
            const place = placeOf(number);
            const ms = data.getFloat64(place + 8, true);
            const length = data.getInt32(place + 20, true);
            did.push({
                did: String.fromCharCode(
                    ...bytes.subarray(place + NAME_AT, place + NAME_AT + length))
                    + (ms < 0 ? ', under way as the wait began' : ''),
                // Of one under way, the part of it that was waited for.
                ms: Math.round(ms < 0 ? Math.max(0, data.getFloat64(place, true) - began) : ms),
                short: data.getInt32(place + 16, true),
            });
        }
        return did;
    };
    return {
        /** The word up. @returns {number} the wait, for `ended` */
        began(){
            const number = Atomics.load(words, WRITTEN);
            for (let word = PLAYED; word <= HELD; word++)
            {
                before[word] = Atomics.load(words, word);
            }
            Atomics.add(words, WAITING, 1);
            return number;
        },
        /**
         * @param {number} wait  `began`'s @param {number} began  when, on `now`'s clock
         * @param {string} what @param {number} length  the bytes that found no room, or 0
         * @param {Record<string, number>} stash
         */
        ended(wait, began, what, length, stash){
            Atomics.sub(words, WAITING, 1);
            const ms = now() - began;
            if (ms < LONG_MS)
            {
                return;
            }
            long++;
            if (longest.length === LONGEST && ms <= longest[LONGEST - 1].ms)
            {
                return;
            }
            longest.push({ for: what, ms: Math.round(ms), bytes: length, stash,
                spent: spentOf(ms),
                stashed: Object.values(stash).reduce((sum, held)=>sum + held, 0),
                worker: stretches(wait, began) });
            longest.sort((a, b)=>b.ms - a.ms);
            longest.length = Math.min(longest.length, LONGEST);
        },
        figures: ()=>({ overMs: LONG_MS, long, longest: longest.slice() }),
    };
}

/**
 * The calls of a device that may hold the thread: bytes handed to the GPU's process, which waits
 * where its buffers are full, and what is compiled as it is asked for.
 */
const HOLDING = /** @type {const} */ ({
    device: ['createShaderModule', 'createRenderPipeline',
        'createComputePipeline', 'createTexture', 'createBuffer'],
    queue: ['writeBuffer', 'writeTexture', 'submit'] });

/**
 * Has those calls told, each by its own name and what was done up to it by `before`'s, until the
 * answer is called: a canvas keeps its last device, and with it all these hold.
 *
 * @param {any} device @param {(name: string) => void} did @param {() => string} before
 */
export function watchDevice(device, did, before){
    /** @type {(() => void)[]} */
    const own = [];
    /** @param {any} on @param {string} name */
    const watched = (on, name)=>{
        const call = on?.[name];
        if (typeof call === 'function')
        {
            /**
             * As many arguments as the longest takes: a list of them would be made per call.
             *
             * @param {any} a @param {any} [b] @param {any} [c] @param {any} [d] @param {any} [e]
             */
            const told = (a, b, c, d, e)=>{
                did(before());
                const made = c === undefined ? b === undefined ? call.call(on, a)
                    : call.call(on, a, b) : e === undefined ? d === undefined
                    ? call.call(on, a, b, c) : call.call(on, a, b, c, d)
                    : call.call(on, a, b, c, d, e);
                did(name);
                return made;
            };
            on[name] = told;
            own.push(()=>{
                // A browser's are its prototype's.
                delete on[name];
                if (on[name] !== call)
                {
                    on[name] = call;
                }
            });
        }
    };
    HOLDING.device.forEach(name=>watched(device, name));
    HOLDING.queue.forEach(name=>watched(device.queue, name));
    return ()=>own.splice(0).forEach(letGo=>letGo());
}
