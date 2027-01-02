/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the executors of one process know together about translated code, in
 * shared memory: which of them hold code on each page, and the stores into code
 * each has met.
 *
 * The page flags are the process's (`executorLayout`), so a store on any
 * executor into a page where any executor has code is found -- by the store's
 * own check, an interpreter's, or the host writing. What it found has to reach
 * every executor's translations, not only the finder's: the finder drops its
 * own and marks the page for every other, each of which looks at its next slice
 * and drops theirs. A page keeps its flag while any executor still holds code
 * there: one executor dropping its regions does not unmark another's.
 *
 * A page is marked or it is not, however often it is written: a program that
 * loads writes a few tens of pages by the million (Doom 3: 1.6 million stores,
 * 31 pages in any 4096 of them), and a journal of stores lapped the executor
 * asleep meanwhile, which then had to doubt all of its code.
 *
 * Beside them, what one executor learns of the process that changes how every
 * executor translates: the pages of the threads' stacks, which only the
 * process's own executor is told of, and the switches a runtime flips once
 * for good (`SharedSwitch`) -- the process's translations are one, and an
 * executor that went on compiling the other way would keep the hazard the
 * switch was flipped for. And which executor relinks now: one at a time, so the
 * others take its modules as it made them. And which stored modules executors run whole, so
 * that one wanting a few regions of such a module takes it whole too: V8 keeps one compiled code
 * for the same bytes in every worker of a process, and regions cut out of them are other bytes.
 */

import { Tables } from './layout.js';

const PAGES = Tables.PAGE_FLAGS_SIZE;
/** Unchecked stack pages, one bit per absolute page below 4 GiB. */
const STACK_WORDS = PAGES / 32;
/** The head, by word: which executors opened the record (READERS), the
 * switches flipped, who relinks, the relinks stored, the 4 GiB block of code whose pages the
 * record is of, plus one, when the window of the entered bytes began, and the page being let
 * go, plus one, with the executor that does past `LEAVER`'s bits; how often the program came to code
 * of its last run there was no room for (`known-code.js`). */
const READERS = 0, SWITCHES = 1, RELINKER = 2, RELINKS = 3, BLOCK = 4, WINDOW = 5, LEAVING = 6,
    NO_ROOM = 7;
const STACKS_AT = 64;
/** Looks at the page being let go before one that would let go too, or that holds the page,
 * goes on: it takes a few instructions, of a thread the host may have put off or ended. */
const LEAVING_TRIES = 1 << 16, HOLD_TRIES = 1 << 26;
/** The bits a page's number plus one takes there. */
const LEAVER = 21, LEFT_PAGE = (1 << LEAVER) - 1;
/** The marks of the regions executors are forming (`markForming`), four words each: the
 * candidate's key, low and high, its executor and when, in milliseconds of the wall clock. */
const FORMING_SLOTS = 2048;
const FORMING_AT = STACKS_AT + STACK_WORDS * 4;
/**
 * An executor's marks: a bit for each page of the block written since it looked, and over them,
 * a bit for each word below that has one, the levels up to a single word: where each level
 * begins, the pages first.
 */
const WRITTEN = 0, WORDS = PAGES / 32, GROUPS = WORDS + PAGES / 1024,
    TOP = GROUPS + PAGES / 32768;
const MARKS_BYTES = Math.ceil((TOP + 1) * 4 / 64) * 64;
/** What an executor has of its own: its marks, and a bit for each page it holds code on. */
const OWN_BYTES = MARKS_BYTES + WORDS * 4;
/**
 * The stored modules run whole (`holdModule`): places of four words - a key's hash, low and
 * high, the executors that run it as bits, and the one that pays for its code, plus one - in
 * groups a key's hash picks; a module whose group is full is not kept here. Before them a word
 * that says which executor writes there, plus one.
 */
