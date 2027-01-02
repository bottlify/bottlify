/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The queues of waiters, kept in the run's memory by the scheduler's Rust (`sched-rust/waits.rs`):
 * an object somebody waits for has a place there while anybody does, and a thread while it waits.
 * Whoever says what an object is (`sync.js`) tells its state here as it moves (`told`), asks who
 * is handed it (`released`), and puts down what they took. An event or a semaphore with a word
 * the guest's code answers by has that for its state here too (`stateAt`), and nothing is told.
 */

import { bufferReaching } from '@bottlify/cellar';
import { KeptList } from '../../../system/kept-list.js';
import { runWords } from '../../../system/placed-words.js';
import { FLAG, PLACE, schedKernelOf } from './sched-kernel.js';

/** Words of an object's place, and of a thread's, whose links begin in it (`waits.rs`). */
const [KIND, STATE, FIRST, OWN_STATE, MOVED, OBJECT_WORDS] = [0, 1, 2, 4, 5, 8];
const [FLAGS, LINKS, TAKEN, OWN_FLAGS, SLOT, OWN_LINKS, THREAD_WORDS] = [0, 3, 4, 7, 8, 12, 32];
/** And of a link. */
const [THREAD, NEXT, LINK_WORDS] = [1, 3, 4];
const LINKS_INSIDE = (THREAD_WORDS - OWN_LINKS) / LINK_WORDS;
/** What is placed at a time. */
const CHUNK_WORDS = 1024;

/** An object's kind there, and its state. @typedef {{ kind: number,
 *     stateOf: (object: any, placeOf: (thread: any) => number) => number }} Told */
const SIGNALLED = 1;
const MANUAL = 2;
/** An event, and a timer, which behaves as one. @type {Told} */
const EVENT = { kind: 1, stateOf: object=>(object.signalled === true ? SIGNALLED : 0)
    | (object.manualReset ? MANUAL : 0) };
/** @type {Record<string, Told>} */
const TOLD = {
    event: EVENT,
    timer: EVENT,
    mutex: { kind: 2, stateOf: ({ owner }, placeOf)=>(owner === null ? 0 : placeOf(owner) || 1) },
    semaphore: { kind: 3, stateOf: object=>object.count * 2 },
    // Ended, and for every waiter, for good.
    thread: { kind: 1, stateOf: object=>MANUAL | (object.exitCode === null ? 0 : SIGNALLED) },
};

/** @typedef {ReturnType<typeof rowsOf>} Rows */

/** Who waits for an object: its queue as Rust keeps it, read where it lies as it is asked for. */
export class Waiters {
    constructor(){
        /** Its place while there is anyone, by word, and where that is; 0 otherwise. */
        this.place = 0;
        this.rows = /** @type {Rows | null} */ (null);
    }

    /** Its object has a word the guest answers by from here on, which may be its state, in the
     * place's own until now. @param {any} object */
    placeMoved({ stateAt, placeAt }){
        if (this.place > 0)
        {
            if (stateAt > 0)
            {
                /** @type {any} */ (this.rows).words()[this.place + STATE] = stateAt;
            }
            /** @type {any} */ (this.rows).reach(placeAt)[placeAt] = this.place;
        }
    }

    get count(){
        return this.list().length;
    }

    /** Whether anyone is: a place may stay while nobody is. */
    get any(){
        return this.place > 0
            && /** @type {Rows} */ (this.rows).words()[this.place + FIRST] !== 0;
    }

    /** @param {any} thread */
    has(thread){
        return this.list().includes(thread);
    }

    /** In the order they came: for a report, and for who ends. */
    list(){
        const at = this.rows;
        /** @type {any[]} */
        const threads = [];
        if (at !== null && this.place > 0)
        {
            const words = at.words();
            for (let link = words[this.place + FIRST]; link !== 0; link = words[link + NEXT])
            {
                const one = at.threadAt(words[link + THREAD]);
                threads.push(one instanceof Sleeper ? one.thread : one);
            }
        }
        return threads;
    }
}

/** The waiters of every object nobody has waited for yet: one for all, which is never added to. */
export const NOBODY = new Waiters();

/** A thread's wait: its place and what it waits on, kept with the thread for its next. */
class Wait {
    constructor(){
        this.place = 0;
        this.rows = /** @type {Rows | null} */ (null);
        /** Where its links are where they have a place of their own, in bytes; else 0. */
        this.apart = 0;
        this.objects = new KeptList();
        /** Whether a scheduler's queue has it, and says there that it is suspended. */
        this.seated = false;
    }
}

