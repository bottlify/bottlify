/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { compareGuestBytes, verifyGuestRange } from '../../../system/port.js';
import { wholeAddress } from '../common/pointers.js';

/**
 * The item id list functions: an ITEMIDLIST walked by its items' `cb`
 * words, whatever the items hold, as shlobj.h lays one out -- a WORD
 * counting itself and the bytes after it, the list ended by a `cb` of 0.
 * These never look inside an item, so a list the program built from its own
 * items answers as one of ours does.
 *
 * A list handed out is the task allocator's: ILFree, SHFree and
 * CoTaskMemFree release it alike.
 */

/** The most items walked: a pointer to something that is no list ends here. */
const MOST_ITEMS = 256;

/**
 * Each is [ordinal, name]: the item id functions a program imports by number,
 * which is how shell32 exports most of them.
 *
 * @type {readonly (readonly [number, string])[]}
 */
export const IDLIST_ORDINALS = Object.freeze([
    [16, 'ILFindLastID'], [17, 'ILRemoveLastID'], [18, 'ILClone'], [19, 'ILCloneFirst'],
    [21, 'ILIsEqual'], [23, 'ILIsParent'], [24, 'ILFindChild'], [25, 'ILCombine'],
    [152, 'ILGetSize'], [153, 'ILGetNext'], [154, 'ILAppendID'], [155, 'ILFree'],
    [195, 'SHFree'], [196, 'SHAlloc'],
]);

/**
 * @typedef {Object} IdListHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} [allocate]  The task allocator's memory.
 * @property {(address: number) => void} [free]
 */

/**
 * @param {IdListHost} host
 */
