/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The volume's sharing (`handles.js`'s `Sharing`) in shared memory, where
 * every thread a process of the run stands on settles its own opens.
 *
 * CreateFile's sharing is the system's: an open is settled against every
 * other process's. Kept on the system's thread, each open of a process in a
 * worker of its own is a call across a link and back, and the thread it asks
 * is woken from sleep for it -- tens to hundreds of microseconds a file, for a
 * check that takes a few. Here the table is one block of memory every thread
 * holds, and an open is settled under a lock held for that check: the same
 * terms, the same answer, on whichever thread asks.
 *
 * A slot holds one open: its token, its terms and its key. A key is compared
 * whole where it fits in a slot -- every path a program names short of the
 * longest Windows allows -- and past that by two hashes of it, the only place
 * two keys could be taken for one.
 */

import { ErrorCode, fsError } from './errors.js';
import { lockOwned, unlockOwned } from '@bottlify/cellar';
import { FNV_OFFSET, fnv1aString } from '../../../system/hash.js';

/** How many files the run may hold open at once, across every process. */
export const SLOTS = 2048;

/** UTF-16 units of a key kept whole; a longer one is kept by its hashes. */
const KEY_UNITS = 300;

/** The lock (`lockOwned`): the id of the thread that holds it, 0 when free. */
const LOCK = 0;
const SEQUENCE = 1;
const HIGH = 2;
const SEQUENCE_MASK = 0x7ffff;
const INDEXED = SEQUENCE_MASK + 1;
const HEADER = 4;

// A slot: its token (0: free), its terms, its key's length and hashes, its key.
const TOKEN = 0;
const TERMS = 1;
const LENGTH = 2;
const HASH_A = 3;
const HASH_B = 4;
const KEY = 5;
const SLOT_WORDS = KEY + KEY_UNITS / 2;

// The low byte contains the open's terms. The remaining bits count slots
// from this bucket to its last open, independent of who occupies this slot.
const TERM_BITS = 8;
const TERM_MASK = (1 << TERM_BITS) - 1;
const SLOT_MASK = SLOTS - 1;

/** @param {number} slot */
const startOf = slot=>HEADER + (slot & SLOT_MASK) * SLOT_WORDS;

const READ = 1;
const WRITE = 2;
const SHARE_READ = 4;
const SHARE_WRITE = 8;
const DELETE = 16;
const SHARE_DELETE = 32;
/** An image section's hold, which refuses writers and holds no access of its own. */
const IMAGE = 64;
/** The bits that are access, as against sharing: an open with none refuses nothing. */
const ACCESS = READ | WRITE | DELETE | IMAGE;

/**
 * The words of a run's sharing, placed in the run's memory for the run's life and
 * handed to every thread that opens files.
 *
 * @param {{ memory: WebAssembly.Memory, place: (bytes: number) => number }} run
 * @returns {Int32Array}
 */
export function createSharingMemory(run){
    const words = HEADER + SLOTS * SLOT_WORDS;
    // Placed before the buffer is read, which a place may grow; a place is zeros.
    const at = run.place(words * 4);
    return new Int32Array(run.memory.buffer, at, words);
}

/** Signed, as the slot's Int32Array reads it back. @param {string} key @param {number} seed */
const hashOf = (key, seed)=>fnv1aString(key, seed) | 0;

/** @param {import('./handles.js').OpenTerms} terms */
const bitsOf = terms=>(terms.access.read ? READ : 0) | (terms.access.write ? WRITE : 0)
    | (terms.access.delete ? DELETE : 0) | (terms.access.image ? IMAGE : 0)
    | (terms.share.read ? SHARE_READ : 0)
    | (terms.share.write ? SHARE_WRITE : 0) | (terms.share.delete ? SHARE_DELETE : 0);

/**
 * Whether one open refuses the other: either's access not shared by the
 * other, as `createSharing` settles it.
 *
 * @param {number} mine @param {number} theirs
 */
const refuses = (mine, theirs)=>(mine & ACCESS) !== 0 && (theirs & ACCESS) !== 0
    && (((mine & READ) !== 0 && (theirs & SHARE_READ) === 0)
    || ((mine & WRITE) !== 0 && (theirs & SHARE_WRITE) === 0)
    || ((mine & DELETE) !== 0 && (theirs & SHARE_DELETE) === 0)
    || ((theirs & READ) !== 0 && (mine & SHARE_READ) === 0)
    || ((theirs & WRITE) !== 0 && (mine & SHARE_WRITE) === 0)
    || ((theirs & DELETE) !== 0 && (mine & SHARE_DELETE) === 0));

/**
 * The run's sharing over its words, from any thread.
 *
 * @param {Int32Array} words  from `createSharingMemory`
 * @param {import('@bottlify/cellar').Identity} identity  this thread's in the run's memory
 * @returns {import('./handles.js').Sharing}
 */
