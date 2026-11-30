/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Events, mutexes and semaphores the guest answers by itself while nobody waits.
 *
 * A mutex taken and given back round a piece of shared state, an event a
 * thread sets for another to take, a semaphore a job system releases once a
 * job: each was a crossing into the host -- from another executor a wait for
 * the process's executor to answer -- while it touched nothing the host keeps
 * but the object's own state, as long as no thread is queued on it (Call of
 * Duty 4's main thread took and released one mutex some 12 800 times a
 * second, a twentieth of its time spent crossing). Here every such object of
 * this process has a word in guest memory, which is the object while the
 * guest has it, laid out by its kind:
 *
 *   event      bit 0 SIGNALLED, bit 1 MANUAL (a wait leaves it signalled), bit 7 HOST
 *   mutex      bits 8..31 the owner's thread id (FS:[0x24]), 0 when free;
 *              bit 7 HOST; bits 0..6 how many times the owner has taken it
 *   semaphore  bits 0..30 the count, bit 31 HOST; a second word, the maximum,
 *              which never changes
 *
 * The guest changes a word it has with `lock cmpxchg` (`wait-one.js`,
 * `semaphore-guest.js`); everything else -- an object the host keeps, a wait
 * that has to queue, a lost race -- crosses. One ownership protocol serves
 * every kind: the host, as soon as it touches an object, takes the word for
 * itself by setting HOST with a compare-exchange, so a guest mid-way through
 * its own fails its exchange and crosses, and reads the state out of the word
 * into `held`, behind the properties every wait and release already works on
 * (`signalled`; `owner` and `recursion`; `count`). It hands the word back once
 * nobody is queued on the object: a queued thread has to be woken by the
 * change that releases it, which only the host does.
 *
 * The kind is a modifier of that protocol (`KINDS`): how state goes into and
 * out of a word, and what only the host may tell. An event and a semaphore
 * keep their state written in a word the host keeps, so the guest answers
 * what changes nothing by it (SetEvent of a signalled event, a poll of a clear
 * one or of a semaphore at zero). A mutex whose owner died unseen is
 * abandoned, and one abandoned, or past what the word can carry, stays the
 * host's: its next owner has to be told.
 *
 * An object another process shares (a stand-in, `remote`) has no word.
 */

import { SyncKind } from './sync.js';

/**
 * Objects of a kind made before kernel32 places the words, kept to be given
 * theirs then: a run that never places them (`handleWords: false`) keeps no
 * more than this.
 */
const BEFORE_ROOM = 1024;

export const EVENT_WORD = Object.freeze({
    /** The event is signalled. */
    SIGNALLED: 0x1,
    /** A manual-reset event: a wait leaves it signalled. */
    MANUAL: 0x2,
    /** The host keeps the event: no guest exchange may change it. */
    HOST: 0x80,
});

export const MUTEX_WORD = Object.freeze({
    /** The host keeps the mutex: no guest exchange may change it. */
    HOST: 0x80,
    /** The owner's count of takes. */
    RECURSION: 0x7f,
    /** Where the owner's id starts. */
    OWNER_SHIFT: 8,
});

export const SEMAPHORE_WORD = Object.freeze({
    /** The host keeps the semaphore: no guest exchange may change it. */
    HOST: 0x80000000,
    /** The count's bits. */
    COUNT: 0x7fffffff,
    /** Bytes a semaphore's words take: the count's and the maximum's. */
    SIZE: 8,
});

/** Thread ids a mutex's word can carry. */
const MAX_OWNER = 1 << 24;

/**
 * How one kind's state goes into and out of its word.
 *
 * @typedef {Object} WordKind
 * @property {number} host  the HOST bit
 * @property {number} size  bytes an object's words take
 * @property {string[]} fields  the object's properties its word carries
 * @property {(word: number, object: any) => Record<string, any>} read
 *     the state out of a word the guest had
 * @property {(held: Record<string, any>, object: any) => number | null} write
 *     the word for the state, HOST clear; null where only the host may answer
 * @property {boolean} publish  whether a word the host keeps follows the state
 * @property {(field: string, value: any) => any} [assign]  a value as kept
 * @property {(object: any, address: number) => void} [placed]  more to write once
 */

