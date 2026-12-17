/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Events as the guest reads them, without asking the host.
 *
 * A thread that polls an event -- WaitForSingleObject(h, 0), round and round
 * while it waits for work -- crosses into the host at every poll, and from
 * another executor each crossing waits for the process's executor to answer:
 * Call of Duty 4's render thread polled its work event some 1 300 times a
 * second, every answer WAIT_TIMEOUT, each a round trip of about a third of a
 * millisecond. Here every handle onto an event has a word in a table in guest
 * memory, which the kernel keeps saying whether the event is signalled, and
 * the guest's WaitForSingleObject answers a poll of one that is not by itself.
 *
 * The kernel is the only writer: a word changes as the handle opens or closes
 * and as the event's state does, in the same step, so a poll that reads a word
 * the host is about to change is a poll that came before the change. A
 * signalled event, and every other case, is the host's: taking an auto-reset
 * event is a change of state, and only the host changes state.
 */

/** What a handle's word says. */
export const MIRROR = Object.freeze({
    /** Nothing the guest may answer by itself: not an event, or not this process's. */
    NONE: 0,
    /** An event that is not signalled: a poll of it times out. */
    CLEAR: 1,
    /** A signalled event: a poll of it takes it, which is the host's. */
    SET: 3,
    /**
     * The word of handles 0 to 3, which no object of the table has: a wait
     * on NULL fails with ERROR_INVALID_HANDLE in the guest (1 to 3 are the
     * console's streams, the host's to answer). A program that waits on a
     * handle it never got -- a CreateSemaphore with a maximum below one
     * answers NULL -- otherwise crossed into the host to be told so, from
     * another executor a round trip for each.
     */
    INVALID: 2,
});

/**
 * A handle onto a mutex of this process has the address of the mutex's own
 * word (`sync-words.js`) with these low bits set, which no event's word has:
 * the guest's WaitForSingleObject and ReleaseMutex take and give it there.
 */
export const MUTEX_TAG = 2;

/**
 * A handle onto an event with a word of its own (`sync-words.js`) has the
 * word's address with this low bit set: the event is the word, and the guest
 * sets, resets and takes it there.
 */
export const EVENT_TAG = 1;

/**
 * A handle onto a semaphore of this process has the address of the
 * semaphore's own words (`sync-words.js`) with both low bits set: the
 * guest's WaitForSingleObject and ReleaseSemaphore take and add its counts there.
 */
export const SEMAPHORE_TAG = 3;

/** Handles are multiples of four; the two bits below are the program's own. */
const HANDLE_SHIFT = 2;

/**
 * @param {(address: number, value: number) => void} write  a word of guest memory
 * @param {(object: any) => boolean} [own]  whether this process made the object:
 *     one another process on this thread made, found here by its name, keeps
 *     its own word in that process's memory and tells that process's table of
 *     its changes, so a handle here onto it has no word
 */
export function createEventMirror(write, own = ()=>true){
    let table = 0;
    let slots = 0;
    /** The table's handles while it is detached (`detach`), 0 while attached. */
    let detachedSlots = 0;
    /** @param {string} type @param {any} object */
    const localWord = (type, object)=>(type === 'mutex' || type === 'semaphore' || type === 'event')
        && !object.remote && own(object);

    // Only events without their own sync word need a list of places to
    // update. Store the common single handle as its address alone.
    /** @type {WeakMap<object, number | number[]>} */
    const words = new WeakMap();
    /** @typedef {ReturnType<typeof import('./handles.js').createHandleTable>['visit']} Visit */

    /** @param {any} event */
    const state = event=>(event.signalled ? MIRROR.SET : MIRROR.CLEAR);

    const mirror = {
        /**
         * The table the guest reads, one word a handle from handle 0 up, and
         * the handles of every event already open.
         *
         * @param {number} at  the table's address
         * @param {number} count  how many handles it has a word for
         * @param {Visit} visit
         */
        attach(at, count, visit){
            mirror.detach(visit);
            detachedSlots = 0;
            table = at >>> 0;
            slots = count;
            if (slots > 0)
            {
                write(table, MIRROR.INVALID);
                visit(mirror.opened);
            }
        },

        /**
         * A handle was opened onto an object. Only an event of this process,
         * and a mutex or a semaphore of it with a word of its own, has a word: one another
         * process holds changes there, unseen here. A handle granted fewer
         * than all rights has none either: what it may do is the host's to
         * check, on every call.
         *
         * @param {number} handle @param {string} type @param {any} object
         * @param {number | null} [access]
         */
        opened(handle, type, object, access = null){
            const index = handle >>> HANDLE_SHIFT;
            if (index >= slots || access !== null || !localWord(type, object))
            {
                return;
            }
            const address = table + index * 4;
            if (typeof object.word === 'number')
            {
                const tag = type === 'event' ? EVENT_TAG
                    : type === 'mutex' ? MUTEX_TAG : SEMAPHORE_TAG;
                write(address, (object.word | tag) >>> 0);
                return;
            }
            if (type !== 'event')
            {
                return;
            }
            const held = words.get(object);
            if (Array.isArray(held))
            {
                held.push(address);
            }
            else
            {
                words.set(object, held === undefined ? address : [held, address]);
            }
            write(address, state(object));
        },

        /**
         * @param {number} handle @param {string} type @param {any} object
         * @param {number | null} access
         */
        closed(handle, type, object, access){
            const index = handle >>> HANDLE_SHIFT;
            if (index >= slots || access !== null || !localWord(type, object))
            {
                return;
            }
            const address = table + index * 4;
            if (type === 'event')
            {
                const held = words.get(object);
                if (held === address)
                {
                    words.delete(object);
                }
                else if (Array.isArray(held))
                {
                    const at = held.indexOf(address);
                    if (at >= 0)
                    {
                        held[at] = held[held.length - 1];
                        held.pop();
                        if (held.length === 1)
                        {
                            words.set(object, held[0]);
                        }
                    }
                }
            }
            write(address, MIRROR.NONE);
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
            visit(mirror.closed);
            write(table, MIRROR.NONE);
            detachedSlots = slots;
            slots = 0;
        },

        /** @param {Visit} visit  the handles open now */
        reattach(visit){
            if (detachedSlots > 0)
            {
                mirror.attach(table, detachedSlots, visit);
            }
        },

        /** Whether the guest reads the table now. */
        attached: ()=>slots > 0,

        /** @param {number} handle  @returns {number | null} where the guest reads its word */
        wordOf: handle=>(slots > 0 && (handle >>> HANDLE_SHIFT) < slots
            ? table + (handle >>> HANDLE_SHIFT) * 4 : null),

        /** @param {any} event  its signalled state just changed */
        changed(event){
            const held = words.get(event);
            if (held === undefined)
            {
                return;
            }
            const value = state(event);
            if (typeof held === 'number')
            {
                write(held, value);
                return;
            }
            for (const address of held)
            {
                write(address, value);
            }
        },
    };
    return mirror;
}
