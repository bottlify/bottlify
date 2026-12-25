/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { atWorkspaceEnd, lastingI32Table, workspaceTranslation } from '../emit/workspace.js';

/** Words a chunk of rows holds: a region's sets take a few each. */
const CHUNK_WORDS = 2048;
/** The chunks the open translation took, by number, and how much of the last is used. A set
 * names its chunk by the number: one kept for another translation holds no run's memory. */
/** @type {(Int32Array | undefined)[]} */
const CHUNKS = [];
let chunks = 0;
let chunkUsed = 0;
/** The translation the chunks and the sets handed out are of. */
let translation = -1;
atWorkspaceEnd(()=>{
    CHUNKS.fill(undefined);
    translation = -1;
});

/** Sets handed out again in the next translation (`localSet`), and how many are out. */
const KEPT = 2048;
/** @type {LocalSet[]} */
const kept = [];
let handed = 0;

/** What an earlier translation took is free again. */
function begin(){
    if (translation !== workspaceTranslation())
    {
        translation = workspaceTranslation();
        CHUNKS.fill(undefined);
        chunks = 0;
        chunkUsed = 0;
        handed = 0;
    }
}

/** @param {number} at @returns {Int32Array} */
const chunkAt = at=>/** @type {Int32Array} */ (CHUNKS[at]);

/**
 * `length` zeroed words of the workspace for a set's row, in the last chunk.
 * @param {number} length
 * @returns {number}  where they begin in it
 */
function row(length){
    begin();
    if (chunks === 0 || chunkUsed + length > chunkAt(chunks - 1).length)
    {
        CHUNKS[chunks++] = lastingI32Table(Math.max(CHUNK_WORDS, length));
        chunkUsed = 0;
    }
    const at = chunkUsed;
    chunkUsed += length;
    chunkAt(chunks - 1).fill(0, at, at + length);
    return at;
}

/**
 * An empty set, valid until the translation ends as its words are: its object is one an
 * earlier translation had, where there is one.
 * @param {number} [length]  words to start with
 * @returns {LocalSet}
 */
export function localSet(length = 2){
    begin();
    if (handed < kept.length)
    {
        return kept[handed++].take(length);
    }
    const set = new LocalSet(undefined, length);
    if (kept.length < KEPT)
    {
        kept.push(set);
        handed++;
    }
    return set;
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
        /** The chunk the row lies in, where it begins, and its words. */
        this.chunk = 0;
        this.at = 0;
        this.length = 0;
        this.take(length);
        if (locals !== undefined)
        {
            for (const local of locals)
            {
                this.add(local);
            }
        }
    }

    /** Empty, in a row of its own. @param {number} length  in words */
    take(length){
        this.at = row(length);
        this.chunk = chunks - 1;
        this.length = length;
        return this;
    }

    /** @param {number} local */
    add(local){
        const word = local >>> 5;
        if (word >= this.length)
        {
            this.grow(word + 1);
        }
        chunkAt(this.chunk)[this.at + word] |= 1 << (local & 31);
        return this;
    }

    /** The locals of the guest's state in one word (`storeBit`): those below 24 at their own
     * bits, 40 to 47 at the eight above. */
    stateBits(){
        const words = chunkAt(this.chunk);
        return (this.length > 0 ? words[this.at] & 0xffffff : 0)
            | (this.length > 1 ? (words[this.at + 1] & 0xff00) << 16 : 0);
    }

    /** The locals of such a word added. @param {number} bits */
    addState(bits){
        const upper = bits >>> 24 << 8;
        if (this.length < (upper === 0 ? 1 : 2))
        {
            this.grow(upper === 0 ? 1 : 2);
        }
        const words = chunkAt(this.chunk);
        words[this.at] |= bits & 0xffffff;
        if (upper !== 0)
        {
            words[this.at + 1] |= upper;
        }
        return this;
    }

    /** @param {number} local */
    has(local){
        const word = local >>> 5;
        return word < this.length
            && (chunkAt(this.chunk)[this.at + word] & 1 << (local & 31)) !== 0;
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
        const into = chunkAt(this.chunk);
        const to = this.at;
        const from = chunkAt(other.chunk);
        const by = other.at;
        const killed = kill === undefined ? 0 : kill.length;
        const kills = kill === undefined ? from : chunkAt(kill.chunk);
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
        const into = chunkAt(this.chunk);
        const from = chunkAt(other.chunk);
        for (let i = 0; i < this.length; i++)
        {
            into[this.at + i] &= i < other.length ? from[other.at + i] : 0;
        }
        return this;
    }

    clear(){
        chunkAt(this.chunk).fill(0, this.at, this.at + this.length);
        return this;
    }

    copy(){
        const copy = localSet(this.length);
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
        const { at } = this;
        const rows = chunkAt(this.chunk);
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
        const from = chunkAt(this.chunk);
        const by = this.at;
        const at = row(to);
        const into = chunkAt(chunks - 1);
        for (let i = 0; i < this.length; i++)
        {
            into[at + i] = from[by + i];
        }
        this.chunk = chunks - 1;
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
