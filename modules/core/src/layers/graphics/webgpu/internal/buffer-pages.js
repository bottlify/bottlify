/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Small buffers of a program as parts of shared ones. A game of 2004 makes a buffer object for each
 * mesh of a room: walking 22 rooms of Doom 3 made 4,000 of 8 KiB, each an object of the browser's
 * and of the GPU process's. Here each is a part of a page, and a page nobody has a part of goes.
 */

/** The bytes of a page. */
export const PAGE_BYTES = 1 << 20;
/** The most bytes a buffer in a page has: a larger one is worth an object of its own. */
export const PAGED_BYTES = 64 << 10;
/** Where a part begins and how long it is: what any index and any vertex may begin at. */
const PART_ALIGN = 256;

/** A buffer of the device and what of it is free, as starts and lengths by turns, in order. */
class Page {
    /** @param {any} gpu */
    constructor(gpu){
        this.gpu = gpu;
        /** @type {number[]} */
        this.free = [0, PAGE_BYTES];
        this.taken = 0;
    }

    /** @param {number} bytes @returns {number} where the part taken begins, -1 with no room */
    take(bytes){
        const { free } = this;
        for (let at = 0; at < free.length; at += 2)
        {
            if (free[at + 1] >= bytes)
            {
                const base = free[at];
                free[at] += bytes;
                free[at + 1] -= bytes;
                if (free[at + 1] === 0)
                {
                    free.copyWithin(at, at + 2);
                    free.length -= 2;
                }
                this.taken += bytes;
                return base;
            }
        }
        return -1;
    }

    /** A part free again, one with the free ones it touches. @param {number} base @param {number} bytes */
    give(base, bytes){
        const { free } = this;
        this.taken -= bytes;
        let at = 0;
        while (at < free.length && free[at] < base)
        {
            at += 2;
        }
        const before = at > 0 && free[at - 2] + free[at - 1] === base;
        const after = at < free.length && base + bytes === free[at];
        if (before && after)
        {
            free[at - 1] += bytes + free[at + 1];
            free.copyWithin(at, at + 2);
            free.length -= 2;
        }
        else if (before)
        {
            free[at - 1] += bytes;
        }
        else if (after)
        {
            free[at] = base;
            free[at + 1] += bytes;
        }
        else
        {
            free.length += 2;
            free.copyWithin(at + 2, at, free.length - 2);
            free[at] = base;
            free[at + 1] = bytes;
        }
    }
}

/** @typedef {{ page: Page | null, gpu: any, base: number, size: number }} Part */

/** @param {number} size */
const partBytes = size=>Math.ceil(size / PART_ALIGN) * PART_ALIGN;

/** @param {any} device @param {number} usage  of every page */
export function createBufferPages(device, usage){
    /** @type {Page[]} */
    const pages = [];
    const descriptor = { label: 'pages of small buffers', size: PAGE_BYTES, usage };
    /** Parts placed and given back over the run, for a report: both rising fast is a swing. */
    let placed = 0;
    let given = 0;
    /** @param {Part} part @param {number} bytes @returns {boolean} whether a page had the room */
    const placedIn = (part, bytes)=>{
        for (let at = 0; at < pages.length; at++)
        {
            const base = pages[at].take(bytes);
            if (base >= 0)
            {
                part.page = pages[at];
                part.gpu = pages[at].gpu;
                part.base = base;
                return true;
            }
        }
        return false;
    };
    /** One empty page stays, for the next room's. @param {Page} page */
    const emptied = page=>{
        if (pages.some(other=>other !== page && other.taken === 0))
        {
            pages.splice(pages.indexOf(page), 1);
            page.gpu.destroy();
        }
    };
    return {
        /**
         * Gives `part` its place: `page`, its buffer `gpu` and where it begins there. What lies in
         * it is what the one before left. With no room in any page `makeRoom` is asked to give
         * back parts long not drawn, and answers whether it did: only what is new takes the place
         * of what is old, so a program that stands, or shows its menu, loses nothing.
         *
         * @param {Part} part  its `size` said @param {(() => boolean) | null} [makeRoom]
         */
        take(part, makeRoom){
            const bytes = partBytes(part.size);
            placed++;
            if (placedIn(part, bytes) || (makeRoom?.() && placedIn(part, bytes)))
            {
                return;
            }
            pages.push(new Page(device.createBuffer(descriptor)));
            placedIn(part, bytes);
        },

        /** Takes the place back, which no frame to come reads. @param {Part} part */
        give(part){
            const page = /** @type {Page} */ (part.page);
            page.give(part.base, partBytes(part.size));
            part.page = part.gpu = null;
            given++;
            page.taken === 0 && emptied(page);
        },

        /** For a report. */
        figures: ()=>({ placed, given, parts: placed - given, pages: pages.length,
            bytes: pages.length * PAGE_BYTES,
            taken: pages.reduce((sum, page)=>sum + page.taken, 0),
            gaps: pages.reduce((sum, page)=>sum + page.free.length / 2, 0) }),

        /** The device's memory back. */
        close(){
            pages.splice(0).forEach(page=>page.gpu.destroy());
        },
    };
}
