/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where the guest finds a handle's object without asking the host.
 *
 * Each handle has a word in a table in guest memory: the address of the
 * object's own word (`sync-words.js`), its kind in the two low bits - none
 * for a file's row - or nothing. The state is in the object's word alone, so a change of it writes
 * nothing here; the kernel writes a handle's word as it opens and closes.
 */

/** What a handle's word says where it is no address. */
export const HANDLE_WORD = Object.freeze({
    /**
     * Nothing the guest may answer by itself: every call is the host's. No
     * kind that has words, another process's object, a handle granted fewer
     * than all rights, or an object made with every word of its kind taken:
     * the last is counted (`pastRoom` in the kernel's diagnostics).
     */
    NONE: 0,
    /**
     * The word of handles 0 to 3, which no object of the table has: a wait
     * on NULL fails with ERROR_INVALID_HANDLE in the guest (1 to 3 are the
     * console's streams, the host's to answer). A program that waits on a
     * handle it never got crossed into the host to be told so.
     */
    INVALID: 2,
});

/** The low bits of an event's, a mutex's and a semaphore's address. */
export const EVENT_TAG = 1;
export const MUTEX_TAG = 2;
export const SEMAPHORE_TAG = 3;

/** @type {Record<string, number>} */
const TAGS = { event: EVENT_TAG, mutex: MUTEX_TAG, semaphore: SEMAPHORE_TAG };

/** Handles are multiples of four; the two bits below are the program's own. */
const HANDLE_SHIFT = 2;

/**
 * @param {(address: number, value: number) => void} write  a word of guest memory
 * @param {(object: any) => boolean} own  whether this process made the object:
 *     the word of one another process on this thread made is in that process's memory
 */
export function createHandleWords(write, own){
    let table = 0;
    let slots = 0;
    /** The table's handles while it is detached (`detach`), 0 while attached. */
    let detachedSlots = 0;
    /** @typedef {ReturnType<typeof import('./handles.js').createHandleTable>['visit']} Visit */

    /** @param {number} handle  @returns {number | null} where the guest reads its word */
    const wordOf = handle=>((handle >>> HANDLE_SHIFT) < slots
        ? table + (handle >>> HANDLE_SHIFT) * 4 : null);

    const handleWords = {
        wordOf,

        /**
         * The table the guest reads, one word a handle from handle 0 up, and
         * the handles already open.
         *
         * @param {number} at  the table's address
         * @param {number} count  how many handles it has a word for
         * @param {Visit} visit
         */
        attach(at, count, visit){
            handleWords.detach(visit);
            detachedSlots = 0;
            table = at >>> 0;
            slots = count;
            if (slots > 0)
            {
                write(table, HANDLE_WORD.INVALID);
                visit(handleWords.opened);
            }
        },

        /**
         * A handle granted fewer than all rights has no word: what it may do
         * is the host's to check, on every call.
         *
         * @param {number} handle @param {string} type @param {any} object
         * @param {number | null} [access]
         */
        opened(handle, type, object, access = null){
            const address = wordOf(handle);
            // What is made of an event and is none, a completion port, has the event's word.
            if (address !== null && access === null && Object.hasOwn(TAGS, type)
                && typeof object?.word === 'number' && own(object))
            {
                write(address, (object.word | TAGS[type]) >>> 0);
            }
        },

        /**
         * A handle's word names a row of its open file's (`win32/kernel32/file-rows.js`) or its
         * port's (`port-guest.js`), whose address has no kind in its low bits.
         * @param {number} handle @param {number} row
         * @returns {number | null} where the word is
         */
        give(handle, row){
            const address = wordOf(handle);
            if (address !== null)
            {
                write(address, row);
            }
            return address;
        },

        /** @param {number} handle */
        closed(handle){
            const address = wordOf(handle);
            if (address !== null)
            {
                write(address, HANDLE_WORD.NONE);
            }
        },

        /**
         * Every word says nothing from now on, and none is written until
         * `reattach`: each wait, SetEvent, ResetEvent, ReleaseMutex and
         * ReleaseSemaphore the guest makes crosses, as where there is no table.
         *
         * @param {Visit} visit
         */
        detach(visit){
            if (slots === 0)
            {
                return;
            }
            visit(handleWords.closed);
            write(table, HANDLE_WORD.NONE);
            detachedSlots = slots;
            slots = 0;
        },

        /** @param {Visit} visit  the handles open now */
        reattach(visit){
            if (detachedSlots > 0)
            {
                handleWords.attach(table, detachedSlots, visit);
            }
        },

        /** Whether the guest reads the table now. */
        attached: ()=>slots > 0,
    };
    return handleWords;
}