/**
 * @typedef {Object} SyncWordsMemory
 * @property {(address: number) => number} readU32
 * @property {(address: number, value: number) => void} writeU32
 * @property {(address: number, expected: number, value: number) => number} compareExchangeU32
 */

/**
 * @param {SyncWordsMemory} memory
 * @param {(id: number) => any} threadById  a live thread of this process, or null
 * @returns {Record<string, WordKind>}
 */
const kinds = (memory, threadById)=>({
    [SyncKind.EVENT]: {
        host: EVENT_WORD.HOST, size: 4, fields: ['signalled'], publish: true,
        read: word=>({ signalled: (word & EVENT_WORD.SIGNALLED) !== 0 }),
        write: (held, event)=>(held.signalled ? EVENT_WORD.SIGNALLED : 0)
            | (event.manualReset ? EVENT_WORD.MANUAL : 0),
        assign: (_, value)=>value === true,
    },
    [SyncKind.MUTEX]: {
        host: MUTEX_WORD.HOST, size: 4, fields: ['owner', 'recursion'], publish: false,
        read: (word, mutex)=>{
            const id = word >>> MUTEX_WORD.OWNER_SHIFT;
            const owner = id === 0 ? null : threadById(id) ?? null;
            // Its owner gone without the host seeing it go: abandoned.
            if (id !== 0 && owner === null)
            {
                mutex.abandoned = true;
            }
            return { owner, recursion: owner === null ? 0 : word & MUTEX_WORD.RECURSION };
        },
        write: ({ owner, recursion }, mutex)=>{
            if (mutex.abandoned)
            {
                return null;
            }
            if (owner === null)
            {
                return 0;
            }
            return owner.id >= MAX_OWNER || owner.id <= 0 || recursion < 1
                || recursion > MUTEX_WORD.RECURSION
                ? null : ((owner.id << MUTEX_WORD.OWNER_SHIFT) | recursion) >>> 0;
        },
    },
    [SyncKind.SEMAPHORE]: {
        host: SEMAPHORE_WORD.HOST, size: SEMAPHORE_WORD.SIZE, fields: ['count'], publish: true,
        read: word=>({ count: word & SEMAPHORE_WORD.COUNT }),
        write: held=>held.count,
        placed: (semaphore, address)=>memory.writeU32(address + 4, semaphore.maximum >>> 0),
    },
});

/**
 * @param {SyncWordsMemory} memory
 * @param {(id: number) => any} threadById  a live thread of this process, or null
 */