const MODULE_PLACES = 2048, MODULE_WAYS = 8;
const MODULES_AT = FORMING_AT + FORMING_SLOTS * 16;
/** By executor, the KB of code it has waiting for the program (`known-code.js`). */
const AHEAD_AT = MODULES_AT + 64 + MODULE_PLACES * 16;
const MARKS_AT = AHEAD_AT + 32 * 4;
/** Tries at that word before a change is given up: it is held for a few loads and stores, by a
 * thread the host may have put off, or one that ended there. */
const MODULE_TRIES = 1 << 16;

/** Bytes the record takes, from where the host places it, for a process of so many executors.
 * @param {number} executors */
export const sharedCodeBytes = executors=>MARKS_AT + executors * OWN_BYTES;

/** The two words of the hash `hashKey` took last: a pair made for each was garbage a second
 * for each module held. */
const keyHash = new Int32Array(2);
/** Takes a store key's hash into `keyHash`. @param {string} key */
function hashKey(key){
    let low = 0x811c9dc5, high = 0x9e3779b9;
    for (let i = 0; i < key.length; i++)
    {
        low = Math.imul(low ^ key.charCodeAt(i), 0x01000193);
        high = Math.imul(high ^ key.charCodeAt(i), 0x85ebca6b) ^ high >>> 13;
    }
    keyHash[0] = low;
    keyHash[1] = high;
}

/** The lowest bit of a word that has one. @param {number} word */
const lowest = word=>31 - Math.clz32(word & -word);

/**
 * What a runtime switches to for good and every executor of the process with it:
 * stores through esp tested (code was translated on a stack page), reads tested
 * (the program reached a page it cannot read), the frame table read (a host mapped
 * it past what flat addressing finds), a thread's stack that
 * does not lie at its place in the run (`stackAstray`), or memory past the run's reach, which only
 * the executor that mapped it was told of (`pastRun`).
 */
export const SharedSwitch = Object.freeze({ STACKS_TESTED: 1, READS_CHECKED: 2,
    FRAMES_MAPPED: 4, STACK_ASTRAY: 16, PAST_RUN: 32 });

/**
 * The shared record at `at` of `memory` (a multiple of 64), as executor `index` (below 32) sees
 * it, whose code lies in the 4 GiB block from `codeBase`.
 *
 * @param {WebAssembly.Memory} memory @param {number} at @param {number} index
 * @param {number} [codeBase]
 */