/** A thread another executor puts to sleep itself (`sleeps.rs`): a row of its own for that, and how
 * it is rung there. */
export class Sleeper {
    /** @param {any} thread @param {number} place @param {() => void} ring */
    constructor(thread, place, ring){
        this.thread = thread;
        this.place = place;
        this.ring = ring;
    }
}

/** @type {WeakMap<object, ReturnType<typeof rowsOf>>} */
const shared = new WeakMap();

/** The places of a run's memory: every process of this thread has its own there, since a thread of
 * one may wait for another's object. @param {import('../../../system/slot-rows.js').Run} run */
function rowsOf(run){
    const { memory } = run;
    const kernel = schedKernelOf(memory);
    let words = /** @type {Uint32Array} */ (new Uint32Array(0));
    /** @type {number[]} */
    const chunks = [];
    /** Free places by their size. @type {Record<number, KeptList<number>>} */
    const free = { [OBJECT_WORDS]: new KeptList(), [THREAD_WORDS]: new KeptList() };
    /** The threads that wait, each at the slot its place names, and the slots free among them. */
    const waiting = /** @type {any[]} */ ([]);
    const slots = /** @type {KeptList<number>} */ (new KeptList());
    /** @param {number} count  words @returns {number} bytes */
    const placed = count=>{
        const at = run.place(count * 4, { name: 'waits' });
        const buffer = bufferReaching(memory, at + count * 4);
        // One that reaches this far may be older than the one that reaches the rest.
        // cold: as room is made.
        if (buffer.byteLength > words.byteLength)
        {
            words = new Uint32Array(buffer);
        }
        words.fill(0, at / 4, at / 4 + count);
        return at;
    };
    /** @param {number} size @returns {number} */
    const take = size=>{
        const list = free[size];
        if (list.count === 0)
        {
            const at = placed(CHUNK_WORDS);
            chunks.push(at);
            for (let to = CHUNK_WORDS - size; to >= 0; to -= size)
            {
                list.push(at / 4 + to);
            }
        }
        const place = /** @type {number} */ (list.pop());
        words.fill(0, place, place + size);
        return place;
    };
    // cold: once a run.
    return {
        users: 0,
        /** How many wait that no scheduler's queue has. */
        seatless: 0,
        kernel,
        /** @param {any} thread @param {number} place */
        seat(thread, place){
            const slot = slots.count > 0 ? /** @type {number} */ (slots.pop()) : waiting.length;
            waiting[slot] = thread;
            words[place + SLOT] = slot;
        },
        /** @param {number} place */
        threadAt: place=>waiting[words[place + SLOT]],
        /** @param {number} place */
        unseat(place){
            waiting[words[place + SLOT]] = null;
            slots.push(words[place + SLOT]);
        },
        /** The list of the woken, by word. */
        woken: placed(CHUNK_WORDS) / 4,
        words: ()=>words,
        /** The words as far as `index`. */
        reach: runWords(run),
        take,
        placed,
        /** @param {number} at  bytes */
        give: at=>run.give(at),
        /** @param {number} size @param {number} place */
        back: (size, place)=>free[size].push(place),
        close(){
            run.give(this.woken * 4);
            chunks.forEach(at=>run.give(at)); // cold: as the run ends.
            shared.delete(memory);
        },
    };
}

const EVERY = ()=>true;

/** @param {import('../../../system/slot-rows.js').Run | undefined} run  where the queues lie:
 *     asked for at the first wait
 * @param {(object: any) => void} left  told of an object its last waiter left */
