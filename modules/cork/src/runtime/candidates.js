/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * candidates - what a runtime remembers of an address and an x87 top (`keyOf`) it was asked to
 * translate: that it waits, and how hot it is; that a region formed nothing there (`barren`);
 * that a batch has it (in flight), or regions that will have an entry there. One row of words a
 * key, found by the key, by its bucket and by its page; Maps and Sets of keys that come and go
 * are made anew every few of them.
 */

import { PAGE_MASK, PAGE_SHIFT, createPagedWords } from './paged-words.js';

/** The buckets by heat: b holds the heats in [2^b, 2^(b+1)), the last all from 2^8 up. */
export const BUCKETS = 9;

/** The table's first words: the first row by a key's hash, by a page's, and by bucket its first
 * row and its last. 0 is no row. */
const KEY_HEADS = 4096, PAGE_HEADS = 2048;
const FIRST = KEY_HEADS + PAGE_HEADS, LAST = FIRST + BUCKETS;
/** The words of a row, and the row the heads end before. */
const ROW = 8;
const FIRST_ROW = Math.ceil((LAST + BUCKETS) / ROW);

/** A row's words: the address; its top, what it is (LOOKED: waiting, and looked for in the store
 * since it does; ABSENT: which has none, asked, BY_MAP, as code formed by its image's map),
 * its bucket and by how many regions not published yet it is covered; the next of its hash; its
 * neighbours in its bucket, or since when it is in flight; its neighbours on its page; why it
 * is barren. A free row's CHAIN is the next free one. */
const EIP = 0, META = 1, CHAIN = 2, BEFORE = 3, AFTER = 4, PAGE_BEFORE = 5, PAGE_AFTER = 6,
    WHY = 7;
const SINCE = BEFORE;
const TOP = 15, QUEUED = 16, BARREN = 32, FLYING = 64, LOOKED = 128,
    BUCKET_SHIFT = 8, ABSENT = 1 << 12, BY_MAP = 1 << 13, COVER_SHIFT = 14,
    COVER = 1 << COVER_SHIFT;
const COVERS = -COVER;
/** What a write of its page ends, and what its page is watched for. */
const NOTED = QUEUED | BARREN;

/** @param {number} hotness  how often it was met */
export const bucketOf = hotness=>(hotness < 2 ? 0
    : Math.min(BUCKETS - 1, 31 - Math.clz32(hotness)));

/** @param {number} meta */
const bucketIn = meta=>meta >>> BUCKET_SHIFT & 15;

export class Candidates {
    /**
     * @param {import('./paged-words.js').WorkspaceRun | null | undefined} run
     * @param {(page: number, noted: boolean) => void} [watch]  told as a page has its first
     *     waiting or barren key, and as it has none more
     */
    constructor(run, watch = ()=>{}){
        this.words = createPagedWords(run);
        this.watch = watch;
        this.rows = 0;
        this.free = 0;
        /** How many wait, how many are barren and how many are covered. */
        this.queued = 0;
        this.barren = 0;
        this.covered = 0;
        /** How many of those that wait were not looked for in the store. */
        this.unlooked = 0;
        /** Each reason said once. @type {string[]} */
        this.reasons = [];
        /** The clock a time in flight is counted from: a word holds its milliseconds. */
        this.from = performance.now();
    }

