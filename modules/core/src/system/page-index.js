/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Ranges of the program's memory found by the 4 KiB pages they reach: what
 * overlaps a range is looked up a page at a time, never by a walk over every
 * range held, so a look costs its pages, not the ranges outstanding. The lends
 * a played call reads (`graphics/remote/in-place.js`) and the pages held from
 * the program's writes (`memory/internal/page-holds.js`) are kept in one.
 */

const PAGE = 4096;

/** @typedef {{ address: number, length: number }} Span */

/**
 * @template {Span} R
 */
export class PageIndex {
    /** The ranges on each page reached. @type {Map<number, Set<R>>} */
    #pages = new Map();
    #size = 0;

    /** The ranges held. */
    get size(){
        return this.#size;
    }

    /** The pages any range reaches. */
    get pages(){
        return this.#pages.size;
    }

    /** @param {R} range */
    add(range){
        this.#size++;
        const last = lastPage(range);
        for (let page = Math.floor(range.address / PAGE); page <= last; page++)
        {
            const held = this.#pages.get(page);
            if (held)
            {
                held.add(range);
            }
            else
            {
                this.#pages.set(page, new Set([range]));
            }
        }
    }

    /** @param {R} range */
    remove(range){
        this.#size--;
        const last = lastPage(range);
        for (let page = Math.floor(range.address / PAGE); page <= last; page++)
        {
            const held = this.#pages.get(page);
            held?.delete(range);
            if (held?.size === 0)
            {
                this.#pages.delete(page);
            }
        }
    }

    /**
     * Whether any range reaches the page.
     *
     * @param {number} page  an address over 4096
     */
    covers(page){
        return this.#pages.has(page);
    }

    /**
     * The ranges `[address, address + length)` overlaps, each once.
     *
     * @param {number} address @param {number} length
     * @returns {R[]}
     */
    overlapping(address, length){
        if (this.#size === 0)
        {
            return [];
        }
        const first = Math.floor(address / PAGE);
        const last = Math.floor((address + length - 1) / PAGE);
        const meets = (/** @type {R} */ range)=>address < range.address + range.length
            && address + length > range.address;
        if (first === last)
        {
            // One page: each range is in its set once.
            return [...this.#pages.get(first) ?? []].filter(meets);
        }
        /** @type {Set<R>} */
        const found = new Set();
        for (let page = first; page <= last; page++)
        {
            for (const range of this.#pages.get(page) ?? [])
            {
                if (meets(range))
                {
                    found.add(range);
                }
            }
        }
        return [...found];
    }

    clear(){
        this.#pages.clear();
        this.#size = 0;
    }
}

/** @param {Span} range */
const lastPage = range=>Math.floor((range.address + range.length - 1) / PAGE);
