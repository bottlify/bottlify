/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * batch-pieces - a batch's bytes on the worker that makes them: pieces of the ranges it was lent
 * (`batch-rooms.js`), its module in the longest. A thread's one batch after another is the same
 * object, and what is left of a range two numbers: a view is made of what is written by one.
 */

import { PAGE_BYTES, bufferReaching } from '@bottlify/cellar';
import { RECORD_ROOM } from './cache.js';

/** @type {boolean | undefined} */
let compiles;

/** Whether this engine was found not to compile a module where it lies in shared memory. */
export const compilesNone = ()=>compiles === false;

/** Whether this engine compiles a module where it lies in shared memory: an engine
 * may refuse it, and is asked once, with an empty module in a range just lent.
 * @param {Uint8Array} range */
export function compilesShared(range){
    if (compiles === undefined)
    {
        const bytes = new Uint8Array(range.buffer, range.byteOffset, 8);
        bytes.set([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
        try
        {
            compiles = new WebAssembly.Module(
                /** @type {Uint8Array<any>} */ (bytes)) instanceof WebAssembly.Module;
        }
        catch {
            compiles = false;
        }
    }
    return compiles;
}

/** Lends a batch under way one range more, of so many bytes at least, or null.
 * @typedef {(bytes: number) => Uint8Array | null} Lend */

const NO_BUFFER = new ArrayBuffer(0);
const lendsNone = ()=>null;

/** The stretch a module is made in where it is to lie (`RustModule`), out of a batch's pieces.
 * @implements {Required<import('../emit-rust-module.js').ModuleRoom>} */
class ModulePlace {
    at = 0;
    bytes = 0;
    lacked = 0;
    /** @type {ArrayBufferLike} */
    buffer = NO_BUFFER;
    /** Whether the module is read there, or copied. */
    shares = false;
    /** Where the module of the batch lies, as a view of it says it. */
    module = { buffer: /** @type {ArrayBufferLike} */ (NO_BUFFER), byteOffset: 0, length: 0 };

    /** @param {Pieces} pieces  the batch's, where what the module leaves goes */
    constructor(pieces){
        this.pieces = pieces;
    }

    /** In a range twice as long, where there is one. @param {number} bytes */
    grow(bytes){
        const { pieces } = this;
        const range = bytes === 0 ? null
            : pieces.lend(Math.max(2 * this.bytes, this.bytes + bytes));
        if (range !== null)
        {
            // Nothing is taken of the old one: the module is yet to be read out of it.
            this.at = range.byteOffset;
            this.buffer = range.buffer;
            return this.longest = range.length;
        }
        pieces.short = true;
        this.lacked += bytes;
        return 0;
    }

    /** How long the range is, whatever the module was told of it. */
    longest = 0;

    /** @param {number} at @param {number} length */
    ended(at, length){
        const { pieces, module, lacked, longest, buffer } = this;
        const used = Math.ceil((at + length - this.at) / 8) * 8;
        pieces.needed += lacked === 0 ? used : longest + lacked;
        if (this.shares)
        {
            pieces.rest(buffer, this.at + used, longest - used);
            module.buffer = buffer;
            module.byteOffset = at;
            module.length = length;
            return module;
        }
        const room = new ArrayBuffer(RECORD_ROOM + length);
        const copy = new Uint8Array(room, RECORD_ROOM);
        copy.set(new Uint8Array(buffer, at, length));
        pieces.own += room.byteLength;
        return copy;
    }
}

/**
 * Pieces of the ranges a worker's batch was lent, each from the smallest rest it fits, so the
 * longest is left for the module, which comes last. `needed` counts all pieces, so the next
 * batch's room holds them; `own`, those that went into arrays of their own.
 */
export class Pieces {
    needed = 0;
    own = 0;
    /** A region was left for want of room: the next batch has `needed` at least. */
    short = false;
    keeps = false;
    /** @type {Lend} */
    lend = lendsNone;
    /** The rests: in which buffer, from where, and how long. @type {ArrayBufferLike[]} */
    buffers = [];
    /** @type {number[]} */
    ats = [];
    /** @type {number[]} */
    lengths = [];
    count = 0;
    place = new ModulePlace(this);

    /**
     * A batch's, good until the next is begun.
     * @param {Uint8Array[] | null | undefined} ranges
     * @param {boolean} [keeps]  the store keeps what it is put: they are read here alone, and
     *     what is made goes into arrays of its own
     * @param {Lend} [lend]
     */
    begin(ranges, keeps = false, lend = lendsNone){
        this.end();
        this.needed = this.own = 0;
        this.short = false;
        this.keeps = keeps;
        this.lend = lend;
        for (let i = 0; i < (ranges?.length ?? 0); i++)
        {
            const { buffer, byteOffset, length } = /** @type {Uint8Array[]} */ (ranges)[i];
            this.rest(buffer, byteOffset, length);
        }
        return this;
    }

    /** Lets go of the memory. */
    end(){
        this.buffers.fill(NO_BUFFER);
        this.count = 0;
        this.place.buffer = this.place.module.buffer = NO_BUFFER;
    }

    /** One rest more. @param {ArrayBufferLike} buffer @param {number} at @param {number} length */
    rest(buffer, at, length){
        this.buffers[this.count] = buffer;
        this.ats[this.count] = at;
        this.lengths[this.count++] = length;
    }

    /** The longest stretch, for a module made where it is to lie (`RustModule`), or null.
     * @returns {import('../emit-rust-module.js').ModuleRoom | null} */
    whole(){
        const { buffers, ats, lengths, place } = this;
        if (this.count === 0)
        {
            this.short = true;
            this.needed += PAGE_BYTES;
            return null;
        }
        let longest = 0;
        for (let i = 1; i < this.count; i++)
        {
            longest = lengths[i] > lengths[longest] ? i : longest;
        }
        place.buffer = buffers[longest];
        place.at = ats[longest];
        place.bytes = place.longest = lengths[longest];
        place.lacked = 0;
        place.shares = !this.keeps && (compiles
            ?? compilesShared(new Uint8Array(place.buffer, place.at, place.bytes)));
        const last = --this.count;
        for (let i = longest; i < last; i++)
        {
            buffers[i] = buffers[i + 1];
            ats[i] = ats[i + 1];
            lengths[i] = lengths[i + 1];
        }
        buffers[last] = NO_BUFFER;
        return place;
    }

    /** @param {number} length @returns {Uint8Array} */
    take(length){
        const { ats, lengths } = this;
        const whole = Math.ceil(length / 8) * 8;
        this.needed += whole;
        let best = -1;
        for (let i = 0; i < this.count; i++)
        {
            if (lengths[i] >= whole && (best < 0 || lengths[i] < lengths[best]))
            {
                best = i;
            }
        }
        if (best < 0 || this.keeps)
        {
            this.own += length;
            return new Uint8Array(length);
        }
        const at = ats[best];
        ats[best] += whole;
        lengths[best] -= whole;
        return new Uint8Array(this.buffers[best], at, length);
    }
}

/** Those of a batch alone. @param {Parameters<Pieces['begin']>} of */
export const piecesOf = (...of)=>new Pieces().begin(...of);

/**
 * Ranges of the run's memory as a message names them: where each begins and how long it is. A
 * message never carries them: JavaScriptCore counts a view over shared memory it hands a thread
 * as the whole memory allocated there, so each such message had the heap collected.
 * @param {Uint8Array[] | null} ranges
 */
export function namedRanges(ranges){
    if (ranges === null)
    {
        return null;
    }
    /** @type {number[]} */
    const named = [];
    for (let i = 0; i < ranges.length; i++)
    {
        named.push(ranges[i].byteOffset, ranges[i].length);
    }
    // cold: once a stored module
    return named;
}

/** The ranges a message named. @param {number[] | null} named @param {WebAssembly.Memory} memory
 * @returns {Uint8Array[]} */
export function rangesNamed(named, memory){
    const ranges = [];
    for (let i = 0; i < (named?.length ?? 0); i += 2)
    {
        const at = /** @type {number[]} */ (named)[i];
        const length = /** @type {number[]} */ (named)[i + 1];
        ranges.push(new Uint8Array(bufferReaching(memory, at + length), at, length));
    }
    // cold: once a stored module
    return ranges;
}
