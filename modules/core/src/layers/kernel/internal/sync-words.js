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
 *   semaphore  bit 0 HOST, bits 1..31 the count, so that a small count is a small
 *              word whoever has it (V8 makes an object of one from 2^30 up); a
 *              second word, the maximum, which never changes
 *
 * The guest changes a word it has with `lock cmpxchg` (`sync-guest.js`);
 * everything else -- an object the host keeps, a wait
 * that has to queue, a lost race -- crosses. One ownership protocol serves
 * every kind: the host, as soon as it touches an object, takes the word for
 * itself by setting HOST with a compare-exchange, so a guest mid-way through
 * its own fails its exchange and crosses. Events and semaphores carry
 * their state in that same word even while the host owns it. A mutex
 * requires its thread reference and can exceed the guest's recursion or
 * owner limits. Those fields stay local until it can be handed back.
 * A queued waiter needs a wake from the host, so the word stays with
 * the host until the queue drains.
 *
 * An object another process shares (a stand-in, `remote`) has no word.
 */

import { RoomRefused, createTableMemory, openTable, tableBytes } from '@bottlify/cellar';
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
    HOST: 0x1,
    /** Where the count starts. */
    COUNT_SHIFT: 1,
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
 * @property {(object: any) => number} initial
 * @property {(object: any) => number | null} release  null if only the host may answer
 * @property {(word: number, object: any) => void} [take]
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
        host: EVENT_WORD.HOST, size: 4,
        initial: event=>(event.signalled ? EVENT_WORD.SIGNALLED : 0)
            | (event.manualReset ? EVENT_WORD.MANUAL : 0),
        release: event=>memory.readU32(event.word) & (EVENT_WORD.SIGNALLED | EVENT_WORD.MANUAL),
    },
    [SyncKind.MUTEX]: {
        host: MUTEX_WORD.HOST, size: 4,
        initial: mutex=>{
            mutex.hostOwner = mutex.owner;
            mutex.hostDepth = mutex.recursion;
            return 0;
        },
        take: (word, mutex)=>{
            const id = word >>> MUTEX_WORD.OWNER_SHIFT;
            const owner = id === 0 ? null : threadById(id) ?? null;
            if (id !== 0 && owner === null)
            {
                mutex.abandoned = true;
            }
            mutex.hostOwner = owner;
            mutex.hostDepth = owner === null ? 0 : word & MUTEX_WORD.RECURSION;
        },
        release: mutex=>{
            if (mutex.abandoned)
            {
                return null;
            }
            const { hostOwner: owner, hostDepth: recursion } = mutex;
            if (owner === null)
            {
                return 0;
            }
            // One in its holder's chain (`acquire`) is the host's: the word names this process's
            // threads alone, and a release in the guest would leave it in the chain.
            return mutex.heldBefore !== undefined || owner.id >= MAX_OWNER || owner.id <= 0
                || recursion < 1 || recursion > MUTEX_WORD.RECURSION
                ? null : ((owner.id << MUTEX_WORD.OWNER_SHIFT) | recursion) >>> 0;
        },
    },
    [SyncKind.SEMAPHORE]: {
        host: SEMAPHORE_WORD.HOST, size: SEMAPHORE_WORD.SIZE,
        initial: semaphore=>{
            memory.writeU32(semaphore.word + 4, semaphore.maximum >>> 0);
            return semaphore.count << SEMAPHORE_WORD.COUNT_SHIFT;
        },
        release: semaphore=>memory.readU32(semaphore.word) & ~SEMAPHORE_WORD.HOST,
    },
});

/**
 * @param {SyncWordsMemory} memory
 * @param {(id: number) => any} threadById  a live thread of this process, or null
 * @param {import('@bottlify/cellar').MemoryHandle} [run]
 * @param {() => { whileEmpty: (work: () => void) => boolean } | null} [posts]  what other
 *     executors left to be done with objects the host keeps (`cpu/internal/posts.js`): a word
 *     goes back to the guest only while there is nothing
 */
