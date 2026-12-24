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
 * others take its modules as it made them. And which regions any of them ever entered.
 */

import { Tables } from './layout.js';

const PAGES = Tables.PAGE_FLAGS_SIZE;
/** Unchecked stack pages, one bit per absolute page below 4 GiB. */
const STACK_WORDS = PAGES / 32;
/** The head, past the holders, by word: which executors opened the record (READERS), the
 * switches flipped, who relinks, the relinks stored, the 4 GiB block of code whose pages
 * the record is of, plus one. */
const READERS = 0, SWITCHES = 1, RELINKER = 2, RELINKS = 3, BLOCK = 4;
const HEAD_AT = PAGES * 4;
const STACKS_AT = HEAD_AT + 64;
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
/** A bit for each bucket of entries (`usedSlot`) some executor entered. */
const ENTERED_WORDS = Tables.USED_SIZE / 32;
const ENTERED_AT = FORMING_AT + FORMING_SLOTS * 16;
const MARKS_AT = ENTERED_AT + ENTERED_WORDS * 4;

/** Bytes the record takes, from where the host places it, for a process of so many executors.
 * @param {number} executors */
export const sharedCodeBytes = executors=>MARKS_AT + executors * MARKS_BYTES;

/** The lowest bit of a word that has one. @param {number} word */
const lowest = word=>31 - Math.clz32(word & -word);

/**
 * What a runtime switches to for good and every executor of the process with it:
 * stores through esp tested (code was translated on a stack page), reads tested
 * (the program reached a page it cannot read), the frame table read (a host mapped
 * it past what flat addressing finds), or a page closed before that switch.
 */
