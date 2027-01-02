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
 * its own fails its exchange and crosses. The state stays in that same word
 * while the host has it, but for a mutex whose owner or count the word has no
 * room for (`LOCAL`), which the host keeps beside it and never hands back.
 * A queued waiter needs a wake from the host, so the word stays with
 * the host until the queue drains.
 *
 * An object another process shares (a stand-in, `remote`) has no word.
 */

import { RoomRefused, createTableMemory, openTable, tableBytes } from '@bottlify/cellar';
import { placeWords, runWords, wordsAt } from '../../../system/placed-words.js';
import { schedKernelOf } from './sched-kernel.js';
import { SyncKind } from './sync.js';

/**
 * Objects of a kind made before kernel32 places the words, kept to be given
 * theirs then: a run that never places them (`handleWords: false`) keeps no
 * more than this.
 */
const BEFORE_ROOM = 1024;

/** Of a kind's row (`owned.rs`): how many words the host has, how often one was taken and given
 * back, and the row's own words. */
export const [KEEPS, TAKEN, GIVEN, ROW_WORDS] = [5, 6, 7, 9];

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
    /** The host's: no owner, and the last one ended with it. */
    ABANDONED: 0x1,
    /** The host's: the owner's id of one the host keeps the owner and the count of. */
    LOCAL: 0xffffff,
});

export const SEMAPHORE_WORD = Object.freeze({
    /** The host keeps the semaphore: no guest exchange may change it. */
    HOST: 0x1,
    /** Where the count starts. */
    COUNT_SHIFT: 1,
    /** Bytes a semaphore's words take: the count's and the maximum's. */
    SIZE: 8,
});

/**
 * How one kind's state goes into and out of its word.
 * @typedef {Object} WordKind
 * @property {number} host  the HOST bit
 * @property {number} size  bytes an object's words take
 * @property {(object: any) => number} initial  as the host has it, less HOST
 * @property {(word: number) => boolean} goes  whether the guest can answer by it
 * @property {(word: number, object: any) => void} [take]
 * @property {(mutex: any, owner: any, recursion: number) => number} [owned]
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
const kinds = (memory, threadById)=>{
    const always = ()=>true;
    /** A mutex's word less HOST, of the owner and count given. @param {any} mutex
     * @param {any} owner @param {number} recursion */
    const mutexWord = (mutex, owner, recursion)=>{
        if (owner === null)
        {
            return mutex.abandoned ? MUTEX_WORD.ABANDONED : 0;
        }
        // One in its holder's chain (`acquire`) is the host's: the word names this process's
        // threads alone, and a release in the guest would leave it in the chain.
        const local = mutex.heldBefore !== undefined || owner.id >= MUTEX_WORD.LOCAL
            || owner.id <= 0 || recursion < 1 || recursion > MUTEX_WORD.RECURSION;
        mutex.hostOwner = local ? owner : null;
        mutex.hostDepth = local ? recursion : 0;
        return (local ? MUTEX_WORD.LOCAL << MUTEX_WORD.OWNER_SHIFT
            : (owner.id << MUTEX_WORD.OWNER_SHIFT) | recursion) >>> 0;
    };
    return {
        [SyncKind.EVENT]: {
            host: EVENT_WORD.HOST, size: 4, goes: always,
            initial: event=>(event.signalled ? EVENT_WORD.SIGNALLED : 0)
                | (event.manualReset ? EVENT_WORD.MANUAL : 0),
        },
        [SyncKind.MUTEX]: {
            host: MUTEX_WORD.HOST, size: 4,
            initial: mutex=>mutexWord(mutex, mutex.owner, mutex.recursion),
            owned: mutexWord,
            /** Its owner may have ended, and nobody told the word. */
            take: (word, mutex)=>{
                const id = word >>> MUTEX_WORD.OWNER_SHIFT;
                if (id !== 0 && id !== MUTEX_WORD.LOCAL && (threadById(id) ?? null) === null)
                {
                    mutex.abandoned = true;
                    memory.writeU32(mutex.word, MUTEX_WORD.HOST | MUTEX_WORD.ABANDONED);
                }
            },
            goes: word=>(word >>> MUTEX_WORD.OWNER_SHIFT === 0
                ? (word & MUTEX_WORD.RECURSION) === 0
                : word >>> MUTEX_WORD.OWNER_SHIFT !== MUTEX_WORD.LOCAL),
        },
        [SyncKind.SEMAPHORE]: {
            host: SEMAPHORE_WORD.HOST, size: SEMAPHORE_WORD.SIZE, goes: always,
            initial: semaphore=>{
                memory.writeU32(semaphore.word + 4, semaphore.maximum >>> 0);
                return semaphore.count << SEMAPHORE_WORD.COUNT_SHIFT;
            },
        },
    };
};

