/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { blockLayouts } from './teb.js';

const PAGE_SIZE = 0x1000;
/** What a call into the program puts below the record it is handed: its frame's words. */
const CALL_ROOM = 0x100;

/** @param {number} address */
const pageOf = address=>address - address % PAGE_SIZE;

/**
 * How the running thread's stack grows, for the exception dispatch of either width: the
 * thread's block says where the stack lies, the reservations' guard pages (heap.js
 * `GUARD_PAGES`) what of it is committed.
 *
 * @param {{ guest: import('../common/guest.js').Guest, teb: () => number,
 *     guardPages?: { touch: (address: number) => boolean,
 *         commitGuard: (page: number) => boolean } }} host
 */
export function createStackGuard({ guest, teb, guardPages }){
    const fields = blockLayouts(guest.pointerSize).teb;
    /** Whether `address` is in the running thread's stack, as its block has it. */
    const inStack = (/** @type {number} */ block, /** @type {number} */ address)=>block !== 0
        && address >= guest.ptr(block + fields.DEALLOCATION_STACK)
        && address < guest.ptr(block + fields.STACK_BASE);

    /**
     * A refused touch of a guard page, before any handler sees it: the page loses its
     * guard. In the running thread's stack it becomes the committed limit and the page below
     * the next guard, and the touch runs again ('grown'), or no page is left above the
     * reservation's bottom ('overflow'); anywhere else it is the program's ('guard'). Null
     * for a page with no guard.
     *
     * @param {number} address
     * @returns {'grown' | 'overflow' | 'guard' | null}
     */
    const touched = address=>{
        if (!guardPages?.touch(address))
        {
            return null;
        }
        const block = teb();
        if (!inStack(block, address))
        {
            return 'guard';
        }
        const page = pageOf(address);
        guest.setPtr(block + fields.STACK_LIMIT, page);
        const next = page - PAGE_SIZE;
        return next >= guest.ptr(block + fields.DEALLOCATION_STACK) + PAGE_SIZE
            && guardPages.commitGuard(next) ? 'grown' : 'overflow';
    };

    /**
     * The stack grown for what a dispatch puts from `low` up to `stack`, a page at a time as
     * the system's own writes there grow it. False where the stack ends first.
     *
     * @param {number} low @param {number} stack
     */
    const roomFor = (low, stack)=>{
        const block = teb();
        const last = pageOf(low - CALL_ROOM);
        if (!inStack(block, stack - 1))
        {
            return true;
        }
        for (let page = guest.ptr(block + fields.STACK_LIMIT) - PAGE_SIZE; page >= last;
            page -= PAGE_SIZE)
        {
            const answer = touched(page);
            if (answer !== 'grown')
            {
                // With no guard there the stack is not one that grows: its limit says nothing.
                return answer === null || page === last;
            }
        }
        return true;
    };
    return { touched, roomFor };
}