export function createIdListFunctions(host){
    const { guest } = host;
    /** @param {number} at */
    const cbAt = at=>{
        return guest.u16(at);
    };

    /** @param {number} list */
    const walk = list=>{
        const start = wholeAddress(list);
        let end = start;
        let count = 0;
        let last;
        while (end && count < MOST_ITEMS)
        {
            const cb = cbAt(end);
            if (!cb)
            {
                break;
            }
            last = end;
            end += cb;
            count++;
        }
        return { last, end, count, size: end - start };
    };

    /**
     * A new list with at most two ranges of items, followed by its terminator.
     * Allocate only its final guest storage. Append frees the old list later.
     * @param {number} first @param {number} count
     * @param {number} [second] @param {number} [more]
     */
    const joined = (first, count, second = 0, more = 0)=>{
        const size = count + more + 2;
        const out = host.allocate?.(size) ?? 0;
        if (!out)
        {
            return 0;
        }
        try
        {
            verifyGuestRange(guest, out, size, 'write');
            if (count)
            {
                guest.copy(out, wholeAddress(first), count, true);
            }
            if (more)
            {
                guest.copy(out + count, wholeAddress(second), more, true);
            }
            guest.set16(out + count + more, 0);
            return out;
        }
        catch (e){
            host.free?.(out);
            throw e;
        }
    };

    /**
     * The common prefix includes each item's size word. Compare it directly,
     * then locate the first unmatched item without keeping an address list.
     * @param {number} parent @param {number} child
     */
    const childPart = (parent, child)=>{
        const above = walk(parent);
        const below = walk(child);
        if (above.count > below.count || above.size > below.size
            || compareGuestBytes(guest.foldBytes, wholeAddress(parent), wholeAddress(child),
                above.size))
        {
            return null;
        }
        return { at: wholeAddress(child) + above.size, count: below.count - above.count };
    };

    return {
        /** Its bytes and its terminator's; 0 for NULL. */
        ILGetSize: {
            sig: 'UINT ILGetSize(PCUIDLIST_RELATIVE pidl)',
            /** @param {number[]} args */
            handler: ([list])=>(wholeAddress(list) === 0 ? 0 : walk(list).end - wholeAddress(list)
                + 2),
        },

        /** NULL past the last item. */
        ILGetNext: {
            sig: 'PUIDLIST_RELATIVE ILGetNext(PCUIDLIST_RELATIVE pidl)',
            /** @param {number[]} args */
            handler: ([list])=>{
                if (wholeAddress(list) === 0 || cbAt(list) === 0)
                {
                    return 0;
                }
                const next = wholeAddress(list) + cbAt(list);
                return cbAt(next) === 0 ? 0 : next;
            },
        },

        /** The last item, or the list itself when it is empty. */
        ILFindLastID: {
            sig: 'PUITEMID_CHILD ILFindLastID(PCUIDLIST_RELATIVE pidl)',
            /** @param {number[]} args */
            handler: ([list])=>(wholeAddress(list) === 0 ? 0 : walk(list).last
                ?? wholeAddress(list)),
        },

        /** FALSE for an empty list. */
        ILRemoveLastID: {
            sig: 'BOOL ILRemoveLastID(PUIDLIST_RELATIVE pidl)',
            /** @param {number[]} args */
            handler: ([list])=>{
                const last = wholeAddress(list) === 0 ? undefined : walk(list).last;
                if (last === undefined)
                {
                    return 0;
                }
                guest.set16(last, 0);
                return 1;
            },
        },

        ILClone: {
            sig: 'PIDLIST_RELATIVE ILClone(PCUIDLIST_RELATIVE pidl)',
            /** @param {number[]} args */
            handler: ([list])=>(wholeAddress(list) === 0 ? 0 : joined(list, walk(list).size)),
        },

        /** The first item, ended. */
        ILCloneFirst: {
            sig: 'PITEMID_CHILD ILCloneFirst(PCUIDLIST_RELATIVE pidl)',
            /** @param {number[]} args */
            handler: ([list])=>{
                if (wholeAddress(list) === 0)
                {
                    return 0;
                }
                return joined(list, cbAt(list));
            },
        },

        /** The same items, byte for byte; never for a missing list. */
        ILIsEqual: {
            sig: 'BOOL ILIsEqual(PCIDLIST_ABSOLUTE pidl1, PCIDLIST_ABSOLUTE pidl2)',
            /** @param {number[]} args */
            handler: ([first, second])=>{
                if (wholeAddress(first) === 0 || wholeAddress(second) === 0)
                {
                    return 0;
                }
                return childPart(first, second)?.count === 0 ? 1 : 0;
            },
        },

        /**
         * Whether the parent's items lead the other's, which has more; with
         * fImmediate, exactly one more.
         */
        ILIsParent: {
            sig: 'BOOL ILIsParent(PCIDLIST_ABSOLUTE pidlParent, PCIDLIST_ABSOLUTE pidlBelow, '
                + 'BOOL fImmediate)',
            /** @param {number[]} args */
            handler: ([parent, child, immediate])=>{
                if (wholeAddress(parent) === 0 || wholeAddress(child) === 0)
                {
                    return 0;
                }
                const part = childPart(parent, child);
                if (part === null || part.count === 0)
                {
                    return 0;
                }
                return (immediate | 0) === 0 || part.count === 1 ? 1 : 0;
            },
        },

        /**
         * Where in the child the parent's items end: the child itself for an
         * empty parent, its terminator for the same list.
         */
        ILFindChild: {
            sig: 'PUIDLIST_RELATIVE ILFindChild(PCIDLIST_ABSOLUTE pidlParent, '
                + 'PCIDLIST_ABSOLUTE pidlChild)',
            /** @param {number[]} args */
            handler: ([parent, child])=>{
                if (wholeAddress(parent) === 0 || wholeAddress(child) === 0)
                {
                    return 0;
                }
                const part = childPart(parent, child);
                return part?.at ?? 0;
            },
        },

        /**
         * A new list of the first's items then the second's; one missing is
         * a copy of the other, both missing NULL.
         */
        ILCombine: {
            sig: 'PIDLIST_ABSOLUTE ILCombine(PCIDLIST_ABSOLUTE pidl1, PCUIDLIST_RELATIVE pidl2)',
            /** @param {number[]} args */
            handler: ([first, second])=>{
                if (wholeAddress(first) === 0 && wholeAddress(second) === 0)
                {
                    return 0;
                }
                return joined(first, walk(first).size, second, walk(second).size);
            },
        },

        /**
         * A new list with the item at its end, or its start, the old list
         * freed: what the caller holds afterwards is the answer.
         */
        ILAppendID: {
            sig: 'PIDLIST_RELATIVE ILAppendID(PIDLIST_RELATIVE pidl, LPCSHITEMID pmkid, '
                + 'BOOL fAppend)',
            /** @param {number[]} args */
            handler: ([list, item, append])=>{
                const old = walk(list).size;
                const added = wholeAddress(item) === 0 ? 0 : cbAt(item);
                const made = (append | 0) !== 0 ? joined(list, old, item, added)
                    : joined(item, added, list, old);
                if (made !== 0 && wholeAddress(list) !== 0)
                {
                    host.free?.(wholeAddress(list));
                }
                return made;
            },
        },

        /** NULL is nothing to free. */
        ILFree: {
            sig: 'void ILFree(PIDLIST_RELATIVE pidl)',
            /** @param {number[]} args */
            handler: ([list])=>{
                if (wholeAddress(list) !== 0)
                {
                    host.free?.(wholeAddress(list));
                }
                return 0;
            },
        },

        /** The task allocator's free. */
        SHFree: {
            sig: 'void SHFree(LPVOID pv)',
            /** @param {number[]} args */
            handler: ([block])=>{
                if (wholeAddress(block) !== 0)
                {
                    host.free?.(wholeAddress(block));
                }
                return 0;
            },
        },

        /** The task allocator's memory. */
        SHAlloc: {
            sig: 'LPVOID SHAlloc(SIZE_T cb)',
            /** @param {number[]} args */
            handler: ([bytes])=>host.allocate?.(Math.max(bytes >>> 0, 1)) ?? 0,
        },
    };
}