/** What the calls of other executors are told (`posts.rs`): where the handles' words lie, and of
 * two spans where its words do, the address of its first, its places and how many it has; the rows
 * of events and semaphores, how many handles have a word, and the lock's list (`sleeps.rs`). */
const POST_TABLES = 13;
const [EVENT_ROW, SEMAPHORE_ROW, HANDLED, LOCKED_BY] = [9, 10, 11, 12];

/** Words that lie one after another: the first's address and its word in the run's memory, how
 * many, and the kinds there with the most objects of each.
 * @typedef {{ from: number, at: number, count: number, kinds: [string, number][] }} Span */

/**
 * The rows of the kinds whose words lie in the run's memory (`owned.rs`), each told to `words`,
 * and what the calls of other executors are told of the spans, the mutexes' the second.
 * @param {import('../../../system/slot-rows.js').Run} run
 * @param {{ pin: (kind: string, where: Pinned) => void }} words
 * @param {{ at: number, count: number }} handles  the handles' words, by word
 * @param {Span[]} spans
 * @param {number} woken  whose lock the rows are under (`lock.rs`), by word
 * @returns {{ at: number, tables: number }}  what was placed, in bytes; the posts' part, by word
 */
// cold: once a process.
export function pinWords(run, words, handles, spans, woken){
    let room = POST_TABLES;
    for (const { count, kinds: here } of spans)
    {
        room += count;
        for (const [, most] of here)
        {
            room += ROW_WORDS + most;
        }
    }
    const placed = placeWords(run, room, 'owned');
    const first = placed.at / 4;
    const all = wordsAt(placed).fill(0);
    const reach = runWords(run);
    const kernel = schedKernelOf(run.memory);
    let next = first + POST_TABLES;
    all[0] = handles.at;
    all[HANDLED] = handles.count;
    all[LOCKED_BY] = woken;
    let told = 1;
    for (const { from, at, count, kinds: here } of spans)
    {
        const places = next;
        all.set([at, from, places, count], told);
        told += 4;
        next += count;
        for (const [kind, most] of here)
        {
            const row = next;
            if (kind !== SyncKind.MUTEX)
            {
                all[kind === SyncKind.EVENT ? EVENT_ROW : SEMAPHORE_ROW] = row;
            }
            all.set([at, places, kind === SyncKind.SEMAPHORE ? SEMAPHORE_WORD.HOST
                : EVENT_WORD.HOST, kind === SyncKind.MUTEX ? 1 : 0, row + ROW_WORDS, 0, 0, 0,
            woken],
            row - first);
            words.pin(kind, { from, at, places, row, kernel,
                read: index=>reach(index)[index] >>> 0 });
            next += ROW_WORDS + most;
        }
    }
    // cold: once a process.
    return { at: placed.at, tables: first };
}