export function createSharedCode(memory, at, index, codeBase = 0){
    if (!(index >= 0 && index < 32) || at % 64 !== 0)
    {
        throw new Error(`shared code: executor ${index} at ${at}`);
    }
    const head = new Int32Array(memory.buffer, at, 16);
    // Every mark is read and written sixteen bits at a time: what an atomic operation answers of a
    // whole word is an object in Chrome where it is past 2^30 (12 bytes), as bitmaps are; node's
    // small integers have 32 bits, so no test there sees it.
    const stacks = new Uint16Array(memory.buffer, at + STACKS_AT, STACK_WORDS * 2);
    const marks = new Int32Array(memory.buffer, at + FORMING_AT, FORMING_SLOTS * 4);
    /** A key's slot, its first word. @param {number} key */
    const markAt = key=>(Math.imul((key | 0) ^ Math.floor(key / 2 ** 32), 0x9e3779b1) >>> 21) * 4;
    const bit = 1 << index;
    /** By executor that opened the record, its marks. @type {Uint16Array[]} */
    const written = [];
    /** @param {number} reader */
    const marksOf = reader=>(written[reader] ??= new Uint16Array(memory.buffer,
        at + MARKS_AT + reader * OWN_BYTES, (TOP + 1) * 2));
    const own = marksOf(index);
    /** By executor, the pages it holds code on, a bit each. @type {Uint16Array[]} */
    const holders = [];
    /** @param {number} reader */
    const heldBy = reader=>(holders[reader] ??= new Uint16Array(memory.buffer,
        at + MARKS_AT + reader * OWN_BYTES + MARKS_BYTES, WORDS * 2));
    const held = heldBy(index);
    /** Whether another executor holds code on the page. @param {number} page */
    const heldElsewhere = page=>{
        for (let others = Atomics.load(head, READERS) & ~bit; others !== 0;
            others &= others - 1)
        {
            if ((Atomics.load(heldBy(lowest(others)), page >>> 4) & 1 << (page & 15)) !== 0)
            {
                return true;
            }
        }
        return false;
    };
    const block = codeBase / 2 ** 32 + 1;
    const opened = Atomics.compareExchange(head, BLOCK, 0, block);
    if (opened !== 0 && opened !== block)
    {
        // Two blocks' pages would share their numbers here.
        throw new Error(`shared code: a record of block ${opened - 1}, opened for ${block - 1}:`
            + ' a process of several executors has one block of code');
    }
    const writer = new Int32Array(memory.buffer, at + MODULES_AT, 1);
    const modules = new Int32Array(memory.buffer, at + MODULES_AT + 64, MODULE_PLACES * 4);
    /** The change made with no other executor writing there; `otherwise` where none could be.
     * @template T @param {() => T} change @param {T} otherwise */
    const alone = (change, otherwise)=>{
        for (let tries = 0; Atomics.compareExchange(writer, 0, 0, index + 1) !== 0; tries++)
        {
            if (tries === MODULE_TRIES)
            {
                return otherwise;
            }
        }
        try
        {
            return change();
        }
        finally
        {
            Atomics.store(writer, 0, 0);
        }
    };
    /** Where a key's place is, or a free one with `free`; -1 for none.
     * @param {string} key @param {boolean} [free] */
    const placeOf = (key, free = false)=>{
        hashKey(key);
        const low = keyHash[0], high = keyHash[1];
        const group = (low >>> 0) % (MODULE_PLACES / MODULE_WAYS) * MODULE_WAYS * 4;
        let empty = -1;
        for (let place = group; place < group + MODULE_WAYS * 4; place += 4)
        {
            const by = Atomics.load(modules, place + 2);
            if (by !== 0 && Atomics.load(modules, place) === low
                && Atomics.load(modules, place + 1) === high)
            {
                return place;
            }
            empty = by === 0 && empty < 0 ? place : empty;
        }
        if (free && empty >= 0)
        {
            modules[empty] = low;
            modules[empty + 1] = high;
            Atomics.store(modules, empty + 3, 0);
        }
        return free ? empty : -1;
    };
    const ahead = new Int32Array(memory.buffer, at + AHEAD_AT, 32);
    /** An executor's worker ended: it lets no page go and writes no module's place, holds no
     * page, runs none of its modules any more, pays for none and has none waiting.
     * @param {number} gone */
    const executorGone = gone=>{
        Atomics.store(ahead, gone, 0);
        const leaving = Atomics.load(head, LEAVING);
        if (leaving !== 0 && leaving >>> LEAVER === gone)
        {
            Atomics.compareExchange(head, LEAVING, leaving, 0);
        }
        heldBy(gone).fill(0);
        Atomics.compareExchange(writer, 0, gone + 1, 0);
        for (let place = 0; place < modules.length; place += 4)
        {
            Atomics.compareExchange(modules, place + 3, gone + 1, 0);
            Atomics.and(modules, place + 2, ~(1 << gone));
        }
    };
    // One opened in the place of an executor that ended.
    executorGone(index);
    // What was written before this executor existed reaches no code of its own.
    Atomics.or(head, READERS, bit);
    /** Of a diagnostics build: the stores told the others, the marks that were new to a reader,
     * the looks that found some and the pages they found. */
    const counts = { stores: 0, marked: 0, looks: 0, pages: 0 };
    /**
     * Marks pages, `bits` of the sixteen from `half` * 16, among a reader's marks. Their word is
     * changed always, never first looked at for the bits: the change is what puts this thread's
     * store before it, which else could still wait to land while the reader takes the bits and
     * reads the bytes before it. The levels above are set only where not set yet: the reader
     * takes them before the word.
     * @param {number} other  the reader @param {number} half @param {number} bits
     */
    const markHalf = (other, half, bits)=>{
        const reader = marksOf(other);
        const before = Atomics.or(reader, WRITTEN * 2 + half, bits);
        const word = half >>> 1;
        raise(reader, WORDS, word);
        raise(reader, GROUPS, word >>> 5);
        raise(reader, TOP, word >>> 10);
        return before;
    };
    /** The pages marked in the thirty-two words of `place`, handed to `apply`: how many.
     * @param {number} place @param {(page: number) => void} apply */
    const takeWords = (place, apply)=>{
        let read = 0;
        for (let w = 0; w < 2; w++)
        {
            for (let words = taken(own, (WORDS + place) * 2 + w); words !== 0; words &= words - 1)
            {
                const half = (place * 32 + w * 16 + lowest(words)) * 2;
                for (let h = half; h < half + 2; h++)
                {
                    for (let bits = taken(own, WRITTEN * 2 + h); bits !== 0; bits &= bits - 1)
                    {
                        apply(h * 16 + lowest(bits));
                        read++;
                    }
                }
            }
        }
        return read;
    };
    return {
        index,
        /** What went through the marks (`counts`). */
        counts: ()=>({ ...counts }),
        /**
         * This executor holds code on the page. One letting it go that did not see so still
         * clears its flag: waited for, before the page is marked.
         * @param {number} page
         */
        hold(page){
            Atomics.or(held, page >>> 4, 1 << (page & 15));
            let tries = 0;
            while ((Atomics.load(head, LEAVING) & LEFT_PAGE) === page + 1 && tries < HOLD_TRIES)
            {
                tries++;
            }
        },
        /**
         * Begins letting code on the page go, one executor at a time, till `left`: who else
         * holds the page is asked and its flag cleared with no `hold` in between. False where
         * another does not end: the flag then stays, which costs a look and loses nothing.
         * @param {number} page
         */
        leaving(page){
            for (let tries = 0; tries < LEAVING_TRIES; tries++)
            {
                if (Atomics.compareExchange(head, LEAVING, 0, page + 1 | index << LEAVER) === 0)
                {
                    return true;
                }
            }
            return false;
        },
        left(){
            Atomics.store(head, LEAVING, 0);
        },
        heldElsewhere,
        /**
         * Pages `first` to `last` hold a thread's stack.
         * @param {number} first @param {number} last
         */
        noteStack(first, last){
            for (let page = first; page <= last; page++)
            {
                Atomics.or(stacks, page >>> 4, 1 << (page & 15));
            }
        },
        /** Where the bits of the stacks' pages lie, for a translator to read. */
        stacksAt: at + STACKS_AT,
        /** Whether the page holds a thread's stack. @param {number} page */
        onStack: page=>(Atomics.load(stacks, page >>> 4) & 1 << (page & 15)) !== 0,
        /**
         * The first page from `page` to `last` that holds a thread's stack, or `last + 1`.
         * @param {number} page @param {number} last
         */
        stackFrom(page, last){
            for (let half = page >>> 4; half <= last >>> 4; half++)
            {
                const from = half === page >>> 4 ? page & 15 : 0;
                // Plain, as `writtenFrom`'s: told of by an atomic load before it.
                const bits = stacks[half] & -1 << from;
                if (bits !== 0)
                {
                    return Math.min(half * 16 + lowest(bits), last + 1);
                }
            }
            return last + 1;
        },
        /** Flips switches for every executor (`SharedSwitch`). @param {number} bits */
        raise(bits){
            Atomics.or(head, SWITCHES, bits);
        },
        /** Where the switches lie, and the word that says this executor has marks to take. */
        switchesAt: at + SWITCHES * 4,
        marksAt: at + MARKS_AT + index * OWN_BYTES + TOP * 4,
        /** The switches flipped so far. */
        switches: ()=>Atomics.load(head, SWITCHES),
        /**
         * The process's one relink, taken for this executor: whether it has it. The others
         * wait for it and take what it relinked (`relinkedElsewhere`) rather than relink
         * the same code into modules of other bytes.
         */
        claimRelink(){
            const holder = Atomics.compareExchange(head, RELINKER, 0, index + 1);
            return holder === 0 || holder === index + 1;
        },
        /** The process's relink given back, where this executor has it. */
        releaseRelink(){
            Atomics.compareExchange(head, RELINKER, index + 1, 0);
        },
        /** A relink is over, its records in the store for the others to take, where there is one:
         * `relinksStored` now. */
        relinkStored: ()=>Atomics.add(head, RELINKS, 1) + 1,
        /**
         * This executor forms the region at a candidate's key (`keyOf`) and puts its record:
         * another that misses the same key leaves it to this one (`formingElsewhere`). A
         * slot taken by another key loses the mark; the region is then formed twice.
         * @param {number} key
         */
        markForming(key){
            const slot = markAt(key);
            Atomics.store(marks, slot, key | 0);
            Atomics.store(marks, slot + 1, Math.floor(key / 2 ** 32));
            Atomics.store(marks, slot + 2, index + 1);
            Atomics.store(marks, slot + 3, Date.now() % 2 ** 31);
        },
        /**
         * Whether another executor marked the key within the last `ms` milliseconds.
         * @param {number} key @param {number} ms
         */
        formingElsewhere(key, ms){
            const slot = markAt(key);
            const by = Atomics.load(marks, slot + 2);
            return by !== 0 && by !== index + 1 && Atomics.load(marks, slot) === (key | 0)
                && Atomics.load(marks, slot + 1) === Math.floor(key / 2 ** 32)
                && (Date.now() - Atomics.load(marks, slot + 3) + 2 ** 31) % 2 ** 31 < ms;
        },
        /**
         * Whether the window of the entered bytes (`entered.js`) that began `ms` ago or more is
         * this executor's to end: the next begins, and no other ends it. The first to ask
         * begins one.
         * @param {number} ms
         */
        endWindow(ms){
            const now = Date.now() % 2 ** 31 || 1;
            const began = Atomics.load(head, WINDOW);
            return (began === 0 || (now - began + 2 ** 31) % 2 ** 31 >= ms)
                && Atomics.compareExchange(head, WINDOW, began, now) === began && began !== 0;
        },
        /**
         * This executor runs the stored module of this key whole, from now to `dropModule`:
         * `paid` where another pays for its code already, `pays` where this one does now, null
         * where there is no room to say so.
         * @param {string} key @returns {'paid' | 'pays' | null}
         */
        holdModule: key=>alone(()=>{
            const place = placeOf(key, true);
            if (place < 0)
            {
                return null;
            }
            Atomics.or(modules, place + 2, bit);
            const payer = Atomics.compareExchange(modules, place + 3, 0, index + 1);
            return payer === 0 || payer === index + 1 ? 'pays' : 'paid';
        }, null),
        /** Whether this executor pays for a module it holds from now on, the one that did having
         * dropped it. @param {string} key */
        payForModule(key){
            const place = placeOf(key);
            return place >= 0
                && Atomics.compareExchange(modules, place + 3, 0, index + 1) === 0;
        },
        /** This executor runs it no more. @param {string} key */
        dropModule(key){
            const place = placeOf(key);
            if (place >= 0)
            {
                Atomics.compareExchange(modules, place + 3, index + 1, 0);
                Atomics.and(modules, place + 2, ~bit);
            }
        },
        /** What an executor whose worker ended held (`dropModule`). */
        executorGone,
        /** Whether another executor runs the stored module of this key whole.
         * @param {string} key */
        moduleElsewhere(key){
            const place = placeOf(key);
            return place >= 0 && (Atomics.load(modules, place + 2) & ~bit) !== 0;
        },
        /** Relinks whose records are in the store, of every executor: a count that moves. */
        relinksStored: ()=>Atomics.load(head, RELINKS),
        /**
         * This executor holds no more code on the page: whether any other still does.
         * @param {number} page
         */
        release(page){
            Atomics.and(held, page >>> 4, ~(1 << (page & 15)) & 0xffff);
            return heldElsewhere(page);
        },
        /**
         * A store into code this executor met, for the others: the pages it reached, `first` to
         * `last` of the block, each marked for who holds code on it. Asked after the store.
         *
         * @param {number} first @param {number} last
         */
        mark(first, last){
            counts.stores++;
            // Who reads is asked by a change, which puts this thread's store before the looks at
            // what each holds: who holds the page after them reads the bytes stored, as it looks
            // at its region's bytes once it holds the page (`publishOne`).
            for (let others = Atomics.or(head, READERS, 0) & ~bit; others !== 0;
                others &= others - 1)
            {
                const reader = lowest(others), holds = heldBy(reader);
                for (let half = first >>> 4; half <= last >>> 4; half++)
                {
                    const from = half === first >>> 4 ? first & 15 : 0;
                    const to = half === last >>> 4 ? last & 15 : 15;
                    const bits = 0xffff >>> 15 - (to - from) << from & Atomics.load(holds, half);
                    if (bits === 0)
                    {
                        continue;
                    }
                    const before = markHalf(reader, half, bits);
                    counts.marked += (before & bits) === bits ? 0 : 1;
                }
            }
        },
        /** Whether pages were written since this executor last looked (`take`). */
        waits: ()=>(Atomics.load(own, TOP * 2) | Atomics.load(own, TOP * 2 + 1)) !== 0,
        /**
         * The pages written since this executor last looked, each handed to `apply`, which drops
         * what was made of its bytes. Every level is taken before the one below it, and a page's
         * bit before `apply`, so a store after that marks the page again.
         *
         * @param {(page: number) => void} apply
         * @returns {number} how many
         */
        take(apply){
            let read = 0;
            for (let t = 0; t < 2; t++)
            {
                for (let top = taken(own, TOP * 2 + t); top !== 0; top &= top - 1)
                {
                    const group = (GROUPS + t * 16 + lowest(top)) * 2;
                    for (let g = 0; g < 2; g++)
                    {
                        for (let groups = taken(own, group + g); groups !== 0;
                            groups &= groups - 1)
                        {
                            const place = (group + g - GROUPS * 2) * 16 + lowest(groups);
                            read += takeWords(place, apply);
                        }
                    }
                }
            }
            if (read === 0)
            {
                return 0;
            }
            counts.looks++;
            counts.pages += read;
            return read;
        },
        /** This executor has so much code waiting for the program.
         * @param {number} kilobytes @returns {number} what the others have */
        hasAhead(kilobytes){
            Atomics.store(ahead, index, kilobytes);
            let others = 0;
            for (let bits = Atomics.load(head, READERS) & ~bit; bits !== 0; bits &= bits - 1)
            {
                others += Atomics.load(ahead, lowest(bits));
            }
            return others;
        },
        /** The program came to code there was no room for, `times` more: how often in all.
         * @param {number} times */
        noRoom: times=>Atomics.add(head, NO_ROOM, times) + times,
    };
}

/** Sets the bit of `place` in a level of marks, where it is not set yet.
 * @param {Uint16Array} marks @param {number} level  its first word @param {number} place */
function raise(marks, level, place){
    const at = level * 2 + (place >>> 4), bit = 1 << (place & 15);
    if ((Atomics.load(marks, at) & bit) === 0)
    {
        Atomics.or(marks, at, bit);
    }
}

/** The bits of a place of the marks, none left there. @param {Uint16Array} marks
 * @param {number} at */
const taken = (marks, at)=>(Atomics.load(marks, at) === 0 ? 0 : Atomics.exchange(marks, at, 0));
