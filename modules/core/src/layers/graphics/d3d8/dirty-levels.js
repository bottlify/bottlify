/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The levels of a texture written and not yet on the GPU, by their place: face after face, the
 * levels of each from the top. Of one written in part it keeps the rectangle around the parts,
 * and the rest of the level is not uploaded (Wine's d3d8 and d3d9 add_dirty_rect_test).
 *
 * Numbers in lists kept for good: a set of places and a map of rectangles made a key, an entry
 * and a rectangle at every write of a texture that a program writes each frame.
 */

/** @typedef {{ left: number, top: number, right: number, bottom: number }} Edges */

const CLEAN = 0;
const PART = 1;
const WHOLE = 2;
/** All of it, which nobody has written yet. */
const FRESH = 3;

export class DirtyLevels {
    /** What each place is. @type {number[]} */
    #how = [];
    /** Four a place, made with the first part written. @type {number[]} */
    #edges = [];
    /** What `part` answers, filled again by the next. @type {Edges} */
    #part = { left: 0, top: 0, right: 0, bottom: 0 };
    /** Whether each is still to go up for the first time (`addFresh`). @type {boolean[]} */
    #unsent = [];
    /** How many are written. */
    size = 0;

    /** @param {number} places  the texture's levels by its faces */
    constructor(places){
        for (let place = 0; place < places; place++)
        {
            this.#how.push(CLEAN);
            this.#unsent.push(false);
        }
    }

    /**
     * @param {number} place
     * @param {Edges | null} [part]  of the level alone, read here; absent, all of it
     */
    add(place, part = null){
        const before = this.#how[place];
        this.size += before === CLEAN ? 1 : 0;
        if (!part || before === WHOLE || before === FRESH)
        {
            this.#how[place] = WHOLE;
            return;
        }
        const edges = this.#edges;
        while (edges.length < this.#how.length * 4)
        {
            edges.push(0);
        }
        const at = place * 4;
        const joined = before === PART;
        edges[at] = joined ? Math.min(edges[at], part.left) : part.left;
        edges[at + 1] = joined ? Math.min(edges[at + 1], part.top) : part.top;
        edges[at + 2] = joined ? Math.max(edges[at + 2], part.right) : part.right;
        edges[at + 3] = joined ? Math.max(edges[at + 3], part.bottom) : part.bottom;
        this.#how[place] = PART;
    }

    /** Every level, all of it; one nobody wrote is still to go up for the first time. */
    addAll(){
        for (let place = 0; place < this.#how.length; place++)
        {
            this.#how[place] = this.#how[place] === FRESH ? FRESH : WHOLE;
        }
        this.size = this.#how.length;
    }

    /** The same of a new texture's. */
    addFresh(){
        this.#how.fill(FRESH);
        this.#unsent.fill(true);
        this.size = this.#how.length;
    }

    /** @param {number} place */
    fresh(place){
        return this.#how[place] === FRESH;
    }

    /** The first written place from `from` on, -1 for none. @param {number} from */
    next(from){
        for (let place = from; place < this.#how.length; place++)
        {
            if (this.#how[place] !== CLEAN)
            {
                return place;
            }
        }
        return -1;
    }

    /** What of a level is written: null where that is all of it. Not to be kept past the next.
     * @param {number} place */
    part(place){
        if (this.#how[place] !== PART)
        {
            return null;
        }
        const part = this.#part;
        const at = place * 4;
        part.left = this.#edges[at];
        part.top = this.#edges[at + 1];
        part.right = this.#edges[at + 2];
        part.bottom = this.#edges[at + 3];
        return part;
    }

    /** Whether the GPU was never given it: it has nothing of its own there. @param {number} place */
    unsent(place){
        return this.#unsent[place];
    }

    /** What is written of a place is on the GPU, or in no memory to be read. @param {number} place */
    given(place){
        this.size -= this.#how[place] === CLEAN ? 0 : 1;
        this.#how[place] = CLEAN;
        this.#unsent[place] = false;
    }

    /** All written so far is on the GPU, and each stays to be looked at by the draw to come. */
    sent(){
        for (let place = 0; place < this.#how.length; place++)
        {
            this.#unsent[place] &&= this.#how[place] === CLEAN;
        }
    }

    clear(){
        // Those written: a texture's go up together.
        for (let place = 0; this.size > 0 && place < this.#how.length; place++)
        {
            this.#unsent[place] &&= this.#how[place] === CLEAN;
        }
        this.#how.fill(CLEAN);
        this.size = 0;
    }
}