export const SharedSwitch = Object.freeze({ STACKS_TESTED: 1, READS_CHECKED: 2,
    FRAMES_MAPPED: 4, CLOSED_UNDER_FLAT: 8 });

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
    const holders = new Uint32Array(memory.buffer, at, PAGES);
    const head = new Int32Array(memory.buffer, at + HEAD_AT, 16);
    const stacks = new Int32Array(memory.buffer, at + STACKS_AT, STACK_WORDS);
    const marks = new Int32Array(memory.buffer, at + FORMING_AT, FORMING_SLOTS * 4);
    const entered = new Int32Array(memory.buffer, at + ENTERED_AT, ENTERED_WORDS);
    /** A key's slot, its first word. @param {number} key */
    const markAt = key=>(Math.imul((key | 0) ^ Math.floor(key / 2 ** 32), 0x9e3779b1) >>> 21) * 4;
    const bit = 1 << index;
    /** By executor that opened the record, its marks. @type {Int32Array[]} */
    const written = [];
    /** @param {number} reader */
    const marksOf = reader=>(written[reader] ??= new Int32Array(memory.buffer,
        at + MARKS_AT + reader * MARKS_BYTES, TOP + 1));
    const own = marksOf(index);
    const block = codeBase / 2 ** 32 + 1;
    const opened = Atomics.compareExchange(head, BLOCK, 0, block);
    if (opened !== 0 && opened !== block)
    {
        // Two blocks' pages would share their numbers here.
        throw new Error(`shared code: a record of block ${opened - 1}, opened for ${block - 1}:`
            + ' a process of several executors has one block of code');
    }
    // What was written before this executor existed reaches no code of its own.
    Atomics.or(head, READERS, bit);
    /** Of a diagnostics build: the stores told the others, the marks that were new to a reader,
     * the looks that found some and the pages they found. */
    const counts = { stores: 0, marked: 0, looks: 0, pages: 0 };
    /**
     * Marks pages, `bits` of the word `word` of them, among a reader's marks. That word is
     * changed always, never first looked at for the bits: the change is what puts this thread's
     * store before it, which else could still wait to land while the reader takes the bits and
     * reads the bytes before it. The levels above are set only where not set yet: the reader
     * takes them before the word.
     * @param {Int32Array} reader @param {number} word @param {number} bits
     */
    const markWord = (reader, word, bits)=>{
        const before = Atomics.or(reader, WRITTEN + word, bits);
        raise(reader, WORDS + (word >>> 5), 1 << (word & 31));
        raise(reader, GROUPS + (word >>> 10), 1 << (word >>> 5 & 31));
        raise(reader, TOP, 1 << (word >>> 10));
        return before;
    };
    return {
        index,
        /** What went through the marks (`counts`). */
        counts: ()=>({ ...counts }),
        /** This executor holds code on the page. @param {number} page */
        hold(page){
            Atomics.or(holders, page, bit);
        },
        /**
         * Pages `first` to `last` hold a thread's stack.
         * @param {number} first @param {number} last
         */
        noteStack(first, last){
            for (let page = first; page <= last; page++)
            {
                Atomics.or(stacks, page >>> 5, 1 << (page & 31));
            }
        },
        /** Where the bits of the stacks' pages lie, for a translator to read. */
        stacksAt: at + STACKS_AT,
        /** Whether the page holds a thread's stack. @param {number} page */
        onStack: page=>(Atomics.load(stacks, page >>> 5) & 1 << (page & 31)) !== 0,
        /**
         * The first page from `page` to `last` that holds a thread's stack, or `last + 1`.
         * @param {number} page @param {number} last
         */
        stackFrom(page, last){
            for (let word = page >>> 5; word <= last >>> 5; word++)
            {
                const from = word === page >>> 5 ? page & 31 : 0;
                const bits = Atomics.load(stacks, word) & -1 << from;
                if (bits !== 0)
                {
                    return Math.min(word * 32 + lowest(bits), last + 1);
                }
            }
            return last + 1;
        },
        /** Flips switches for every executor (`SharedSwitch`). @param {number} bits */
        raise(bits){
            Atomics.or(head, SWITCHES, bits);
        },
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
        /** A relink's records are in the store, for the others to take: `relinksStored` now. */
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
        /** This executor entered a region of the bucket, for the others to know
         * (`everEntered`). @param {number} bucket */
        noteEntered(bucket){
            Atomics.or(entered, bucket >>> 5, 1 << (bucket & 31));
        },
        /** Whether some executor said so. @param {number} bucket */
        everEntered: bucket=>(Atomics.load(entered, bucket >>> 5) & 1 << (bucket & 31)) !== 0,
        /** Relinks whose records are in the store, of every executor: a count that moves. */
        relinksStored: ()=>Atomics.load(head, RELINKS),
        /**
         * This executor holds no more code on the page: whether any other still does.
         * @param {number} page
         */
        release(page){
            return (Atomics.and(holders, page, ~bit) & ~bit) !== 0;
        },
        /**
         * A store into code this executor met, for the others: the pages it reached, `first` to
         * `last` of the block. Asked after the store.
         *
         * @param {number} first @param {number} last
         */
        mark(first, last){
            counts.stores++;
            for (let others = Atomics.load(head, READERS) & ~bit; others !== 0;
                others &= others - 1)
            {
                const reader = marksOf(lowest(others));
                for (let word = first >>> 5; word <= last >>> 5; word++)
                {
                    const from = word === first >>> 5 ? first & 31 : 0;
                    const to = word === last >>> 5 ? last & 31 : 31;
                    const bits = -1 >>> 31 - (to - from) << from;
                    const before = markWord(reader, word, bits);
                    counts.marked += (before & bits) === bits ? 0 : 1;
                }
            }
        },
        /**
         * The pages written since this executor last looked, each handed to `apply`, which drops
         * what was made of its bytes. Every level is taken before the one below it, and a page's
         * bit before `apply`, so a store after that marks the page again.
         *
         * @param {(page: number) => void} apply
         * @returns {number} how many
         */
        take(apply){
            if (Atomics.load(own, TOP) === 0)
            {
                return 0;
            }
            let read = 0;
            for (let top = Atomics.exchange(own, TOP, 0); top !== 0; top &= top - 1)
            {
                const group = lowest(top);
                for (let groups = Atomics.exchange(own, GROUPS + group, 0); groups !== 0;
                    groups &= groups - 1)
                {
                    const place = group * 32 + lowest(groups);
                    for (let words = Atomics.exchange(own, WORDS + place, 0); words !== 0;
                        words &= words - 1)
                    {
                        const word = place * 32 + lowest(words);
                        for (let bits = Atomics.exchange(own, WRITTEN + word, 0); bits !== 0;
                            bits &= bits - 1)
                        {
                            apply(word * 32 + lowest(bits));
                            read++;
                        }
                    }
                }
            }
            counts.looks++;
            counts.pages += read;
            return read;
        },
    };
}

/** @param {Int32Array} marks @param {number} at @param {number} bits */
function raise(marks, at, bits){
    if ((Atomics.load(marks, at) & bits) !== bits)
    {
        Atomics.or(marks, at, bits);
    }
}
