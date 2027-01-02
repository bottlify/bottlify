/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The crate's one command as a thread fills it: a place of the run's, kept for the run's life, and
 * what a call is lent beside it. Bytes of the run's memory are bound where they lie; others go
 * through a place of the call's.
 */

import { bufferReaching } from '@bottlify/cellar';
import { liesIn } from '../../../system/buffer-now.js';
import { putRow } from '../windowscodecs/formats.js';
import { createImages } from './images.js';

/** @typedef {import('@bottlify/cellar').MemoryHandle} MemoryHandle */
/** @typedef {Pick<MemoryHandle, 'memory' | 'place' | 'give'>} Run */
/** @typedef {ReturnType<typeof createCommands>} Commands */
/** @typedef {Uint8Array | import('../../../system/port.js').GuestFields} Bytes */

/** Bytes kept for what calls are lent: a row each way, a palette, a small scratch. */
const ROOM = 32 << 10;
/** What each thread has opened, one for a run. @type {WeakMap<object, Commands>} */
const opened = new WeakMap();

/** The commands of a run. @param {Run | undefined} run */
export function commandsOf(run){
    if (!run)
    {
        throw new Error('images: pixels are worked on in the run\'s memory, and there is no run');
    }
    const known = opened.get(run.memory);
    if (known)
    {
        return known;
    }
    const made = createCommands(run);
    opened.set(run.memory, made);
    return made;
}

/** @param {Run} run */
function createCommands(run){
    const { layout: f, execute, roomBytes } = createImages(run);
    const place = (/** @type {number} */ bytes)=>run.place(Math.max(8, bytes), { name: 'texels' });
    const at = place(4 * f.WORDS + 8 + ROOM);
    const words = new Uint32Array(bufferReaching(run.memory, at + 4 * f.WORDS), at, f.WORDS);
    const first = at + 4 * f.WORDS + 7;
    const spare = new Uint8Array(bufferReaching(run.memory, first + ROOM), first - first % 8, ROOM);
    let used = 0;
    /** Places of this call's, given back at its end. @type {number[]} */
    const lent = [];
    /** What a call wrote beside the bytes it was for. @type {Uint8Array | null} */
    let copied = null;
    /** @type {Uint8Array | null} */
    let wanted = null;

    /** @param {number} base @param {number} start @param {number} length */
    const bindAt = (base, start, length)=>{
        words[base + f.lo] = start >>> 0;
        words[base + f.hi] = start / 2 ** 32;
        words[base + f.bytes] = length;
        words[base + f.present] = length;
    };
    /** Small ones one after another in what is kept; a larger one has its own.
     * @param {number} length @returns {Uint8Array} */
    const lend = length=>{
        const from = used + 7 & ~7;
        if (from + length <= ROOM)
        {
            used = from + length;
            return spare.subarray(from, used);
        }
        const start = place(length);
        lent.push(start);
        return new Uint8Array(bufferReaching(run.memory, start + length), start, length);
    };
    return {
        f, words,
        /** A call begun. @param {number} operation */
        begin(operation){
            words.fill(0);
            words[f.version] = f.VERSION;
            words[f.operation] = operation;
            copied = wanted = null;
        },
        /** Bytes the call reads. @param {number} base @param {Bytes} bytes */
        read(base, bytes){
            if ((bytes instanceof Uint8Array || bytes instanceof DataView)
                && liesIn(bytes, run.memory))
            {
                bindAt(base, bytes.byteOffset, bytes.byteLength);
                return;
            }
            const copy = lend(bytes.byteLength);
            putRow(copy, 0, bytes);
            bindAt(base, copy.byteOffset, copy.length);
        },
        /** Words it reads. @param {number} base @param {ArrayLike<number>} values */
        readWords(base, values){
            const copy = lend(4 * values.length);
            new Uint32Array(copy.buffer, copy.byteOffset, values.length).set(values);
            bindAt(base, copy.byteOffset, copy.length);
        },
        /** Bytes it writes. @param {Uint8Array} bytes @param {boolean} [gaps]  whether some of
         * them are to stay as they are */
        write(bytes, gaps = false){
            if (liesIn(bytes, run.memory))
            {
                bindAt(f.dest, bytes.byteOffset, bytes.length);
                return;
            }
            const copy = lend(bytes.length);
            gaps && copy.set(bytes);
            copied = copy;
            wanted = bytes;
            bindAt(f.dest, copy.byteOffset, copy.length);
        },
        /** The call made, and what it was lent given back. @param {string} what */
        done(what){
            try
            {
                const need = roomBytes(at / 4);
                const answer = need < 0 ? need
                    : execute(at / 4, need > 0 ? lend(need).byteOffset / 4 : 0, need);
                if (answer !== 0)
                {
                    throw new Error(`images: ${what} was answered ${answer}`);
                }
                wanted?.set(/** @type {Uint8Array} */ (copied));
            }
            finally
            {
                this.free();
            }
        },
        /** What a call was lent, back: for one that ends before `done`. */
        free(){
            used = 0;
            while (lent.length > 0)
            {
                run.give(/** @type {number} */ (lent.pop()));
            }
        },
        /** The command, back to the run: for a run that ends before its thread. */
        dispose(){
            opened.delete(run.memory);
            run.give(at);
        },
    };
}
