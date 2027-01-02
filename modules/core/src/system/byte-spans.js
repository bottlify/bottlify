/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Sets of numbers below 2^31 as spans of them, a buffer's bytes or its pages, kept in Rust
 * (`byte-spans-rust/lib.rs`) in the run's memory. A set is let go of as the object that names it
 * is collected, and its words serve the next.
 */

import { viewsTo } from '@bottlify/cellar/advanced';
import { rustModule } from './rust-module.js';
import { SPANS_32, SPANS_64 } from './byte-spans.bytes.js';

/** A set's second word: how many spans it has. */
const COUNT = 1, HEAD_WORDS = 2;
/** The words of the shortest set, of three spans: most never hold more. */
const LEAST_WORDS = 8;
/** What a set's call answers with no room in it for what it makes. */
const NO_ROOM = -1;
/** What is taken of the run at once: 128 of the shortest. */
const CHUNK_BYTES = 4096;
/** Asked inside a draw, which waits for no room: a set does with what it has (`loosely`). */
const NAMED = Object.freeze({ wait: false, name: 'writes' });

/** @param {number} order  a set's: it is `LEAST_WORDS << order` words long */
const roomOf = order=>((LEAST_WORDS << order) - HEAD_WORDS) / 2;

/**
 * Where a set lies, in words, apart from it: what is left of one let go of. -1 with no room.
 *
 * @typedef {{ at: number, order: number }} Place
 */

/**
 * The sets of one thread in a run.
 *
 * @param {{ memory: { readonly buffer: ArrayBufferLike },
 *     place: (bytes: number, options: { wait: boolean, name: string }) => number,
 *     give?: (at: number) => void }} run
 */
export function createSpanSets(run){
    const views = viewsTo(run.memory, 0);
    /** @type {number[]} */
    const chunks = [];
    /** Places of sets let go of, by their order. @type {number[][]} */
    const free = [];
    let next = 0;
    let left = 0;
    /** @type {any} */
    let kernel = null;
    /** @param {number} words @returns {number} */
    const wordsFor = words=>{
        if (words > left)
        {
            const bytes = Math.max(CHUNK_BYTES, words * 4);
            const at = run.place(bytes, NAMED);
            if (at < 0)
            {
                return -1;
            }
            chunks.push(at);
            viewsTo(run.memory, at + bytes);
            kernel ??= rustModule(/** @type {WebAssembly.Memory} */ (run.memory), SPANS_32,
                SPANS_64);
            next = at / 4;
            left = bytes / 4;
        }
        next += words;
        left -= words;
        return next - words;
    };
    /** @param {Place} place */
    const giveBack = ({ at, order })=>{
        at >= 0 && (free[order] ??= []).push(at);
    };
    const leavers = new FinalizationRegistry(giveBack);
    const sets = {
        /** What `take` found: a start and an end each. @type {Int32Array} */
        found: new Int32Array(2),
        /** Where, and of how many spans at the most. */
        foundAt: -1,
        foundRoom: 0,
        views,
        /** @returns {any} */
        kernel: ()=>kernel,
        /** A place for a set of `order`, the list of what is found as long as it: -1 with no room.
         * @param {number} order */
        placeOf(order){
            const room = roomOf(order);
            if (room > sets.foundRoom)
            {
                // The one before is left: each is as long as all before it.
                const at = wordsFor(room * 2);
                if (at < 0)
                {
                    return -1;
                }
                sets.foundAt = at;
                sets.foundRoom = room;
                // cold: as a set outgrows every set before it
                sets.found = views.ints.subarray(at, at + room * 2);
            }
            const at = free[order]?.pop() ?? wordsFor(LEAST_WORDS << order);
            at >= 0 && kernel.begin(at, room);
            return at;
        },
        giveBack,
        /** `count` words of any use for as long as `its` lives, of what lay there before.
         * @param {object} its @param {number} count @returns {Place | null}  null with no room */
        wordsOf(its, count){
            const order = Math.max(0, 29 - Math.clz32(count - 1));
            const at = free[order]?.pop() ?? wordsFor(LEAST_WORDS << order);
            if (at < 0)
            {
                return null;
            }
            const place = { at, order };
            leavers.register(its, place);
            return place;
        },
        /** @param {object} set @param {Place} place */
        until: (set, place)=>leavers.register(set, place),
        /** No set of it is asked of again. */
        close(){
            free.length = 0;
            left = 0;
            for (let at = chunks.pop(); at !== undefined; at = chunks.pop())
            {
                run.give?.(at);
            }
        },
    };
    return sets;
}

