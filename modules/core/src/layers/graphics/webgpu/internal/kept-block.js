/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A draw's uniform blocks, laid only where they differ from the last ones: the one place that
 * decides whether a draw needs a block of its own. A block a queued draw reads is never written
 * again, so a draw that changes a register takes a whole new one, and a draw that changes none
 * reads the block of the draw before.
 */

/**
 * A block laid in a frame's arena, and where the uniform ring laid it: a block several draws
 * share is laid in the ring once a frame (`createUniformPool`).
 */
export class UniformBlock {
    /** @param {Float32Array} floats */
    constructor(floats){
        this.floats = floats;
        /** Which of the ring's layings `at` is of; none, zero. */
        this.laying = 0;
        this.at = 0;
    }
}

/**
 * Where draws form a block, one after another. A draw forms its block whole (`form`), and
 * `lay` answers the block laid last where that holds the same bits in the same frame, or a new
 * one. The bits themselves are compared: nothing has to say it changed them, and a write of the
 * value already there is no change.
 */
export class KeptBlock {
    /** @param {boolean} [keep]  false: every draw takes a block of its own */
    constructor(keep = true){
        this.keep = keep;
        /** The room being formed in, and the one that holds what was laid last. */
        this.forming = roomOf(256);
        this.last = roomOf(0);
        /** @type {Float32Array | null} */
        this.formed = null;
        /** @type {UniformBlock | null} */
        this.block = null;
        this.serial = -1;
        /** The same as a function, for what takes its room by calling one. */
        this.take = (/** @type {number} */ count)=>this.form(count);
    }

    /**
     * Room for a block of `count` floats: zero, or as an earlier block left it where the
     * caller says it writes every float.
     *
     * @param {number} count @param {boolean} [written]
     */
    form(count, written = false){
        if (count > this.forming.floats.length)
        {
            this.forming = roomOf(Math.max(count, this.forming.floats.length * 2));
        }
        const { views, floats } = this.forming;
        let view = views.get(count);
        if (view === undefined)
        {
            view = floats.subarray(0, count);
            views.set(count, view);
        }
        if (!written)
        {
            view.fill(0);
        }
        this.formed = view;
        return view;
    }

    /**
     * @param {{ serial: number, block: (count: number, written: boolean) => UniformBlock }} arena
     *     the frame's (`createUniformArena`): a block outlives none of its resets
     */
    lay(arena){
        const formed = /** @type {Float32Array} */ (this.formed);
        const { block } = this;
        if (this.keep && block !== null && this.serial === arena.serial
            && block.floats.length === formed.length
            && sameWords(this.forming.words, this.last.words, formed.length))
        {
            return block;
        }
        const laid = arena.block(formed.length, true);
        laid.floats.set(formed);
        const { last } = this;
        this.last = this.forming;
        this.forming = last;
        this.block = laid;
        this.serial = arena.serial;
        return laid;
    }
}

/** @param {number} count  floats */
const roomOf = count=>{
    const floats = new Float32Array(count);
    return { floats, words: new Int32Array(floats.buffer),
        /** Its first floats, by count. @type {Map<number, Float32Array>} */
        views: new Map() };
};

/** Whether the first `count` words of two rooms are the same.
 * @param {Int32Array} a @param {Int32Array} b @param {number} count */
const sameWords = (a, b, count)=>{
    for (let at = 0; at < count; at++)
    {
        if (a[at] !== b[at])
        {
            return false;
        }
    }
    return true;
};