export function createSyncWords(memory, threadById, run, posts = ()=>null){
    const KINDS = kinds(memory, threadById);
    /** Each kind's room and objects. */
    const tables = new Map(Object.keys(KINDS).map(kind=>[kind, {
        base: 0, slots: 0, used: 0,
        // One bit per guest slot. A close never has to grow a free list.
        occupied: /** @type {ReturnType<typeof openTable> | null} */ (null),
        first: 0,
        /** Made before there was room for their words. @type {any[]} */
        waiting: [],
        /**
         * The objects with a word, each at its `place`: first the `kept` whose word the host
         * keeps now, then those whose word the guest has. A word that changes hands changes
         * places with one at the border; two sets grew their tables anew as it did.
         *
         * @type {any[]}
         */
        placed: [],
        kept: 0,
        /**
         * Words handed back to the guest, and taken by the host again; and the
         * calls on objects made with no slot left, each a crossing the guest
         * would have answered.
         */
        counts: { givenBack: 0, taken: 0, pastRoom: 0 },
    }]));
    /** The same in a list: a walk of a map makes its iterator. */
    const all = [...tables.values()];
    /** Where the events' and semaphores' words lie in the run's memory, by word, for the
     * scheduler's Rust, and the place of each that is waited for.
     * `tables`, by word, is what it is told of them by, and `read` a word of the run's.
     * @typedef {{ from: number, at: number, places: number, count: number, tables: number,
     *     read: (index: number) => number,
     *     kernel: import('./sched-kernel.js').SchedKernel }} Pinned */
    /** @type {Pinned | null} */
    let pinned = null;
    /** Set while the host keeps every word (`detach`). */
    let detached = false;

    /** @param {any} object */
    const tableOf = object=>/** @type {any} */ (tables.get(object.kind));

    /** @param {any} table @param {any} object @param {number} to */
    const swapInto = (table, object, to)=>{
        const other = table.placed[to];
        table.placed[object.place] = other;
        other.place = object.place;
        table.placed[to] = object;
        object.place = to;
    };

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
     * Take HOST and return the state at the successful exchange.
     *
     * @param {any} object
     */
    const take = object=>{
        if (object.stateAt > 0)
        {
            const { kernel, tables: at, read } = /** @type {Pinned} */ (pinned);
            const was = read(object.stateAt);
            return (was & KINDS[object.kind].host) !== 0 ? was
                : kernel.word_take(at, object.stateAt - /** @type {Pinned} */ (pinned).at) >>> 0;
        }
        if (object.hostKeeps)
        {
            return object.kind === SyncKind.MUTEX ? 0 : memory.readU32(object.word);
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
        swapInto(table, object, table.kept++);
        kind.take?.(was, object);
        table.counts.taken++;
        return was;
    };

    /**
     * The word back to the guest, where nobody is queued on the object and
     * the kind owes its next taker nothing.
     *
     * @param {any} object
     */
    const giveBack = object=>{
        if (detached || !object.hostKeeps || object.waiters.place > 0 || object.remote)
        {
            return;
        }
        const word = KINDS[object.kind].release(object);
        if (word === null)
        {
            return;
        }
        store(object, word);
        const table = tableOf(object);
        object.hostKeeps = false;
        swapInto(table, object, --table.kept);
        if (object.kind === SyncKind.MUTEX)
        {
            // Once the guest owns it the owner may change at any instruction.
            object.hostOwner = null;
            object.hostDepth = 0;
        }
        table.counts.givenBack++;
    };

    // Shared once per kernel. Neither these accessors nor event and
    // semaphore transitions need a host record for each object.
    /** @type {Record<string, PropertyDescriptorMap>} */
    const fields = {
        [SyncKind.EVENT]: {
            signalled: {
                /** @this {any} */
                get(){
                    return (take(this) & EVENT_WORD.SIGNALLED) !== 0;
                },
                /** @this {any} @param {boolean} value */
                set(value){
                    const was = take(this);
                    store(this, EVENT_WORD.HOST | (was & EVENT_WORD.MANUAL)
                        | (value === true ? EVENT_WORD.SIGNALLED : 0));
                },
            },
        },
        [SyncKind.SEMAPHORE]: {
            count: {
                /** @this {any} */
                get(){
                    return take(this) >>> SEMAPHORE_WORD.COUNT_SHIFT;
                },
                /** @this {any} @param {number} value */
                set(value){
                    take(this);
                    store(this, SEMAPHORE_WORD.HOST | value << SEMAPHORE_WORD.COUNT_SHIFT);
                },
            },
        },
        [SyncKind.MUTEX]: {
            owner: {
                /** @this {any} */
                get(){
                    take(this);
                    return this.hostOwner;
                },
                /** @this {any} @param {any} value */
                set(value){
                    take(this);
                    this.hostOwner = value;
                },
            },
            recursion: {
                /** @this {any} */
                get(){
                    take(this);
                    return this.hostDepth;
                },
                /** @this {any} @param {number} value */
                set(value){
                    take(this);
                    this.hostDepth = value;
                },
            },
        },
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
        // One writer, the object's kernel. A partial last row always
        // yields a valid bit because a full table returned above.
        let mask = table.occupied.get(table.first, 0);
        while (mask === 0xffffffff)
        {
            mask = table.occupied.get(++table.first, 0);
        }
        const free = ~mask;
        const bit = 31 - Math.clz32(free & -free);
        table.occupied.set(table.first, 0, (mask | (1 << bit)) >>> 0);
        object.word = table.base + (table.first * 32 + bit) * kind.size;
        const index = pinned === null || object.kind === SyncKind.MUTEX ? -1
            : (object.word - pinned.from) / 4;
        if (pinned !== null && index >= 0 && index < pinned.count)
        {
            object.stateAt = pinned.at + index;
            object.placeAt = pinned.places + index;
        }
        table.used++;
        object.place = table.placed.push(object) - 1;
        const initial = kind.initial(object);
        if (object.stateAt > 0)
        {
            // Nobody's before, and nobody knows it yet.
            memory.writeU32(object.word, initial >>> 0);
            Object.defineProperties(object, fields[object.kind]);
            // Somebody may wait for it already, or the host keep every word.
            object.waiters.stateMoved(object);
            (detached || object.waiters.place > 0) && take(object);
            return;
        }
        object.hostKeeps = true;
        swapInto(table, object, table.kept++);
        store(object, kind.host | initial);
        Object.defineProperties(object, fields[object.kind]);
        giveBack(object);
    };

    /** @param {any} object */
    const keeps = object=>(object.stateAt > 0
        ? (/** @type {Pinned} */ (pinned).read(object.stateAt) & KINDS[object.kind].host) !== 0
        : object.hostKeeps === true);

    /** From the border down: one given back leaves the places before it as they are. */
    const giveBackAll = ()=>{
        for (let kind = 0; kind < all.length; kind++)
        {
            const table = all[kind];
            for (let at = table.kept - 1; at >= 0; at--)
            {
                giveBack(table.placed[at]);
            }
        }
        if (pinned !== null && !detached)
        {
            pinned.kernel.words_back(pinned.tables);
        }
    };
    const giveBackKept = ()=>{
        const posted = posts();
        posted === null ? giveBackAll() : posted.whileEmpty(giveBackAll);
    };

    return {
        /** Told before `attach`. @param {Pinned} where */
        pin(where){
            pinned = where;
        },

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
            if (count === 0)
            {
                return;
            }
            if (table.occupied)
            {
                throw new Error(`The ${kind} words are already attached`);
            }
            const shape = { local: true, rows: Math.ceil(count / 32), columns: ['occupied'] };
            let place;
            try
            {
                place = run?.place(tableBytes(shape), { name: 'kernel' });
                table.occupied = openTable(createTableMemory({ ...shape,
                    memory: run?.memory, at: place }));
            }
            catch (e){
                if (place !== undefined)
                {
                    run?.give(place);
                }
                if (e instanceof RoomRefused)
                {
                    // As with a refused guest table, host waits still work.
                    return;
                }
                throw e;
            }
            table.base = at >>> 0;
            table.slots = count;
            table.waiting.forEach(wire);
            table.waiting.length = 0;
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

        /** A call on an object of this process came to the host. @param {any} object */
        called(object){
            const table = tables.get(object.kind);
            if (table && table.slots > 0 && object.word === undefined)
            {
                table.counts.pastRoom++;
            }
        },

        /** The last handle and waiter left. @param {any} object */
        forget(object){
            const table = tableOf(object);
            if (object.word === undefined)
            {
                const index = table.waiting.indexOf(object);
                if (index >= 0)
                {
                    table.waiting.splice(index, 1);
                }
                return;
            }
            // Host ownership precedes reading the guest's last change.
            // The caller replaces the accessors before any reuse.
            take(object);
            if (object.stateAt > 0)
            {
                const { kernel, tables: at, at: from } = /** @type {Pinned} */ (pinned);
                kernel.word_forget(at, object.stateAt - from);
            }
            else
            {
                swapInto(table, object, --table.kept);
            }
            swapInto(table, object, table.placed.length - 1);
            table.placed.length--;
            const index = (object.word - table.base) / KINDS[object.kind].size;
            const row = index >>> 5;
            const mask = table.occupied.get(row, 0);
            table.occupied.set(row, 0, (mask & ~(1 << (index & 31))) >>> 0);
            table.first = Math.min(row, table.first);
            table.used--;
        },

        dispose(){
            for (const table of tables.values())
            {
                if (table.occupied)
                {
                    run?.give(table.occupied.memory.at ?? 0);
                    table.occupied = null;
                }
                table.first = table.used = table.slots = 0;
                // One another process still holds keeps the state it had: the host's from
                // here on, and no word of this process's written again.
                for (let at = table.kept; at < table.placed.length; at++)
                {
                    const object = table.placed[at];
                    KINDS[object.kind].take?.(memory.readU32(object.word), object);
                    object.hostKeeps = true;
                }
                detached = true;
                table.placed.length = 0;
                table.kept = 0;
                table.waiting.length = 0;
            }
        },

        /** Hands back every word the host kept whose object nobody is queued on now. */
        settle: giveBackKept,

        /**
         * The host takes every word and keeps it until `reattach`: each wait
         * and change of an object crosses, as where there are no words.
         */
        detach(){
            detached = true;
            for (const table of tables.values())
            {
                table.placed.slice(table.kept).forEach(take);
            }
        },

        /** The words back to the guest, where nobody waits. */
        reattach(){
            detached = false;
            giveBackKept();
        },

        /**
         * Each kind's words given out, how many the host keeps now, and how
         * often each way.
         *
         * @returns {Record<string, { words: number, slots: number, hostKeeps: number,
         *     detached: boolean, givenBack: number, taken: number, pastRoom: number }>}
         */
        diagnostics: ()=>Object.fromEntries([...tables].map(([kind, table])=>[kind, {
            words: table.used, slots: table.slots,
            hostKeeps: pinned !== null && kind !== SyncKind.MUTEX
                ? table.placed.filter(keeps).length : table.kept, detached,
            ...table.counts }])),
        /** Whether the host has an object's word now. @param {any} object */
        keeps,
    };
}
