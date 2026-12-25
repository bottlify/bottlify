/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * call-samples - where a program's indirect calls went, as sampled: by the call's address its
 * callees and how often each was met, in columns of words. As a map of maps every call sampled
 * was four objects, let go at the next window, for as long as the program ran.
 */

const FIRST_ROOM = 256;

/** Columns of one length, by name, whose rows number from 1, so that 0 is none.
 * @template {string} T */
class Columns {
    /** @param {readonly T[]} names */
    constructor(names){
        this.names = names;
        this.of = /** @type {Record<T, Uint32Array>} */ ({});
        for (const name of names)
        {
            this.of[name] = new Uint32Array(FIRST_ROOM);
        }
        this.room = FIRST_ROOM;
        /** One more than the rows there are, and the one freed last: each names in the first
         * column the one before it. */
        this.used = 1;
        this.free = 0;
    }

    clear(){
        this.used = 1;
        this.free = 0;
    }

    /** A row of zeros. */
    take(){
        const { names, of } = this;
        let row = this.free;
        if (row !== 0)
        {
            this.free = of[names[0]][row];
        }
        else
        {
            row = this.used++;
            if (row === this.room)
            {
                this.widen();
            }
        }
        for (let i = 0; i < names.length; i++)
        {
            of[names[i]][row] = 0;
        }
        return row;
    }

    /** @param {number} row */
    give(row){
        this.of[this.names[0]][row] = this.free;
        this.free = row;
    }

    widen(){
        this.room *= 2;
        for (const name of this.names)
        {
            const wider = new Uint32Array(this.room);
            wider.set(this.of[name]);
            this.of[name] = wider;
        }
    }
}

export class CallSamples {
    /**
     * @param {{ cap: number, after: number, each: number, most: number }} shape
     *     `cap`: how many calls are kept, all let go past them; a call is due after `after`
     *     samples and `each` for every callee seen, counting no more than `most` of those
     */
    constructor({ cap, after, each, most }){
        this.cap = cap;
        this.after = after;
        this.each = each;
        this.most = most;
        /** By call: `callee` the first of them, `last` the last; `chain` the next call of its
         * hash, `later` the next one due. */
        this.calls = new Columns(/** @type {const} */ (['site', 'total', 'kinds', 'callee', 'last',
            'chain', 'later', 'due']));
        this.callees = new Columns(/** @type {const} */ (['target', 'count', 'next']));
        this.heads = new Uint32Array(FIRST_ROOM);
        this.size = 0;
        /** How many calls are due, the first of them and the last. */
        this.due = 0;
        this.firstDue = 0;
        this.lastDue = 0;
    }

    clear(){
        this.heads.fill(0);
        this.calls.clear();
        this.callees.clear();
        this.size = this.due = this.firstDue = this.lastDue = 0;
    }

    /** @param {number} site */
    bucketOf(site){
        return Math.imul(site, 0x9e3779b1) >>> 8 & this.heads.length - 1;
    }

    /**
     * A sample more: the call's address and its callee's are words of `words`, read here, as an
     * address handed over in a call is a number on the heap wherever it is past a small integer.
     *
     * @param {DataView} words @param {number} at
     */
    add(words, at){
        const site = words.getUint32(at, true), target = words.getUint32(at + 4, true);
        const { of } = this.calls;
        let call = this.heads[this.bucketOf(site)];
        while (call !== 0 && of.site[call] !== site)
        {
            call = of.chain[call];
        }
        if (call === 0)
        {
            if (this.size >= this.cap)
            {
                this.clear();
            }
            call = this.calls.take();
            of.site[call] = site;
            this.begin(call);
        }
        const { total, kinds, callee: firsts, last, later, due } = of;
        let callee = firsts[call];
        while (callee !== 0 && this.callees.of.target[callee] !== target)
        {
            callee = this.callees.of.next[callee];
        }
        if (callee === 0)
        {
            callee = this.callees.take();
            this.callees.of.target[callee] = target;
            if (last[call] === 0)
            {
                firsts[call] = callee;
            }
            else
            {
                this.callees.of.next[last[call]] = callee;
            }
            last[call] = callee;
            kinds[call]++;
        }
        this.callees.of.count[callee]++;
        total[call]++;
        // Due once the samples say where it goes: enough of them, and several
        // for each callee seen - one spread over two dozen callees looked at
        // after its first forty-eight had half of them formed in, and the
        // region formed again for the rest. A call with more callees than
        // may be formed in is due as it was.
        if (due[call] === 0 && total[call] >= this.after
            && total[call] >= this.each * Math.min(kinds[call], this.most))
        {
            due[call] = 1;
            this.due++;
            if (this.lastDue === 0)
            {
                this.firstDue = call;
            }
            else
            {
                later[this.lastDue] = call;
            }
            this.lastDue = call;
        }
    }

    /** @param {number} call  a row just taken, its address in it */
    begin(call){
        if (this.heads.length < this.calls.room)
        {
            // Widened for want of a freed row: every one before this is a call's.
            this.heads = new Uint32Array(this.calls.room);
            for (let row = 1; row < call; row++)
            {
                this.link(row);
            }
        }
        this.link(call);
        this.size++;
    }

    /** @param {number} call */
    link(call){
        const { site, chain } = this.calls.of;
        const bucket = this.bucketOf(site[call]);
        chain[call] = this.heads[bucket];
        this.heads[bucket] = call;
    }

    /** @param {number} call */
    drop(call){
        const { site, chain, callee: firsts } = this.calls.of;
        const bucket = this.bucketOf(site[call]);
        let before = 0;
        for (let row = this.heads[bucket]; row !== call; row = chain[row])
        {
            before = row;
        }
        if (before === 0)
        {
            this.heads[bucket] = chain[call];
        }
        else
        {
            chain[before] = chain[call];
        }
        for (let callee = firsts[call]; callee !== 0;)
        {
            const next = this.callees.of.next[callee];
            this.callees.give(callee);
            callee = next;
        }
        this.calls.give(call);
        this.size--;
    }

    /** Lets go of every call not due. */
    sweep(){
        const { chain, due } = this.calls.of;
        for (let bucket = 0; bucket < this.heads.length; bucket++)
        {
            for (let call = this.heads[bucket]; call !== 0;)
            {
                const next = chain[call];
                if (due[call] === 0)
                {
                    this.drop(call);
                }
                call = next;
            }
        }
    }

    /** The first of the calls due, due no more: the caller drops it. 0 for none.
     * @returns {number} */
    nextDue(){
        const call = this.firstDue;
        if (call !== 0)
        {
            this.firstDue = this.calls.of.later[call];
            this.lastDue = this.firstDue === 0 ? 0 : this.lastDue;
            this.due--;
        }
        return call;
    }

    /** A call's callees in the order they were met, and how often each was, into the two.
     * @param {number} call @param {Uint32Array} targets @param {Uint32Array} counts */
    read(call, targets, counts){
        const { target, count, next } = this.callees.of;
        let at = 0;
        for (let row = this.calls.of.callee[call]; row !== 0; row = next[row])
        {
            targets[at] = target[row];
            counts[at++] = count[row];
        }
    }
}