    /** @param {number} at */
    #get(at){
        return this.words.pages[at >>> PAGE_SHIFT][at & PAGE_MASK];
    }

    /** @param {number} at @param {number} word */
    #set(at, word){
        this.words.pages[at >>> PAGE_SHIFT][at & PAGE_MASK] = word;
    }

    /** @param {number} eip @param {number} top */
    #keyHead(eip, top){
        return (Math.imul(eip ^ top << 28, 0x9e3779b1) >>> 20) & KEY_HEADS - 1;
    }

    /** @param {number} page */
    #pageHead(page){
        return KEY_HEADS + (page & PAGE_HEADS - 1);
    }

    /** The first word of a key's row, or 0. @param {number} eip @param {number} top */
    #find(eip, top){
        if (this.rows === 0)
        {
            return 0;
        }
        for (let row = this.#get(this.#keyHead(eip, top)); row !== 0;
            row = this.#get(row + CHAIN))
        {
            if (this.#get(row + EIP) === eip && (this.#get(row + META) & TOP) === top)
            {
                return row;
            }
        }
        return 0;
    }

    /** A key's row, made where it has none. @param {number} eip @param {number} top */
    #rowFor(eip, top){
        const found = this.#find(eip, top);
        if (found !== 0)
        {
            return found;
        }
        let row = this.free;
        if (row === 0)
        {
            row = (FIRST_ROW + this.rows++) * ROW;
            this.words.reach(row + ROW);
        }
        else
        {
            this.free = this.#get(row + CHAIN);
        }
        const head = this.#keyHead(eip, top);
        this.#set(row + EIP, eip);
        this.#set(row + META, top);
        this.#set(row + CHAIN, this.#get(head));
        this.#set(head, row);
        return row;
    }

    /** What a row is changed: on its page's list while it waits or is barren, and free once it
     * is nothing. @param {number} row @param {number} meta */
    #be(row, meta){
        const was = this.#get(row + META);
        this.#set(row + META, meta);
        if ((was & NOTED) === 0 && (meta & NOTED) !== 0)
        {
            this.#toPage(row);
        }
        else if ((was & NOTED) !== 0 && (meta & NOTED) === 0)
        {
            this.#offPage(row);
        }
        if ((meta & (NOTED | FLYING | COVERS)) === 0)
        {
            const head = this.#keyHead(this.#get(row + EIP), meta & TOP);
            let at = head;
            for (let next = this.#get(at); next !== row; next = this.#get(at))
            {
                at = next + CHAIN;
            }
            this.#set(at, this.#get(row + CHAIN));
            this.#set(row + CHAIN, this.free);
            this.free = row;
        }
    }

    /** @param {number} row */
    #toPage(row){
        const page = this.#get(row + EIP) >>> 12;
        const first = !this.#onPage(page);
        const head = this.#pageHead(page);
        const next = this.#get(head);
        this.#set(row + PAGE_BEFORE, 0);
        this.#set(row + PAGE_AFTER, next);
        if (next !== 0)
        {
            this.#set(next + PAGE_BEFORE, row);
        }
        this.#set(head, row);
        if (first)
        {
            this.watch(page, true);
        }
    }

    /** @param {number} row */
    #offPage(row){
        const page = this.#get(row + EIP) >>> 12;
        const before = this.#get(row + PAGE_BEFORE);
        const after = this.#get(row + PAGE_AFTER);
        this.#set(before === 0 ? this.#pageHead(page) : before + PAGE_AFTER, after);
        if (after !== 0)
        {
            this.#set(after + PAGE_BEFORE, before);
        }
        if (!this.#onPage(page))
        {
            this.watch(page, false);
        }
    }

    /** Whether a page has a waiting or barren key. @param {number} page */
    #onPage(page){
        return this.#nextOn(page, this.#get(this.#pageHead(page))) !== 0;
    }

    /** The first row of a page from `row` on in the list of its hash. @param {number} page
     * @param {number} row */
    #nextOn(page, row){
        while (row !== 0 && this.#get(row + EIP) >>> 12 !== page)
        {
            row = this.#get(row + PAGE_AFTER);
        }
        return row;
    }

    /** Last of a bucket. @param {number} row @param {number} bucket */
    #link(row, bucket){
        const last = this.#get(LAST + bucket);
        this.#set(row + BEFORE, last);
        this.#set(row + AFTER, 0);
        this.#set(last === 0 ? FIRST + bucket : last + AFTER, row);
        this.#set(LAST + bucket, row);
        this.queued++;
        this.unlooked += (this.#get(row + META) & LOOKED) === 0 ? 1 : 0;
    }

    /** @param {number} row */
    #unlink(row){
        const meta = this.#get(row + META);
        const bucket = bucketIn(meta);
        this.unlooked -= (meta & LOOKED) === 0 ? 1 : 0;
        const before = this.#get(row + BEFORE);
        const after = this.#get(row + AFTER);
        this.#set(before === 0 ? FIRST + bucket : before + AFTER, after);
        this.#set(after === 0 ? LAST + bucket : after + BEFORE, before);
        this.queued--;
    }

    /** How hot a waiting key is: its bucket, or -1 for one that does not wait.
     * @param {number} eip @param {number} top */
    heatOf(eip, top){
        const row = this.#find(eip, top);
        const meta = row === 0 ? 0 : this.#get(row + META);
        return (meta & QUEUED) === 0 ? -1 : bucketIn(meta);
    }

    /** A key waits, last of a bucket, and is in flight no more. One that waits in a colder
     * bucket moves, one as hot stays where it is.
     * @param {number} eip @param {number} top @param {number} bucket */
    enqueue(eip, top, bucket){
        const row = this.#rowFor(eip, top);
        const meta = this.#get(row + META);
        if ((meta & QUEUED) !== 0)
        {
            if (bucketIn(meta) >= bucket)
            {
                return;
            }
            this.#unlink(row);
        }
        this.#link(row, bucket);
        this.#be(row, meta & (TOP | BARREN | LOOKED | ABSENT | BY_MAP | COVERS) | QUEUED
            | bucket << BUCKET_SHIFT);
    }

    /** @param {number} eip @param {number} top */
    unqueue(eip, top){
        const row = this.#find(eip, top);
        const meta = row === 0 ? 0 : this.#get(row + META);
        if ((meta & QUEUED) !== 0)
        {
            this.#unlink(row);
            this.#be(row, meta & (TOP | BARREN | COVERS));
        }
    }

    /** A waiting key was looked for in the store. @param {number} eip @param {number} top */
    looked(eip, top){
        const row = this.#find(eip, top);
        const meta = row === 0 ? 0 : this.#get(row + META);
        if ((meta & (QUEUED | LOOKED)) === QUEUED)
        {
            this.#set(row + META, meta | LOOKED);
            this.unlooked--;
        }
    }

    /** The store said it has none of a waiting key. @param {number} eip @param {number} top
     * @param {boolean} byMap  asked as code formed by its image's map, a key of its own */
    notStored(eip, top, byMap){
        const row = this.#find(eip, top);
        const meta = row === 0 ? 0 : this.#get(row + META);
        if ((meta & QUEUED) !== 0)
        {
            this.#set(row + META, meta & ~BY_MAP | ABSENT | (byMap ? BY_MAP : 0));
        }
    }

    /** Every look is forgotten: the run's code is made otherwise from now on, and kept so. */
    relook(){
        for (let bucket = 0; bucket < BUCKETS && this.queued > this.unlooked; bucket++)
        {
            for (let row = this.#get(FIRST + bucket); row !== 0; row = this.#get(row + AFTER))
            {
                this.#set(row + META, this.#get(row + META) & ~(LOOKED | ABSENT | BY_MAP));
            }
        }
        this.unlooked = this.queued;
    }

    /** Whether it said so, asked as that. @param {number} eip @param {number} top
     * @param {boolean} byMap */
    isNotStored(eip, top, byMap){
        const row = this.#find(eip, top);
        const meta = row === 0 ? 0 : this.#get(row + META);
        return (meta & (QUEUED | ABSENT | BY_MAP)) === (QUEUED | ABSENT | (byMap ? BY_MAP : 0));
    }

    /** Lets the coldest go, of those the one that waited longest. */
    evict(){
        for (let bucket = 0; bucket < BUCKETS && this.queued > 0; bucket++)
        {
            const row = this.#get(FIRST + bucket);
            if (row !== 0)
            {
                this.unqueue(this.#get(row + EIP), this.#get(row + META) & TOP);
                return;
            }
        }
    }

    /** Whether one waits in a bucket or a hotter one. @param {number} bucket */
    anyFrom(bucket){
        for (let b = bucket; b < BUCKETS && this.queued > 0; b++)
        {
            if (this.#get(FIRST + b) !== 0)
            {
                return true;
            }
        }
        return false;
    }

    /** The keys of the hottest, in the order they came within a bucket. @param {number} count
     * @param {boolean} [unlooked]  of those not looked for in the store alone
     * @returns {number[]} */
    hottest(count, unlooked = false){
        /** @type {number[]} */
        const keys = [];
        for (let b = BUCKETS - 1; b >= 0 && this.queued > 0; b--)
        {
            for (let row = this.#get(FIRST + b); row !== 0 && keys.length < count;
                row = this.#get(row + AFTER))
            {
                const meta = this.#get(row + META);
                if (!unlooked || (meta & LOOKED) === 0)
                {
                    keys.push(this.#get(row + EIP) * 16 + (meta & TOP));
                }
            }
        }
        return keys;
    }

    /** @param {number} eip @param {number} top @param {string} why */
    setBarren(eip, top, why){
        const row = this.#rowFor(eip, top);
        const meta = this.#get(row + META);
        let reason = this.reasons.indexOf(why);
        if (reason < 0)
        {
            reason = this.reasons.push(why) - 1;
        }
        this.#set(row + WHY, reason);
        this.barren += (meta & BARREN) === 0 ? 1 : 0;
        this.#be(row, meta | BARREN);
    }

    /** Why a key is barren, or null where it is not. @param {number} eip @param {number} top */
    barrenWhy(eip, top){
        const row = this.#find(eip, top);
        return row === 0 || (this.#get(row + META) & BARREN) === 0 ? null
            : this.reasons[this.#get(row + WHY)];
    }

    /**
     * What was noted of a page's keys forgotten, all of it or that they are barren alone.
     *
     * @param {number} page @param {boolean} [all] @returns {number} of how many keys
     */
    forget(page, all = true){
        if (this.rows === 0)
        {
            return 0;
        }
        let count = 0;
        let row = this.#nextOn(page, this.#get(this.#pageHead(page)));
        while (row !== 0)
        {
            const next = this.#nextOn(page, this.#get(row + PAGE_AFTER));
            const meta = this.#get(row + META);
            this.barren -= (meta & BARREN) === 0 ? 0 : 1;
            if (all && (meta & QUEUED) !== 0)
            {
                this.#unlink(row);
            }
            this.#be(row, all ? meta & (TOP | FLYING | COVERS) : meta & ~BARREN);
            count++;
            row = next;
        }
        return count;
    }

    /** A batch has a key, which waits no more, since a time of `performance.now()`.
     * @param {number} eip @param {number} top @param {number} since */
    fly(eip, top, since){
        this.unqueue(eip, top);
        const row = this.#rowFor(eip, top);
        this.#set(row + SINCE, Math.max(0, Math.round(since - this.from)));
        this.#be(row, this.#get(row + META) & (TOP | BARREN | COVERS) | FLYING);
    }

    /** Since when a batch has a key, NaN where none has. @param {number} eip
     * @param {number} top */
    flyingSince(eip, top){
        const row = this.#find(eip, top);
        return row === 0 || (this.#get(row + META) & FLYING) === 0 ? NaN
            : this.from + this.#get(row + SINCE);
    }

    /** Whether a batch has a key. @param {number} eip @param {number} top */
    flying(eip, top){
        const row = this.#find(eip, top);
        return row !== 0 && (this.#get(row + META) & FLYING) !== 0;
    }

    /** No batch has a key any more. @param {number} eip @param {number} top */
    land(eip, top){
        const row = this.#find(eip, top);
        const meta = row === 0 ? 0 : this.#get(row + META);
        if ((meta & FLYING) !== 0)
        {
            this.#be(row, meta & (TOP | BARREN | COVERS));
        }
    }

    /** One region more will have an entry at a key once it is published.
     * @param {number} eip @param {number} top */
    cover(eip, top){
        const row = this.#rowFor(eip, top);
        const meta = this.#get(row + META);
        this.covered += (meta & COVERS) === 0 ? 1 : 0;
        this.#be(row, meta + COVER);
    }

    /** One less. @param {number} eip @param {number} top @returns {boolean} whether none will */
    uncover(eip, top){
        const row = this.#find(eip, top);
        const meta = row === 0 ? 0 : this.#get(row + META);
        if ((meta & COVERS) === 0)
        {
            return true;
        }
        const last = (meta - COVER & COVERS) === 0;
        this.covered -= last ? 1 : 0;
        this.#be(row, meta - COVER);
        return last;
    }

    /** How many regions will have an entry at a key. @param {number} eip @param {number} top */
    coversOf(eip, top){
        const row = this.#find(eip, top);
        return row === 0 ? 0 : this.#get(row + META) >>> COVER_SHIFT;
    }

    /** The runtime ends: the pages are the run's again. */
    release(){
        this.words.release();
        this.rows = this.free = this.queued = this.barren = this.covered = 0;
        this.unlooked = 0;
    }
}