export function openSharedSharing(words, identity){
    /** @param {number} home */
    const reach = home=>words[startOf(home) + TERMS] >>> TERM_BITS;
    /** @param {number} home @param {number} count */
    const bound = (home, count)=>{
        const at = startOf(home) + TERMS;
        words[at] = (words[at] & TERM_MASK) | (count << TERM_BITS);
    };
    /** @param {number} home @param {number} slot */
    const include = (home, slot)=>{
        const count = ((slot - home) & SLOT_MASK) + 1;
        if (count > reach(home))
        {
            bound(home, count);
        }
    };
    const lock = ()=>{
        lockOwned(words, LOCK, identity, null, 'the run\'s file sharing');
        // An older writer masks the sequence to 19 bits before overwriting
        // a terms word. Restore any lost bounds even if the sequence wrapped.
        if (!(words[SEQUENCE] & INDEXED))
        {
            for (let slot = 0; slot < words[HIGH]; slot++)
            {
                const at = startOf(slot);
                if (words[at + TOKEN])
                {
                    include(words[at + HASH_A] & SLOT_MASK, slot);
                }
            }
            words[SEQUENCE] |= INDEXED;
        }
    };
    const unlock = ()=>{
        unlockOwned(words, LOCK, identity);
    };

    /**
     * Whether the slot at `at` holds the key: whole, or by its hashes past
     * what a slot holds.
     *
     * @param {number} at @param {string} key @param {number} a @param {number} b
     */
    const holds = (at, key, a, b)=>{
        if (words[at + LENGTH] !== key.length || words[at + HASH_A] !== a
            || words[at + HASH_B] !== b)
        {
            return false;
        }
        if (key.length > KEY_UNITS)
        {
            return true;
        }
        for (let index = 0; index < key.length; index += 2)
        {
            const pair = words[at + KEY + (index >> 1)];
            if ((pair & 0xffff) !== key.charCodeAt(index)
                || (index + 1 < key.length && (pair >>> 16) !== key.charCodeAt(index + 1)))
            {
                return false;
            }
        }
        return true;
    };

    /** Shrink only after unpublishing the tail. @param {number} slot @param {number} home */
    const trim = (slot, home)=>{
        let count = reach(home);
        if (count !== ((slot - home) & SLOT_MASK) + 1)
        {
            return;
        }
        while (--count > 0)
        {
            const at = startOf(home + count - 1);
            if (words[at + TOKEN] && (words[at + HASH_A] & SLOT_MASK) === home)
            {
                break;
            }
        }
        bound(home, count);
    };

    return {
        admit(terms){
            const key = terms.key;
            const a = hashOf(key, FNV_OFFSET);
            const b = hashOf(key, 0x2545f491);
            const home = a & SLOT_MASK;
            const mine = bitsOf(terms);
            lock();
            try
            {
                const count = terms.inherited ? 0 : reach(home);
                let free = -1;
                // Keep looking past a hole for incompatible opens. Beyond
                // the indexed range, only the first free slot matters.
                for (let i = 0; i < SLOTS && (i < count || free === -1); i++)
                {
                    const slot = (home + i) & SLOT_MASK;
                    const at = startOf(slot);
                    if (words[at + TOKEN] === 0)
                    {
                        free = free === -1 ? slot : free;
                    }
                    else if (i < count && refuses(mine, words[at + TERMS]) && holds(at, key, a, b))
                    {
                        throw fsError(ErrorCode.SHARING_VIOLATION,
                            `"${terms.path}" is already open on incompatible terms`);
                    }
                }
                if (free === -1)
                {
                    throw fsError(ErrorCode.ACCESS_DENIED, 'Too many files open in the run');
                }
                // A stopped writer can leave the search too wide, never too
                // narrow. Publish the token last and withdraw it before trim.
                include(home, free);
                words[HIGH] = Math.max(words[HIGH], free + 1);
                // A token names its slot, and which of the slot's opens it was:
                // a token released twice frees nothing the second time.
                const sequence = (words[SEQUENCE] + 1) & SEQUENCE_MASK;
                words[SEQUENCE] = sequence | INDEXED;
                const token = (sequence * SLOTS + free) + 1;
                const at = startOf(free);
                words[at + TERMS] = (words[at + TERMS] & ~TERM_MASK) | mine;
                words[at + LENGTH] = key.length;
                words[at + HASH_A] = a;
                words[at + HASH_B] = b;
                if (key.length <= KEY_UNITS)
                {
                    for (let index = 0; index < key.length; index += 2)
                    {
                        const next = index + 1 < key.length ? key.charCodeAt(index + 1) : 0;
                        words[at + KEY + (index >> 1)] = key.charCodeAt(index) | (next << 16);
                    }
                }
                words[at + TOKEN] = token;
                return token;
            }
            finally
            {
                unlock();
            }
        },
        release(token){
            const slot = (token - 1) % SLOTS;
            if (!(token > 0) || slot < 0)
            {
                return;
            }
            lock();
            try
            {
                const at = startOf(slot);
                if (words[at + TOKEN] === token)
                {
                    words[at + TOKEN] = 0;
                    trim(slot, words[at + HASH_A] & SLOT_MASK);
                }
            }
            finally
            {
                unlock();
            }
        },
        isOpen(key){
            const a = hashOf(key, FNV_OFFSET);
            const b = hashOf(key, 0x2545f491);
            const home = a & SLOT_MASK;
            lock();
            try
            {
                const count = reach(home);
                for (let i = 0; i < count; i++)
                {
                    const at = startOf(home + i);
                    if (words[at + TOKEN] !== 0 && holds(at, key, a, b))
                    {
                        return true;
                    }
                }
                return false;
            }
            finally
            {
                unlock();
            }
        },
    };
}
