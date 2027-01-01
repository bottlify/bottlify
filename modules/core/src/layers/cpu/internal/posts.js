/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Calls into the host whose answer is known before they are made: ReleaseSemaphore and SetEvent of
 * an object somebody waits for. An executor leaves the call in a ring, rings the process and goes
 * on with its thread: asked and waited for, they took 6.5 s of three minutes of System Shock.
 */
/*
 * The process's thread takes what is there before it answers any other call and before it chooses
 * a thread, so nobody has the host's answer from before one. Nor the guest's own code's: an
 * object's word goes back to it only while the ring is empty and shut (`whileEmpty`), one that
 * posts looks at the word once its place in the ring is its own, and of an object the host keeps
 * the guest says nothing while the word past the handles' is set (`FLAG`).
 */

import { openWords } from '@bottlify/cellar';

/** What is posted. */
export const Posted = Object.freeze({ NOTHING: 0, SEMAPHORE: 1, EVENT: 2 });

const ENTRIES = 256;
/** Left free, as several executors may find room at once. */
const SPARE = 32;
const TRAPS = 8;
/** The next place to take and to read, its lowest bit of the first the ring being shut; what
 * is posted of semaphores' counts; how many traps are told of; where the handles' words lie. */
const [TAIL, HEAD, OUT, COUNT, HANDLES, TRAP] = [0, 1, 2, 3, 4, 5];
const ENTRY = TRAP + TRAPS * 2;
/** An entry: its turn plus one once it is written, and the call. */
const [TURN, KIND, HANDLE, AMOUNT, WIDTH] = [0, 1, 2, 3, 4];
const SHUT = 1;
/** A turn as it is kept, 31 bits of a word that has one more. @param {number} turn */
const turnOf = turn=>turn << 1 >> 1;
/** What an entry's turn says once it is written, never the zero of a new one.
 * @param {number} turn */
const writtenAt = turn=>(turn & 0x3fffffff) + 1;
const NONE = -0x80000000;
/** How long a place claimed is waited for before its executor is taken for gone, ms. */
const GONE_MS = 1000;
export const POST_WORDS = ENTRY + ENTRIES * WIDTH;

/** Handles with a word of their own, and what a handle's word and an object's say: as
 * `win32/kernel32/sync-guest.js` and `kernel/internal/sync-words.js` have them. */
const HANDLE_WORDS = 0x4000;
/** Where the word is, past the handles', that says something is posted. */
export const FLAG = HANDLE_WORDS * 4;
const [EVENT_TAG, SEMAPHORE_TAG] = [1, 3];
const [EVENT_HOST, SEMAPHORE_HOST] = [0x80, 1];

/**
 * @param {import('../../../system/placed-words.js').PlacedWords} placed
 * @param {() => void} [beforeClaim]  for a test: called between a look at the ring and its claim
 */
