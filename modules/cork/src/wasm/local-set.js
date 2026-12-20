/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { lastingI32Table, workspaceTranslation } from '../emit/workspace.js';

/** Words a chunk of rows holds: a region's sets take a few each. */
const CHUNK_WORDS = 2048;
/** The chunk rows are taken from, valid in the translation `chunkOf` names. */
/** @type {Int32Array<ArrayBufferLike>} */
let chunk = new Int32Array(0);
let chunkUsed = 0;
let chunkOf = -1;

/**
 * `length` zeroed words in the workspace for a set's row.
 * @param {number} length
 * @returns {number}  where they begin in `chunk`
 */
function row(length){
    if (chunkOf !== workspaceTranslation() || chunkUsed + length > chunk.length)
    {
        chunk = lastingI32Table(Math.max(CHUNK_WORDS, length));
        chunkUsed = 0;
        chunkOf = workspaceTranslation();
    }
    const at = chunkUsed;
    chunkUsed += length;
    chunk.fill(0, at, at + length);
    return at;
}

/**
 * A set of a function's locals, by index, as bits. The region emitter keeps
 * one per block, call and way out of what the code wrote, read first and
 * wrote on every way (`Body.touch`, `planPaths`), and joins them along the
 * region's edges until nothing changes: a word of bits joins thirty-two locals
 * at once. The words are a row of the translation's workspace (`lastingI32Table`),
 * valid until the translation ends: a region makes thousands of sets, and as arrays
 * of their own they were much of what emitting left the collector.
 */
export class LocalSet {
    /** @param {Iterable<number>} [locals] @param {number} [length]  words to start with */
    constructor(locals, length = 2){
        const at = row(length);
        /** The chunk the row lies in, where it begins, and its words. */
        this.rows = chunk;
        this.at = at;
        this.length = length;
        if (locals !== undefined)
        {
            for (const local of locals)
            {
                this.add(local);
            }
        }
    }

    /** @param {number} local */
    add(local){
        const word = local >>> 5;
        if (word >= this.length)
        {
            this.grow(word + 1);
        }
        this.rows[this.at + word] |= 1 << (local & 31);
        return this;
    }

    /** The first 32 locals as a mask for a snapshot of the i386 state. */
    lowWord(){
        return this.length === 0 ? 0 : this.rows[this.at];
    }

    /** @param {number} local */
    has(local){
        const word = local >>> 5;
        return word < this.length && (this.rows[this.at + word] & 1 << (local & 31)) !== 0;
    }

    /**
     * Every local of another set added to this one.
     *
     * @param {LocalSet} other
     * @returns {boolean}  whether this set grew
     */
    addAll(other){
        return this.addAllBut(other, undefined);
    }

    /**
     * Every local of another set not killed by `kill` added to this one.
     *
     * @param {LocalSet} other @param {LocalSet | undefined} kill
     * @returns {boolean}  whether this set grew
     */
    addAllBut(other, kill){
        const count = other.length;
        if (count > this.length)
        {
            this.grow(count, true);
        }
        const into = this.rows;
        const to = this.at;
        const from = other.rows;
        const by = other.at;
        const killed = kill === undefined ? 0 : kill.length;
        const kills = kill === undefined ? from : kill.rows;
        const at = kill === undefined ? 0 : kill.at;
        let grew = 0;
        for (let i = 0; i < count; i++)
        {
            const before = into[to + i];
            const after = before | from[by + i] & ~(i < killed ? kills[at + i] : 0);
            into[to + i] = after;
            grew |= after ^ before;
        }
        return grew !== 0;
    }

    /** Only the locals another set holds too kept. @param {LocalSet} other */
    retainAll(other){
        const into = this.rows;
        const from = other.rows;
        for (let i = 0; i < this.length; i++)
        {
            into[this.at + i] &= i < other.length ? from[other.at + i] : 0;
        }
        return this;
    }

    clear(){
        this.rows.fill(0, this.at, this.at + this.length);
    }

    copy(){
        const copy = new LocalSet(undefined, this.length);
        copy.addAll(this);
        return copy;
    }

    /** How many words the set holds, for tests. */
    get words(){
        return this.length;
    }

    /**
     * The least local of the set not below `from`, or -1: `for (let local = set.after(0);
     * local >= 0; local = set.after(local + 1))` goes through the set making nothing.
     *
     * @param {number} from
     */
    after(from){
        const { rows, at } = this;
        for (let i = from >>> 5; i < this.length; i++)
        {
            const bits = i === from >>> 5 ? rows[at + i] & -1 << (from & 31) : rows[at + i];
            if (bits !== 0)
            {
                return i << 5 | 31 - Math.clz32(bits & -bits);
            }
        }
        return -1;
    }

    /** The locals, lowest first. @returns {Iterator<number>} */
    [Symbol.iterator](){
        return new Locals(this);
    }

    /**
     * At least `length` words, in a row of their own: twice its own where a local is
     * added (`add`), amortizing a set that grows a local at a time; just the other's
     * where a set is joined (`addAll`), so two sets joined into each other along a
     * loop's edges do not double each other without end.
     *
     * @param {number} length  in words @param {boolean} [exact]
     */
    grow(length, exact = false){
        const to = exact ? length : Math.max(length, this.length * 2);
        const from = this.rows;
        const by = this.at;
        const at = row(to);
        for (let i = 0; i < this.length; i++)
        {
            chunk[at + i] = from[by + i];
        }
        this.rows = chunk;
        this.at = at;
        this.length = to;
    }
}

/**
 * The iterator of a set's locals: an object of its own and one result it answers every
 * step with, which a generator's step would make afresh.
 * @implements {Iterator<number>}
 */
class Locals {
    /** @param {LocalSet} set */
    constructor(set){
        this.set = set;
        /** The local the next step answers, or -1 once done. */
        this.local = set.after(0);
        /** @type {IteratorResult<number>} */
        this.result = { done: false, value: 0 };
    }

    /** @returns {IteratorResult<number>} */
    next(){
        const { local, result } = this;
        if (local < 0)
        {
            result.done = true;
            result.value = undefined;
            return result;
        }
        result.value = local;
        this.local = this.set.after(local + 1);
        return result;
    }
}