export function createWaitRows(run, left){
    /** @type {Rows | null} */
    let rows = null;
    const open = ()=>{
        if (rows === null)
        {
            if (run === undefined)
            {
                throw new Error('kernel: a thread waits with no run\'s memory to wait in');
            }
            rows = shared.get(run.memory) ?? rowsOf(run);
            shared.set(run.memory, rows);
            rows.users++;
        }
        return rows;
    };
    /** @param {any} thread */
    const placeOf = thread=>thread.wait?.place ?? 0;
    /** An object's state, where anyone waits for it. @param {any} object */
    const told = object=>{
        const { place, rows: at } = object.waiters;
        if (place > 0 && !(object.stateAt > 0))
        {
            at.words()[place + OWN_STATE] = TOLD[object.kind].stateOf(object, placeOf);
        }
    };
    /** The object's place, made where it has none. @param {any} object @param {Rows} at */
    const placed = (object, at)=>{
        // One's own once somebody waits for it.
        const queue = object.waiters !== NOBODY ? object.waiters : object.waiters = new Waiters();
        if (queue.place > 0 && queue.rows !== at)
        {
            throw new Error('kernel: an object is waited for in two runs\' memories');
        }
        if (queue.place === 0)
        {
            queue.rows = at;
            queue.place = at.take(OBJECT_WORDS);
            at.words()[queue.place + KIND] = TOLD[object.kind].kind;
            at.words()[queue.place + STATE] = object.stateAt > 0 ? object.stateAt
                : queue.place + OWN_STATE;
            if (object.placeAt > 0)
            {
                at.reach(object.placeAt)[object.placeAt] = queue.place;
            }
        }
        // Read, its word is the host's while it has a place: the guest's own code would change it
        // and tell nobody.
        object.stateAt > 0 && TOLD[object.kind].stateOf(object, placeOf);
        told(object);
        return queue.place;
    };
    /** Its place back, which nobody waits by: one with a word keeps it while it has the word, as
     * another executor may be about to wait for it there. @param {any} object */
    const unplace = object=>{
        const queue = object.waiters;
        queue.rows.back(OBJECT_WORDS, queue.place);
        queue.place = 0;
    };
    /** Objects the host itself waits for (`watch`). */
    const watching = /** @type {KeptList<any>} */ (new KeptList());
    /** @param {any} thread @param {Uint32Array} words  a thread with no seat in a scheduler's
     *     queue says it is suspended in its own place */
    const sayWhether = (thread, words)=>{
        words[thread.wait.place + OWN_FLAGS] = thread.suspendCount > 0 ? FLAG.SUSPENDED : 0;
    };

    const isSeated = (/** @type {any} */ thread)=>thread.seat?.place > 0;

    /** The same of each that waits for the object there. @param {number} place @param {Rows} at */
    const sayWhoIs = (place, at)=>{
        const words = at.words();
        for (let link = words[place + FIRST]; link !== 0; link = words[link + NEXT])
        {
            const one = at.threadAt(words[link + THREAD]);
            one instanceof Sleeper || sayWhether(one, words);
        }
    };
    /** @param {Rows} at @param {(thread: any, object: any) => void} hand */
    const handOut = (at, hand)=>{
        for (let place = at.kernel.woken_next(at.woken); place !== 0;
            place = at.kernel.woken_next(at.woken))
        {
            const thread = at.threadAt(place);
            if (thread instanceof Sleeper)
            {
                thread.ring();
                continue;
            }
            hand(thread, thread.wait.objects.items[at.words()[place + TAKEN]]);
        }
    };

    return {
        told,
        /**
         * @param {any} thread @param {any[]} objects @param {boolean} all
         * @param {(object: any) => boolean} [here]  those of them that have a queue here
         */
        begin(thread, objects, all, here = EVERY){
            const at = open();
            const wait = thread.wait ??= new Wait();
            wait.rows = at;
            wait.place = at.take(THREAD_WORDS);
            at.seat(thread, wait.place);
            for (let index = 0; index < objects.length; index++)
            {
                here(objects[index]) && wait.objects.push(objects[index]);
            }
            const { count, items } = wait.objects;
            if (count > LINKS_INSIDE)
            {
                wait.apart = at.placed(count * LINK_WORDS);
            }
            const links = wait.apart > 0 ? wait.apart / 4 : wait.place + OWN_LINKS;
            for (let index = 0; index < count; index++)
            {
                const object = items[index];
                at.words()[links + index * LINK_WORDS] = placed(object, at);
            }
            const words = at.words();
            words[wait.place + LINKS] = links;
            wait.seated = isSeated(thread);
            words[wait.place + FLAGS] = wait.seated ? thread.seat.place + PLACE.FLAGS
                : wait.place + OWN_FLAGS;
            at.seatless += wait.seated ? 0 : 1;
            sayWhether(thread, words);
            at.kernel.wait_begin(at.woken, wait.place, count, all ? 1 : 0);
        },
        /** Whether what it has just begun to wait for came meanwhile: another executor lets go of
         * an object by its word. @param {any} thread */
        missed(thread){
            const { place, rows: at, objects } = thread.wait;
            for (let index = 0; index < objects.count; index++)
            {
                // A mutex's owner is told, not read where it lies.
                told(objects.items[index]);
            }
            return at.kernel.wait_missed(at.woken, place) !== 0;
        },
        /** It waits for nothing any more, whoever ended that. @param {any} thread */
        over(thread){
            const { wait } = thread;
            if (wait === undefined || wait.place === 0)
            {
                return;
            }
            const at = wait.rows;
            at.kernel.wait_over(at.woken, wait.place);
            at.seatless -= wait.seated ? 0 : 1;
            at.unseat(wait.place);
            at.back(THREAD_WORDS, wait.place);
            wait.place = 0;
            if (wait.apart > 0)
            {
                at.give(wait.apart);
                wait.apart = 0;
            }
            while (wait.objects.count > 0)
            {
                const object = wait.objects.pop();
                const queue = object.waiters;
                // One named twice in the set has left already.
                if (queue.place > 0 && at.words()[queue.place + FIRST] === 0
                    && !(object.watchers?.length > 0))
                {
                    object.placeAt > 0 || unplace(object);
                    left(object);
                }
                else
                {
                    // A mutex of its own is no longer known by its place.
                    told(object);
                }
            }
        },
        /**
         * What can be taken of an object whose state moved, to those who wait for it, in their
         * order. @param {any} object
         * @param {(thread: any, object: any) => void} hand  puts down what it took, and wakes it
         * @returns {number} how many
         */
        released(object, hand){
            const { place, rows: at } = object.waiters;
            if (place === 0)
            {
                return 0;
            }
            told(object);
            at.seatless > 0 && sayWhoIs(place, at);
            const count = at.kernel.released(at.woken, place);
            handOut(at, hand);
            return count;
        },
        /** One that waits looks again. @param {any} thread
         * @param {(thread: any, object: any) => void} hand @returns {boolean} */
        again(thread, hand){
            if (placeOf(thread) === 0)
            {
                return false;
            }
            const at = thread.wait.rows;
            sayWhether(thread, at.words());
            const handed = at.kernel.wait_again(at.woken, thread.wait.place) !== 0;
            handOut(at, hand);
            return handed;
        },
        /** Keeps a place for an object the host itself waits for, where what was posted of it is
         * seen. @param {any} object */
        watch(object){
            watching.has(object) || watching.push(object);
            placed(object, open());
        },
        /** @param {any} object */
        unwatch(object){
            watching.remove(object);
            const { place, rows: at } = object.waiters;
            place > 0 && !(object.placeAt > 0) && at.words()[place + FIRST] === 0
                && unplace(object);
        },
        /** The word its state is in is the program's no more: a place of its own goes on with it.
         * @param {any} object */
        keepState(object){
            const { place, rows: at } = object.waiters;
            const gone = place > 0 && at.kernel.place_free(at.woken, place, object.placeAt) === 1;
            object.stateAt = 0;
            object.placeAt = 0;
            if (gone)
            {
                unplace(object);
            }
            else if (place > 0)
            {
                at.words()[place + STATE] = place + OWN_STATE;
                told(object);
            }
        },
        /**
         * Does what other executors posted (`cpu/internal/posts.js`).
         *
         * @param {number} ring @param {number} tables  by word
         * @param {(thread: any, object: any) => void} hand
         * @param {(object: any) => void} moved  told of each watched that was set
         * @returns {number} as the ring's taker answers
         */
        posted(ring, tables, hand, moved){
            const at = open();
            const did = at.kernel.posts_take(ring, tables, at.woken);
            handOut(at, hand);
            // From the last: one that was set is watched no more.
            for (let index = watching.count - 1; index >= 0; index--)
            {
                const object = watching.items[index];
                at.words()[object.waiters.place + MOVED] !== 0 && moved(object);
            }
            return did;
        },
        /** @param {any} thread  one of a scheduler's queue @param {() => void} ring
         * @returns {Sleeper} */
        sleeper(thread, ring){
            const at = open();
            const place = at.take(THREAD_WORDS);
            const sleeper = new Sleeper(thread, place, ring);
            at.seat(sleeper, place);
            at.words()[place + LINKS] = place + OWN_LINKS;
            at.words()[place + FLAGS] = thread.seat.place + PLACE.FLAGS;
            return sleeper;
        },
        /** Its executor is lost: it is in no queue any more. @param {Sleeper} sleeper */
        sleeperOver({ place }){
            const at = open();
            at.kernel.sleep_over(at.woken, place);
        },
        /** Its thread was ended, and its executor may not know yet. @param {Sleeper} sleeper */
        sleeperEnded({ place }){
            const at = open();
            at.kernel.sleeper_ended(at.woken, place);
        },
        /** It sleeps there no more, nor will. @param {Sleeper} sleeper */
        unsleeper({ place }){
            const at = open();
            at.kernel.sleep_over(at.woken, place);
            at.unseat(place);
            at.back(THREAD_WORDS, place);
        },
        /** What the queues' lock goes by (`lock.rs`), by word. */
        woken: ()=>open().woken,
        close(){
            watching.clear();
            if (rows !== null && --rows.users === 0)
            {
                rows.close();
            }
            rows = null;
        },
    };
}
