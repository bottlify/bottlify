/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * hot-starts - whether a start the interpreter counted hot is still run: hot once more in a slice
 * after the one it became hot in, or so often in that one that it is a loop at work. A loader's
 * short loops, a table filled or a name compared, are over by the time a translator could answer,
 * and what was made of them was never entered: a tenth of the code Doom 3's load had translated.
 *
 * The interpreter has the same in Rust (`hot_starts.rs`), which decides where it runs; this is its
 * reference, and decides for the interpreter in JavaScript.
 */

/** A start hot so many times in one slice does not wait for the next. */
const AT_WORK = 64;
/** How often one was hot that waited and is a candidate: told of again as it runs, it passes. */
const PASSED = 255;
/** A threshold below it asks for code at once: no start waits. */
const LEAST = 64;
/** Begun again, a count still says that its start ran: a region is formed of code that did. */
const MET = 1;
/** Starts that wait, each in one of the places its address has. All a frame comes to once are hot
 * in one frame and wait for the next time together, tens of thousands in a large game: those that
 * find no place are hot for the first time again, and have one once the others passed. */
const PLACES = 1 << 14;
/** The places a start looks at, one after another. */
const LOOKS = 4;
/** The first of a slice's hot starts so many begin the next one ahead, each by so many jumps of the
 * one after it: of a loop's starts the first hot is where a region holds all of it, and a slice
 * begins in the middle of a turn. */
const AHEAD = 16, LEAD = 2;
/** The hundredths of the room that are to be free for code to be made as if it had no bound. */
const ENOUGH = 16;
/** The most `wanted` is, which a byte still counts. */
const WANTED_MOST = 240;

/**
 * @param {Uint8Array} counts  the interpreter's, by start @param {number} threshold  the count it
 *     first tells of a start at
 * @param {boolean} [warm]  a start loses its place to none (`warmCode`); else each has the one
 *     place of the first 4,096, and one that takes another's sends it back to the first time
 */
export function createHotStarts(counts, threshold, warm = false){
    const mask = counts.length - 1;
    /** By place, the start that waits, the slice it became hot in, and how often it was hot there:
     * 0 where none waits. */
    const starts = new Uint32Array(PLACES), slices = new Int32Array(PLACES),
        times = new Uint8Array(PLACES);
    /** The places taken in the slice under way, the first hot first. */
    const fresh = new Uint16Array(PLACES);
    let taken = 0;
    let slice = 1;
    /** What became hot in an earlier slice than this waits no more. */
    let since = 0;
    let wanted = 1;
    /** Where a start waits, or is to: its own of the places it looks at, else the first where
     * none waits any more; -1 where each has one that does, which passes first.
     * @param {number} address */
    const placeOf = address=>{
        const hash = Math.imul(address, 0x9e3779b1);
        if (!warm)
        {
            return hash >>> 20;
        }
        const first = hash >>> 18;
        let free = -1;
        for (let near = 0; near < LOOKS; near++)
        {
            const at = first + near & PLACES - 1;
            if (times[at] > 0 && starts[at] === address >>> 0)
            {
                return at;
            }
            if (free < 0 && (times[at] === 0 || times[at] === PASSED || slices[at] < since))
            {
                free = at;
            }
        }
        return free;
    };
    return {
        /** Whether a start told hot is a candidate now; else it is counted again from the start.
         * @param {number} address */
        still(address){
            if (threshold < LEAST)
            {
                return true;
            }
            const at = placeOf(address);
            if (at < 0)
            {
                counts[(address >>> 2) & mask] = MET;
                return false;
            }
            const waits = times[at] > 0 && starts[at] === address >>> 0 && slices[at] >= since;
            if (waits && times[at] >= wanted && (slices[at] < slice || times[at] >= AT_WORK - 1))
            {
                times[at] = PASSED;
                return true;
            }
            if (!waits && taken < PLACES)
            {
                fresh[taken++] = at;
            }
            starts[at] = address;
            slices[at] = waits ? slices[at] : slice;
            times[at] = waits ? times[at] + 1 : 1;
            counts[(address >>> 2) & mask] = MET;
            return false;
        },
        /** A start told hot that has an entry at this x87 top: counted on to the most a byte
         * holds, it would not be told of at the top a program comes to it with next.
         * @param {number} address */
        entered(address){
            counts[(address >>> 2) & mask] = MET;
        },
        /** Another slice begins, the starts of the last counted in it from the first. */
        next(){
            for (let i = 0; i < taken; i++)
            {
                if (times[fresh[i]] !== PASSED)
                {
                    counts[(starts[fresh[i]] >>> 2) & mask] = MET + LEAD * Math.max(0, AHEAD - i);
                }
            }
            taken = 0;
            slice++;
        },
        /** How many starts would be candidates now were they not to be hotter for want of room.
         */
        // cold: for a report
        heldBack: ()=>times.reduce((sum, often, at)=>sum
            + Number(often > 1 && often !== PASSED && slices[at] >= since
                && slices[at] < slice), 0),
        /**
         * How many times as hot as usual code is to be before it is translated, by how much of the
         * engine's room for it is used, both in KiB (0: no bound): 1 while `ENOUGH` of it is
         * free, 4 at half of that, 29 at three hundredths.
         * @param {number} used @param {number} room
         */
        room(used, room){
            const enough = room * ENOUGH, free = 100 * (room - used);
            wanted = room === 0 || free >= enough ? 1 : free <= 0 ? WANTED_MOST
                : Math.min(WANTED_MOST, Math.ceil(enough * enough / (free * free)));
            return wanted;
        },
        /** The counts were halved: what became hot before is told of as anew. */
        forget(){
            since = ++slice;
            taken = 0;
        },
    };
}
