/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The RAM's frames (`roadmap/mmu.md`, step 6): which 64 KiB frames of the
 * bottle are given, a bit each, and over them a tree that says how long the
 * free runs are, so a run of n frames is found in a walk down it, not a scan.
 * A thread's stack is one run (decisions B13) and is taken from the top of the
 * RAM; everything else from the bottom, a single frame from a leaf already
 * partly given where there is one, so the long runs stay long.
 *
 * The state lies in the arrays it is given (`FRAME_WORDS`): the guest's memory
 * holds it, as it holds everything the shell keeps for the program.
 */

/** Frames a leaf of the tree covers: two words of the bitmap. */
const LEAF = 64;

/**
 * The words the allocator's state takes for `count` frames: the bitmap and,
 * for each node of the tree, its free prefix, suffix and longest run.
 *
 * @param {number} count
 */
export function frameWords(count){
    const leaves = Math.ceil(count / LEAF);
    const size = 2 ** Math.ceil(Math.log2(Math.max(1, leaves)));
    return { bitmap: leaves * 2, tree: 2 * size * 3 };
}

/**
 * An allocator over `count` frames, its state in `bitmap` and `tree` (sized by
 * `frameWords`, all free when `fresh`).
 *
 * @param {number} count @param {Uint32Array} bitmap @param {Uint32Array} tree
 * @param {boolean} [fresh]
 */
