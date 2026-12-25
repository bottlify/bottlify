/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * met-rows - how often an address was met at an x87 top, in as many rows of words as it was made
 * with and no more. A program leaves for millions of addresses: a key looks for its row among
 * the eight of its group, and where all are taken the one met least gives up its place.
 */

import { PAGE_MASK, PAGE_SHIFT, createPagedWords } from './paged-words.js';

/** A row's words: the address; its top and one, 0 for a free row; then its counts, and past
 * them what its owner keeps beside. */
const EIP = 0, TOP = 1;
export const COUNT = 2;
const GROUP = 8;

export class MetRows {
    /**
     * @param {import('./paged-words.js').WorkspaceRun | null | undefined} run
     * @param {{ rows: number, words: number, counts?: number, fades?: boolean }} shape
     *     powers of two, `rows` and `words` a row; `counts`: how many of the words are counts,
     *     from `COUNT` on; `fades`: every count is halved each time as many places were given
     *     up as there are rows, so that what was met often once does not stay for good
     */
    constructor(run, { rows, words, counts = 1, fades = false }){
        this.table = createPagedWords(run);
        this.rows = rows;
        this.words = words;
        this.counts = counts;
        this.fades = fades;
        /** How many keys have a row. */
        this.size = 0;
        /** Places given up since the counts were halved. */
        this.given = 0;
        /** Where a group is looked at from, so that of equals each goes in turn. */
        this.turn = 0;
    }

    /** @param {number} at @param {number} word @returns {number} */
    get(at, word){
        return this.table.pages[at >>> PAGE_SHIFT][(at & PAGE_MASK) + word];
    }

    /** @param {number} at @param {number} word @param {number} value */
    set(at, word, value){
        this.table.pages[at >>> PAGE_SHIFT][(at & PAGE_MASK) + word] = value;
    }

    /** Where a key's group begins. @param {number} eip @param {number} top */
    #groupOf(eip, top){
        // By the product's high bits: the top reaches those alone, and an address met at every
        // top would fill a group by itself.
        const hash = Math.imul(eip ^ top << 28, 0x9e3779b1);
        return (hash >>> Math.clz32(this.rows / GROUP - 1)) * GROUP * this.words;
    }

    /** All a row's counts together. @param {number} at */
    #met(at){
        let sum = 0;
        for (let word = COUNT; word < COUNT + this.counts; word++)
        {
            sum += this.get(at, word);
        }
        return sum;
    }

    /** A key's row, by where it begins; -1 where it has none.
     * @param {number} eip @param {number} top */
    find(eip, top){
        if (this.size === 0)
        {
            return -1;
        }
        const group = this.#groupOf(eip, top);
        for (let at = group; at < group + GROUP * this.words; at += this.words)
        {
            if (this.get(at, EIP) === eip && this.get(at, TOP) === top + 1)
            {
                return at;
            }
        }
        return -1;
    }

    /** A key's row, made where it has none, every count 0. @param {number} eip
     * @param {number} top */
    rowFor(eip, top){
        const found = this.find(eip, top);
        if (found >= 0)
        {
            return found;
        }
        this.table.reach(this.rows * this.words);
        const at = this.#place(this.#groupOf(eip, top));
        for (let word = COUNT; word < this.words; word++)
        {
            this.set(at, word, 0);
        }
        this.set(at, EIP, eip);
        this.set(at, TOP, top + 1);
        this.size++;
        return at;
    }

    /** A free row of a group, that of the key met least where there is none.
     * @param {number} group */
    #place(group){
        let least = -1;
        let fewest = Infinity;
        this.turn++;
        for (let i = 0; i < GROUP; i++)
        {
            const at = group + (this.turn + i & GROUP - 1) * this.words;
            if (this.get(at, TOP) === 0)
            {
                return at;
            }
            const met = this.#met(at);
            if (met < fewest)
            {
                least = at;
                fewest = met;
            }
        }
        this.free(least);
        if (++this.given >= this.rows && this.fades)
        {
            this.#halve();
        }
        return least;
    }

    /** @param {number} at */
    free(at){
        this.set(at, TOP, 0);
        this.size--;
    }

    #halve(){
        this.given = 0;
        for (let at = 0; at < this.rows * this.words; at += this.words)
        {
            if (this.get(at, TOP) === 0)
            {
                continue;
            }
            for (let word = COUNT; word < COUNT + this.counts; word++)
            {
                this.set(at, word, this.get(at, word) >>> 1);
            }
            if (this.#met(at) === 0)
            {
                this.free(at);
            }
        }
    }

    /** One of a key's counts, 0 where it has no row. @param {number} eip @param {number} top
     * @param {number} [word] */
    countOf(eip, top, word = COUNT){
        const at = this.find(eip, top);
        return at < 0 ? 0 : this.get(at, word);
    }

    /** Met once more. @param {number} eip @param {number} top @param {number} [word]
     * @returns {number} how often now */
    add(eip, top, word = COUNT){
        const at = this.rowFor(eip, top);
        const count = this.get(at, word) + 1;
        this.set(at, word, count);
        return count;
    }

    /** One of a key's counts starts over, and with none left its row is free.
     * @param {number} eip @param {number} top @param {number} [word] */
    forget(eip, top, word = COUNT){
        const at = this.find(eip, top);
        if (at < 0)
        {
            return;
        }
        this.set(at, word, 0);
        if (this.#met(at) === 0)
        {
            this.free(at);
        }
    }

    /** Every key's row. @param {(eip: number, top: number, at: number) => void} each */
    each(each){
        for (let at = 0; this.size > 0 && at < this.rows * this.words; at += this.words)
        {
            const top = this.get(at, TOP);
            if (top !== 0)
            {
                each(this.get(at, EIP), top - 1, at);
            }
        }
    }

    clear(){
        this.each((_eip, _top, at)=>this.free(at));
    }

    /** The runtime ends: the pages are the run's again. */
    release(){
        this.table.release();
        this.size = 0;
    }
}