export function openPosts(placed, beforeClaim){
    const { view } = openWords(placed);
    /** What a call's trap does. @type {((args: number[]) => unknown)[]} */
    const handlers = [];
    const args = [0, 0, 0];
    let done = 0;
    /** Writes a word of the guest's memory, here. @type {(at: number, value: number) => void} */
    let store = ()=>{};
    const unflag = ()=>store((view[HANDLES] >>> 0) + FLAG, 0);

    /** A place in the ring, `NONE` while it is shut or has little room. */
    const claim = ()=>{
        for (;;)
        {
            const tail = Atomics.load(view, TAIL);
            if ((tail & SHUT) !== 0
                || turnOf((tail >> 1) - Atomics.load(view, HEAD)) >= ENTRIES - SPARE)
            {
                return NONE;
            }
            beforeClaim?.();
            if (Atomics.compareExchange(view, TAIL, tail, tail + 2 | 0) === tail)
            {
                return tail >> 1;
            }
        }
    };
    /** @param {number} turn @param {number} kind @param {number} handle @param {number} amount */
    const publish = (turn, kind, handle, amount)=>{
        const at = ENTRY + (turn & ENTRIES - 1) * WIDTH;
        view[at + KIND] = kind;
        view[at + HANDLE] = handle;
        view[at + AMOUNT] = amount;
        Atomics.store(view, at + TURN, writtenAt(turn));
    };
    /**
     * Whether the host's answer is the one known: the host keeps the object, as it does while
     * somebody is queued for it, and a semaphore has the room.
     *
     * @param {number} kind @param {number} handle @param {number} amount
     * @param {(at: number) => number} word  a word of the guest's memory
     */
    const known = (kind, handle, amount, word)=>{
        const said = word((view[HANDLES] >>> 0) + (handle >>> 2) * 4) >>> 0;
        if (kind === Posted.EVENT)
        {
            return said >= 4 && (said & 3) === EVENT_TAG
                && (word(said - EVENT_TAG) & EVENT_HOST) !== 0;
        }
        if (said < 4 || (said & 3) !== SEMAPHORE_TAG)
        {
            return false;
        }
        const at = said - SEMAPHORE_TAG;
        // Added first and the count read after: the process adds to the count before it takes
        // from this, so what is posted is never missed by both.
        const posted = Atomics.add(view, OUT, amount) + amount;
        const state = word(at) >>> 0;
        if ((state & SEMAPHORE_HOST) !== 0 && (state >>> 1) + posted <= word(at + 4) >>> 0)
        {
            return true;
        }
        Atomics.sub(view, OUT, amount);
        return false;
    };

    /** Whether the entry at `at` is written: it is claimed, and that is a few instructions off,
     * but where its executor went in the midst. @param {number} at @param {number} turn */
    const written = (at, turn)=>{
        const wanted = writtenAt(turn);
        for (let looks = 1, since = 0; Atomics.load(view, at + TURN) !== wanted; looks++)
        {
            if ((looks & 0xffff) === 0)
            {
                since ||= performance.now();
                if (performance.now() - since > GONE_MS)
                {
                    return false;
                }
            }
        }
        return true;
    };

    // cold: once an executor.
    return {
        placed,
        /** What the trap numbered `id` posts, and what does it here; the process's alone.
         * @param {number} id @param {'semaphore' | 'event'} posted
         * @param {number} handles  where the handles' words lie
         * @param {(at: number, value: number) => void} write  a word of the guest's memory
         * @param {(args: number[]) => unknown} handler */
        serves(id, posted, handles, write, handler){
            store = write;
            const kind = posted === 'event' ? Posted.EVENT : Posted.SEMAPHORE;
            const count = view[COUNT];
            if (count >= TRAPS)
            {
                return;
            }
            handlers[kind] = handler;
            view[HANDLES] = handles | 0;
            view[TRAP + count * 2] = id;
            view[TRAP + count * 2 + 1] = kind;
            Atomics.store(view, COUNT, count + 1);
        },
        /** What the trap `id` posts, `NOTHING` for nearly all. @param {number} id */
        kindOf(id){
            const count = Atomics.load(view, COUNT);
            for (let at = 0; at < count; at++)
            {
                if (view[TRAP + at * 2] === id)
                {
                    return view[TRAP + at * 2 + 1];
                }
            }
            return Posted.NOTHING;
        },
        /**
         * Posts a call, from another executor. False where the host is to be asked.
         *
         * @param {number} kind @param {number} handle @param {number} amount  a semaphore's
         * @param {(at: number) => number} word  a word of the guest's memory
         * @param {(at: number, value: number) => void} write  the same written
         */
        post(kind, handle, amount, word, write){
            if (handle >>> 2 >= HANDLE_WORDS || kind === Posted.SEMAPHORE
                && !(amount > 0 && amount < 0x10000))
            {
                return false;
            }
            const turn = claim();
            if (turn === NONE)
            {
                return false;
            }
            const taken = known(kind, handle, amount, word);
            // Before this call is over: the next to ask, told of it past the host, asks the host.
            taken && write((view[HANDLES] >>> 0) + FLAG, 1);
            publish(turn, taken ? kind : Posted.NOTHING, handle, amount);
            return taken;
        },
        /** How many were done so far. */
        done: ()=>done,
        /** Whether there is any to take: one look at two words. */
        waiting: ()=>view[HEAD] !== Atomics.load(view, TAIL) >> 1,
        /** Does those there are, in their order, and how many: the process's thread alone. */
        take(){
            let did = 0;
            for (let head = view[HEAD]; head !== Atomics.load(view, TAIL) >> 1;
                head = view[HEAD])
            {
                const at = ENTRY + (head & ENTRIES - 1) * WIDTH;
                const kind = written(at, head) ? view[at + KIND] : Posted.NOTHING;
                args[0] = view[at + HANDLE];
                args[1] = view[at + AMOUNT];
                // Off the ring first: what it does may take the rest.
                Atomics.store(view, HEAD, turnOf(head + 1));
                if (kind === Posted.NOTHING)
                {
                    continue;
                }
                const amount = args[1];
                handlers[kind](args);
                kind === Posted.SEMAPHORE && Atomics.sub(view, OUT, amount);
                did++;
            }
            done += did;
            did > 0 && this.whileEmpty(unflag);
            return did;
        },
        /**
         * Runs `work` with the ring empty and shut to all: nothing is posted until it is over.
         * Not run where there is something in it. @param {() => void} work
         */
        whileEmpty(work){
            const empty = view[HEAD] << 1;
            if (Atomics.compareExchange(view, TAIL, empty, empty | SHUT) !== empty)
            {
                return false;
            }
            try
            {
                work();
            }
            finally
            {
                Atomics.store(view, TAIL, empty);
            }
            return true;
        },
    };
}
