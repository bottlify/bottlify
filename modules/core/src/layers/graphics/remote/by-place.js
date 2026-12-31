/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * by-place - ranges of the program's memory found by an address: each is in a list of every 64 KB
 * it lies over, so that asking after one looks at those about it and not at all there are.
 */

const FRAME = 0x10000;
/** Lists, a frame's by its number's low bits: 256 MB before two share one. */
const LISTS = 4096;

/** @typedef {{ address: number, length: number }} Range  not moved while it is in here */

/** @template {Range} T */
export class ByPlace {
    constructor(){
        /** Each made as one first lies there, and the first `counts` of it are there: a list
         * emptied keeps its room. @type {((T | null)[] | null)[]} */
        this.lists = new Array(LISTS).fill(null);
        this.counts = new Uint32Array(LISTS);
        this.size = 0;
    }

    /** @param {T} one */
    add(one){
        this.size++;
        const last = Math.floor((one.address + one.length - 1) / FRAME);
        for (let frame = Math.floor(one.address / FRAME); frame <= last; frame++)
        {
            const at = frame % LISTS;
            // cold: each list once.
            const list = this.lists[at] ??= [];
            list[this.counts[at]++] = one;
        }
    }

    /** @param {T} one */
    remove(one){
        this.size--;
        const last = Math.floor((one.address + one.length - 1) / FRAME);
        for (let frame = Math.floor(one.address / FRAME); frame <= last; frame++)
        {
            const list = /** @type {(T | null)[]} */ (this.lists[frame % LISTS]);
            const count = --this.counts[frame % LISTS];
            list[list.indexOf(one)] = list[count];
            list[count] = null;
        }
    }

    /** One that meets the bytes from `from` to `to`, null for none.
     * @param {number} from @param {number} to */
    first(from, to){
        const last = Math.floor((to - 1) / FRAME);
        for (let frame = Math.floor(from / FRAME); this.size > 0 && frame <= last; frame++)
        {
            const list = /** @type {(T | null)[]} */ (this.lists[frame % LISTS]);
            const count = this.counts[frame % LISTS];
            for (let k = 0; k < count; k++)
            {
                const one = /** @type {T} */ (list[k]);
                if (one.address < to && one.address + one.length > from)
                {
                    return one;
                }
            }
        }
        return null;
    }

    /**
     * Has `visit` told of each that meets the bytes from `from` to `to`, one over several frames
     * for each of them.
     *
     * @param {number} from @param {number} to @param {(one: T) => void} visit  takes none out
     */
    each(from, to, visit){
        const last = Math.floor((to - 1) / FRAME);
        for (let frame = Math.floor(from / FRAME); this.size > 0 && frame <= last; frame++)
        {
            const list = /** @type {(T | null)[]} */ (this.lists[frame % LISTS]);
            const count = this.counts[frame % LISTS];
            for (let k = 0; k < count; k++)
            {
                const one = /** @type {T} */ (list[k]);
                if (one.address < to && one.address + one.length > from)
                {
                    visit(one);
                }
            }
        }
    }

    /**
     * How far from `at` on one reaches, `end` at the most; below zero, how far none does.
     *
     * @param {number} at @param {number} end
     */
    reach(at, end){
        const last = Math.floor((end - 1) / FRAME);
        let next = end;
        for (let frame = Math.floor(at / FRAME); this.size > 0 && frame <= last; frame++)
        {
            const list = /** @type {(T | null)[]} */ (this.lists[frame % LISTS]);
            const count = this.counts[frame % LISTS];
            for (let k = 0; k < count; k++)
            {
                const { address, length } = /** @type {T} */ (list[k]);
                if (address <= at && address + length > at)
                {
                    return Math.min(end, address + length);
                }
                next = address > at ? Math.min(next, address) : next;
            }
            // One past this frame may be of another that shares the list: the next frame's own
            // may be nearer.
            if (next <= (frame + 1) * FRAME)
            {
                return -next;
            }
        }
        return -next;
    }
}