export function createSyncWords(memory, threadById){
    const KINDS = kinds(memory, threadById);
    /** Each kind's room and objects. */
    const tables = new Map(Object.keys(KINDS).map(kind=>[kind, {
        base: 0, slots: 0, used: 0,
        /** Made before there was room for their words. @type {any[]} */
        waiting: [],
        /** Whose word the host keeps now. @type {Set<any>} */
        kept: new Set(),
        /** Whose word the guest has now. @type {Set<any>} */
        given: new Set(),
        /** Words handed back to the guest, and taken by the host again. */
        counts: { givenBack: 0, taken: 0 },
    }]));
    /** Set while the host keeps every word (`detach`). */
    let detached = false;

    /** @param {any} object */
    const tableOf = object=>/** @type {any} */ (tables.get(object.kind));

    /**
     * Writes a word the host keeps; HOST is set, so no guest exchange changes
     * it until this one.
     *
     * @param {any} object @param {number} word
     */
    const store = (object, word)=>{
        memory.compareExchangeU32(object.word, memory.readU32(object.word), word >>> 0);
    };

    /**
     * The host takes the word: HOST set, the state read into `held`.
     *
     * @param {any} object
     */
    const take = object=>{
        if (object.hostKeeps)
        {
            return;
        }
        const kind = KINDS[object.kind];
        let was = memory.readU32(object.word);
        for (;;)
        {
            const seen = memory.compareExchangeU32(object.word, was, (was | kind.host) >>> 0);
            if (seen === was)
            {
                break;
            }
            was = seen;
        }
        const table = tableOf(object);
        object.hostKeeps = true;
        table.kept.add(object);
        table.given.delete(object);
        object.held = kind.read(was, object);
        table.counts.taken++;
    };

    /**
     * The state written into a word the host keeps, for the guest's answers
     * that change nothing.
     *
     * @param {any} object
     */
    const publish = object=>{
        const kind = KINDS[object.kind];
        store(object, kind.host | (kind.publish ? kind.write(object.held, object) ?? 0 : 0));
    };

    /**
     * The word back to the guest, where nobody is queued on the object and
     * the kind owes its next taker nothing.
     *
     * @param {any} object
     */
    const giveBack = object=>{
        if (detached || !object.hostKeeps || object.waiters.length > 0 || object.remote)
        {
            return;
        }
        const word = KINDS[object.kind].write(object.held, object);
        if (word === null)
        {
            return;
        }
        store(object, word);
        const table = tableOf(object);
        object.hostKeeps = false;
        table.kept.delete(object);
        table.given.add(object);
        table.counts.givenBack++;
    };

    /**
     * Gives an object its word, and its state a way through it.
     *
     * @param {any} object
     */
    const wire = object=>{
        const table = tableOf(object);
        if (table.used >= table.slots)
        {
            return;
        }
        const kind = KINDS[object.kind];
        const assign = kind.assign ?? ((_, value)=>value);
        /** @type {Record<string, any>} */
        const held = {};
        for (const field of kind.fields)
        {
            held[field] = assign(field, object[field]);
        }
        object.word = table.base + table.used * kind.size;
        table.used++;
        object.hostKeeps = true;
        object.held = held;
        table.kept.add(object);
        kind.placed?.(object, object.word);
        // The host's until given back below, which a detached table waits for.
        publish(object);
        for (const field of kind.fields)
        {
            Object.defineProperty(object, field, {
                get(){
                    take(object);
                    return object.held[field];
                },
                set(value){
                    take(object);
                    object.held[field] = assign(field, value);
                    if (kind.publish)
                    {
                        publish(object);
                    }
                },
            });
        }
        giveBack(object);
    };

    /** @param {(object: any) => void} each  over a snapshot of every kind's `kept` */
    const everyKept = each=>{
        for (const table of tables.values())
        {
            [...table.kept].forEach(each);
        }
    };

    return {
        /**
         * Where a kind's words go: `count` objects' from `at`, which the guest
         * reads and writes; those made before have theirs now.
         *
         * @param {string} kind  a `SyncKind` with a word
         * @param {number} at @param {number} count
         */
        attach(kind, at, count){
            const table = tables.get(kind);
            if (!table)
            {
                throw new Error(`A ${kind} has no word of its own`);
            }
            table.base = at >>> 0;
            table.slots = count;
            table.waiting.splice(0).forEach(wire);
        },

        /** @param {any} object  just made, its state set */
        made(object){
            const table = tables.get(object.kind);
            if (!table || object.remote)
            {
                return;
            }
            if (table.slots === 0)
            {
                if (table.waiting.length < BEFORE_ROOM)
                {
                    table.waiting.push(object);
                }
                return;
            }
            wire(object);
        },

        /** Hands back every word the host kept whose object nobody is queued on now. */
        settle(){
            everyKept(giveBack);
        },

        /**
         * The host takes every word and keeps it until `reattach`: each wait
         * and change of an object crosses, as where there are no words.
         */
        detach(){
            detached = true;
            for (const table of tables.values())
            {
                [...table.given].forEach(take);
            }
        },

        /** The words back to the guest, where nobody waits. */
        reattach(){
            detached = false;
            everyKept(giveBack);
        },

        /**
         * Each kind's words given out, how many the host keeps now, and how
         * often each way.
         *
         * @returns {Record<string, { words: number, slots: number, hostKeeps: number,
         *     detached: boolean, givenBack: number, taken: number }>}
         */
        diagnostics: ()=>Object.fromEntries([...tables].map(([kind, table])=>[kind, {
            words: table.used, slots: table.slots, hostKeeps: table.kept.size, detached,
            ...table.counts }])),
    };
}