/** @typedef {ReturnType<typeof createSpanSets>} SpanSets */
/**
 * A look at the writes over a range (`take`: the pages written since the last), and the sets of
 * its run, for what its caller keeps of the range.
 *
 * @typedef {{ take: (address: number, length: number) => number[], sets: SpanSets }} WriteLook
 */

/** A set. One the run had no room for has all of its numbers, always. */
export class Spans {
    /** @param {SpanSets} sets */
    constructor(sets){
        this.sets = sets;
        /** @type {Place} */
        this.place = { at: sets.placeOf(0), order: 0 };
        sets.until(this, this.place);
    }

    /** How many spans it has. */
    get size(){
        const { at } = this.place;
        return at < 0 ? 1 : this.sets.views.ints[at + COUNT];
    }

    /** Twice the room, for a call that found too little: whether the run had it. */
    lengthen(){
        const { sets, place } = this;
        const at = sets.placeOf(place.order + 1);
        if (at < 0)
        {
            return false;
        }
        sets.kernel().copy(place.at, at);
        sets.giveBack(place);
        place.at = at;
        place.order++;
        return true;
    }

    /** `[from, to)` put in it. @param {number} from @param {number} to */
    add(from, to){
        const { sets, place } = this;
        for (let loosely = 0; place.at >= 0
            && sets.kernel().add(place.at, from, to, loosely) === NO_ROOM;)
        {
            loosely = this.lengthen() ? 0 : 1;
        }
    }

    /** It is `[from, to)` alone. @param {number} from @param {number} to */
    reset(from, to){
        this.place.at >= 0 && this.sets.kernel().reset(this.place.at, from, to);
    }

    clear(){
        this.size > 0 && this.reset(0, 0);
    }

    /**
     * What of `[from, to)` is in it, into its sets' `found`, and out of it.
     *
     * @param {number} from @param {number} to @returns {number} how many numbers, two a span
     */
    take(from, to){
        const { sets, place } = this;
        if (place.at < 0)
        {
            sets.found[0] = from;
            sets.found[1] = to;
            return from < to ? 2 : 0;
        }
        for (let loosely = 0;;)
        {
            const count = sets.kernel().take(place.at, from, to, sets.foundAt, loosely);
            if (count !== NO_ROOM)
            {
                return count;
            }
            loosely = this.lengthen() ? 0 : 1;
        }
    }

    /** What of `[from, to)` is in it moved to `into`. @param {Spans} into
     * @param {number} from @param {number} to */
    give(into, from, to){
        const { sets, place } = this;
        if (place.at < 0)
        {
            into.add(from, to);
            return;
        }
        for (let loosely = 0; into.place.at >= 0
            && sets.kernel().give(place.at, into.place.at, from, to, loosely) === NO_ROOM;)
        {
            loosely = this.lengthen() && into.lengthen() ? 0 : 1;
        }
    }

    /**
     * The first from `from` on that is in it, or with `inside` false is not: `to` with none
     * before that.
     *
     * @param {number} from @param {number} to @param {boolean} inside
     */
    find(from, to, inside){
        const { at } = this.place;
        return at < 0 ? inside ? from : to : this.sets.kernel().find(at, from, to, inside ? 1 : 0);
    }

    /** Where what is not in it around `at` begins: `at` where that is. @param {number} at */
    clearFrom(at){
        const place = this.place.at;
        return place < 0 ? at : this.sets.kernel().clear_from(place, at);
    }
}
