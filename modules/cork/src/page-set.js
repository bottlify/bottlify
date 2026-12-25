/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The pages a region was formed on, a few of them, in the order met: a column of page numbers
 * looked through from its end, where the one asked for most often lies, and used again for the
 * next region where the last one is done with.
 */
export class PageSet {
    pages = new Int32Array(16);
    size = 0;

    clear(){
        this.size = 0;
    }

    /** @param {number} page */
    has(page){
        for (let i = this.size - 1; i >= 0; i--)
        {
            if (this.pages[i] === page)
            {
                return true;
            }
        }
        return false;
    }

    /** @param {number} page */
    add(page){
        if (this.has(page))
        {
            return;
        }
        if (this.size === this.pages.length)
        {
            const more = new Int32Array(2 * this.size);
            more.set(this.pages);
            this.pages = more;
        }
        this.pages[this.size++] = page;
    }

    /** Each page of `[start, end)`. @param {number} start @param {number} end */
    addSpan(start, end){
        const last = end > start ? (end - 1) >>> 12 : -1;
        for (let page = start >>> 12; page <= last; page++)
        {
            this.add(page);
        }
    }

    /** @param {number} index  below `size` */
    at(index){
        return this.pages[index];
    }

    /** @returns {number[]} */
    toArray(){
        const list = new Array(this.size);
        for (let i = 0; i < list.length; i++)
        {
            list[i] = this.pages[i];
        }
        return list;
    }

    *[Symbol.iterator](){
        for (let i = 0; i < this.size; i++)
        {
            yield this.pages[i];
        }
    }
}