/**
 * Where a kind's words lie in the run's memory, for the scheduler's Rust (`owned.rs`): the
 * first's address and its word there, the place of each that is waited for, the kind's row, and
 * how a word of the run's is read.
 * @typedef {{ from: number, at: number, places: number, row: number,
 *     read: (index: number) => number, kernel: import('./sched-kernel.js').SchedKernel }} Pinned
 */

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
        pinned: /** @type {Pinned | null} */ (null),
        /**
         * Words handed back to the guest, and taken by the host again; and the
         * calls on objects made with no slot left, each a crossing the guest
         * would have answered.
         */
        counts: { givenBack: 0, taken: 0, pastRoom: 0 },
    }]));
    /** The same in a list: a walk of a map makes its iterator. */
    const all = [...tables.values()];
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
        if (object.wordAt > 0)
        {
            const { kernel, row, read, at } = /** @type {Pinned} */ (tableOf(object).pinned);
            const was = read(object.wordAt);
            if ((was & KINDS[object.kind].host) !== 0)
            {
                return was;
            }
            const said = kernel.word_take(row, object.wordAt - at) >>> 0;
            KINDS[object.kind].take?.(said, object);
            return said;
        }
        if (object.hostKeeps)
        {
            return memory.readU32(object.word);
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
        const kind = KINDS[object.kind];
        const word = memory.readU32(object.word);
        if (!kind.goes(word))
        {
            return;
        }
        store(object, word & ~kind.host);
        const table = tableOf(object);
        object.hostKeeps = false;
        swapInto(table, object, --table.kept);
        table.counts.givenBack++;
    };

    /** What a mutex the host has says of itself. @param {any} mutex @param {any} owner
     * @param {number} recursion */
    const say = (mutex, owner, recursion)=>{
        take(mutex);
        store(mutex, MUTEX_WORD.HOST | /** @type {any} */ (KINDS[SyncKind.MUTEX]).owned(mutex, owner,
            recursion));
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
            /** Both at once, which is one write of its word. */
            held: {
                /** @this {any} @param {any} owner @param {number} recursion */
                value(owner, recursion){
                    say(this, owner, recursion);
                },
            },
            owner: {
                /** @this {any} */
                get(){
                    take(this);
                    const word = memory.readU32(this.word);
                    const id = word >>> MUTEX_WORD.OWNER_SHIFT;
                    if (id === 0 || id === MUTEX_WORD.LOCAL)
                    {
                        return id === 0 ? null : this.hostOwner;
                    }
                    const owner = threadById(id) ?? null;
                    owner === null && KINDS[SyncKind.MUTEX].take?.(word, this);
                    return owner;
                },
                /** @this {any} @param {any} value */
                set(value){
                    say(this, value, value === null ? 0 : this.recursion);
                },
            },
            recursion: {
                /** @this {any} */
                get(){
                    take(this);
                    const word = memory.readU32(this.word);
                    const id = word >>> MUTEX_WORD.OWNER_SHIFT;
                    return id === 0 ? 0 : id === MUTEX_WORD.LOCAL ? this.hostDepth
                        : word & MUTEX_WORD.RECURSION;
                },
                /** @this {any} @param {number} value */
                set(value){
                    say(this, this.owner, value);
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
        const { pinned } = table;
        table.used++;
        object.place = table.placed.push(object) - 1;
        const initial = kind.initial(object) >>> 0;
        if (pinned !== null)
        {
            const index = (object.word - pinned.from) / 4;
            object.wordAt = pinned.at + index;
            object.placeAt = pinned.places + index;
            // A mutex's owner is not in it as one waits for it (`waits.rs`).
            object.stateAt = object.kind === SyncKind.MUTEX ? 0 : object.wordAt;
            // Nobody's before, and nobody knows it yet.
            const goes = kind.goes(initial);
            memory.writeU32(object.word, goes ? initial : 0);
            Object.defineProperties(object, fields[object.kind]);
            object.waiters.placeMoved(object);
            // Somebody may wait for it already, or the host keep every word.
            if (detached || object.waiters.place > 0 || !goes)
            {
                take(object);
                goes || store(object, kind.host | initial);
            }
            return;
        }
        object.hostKeeps = true;
        swapInto(table, object, table.kept++);
        store(object, kind.host | initial);
        Object.defineProperties(object, fields[object.kind]);
        giveBack(object);
    };

    /** @param {any} object */
    const keeps = object=>(object.wordAt > 0
        ? (/** @type {Pinned} */ (tableOf(object).pinned).read(object.wordAt)
            & KINDS[object.kind].host) !== 0
        : object.hostKeeps === true);

    /** What a kind's row counted (`owned.rs`). @param {Pinned} pinned */
    // cold: a report.
    const ownedBy = ({ row, read })=>({ hostKeeps: read(row + KEEPS),
        taken: read(row + TAKEN), givenBack: read(row + GIVEN) });

    /** From the border down: one given back leaves the places before it as they are. */
    const giveBackAll = ()=>{
        for (let kind = 0; kind < all.length; kind++)
        {
            const table = all[kind];
            for (let at = table.kept - 1; at >= 0; at--)
            {
                giveBack(table.placed[at]);
            }
            if (table.pinned !== null && !detached)
            {
                table.pinned.kernel.words_back(table.pinned.row);
            }
        }
    };
    const giveBackKept = ()=>{
        const posted = posts();
        posted === null ? giveBackAll() : posted.whileEmpty(giveBackAll);
    };

    return {
        /** Told before `attach`. @param {string} kind @param {Pinned} where */
        pin(kind, where){
            /** @type {any} */ (tables.get(kind)).pinned = where;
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
            if (object.wordAt > 0)
            {
                const { kernel, row, at } = /** @type {Pinned} */ (table.pinned);
                kernel.word_forget(row, object.wordAt - at);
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
                // The host's from here on, and no word written or read: a process that ends has
                // made its objects plain (`settle` in `sync.js`), and they have none.
                for (let at = table.kept; at < table.placed.length; at++)
                {
                    table.placed[at].hostKeeps = true;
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
        diagnostics: ()=>Object.fromEntries([...tables].map(([kind, table])=>{
            const { taken, givenBack, hostKeeps } = table.pinned === null
                ? { taken: table.counts.taken, givenBack: table.counts.givenBack,
                    hostKeeps: table.kept } : ownedBy(table.pinned);
            return [kind, { words: table.used, slots: table.slots, hostKeeps, detached,
                givenBack, taken, pastRoom: table.counts.pastRoom }];
        })),
        /** Whether the host has an object's word now. @param {any} object */
        keeps,
    };
}
