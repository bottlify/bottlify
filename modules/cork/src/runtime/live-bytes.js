/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * live-bytes - a guest's code read by a translator where it lies, while the program runs and
 * may write it: whatever reads a byte again is given what was read first, so a region's
 * decoding and its hash are of the same bytes.
 */

import { atWorkspaceEnd } from '../emit/workspace.js';
import { readableFrameOffset } from './pages.js';

/** The bytes a run of observed ones holds. */
const RUN = 256;
/** The runs kept from one use for the next. */
const KEPT = 256;

/**
 * Bytes another thread may be writing, each read once: what decodes a region, what its hash is
 * taken over and the copy kept of it are then of one text, torn or not.
 *
 * @param {(address: number) => number} read  the byte there now
 * @param {Int16Array[]} [chunks]  runs kept from an earlier use, of one reader at a time
 */
export function observedBytes(read, chunks = []){
    // Small runs of what was observed: a jump to a distant page need not copy a page, and
    // an unread byte (-1) may still change.
    /** @type {Map<number, Int16Array>} */
    const runs = new Map();
    let lastRun = NaN;
    /** @type {Int16Array} */
    let bytes;
    return {
        /** The byte first read there since `forget`. @param {number} address */
        stable(address){
            const run = Math.floor(address / RUN);
            if (run !== lastRun)
            {
                let held = runs.get(run);
                if (!held)
                {
                    const index = runs.size;
                    held = chunks[index] ?? new Int16Array(RUN);
                    if (index < KEPT)
                    {
                        chunks[index] = held;
                    }
                    runs.set(run, held.fill(-1));
                }
                bytes = held;
                lastRun = run;
            }
            const offset = address & RUN - 1;
            const byte = bytes[offset];
            return byte < 0 ? bytes[offset] = read(address) : byte;
        },
        /** What was observed is let go. */
        forget(){
            runs.clear();
            lastRun = NaN;
        },
    };
}

/** The last memory read, whole and by its words: a batch after another reads the same.
 * @type {{ bytes: Uint8Array, view: DataView }} */
let whole = { bytes: new Uint8Array(0), view: new DataView(new ArrayBuffer(0)) };
const none = whole;
atWorkspaceEnd(()=>{ whole = none; });

/** @param {ArrayBufferLike} buffer */
function wholeOf(buffer){
    // A shared memory that grew is another buffer.
    if (whole.bytes.buffer !== buffer)
    {
        whole = { bytes: new Uint8Array(buffer), view: new DataView(buffer) };
    }
    return whole;
}

/**
 * The guest's memory as code is read from it, once `attach` said which.
 * @param {Int16Array[]} [chunks]  runs kept from an earlier use
 */
export function createLiveBytes(chunks = []){
    let memory = none.bytes;
    let { view } = none;
    let end = 0;
    /** @type {import('./emit-built.js').RelinkPages | null} */
    let ram = null;
    /** @type {{ has(page: number): boolean } | null} */
    let given = null;
    // The page read last, kept: forming reads a region's bytes in runs.
    let lastPage = -1;
    // Where it starts in the memory; -1 when it reads zeros.
    let lastAt = -1;
    /** The byte there now. @param {number} address */
    const read = address=>{
        const page = address >>> 12;
        if (page !== lastPage && ram !== null)
        {
            lastPage = page;
            // A page past the memory - an import slot that names nowhere - is zeros.
            const physical = given === null || given.has(page)
                ? readableFrameOffset(view, ram, ram.codeBase + page * 4096, 4096) : null;
            const at = physical === null ? -1 : ram.ramBase + physical;
            lastAt = at + 4096 <= end ? at : -1;
        }
        return lastAt < 0 ? 0 : memory[lastAt + (address & 0xfff)];
    };
    const observed = observedBytes(read, chunks);
    const live = {
        read,
        stable: observed.stable,
        /**
         * @param {import('./emit-built.js').RelinkPages} from
         * @param {{ has(page: number): boolean } | null} pages  those that may be read, or all
         * @returns {Uint8Array}  the memory's bytes
         */
        attach(from, pages){
            ({ bytes: memory, view } = wholeOf(from.buffer));
            // By `byteLength`: V8 13.6 can take a `length` of 2 GiB for a negative one
            // (`tools/checks/check-view-lengths.mjs`), and code would be read as zeros.
            end = memory.byteLength;
            ram = from;
            given = pages;
            live.forget();
            return memory;
        },
        /** The frames are asked for again. */
        again(){
            lastPage = -1;
        },
        /** What was observed is let go. */
        forget(){
            lastPage = -1;
            observed.forget();
        },
        /** The memory is let go too. */
        release(){
            live.forget();
            ram = given = null;
            memory = none.bytes;
            ({ view } = none);
            lastAt = -1;
            end = 0;
        },
    };
    return live;
}