export function createFrameAllocator(count, bitmap, tree, fresh = true){
    const leaves = Math.ceil(count / LEAF);
    const size = 2 ** Math.ceil(Math.log2(Math.max(1, leaves)));
    /** The frames leaf `leaf` covers: the last may cover fewer. @param {number} leaf */
    const lengthOf = leaf=>Math.max(0, Math.min(LEAF, count - leaf * LEAF));
    /** @param {number} frame */
    const used = frame=>(bitmap[frame >>> 5] >>> (frame & 31) & 1) !== 0;
    /** A node's prefix, suffix and longest free run: three words at 3 * node. */
    const PRE = 0;
    const SUF = 1;
    const BEST = 2;
    /** @param {number} node @param {number} field */
    const get = (node, field)=>tree[node * 3 + field];
    /** By node, the frames it covers: the last leaf may cover fewer, and those past it none. */
    const spans = new Uint32Array(2 * size);
    for (let leaf = 0; leaf < size; leaf++)
    {
        spans[size + leaf] = leaf < leaves ? lengthOf(leaf) : 0;
    }
    for (let node = size - 1; node >= 1; node--)
    {
        spans[node] = spans[2 * node] + spans[2 * node + 1];
    }
    /** @param {number} node */
    const span = node=>spans[node];

    /** A leaf's node from its bits. @param {number} leaf */
    const leafNode = leaf=>{
        const node = size + leaf;
        const length = lengthOf(leaf);
        let pre = 0;
        while (pre < length && !used(leaf * LEAF + pre))
        {
            pre++;
        }
        let suf = 0;
        while (suf < length && !used(leaf * LEAF + length - 1 - suf))
        {
            suf++;
        }
        let best = 0;
        let run = 0;
        for (let k = 0; k < length; k++)
        {
            run = used(leaf * LEAF + k) ? 0 : run + 1;
            best = Math.max(best, run);
        }
        tree[node * 3 + PRE] = pre;
        tree[node * 3 + SUF] = suf;
        tree[node * 3 + BEST] = best;
    };

    /** A node from its children. @param {number} node */
    const join = node=>{
        const left = 2 * node;
        const right = left + 1;
        const leftAll = get(left, PRE) === span(left);
        const rightAll = get(right, PRE) === span(right);
        tree[node * 3 + PRE] = leftAll ? span(left) + get(right, PRE) : get(left, PRE);
        tree[node * 3 + SUF] = rightAll ? span(right) + get(left, SUF) : get(right, SUF);
        tree[node * 3 + BEST] = Math.max(get(left, BEST), get(right, BEST),
            get(left, SUF) + get(right, PRE));
    };

    /** The leaves from `first` to `last` read again, and their ancestors. @param {number} first @param {number} last */
    const refresh = (first, last)=>{
        for (let leaf = first; leaf <= last; leaf++)
        {
            leafNode(leaf);
        }
        for (let low = (size + first) >>> 1, high = (size + last) >>> 1; low >= 1;
            low >>>= 1, high >>>= 1)
        {
            for (let node = low; node <= high; node++)
            {
                join(node);
            }
        }
    };

    /** @param {number} from @param {number} frames @param {boolean} on */
    const mark = (from, frames, on)=>{
        for (let frame = from; frame < from + frames; frame++)
        {
            if (on)
            {
                bitmap[frame >>> 5] |= 1 << (frame & 31);
            }
            else
            {
                bitmap[frame >>> 5] &= ~(1 << (frame & 31));
            }
        }
        refresh(Math.floor(from / LEAF), Math.floor((from + frames - 1) / LEAF));
    };

    /**
     * The first frame of a free run of `frames`, the lowest such (or the
     * highest, `top`), or -1.
     *
     * @param {number} frames @param {boolean} top
     */
    const find = (frames, top)=>{
        if (get(1, BEST) < frames)
        {
            return -1;
        }
        // Down to the leaf where the run starts, or to the pair of nodes it spans.
        let node = 1;
        let first = 0;
        while (node < size)
        {
            const left = 2 * node;
            const right = left + 1;
            const across = get(left, SUF) + get(right, PRE) >= frames;
            const half = size / 2 ** (Math.floor(Math.log2(node)) + 1) * LEAF;
            if (top)
            {
                if (get(right, BEST) >= frames)
                {
                    node = right;
                    first += half;
                    continue;
                }
                if (across)
                {
                    return first + half + get(right, PRE) - frames;
                }
                node = left;
                continue;
            }
            if (get(left, BEST) >= frames)
            {
                node = left;
                continue;
            }
            if (across)
            {
                return first + half - get(left, SUF);
            }
            node = right;
            first += half;
        }
        // In one leaf: its bits.
        const length = lengthOf(node - size);
        const order = top ? Array.from({ length }, (_, k)=>length - 1 - k)
            : Array.from({ length }, (_, k)=>k);
        let run = 0;
        for (const k of order)
        {
            run = used(first + k) ? 0 : run + 1;
            if (run === frames)
            {
                return top ? first + k : first + k - frames + 1;
            }
        }
        return -1;
    };

    if (fresh)
    {
        bitmap.fill(0);
        tree.fill(0);
        refresh(0, leaves - 1);
    }

    return {
        /**
         * A run of `frames` free frames given: the lowest, or the highest for a
         * stack (`top`); its first frame, or -1 where no run is that long.
         *
         * @param {number} frames @param {{ top?: boolean }} [options]
         */
        take(frames, { top = false } = {}){
            const at = find(frames, top);
            if (at >= 0)
            {
                mark(at, frames, true);
            }
            return at;
        },
        /**
         * One frame given, from a leaf partly given already where one has room,
         * so the long runs stay whole; -1 where none is free.
         */
        takeOne(){
            for (let leaf = 0; leaf < leaves; leaf++)
            {
                const best = get(size + leaf, BEST);
                if (best > 0 && best < lengthOf(leaf))
                {
                    const at = (()=>{
                        for (let k = 0; k < lengthOf(leaf); k++)
                        {
                            if (!used(leaf * LEAF + k))
                            {
                                return leaf * LEAF + k;
                            }
                        }
                        return -1;
                    })();
                    mark(at, 1, true);
                    return at;
                }
            }
            const at = find(1, false);
            if (at >= 0)
            {
                mark(at, 1, true);
            }
            return at;
        },
        /** `frames` frames from `from` given back. @param {number} from @param {number} frames */
        give(from, frames){
            mark(from, frames, false);
        },
        /** Whether frame `frame` is given. @param {number} frame */
        given: frame=>used(frame),
        /** The longest run free. */
        longest: ()=>get(1, BEST),
        count,
    };
}
