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
 * own and notes it in Cellar's journal of many writers, which every executor
 * reads at its next slice, dropping theirs. A page keeps its flag while any
 * executor still holds code there: one executor dropping its regions does not
 * unmark another's.
 *
 * A record is the store's address (two words, past 4 GiB too), its size and
 * its writer. A reader that finds a record lost (lapped, or dropped by a
 * writer gone or a lap behind) is told everything may have been written, and
 * judges every region it holds by its bytes (`takeCodeWrites`): the journal
 * says so, and a writer gone never holds a reader up.
 *
 * Beside them, what one executor learns of the process that changes how every
 * executor translates: the pages of the threads' stacks, which only the
 * process's own executor is told of, and the switches a runtime flips once
 * for good (`SharedSwitch`) -- the process's translations are one, and an
 * executor that went on compiling the other way would keep the hazard the
 * switch was flipped for. And which executor relinks now: one at a time, so the
 * others take its modules as it made them.
 */

import { createJournalMemory, journalBytes, openJournal } from '@bottlify/cellar';
import { Tables } from './layout.js';

/** Records the journal of stores into code keeps. */
export const CODE_WRITE_SLOTS = 4096;
/** The journal's shape: an executor a writer, a record its address, size and writer. */
const JOURNAL = Object.freeze({ writers: 32, records: CODE_WRITE_SLOTS, slotBytes: 16 });
/** Unchecked stack pages, one bit per absolute page below 4 GiB. */
const STACK_WORDS = Tables.PAGE_FLAGS_SIZE / 32;
/** Where the journal lies past the holders and the head, on a line of 64 bytes. */
const JOURNAL_AT = Math.ceil((Tables.PAGE_FLAGS_SIZE * 4 + 16) / 64) * 64;
const STACKS_AT = JOURNAL_AT + journalBytes(JOURNAL);
/** The marks of the regions executors are forming (`markForming`), four words each: the
 * candidate's key, low and high, its executor and when, in milliseconds of the wall clock. */
const FORMING_SLOTS = 2048;
const FORMING_AT = STACKS_AT + STACK_WORDS * 4;
/** Bytes the holders, the journal, the stack pages and the marks take, from where the host
 * places them. */
export const SHARED_CODE_BYTES = FORMING_AT + FORMING_SLOTS * 16;

/**
 * What a runtime switches to for good and every executor of the process with it:
 * stores through esp tested (code was translated on a stack page), reads tested
 * (the program reached a page it cannot read), the frame table read (a host mapped
 * it past what flat addressing finds), or a page closed before that switch.
 */
export const SharedSwitch = Object.freeze({ STACKS_TESTED: 1, READS_CHECKED: 2,
    FRAMES_MAPPED: 4, CLOSED_UNDER_FLAT: 8 });

/**
 * The journal at `at` of `memory`, made by the first runtime that opens it - the process's own
 * executor's, before any other executor - and opened by every runtime after: an executor with
 * two runtimes (a low block's beside its image's) opens it twice, and a journal made again
 * would drop what was written in it with no record said lost.
 *
 * @param {WebAssembly.Memory} memory @param {number} at
 */
