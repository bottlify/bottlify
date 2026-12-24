/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A set of guest addresses that only grows until it is let go: open-addressed words of the
 * run's memory (`paged-words.js`), a quarter free. A Set held one in some thirty bytes of the
 * JavaScript heap, more where an address is past a small integer, in every executor.
 */

import { PAGE_MASK, PAGE_SHIFT, PAGE_WORDS, createPagedWords } from './paged-words.js';

/** @param {import('./spare-pages.js').WorkspaceRun | null | undefined} run */
export function createAddressSet(run){
    let words = createPagedWords(run);
    let mask = PAGE_WORDS - 1;
    let count = 0;
    /** Address 0, whose word means a free place. */
    let zero = false;
    /** Where an address is, or the free place it would take. @param {number} address */
    const placeOf = address=>{
        let at = Math.imul(address, 0x9e3779b1) >>> 8 & mask;
        for (;;)
        {
            const there = words.pages[at >>> PAGE_SHIFT][at & PAGE_MASK];
            if (there === address || there === 0)
            {
                return at;
            }
            at = at + 1 & mask;
        }
    };
    /** @param {number} address */
    const put = address=>{
        const at = placeOf(address);
        const page = words.pages[at >>> PAGE_SHIFT];
        if (page[at & PAGE_MASK] !== 0)
        {
            return false;
        }
        page[at & PAGE_MASK] = address;
        return true;
    };
    const grow = ()=>{
        const old = words;
        words = createPagedWords(run);
        mask = mask * 2 + 1;
        words.reach(mask + 1);
        for (const page of old.pages)
        {
            for (let i = 0; i < PAGE_WORDS; i++)
            {
                if (page[i] !== 0)
                {
                    put(page[i]);
                }
            }
        }
        old.release();
    };
    return {
        /** @param {number} address */
        add(address){
            if (address !== address >>> 0)
            {
                throw new RangeError(`cork: ${address} is no address of 32 bits`);
            }
            if (address === 0)
            {
                zero = true;
                return;
            }
            // No page is taken before the first.
            words.reach(mask + 1);
            if (4 * (count + 1) > 3 * (mask + 1))
            {
                grow();
            }
            count += put(address) ? 1 : 0;
        },
        /** @param {number} address */
        has(address){
            if (address === 0 || count === 0 || address !== address >>> 0)
            {
                return address === 0 && zero;
            }
            const at = placeOf(address);
            return words.pages[at >>> PAGE_SHIFT][at & PAGE_MASK] !== 0;
        },
        size: ()=>count + (zero ? 1 : 0),
        /** Emptied, its pages given back; it takes no page of the run again. */
        release(){
            words.release();
            run = undefined;
            count = 0;
            mask = PAGE_WORDS - 1;
            zero = false;
        },
        bytes: ()=>words.bytes(),
    };
}