const journalOf = (memory, at)=>{
    const buffer = /** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (memory.buffer));
    const made = { buffer, at, bytes: journalBytes(JOURNAL) };
    try
    {
        openJournal(made);
        return made;
    }
    catch {
        // No journal there yet: this is the first runtime over the record.
    }
    return createJournalMemory({ ...JOURNAL, memory, at });
};

/**
 * The shared record at `at` of `memory` (a multiple of 64), as executor `index` (below 32)
 * sees it, with its thread's identity in the run's memory.
 *
 * @param {WebAssembly.Memory} memory @param {number} at @param {number} index
 * @param {import('@bottlify/cellar').Identity} identity
 */
export function createSharedCode(memory, at, index, identity){
    if (!(index >= 0 && index < 32) || at % 64 !== 0)
    {
        throw new Error(`shared code: executor ${index} at ${at}`);
    }
    const holders = new Uint32Array(memory.buffer, at, Tables.PAGE_FLAGS_SIZE);
    const head = new Int32Array(memory.buffer, at + Tables.PAGE_FLAGS_SIZE * 4, 4);
    const stacks = new Int32Array(memory.buffer, at + STACKS_AT, STACK_WORDS);
    const marks = new Int32Array(memory.buffer, at + FORMING_AT, FORMING_SLOTS * 4);
    /** A key's slot, its first word. @param {number} key */
    const markAt = key=>(Math.imul((key | 0) ^ Math.floor(key / 2 ** 32), 0x9e3779b1) >>> 21) * 4;
    const journal = openJournal(journalOf(memory, at + JOURNAL_AT), { identity });
    const bit = 1 << index;
    // Entries written before this executor existed are not its to apply: it
    // holds no code they could have reached.
    let next = journal.written();
    /**
     * What a diagnostics build says of the journal: this executor's `writes`; of each
     * `CODE_WRITE_SLOTS` of them in a row, a window, how many pages they lay on (`pages`, summed,
     * and the `mostPages` of one) and how many the busiest took (`busiest`, summed); the
     * records found waiting at the readings that found some, and the most at one.
     */
    const seen = { writes: 0, windows: 0, pages: 0, mostPages: 0, busiest: 0, readings: 0,
        waiting: 0, mostWaiting: 0 };
    /** This window's writes by page, open-addressed: a page plus one and its writes, two
     * words each, never past half full. Made at the first write; a Map allocated a window. */
    let tally = new Uint32Array(0);
    let pagesNow = 0, busiestNow = 0;
    /** @param {number} address */
    const noteWrite = address=>{
        if (tally.length === 0)
        {
            tally = new Uint32Array(4 * CODE_WRITE_SLOTS);
        }
        const key = Math.floor(address / 4096) + 1;
        let slot = Math.imul(key, 0x9e3779b1) >>> 19;
        while (tally[2 * slot] !== 0 && tally[2 * slot] !== key)
        {
            slot = slot + 1 & 2 * CODE_WRITE_SLOTS - 1;
        }
        pagesNow += tally[2 * slot] === 0 ? 1 : 0;
        tally[2 * slot] = key;
        busiestNow = Math.max(busiestNow, ++tally[2 * slot + 1]);
        if (++seen.writes % CODE_WRITE_SLOTS === 0)
        {
            seen.windows++;
            seen.pages += pagesNow;
            seen.mostPages = Math.max(seen.mostPages, pagesNow);
            seen.busiest += busiestNow;
            pagesNow = busiestNow = 0;
            tally.fill(0);
        }
    };
    /** The record read: its address, size and writer. */
    const record = { address: 0, size: 0, writer: 0 };
    /** @param {DataView} view */
    const readRecord = view=>{
        record.address = view.getUint32(0, true) + view.getUint32(4, true) * 2 ** 32;
        record.size = view.getUint32(8, true);
        record.writer = view.getUint32(12, true);
        return true;
    };
    return {
        index,
        /** What the journal carried (`seen`), this window's pages so far beside it. */
        journal: ()=>({ ...seen, records: CODE_WRITE_SLOTS, pagesNow }),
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
        /** Whether the page holds a thread's stack. @param {number} page */
        onStack: page=>(Atomics.load(stacks, page >>> 5) & 1 << (page & 31)) !== 0,
        /** Flips switches for every executor (`SharedSwitch`). @param {number} bits */
        raise(bits){
            Atomics.or(head, 1, bits);
        },
        /** The switches flipped so far. */
        switches: ()=>Atomics.load(head, 1),
        /**
         * The process's one relink, taken for this executor: whether it has it. The others
         * wait for it and take what it relinked (`relinkedElsewhere`) rather than relink
         * the same code into modules of other bytes.
         */
        claimRelink(){
            const holder = Atomics.compareExchange(head, 2, 0, index + 1);
            return holder === 0 || holder === index + 1;
        },
        /** The process's relink given back, where this executor has it. */
        releaseRelink(){
            Atomics.compareExchange(head, 2, index + 1, 0);
        },
        /** A relink's records are in the store, for the others to take: `relinksStored` now. */
        relinkStored: ()=>Atomics.add(head, 3, 1) + 1,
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
        /** Relinks whose records are in the store, of every executor: a count that moves. */
        relinksStored: ()=>Atomics.load(head, 3),
        /**
         * This executor holds no more code on the page: whether any other still does.
         * @param {number} page
         */
        release(page){
            return (Atomics.and(holders, page, ~bit) & ~bit) !== 0;
        },
        /**
         * A store into code this executor met, for the others: the bytes it reached. One the
         * journal drops is read by the others as lost: each judges all its code by its bytes.
         *
         * @param {number} address @param {number} size
         */
        publish(address, size){
            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
            {
                noteWrite(address);
            }
            const draft = journal.draft(16);
            draft.setUint32(0, address % 2 ** 32, true);
            draft.setUint32(4, Math.floor(address / 2 ** 32), true);
            // A span too wide for the journal must invalidate everything.
            draft.setUint32(8, Math.min(size, 0xffffffff), true);
            draft.setUint32(12, index, true);
            // A writer has already applied its own store. Advance only across that exact
            // sequence, or a peer's intervening store would be skipped.
            if (journal.commit() === next)
            {
                next = (next + 1) >>> 0;
            }
        },
        /**
         * The stores into code the other executors met since this one last
         * looked, each handed to `apply`; `apply(0, -1)` -- everything -- where
         * a record it never read is lost. A record claimed and not yet written
         * is read at a later look.
         *
         * @param {(address: number, size: number) => void} apply
         * @returns {number} the entries read
         */
        take(apply){
            const written = journal.written();
            let read = 0;
            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && next !== written)
            {
                const waiting = written - next >>> 0;
                seen.readings++;
                seen.waiting += waiting;
                seen.mostWaiting = Math.max(seen.mostWaiting, waiting);
            }
            while (next !== written)
            {
                if (journal.read(next, readRecord) !== undefined)
                {
                    if (record.writer !== index)
                    {
                        apply(record.address, record.size);
                        read++;
                    }
                }
                else if (journal.lost(next))
                {
                    // Everything dropped: what was written up to now has nothing left to reach.
                    apply(0, -1);
                    next = written;
                    return read + 1;
                }
                else
                {
                    break;
                }
                next = (next + 1) >>> 0;
            }
            return read;
        },
    };
}
