/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * x87-track - where the x87's stack is as each block of a region begins and ends, by what its
 * instructions do to it. The emitter's plan begins with it, and a region's summary says it.
 */

import { inlineReturns, blockIndex, callsOut, endsInCall, instructionCount } from '../region.js';
import { wordTable, openTables, closeTables, u8Table, fillWords } from './workspace.js';
import { withTop, IDENTITY, afterBlock } from './x87-stack.js';

/** @typedef {import('./x87.js').StackState} StackState */
/** @typedef {import('./x87.js').Tracking} Tracking */

/**
 * The planning's and the emitter's states, shapes and floats are read and never written:
 * one frozen record for each value met, made once per thread, rather than one a block or
 * an instruction. Bounded: past `KEPT` values a record is made each time.
 *
 * @template T @param {Map<number, T>} kept @param {number} key @param {(key: number) => T} make
 * @returns {T}
 */
export function interned(kept, key, make){
    let one = kept.get(key);
    if (one === undefined)
    {
        one = Object.freeze(make(key));
        if (kept.size < KEPT)
        {
            kept.set(key, one);
        }
    }
    return one;
}
const KEPT = 4096;

/** @type {Map<number, StackState>} */
const STATES = new Map();

/** @param {number} at @returns {StackState} */
const stateOf = at=>({ top: at & 7,
    slot: Object.freeze([at >> 3 & 7, at >> 6 & 7, at >> 9 & 7, at >> 12 & 7, at >> 15 & 7,
        at >> 18 & 7, at >> 21 & 7, at >> 24 & 7]) });

/** @param {number} packed @returns {StackState} */
export const unpackState = packed=>interned(STATES, packed, stateOf);

/**
 * The top a call leaves, as the code after it takes it: one below the call's
 * when the first x87 instruction there reads a register before anything
 * pushes -- a function returns its float in ST0, the caller's stack empty at
 * the call, as the x87 calling conventions have it -- and the call's
 * otherwise. The code after a call made as a wasm call tests the top the
 * callee left against this one (`x87AfterCall`). Which it is, forming noted of
 * the block (`x87Reads`).
 *
 * @param {import('../region.js').Block} block  the return address's
 * @param {number} top  the top at the call
 */
export function topAfterCall(block, top){
    return block.x87Reads ? (top - 1) & 7 : top;
}

/**
 * The tracker follows targets in exit order. A return visits its callers
 * in emitting order, which can differ from the loop planner's order.
 * @param {import('../region.js').Region} region
 * @param {Pick<Map<number, number>, 'get' | 'has'>} index
 */
export function successorTable(region, index){
    const { blocks } = region;
    const returns = inlineReturns(region, index);
    const first = wordTable(blocks.length + 1);
    let bound = 0;
    for (let i = 0; i < blocks.length; i++)
    {
        bound += blocks[i].exit.targets.length + 1 + (returns.get(blocks[i].start)?.length ?? 0);
    }
    const to = wordTable(bound);
    let count = 0;
    for (let i = 0; i < blocks.length; i++)
    {
        const block = blocks[i];
        const { kind, targets, next } = block.exit;
        first[i] = count;
        const back = kind === 'ret' ? returns.get(block.start) : undefined;
        const named = targets.length
            + (kind === 'fallthrough' || kind === 'jcc' || kind === 'loop' ? 1 : back?.length ?? 0);
        for (let t = 0; t < named; t++)
        {
            const target = t < targets.length ? targets[t]
                : back === undefined ? next : back[t - targets.length];
            const j = index.get(target);
            let known = j === undefined;
            for (let at = first[i]; !known && at < count; at++)
            {
                known = to[at] === j;
            }
            if (!known)
            {
                to[count++] = /** @type {number} */ (j);
            }
        }
    }
    first[blocks.length] = count;
    return { first, to, index };
}

/**
 * A block keeps the first top it propagated. A conflicting edge exits
 * at that block. An unknown top needs a guard or, without guessing, a cut.
 * @param {import('../region.js').Region} region
 * @param {number} entryTop
 * @param {boolean} [callReturn]
 * @param {boolean} [guess]
 * @param {ReturnType<typeof successorTable>} [paths]
 * @returns {{ states: (StackState | null)[], cut: Set<number>, ends: (StackState | null)[],
 *     guarded: Map<number, number> }}
 *     `ends`: the state at each block's end (null when the block is cut or tracking stops in
 *     it); `guarded`: the blocks compiled for a guessed top, by index, with that top
 */
export function trackRegion(region, entryTop, callReturn = false, guess = true, paths){
    // Its tables are its own: what it answers is decoded out of them, so the runtime's
    // summaries and stops (`summary.js`, `translated-once.js`) take none outside a region.
    openTables();
    try
    {
        return trackTables(region, entryTop, callReturn, guess,
            paths ?? successorTable(region, blockIndex(region.blocks)));
    }
    finally
    {
        closeTables();
    }
}

/**
 * `trackRegion` inside its scope of tables.
 *
 * @param {import('../region.js').Region} region @param {number} entryTop
 * @param {boolean} callReturn @param {boolean} guess
 * @param {ReturnType<typeof successorTable>} paths
 * @returns {ReturnType<typeof trackRegion>}
 */
function trackTables(region, entryTop, callReturn, guess, paths){
    const blocks = region.blocks;
    const count = blocks.length;
    const { index, first, to } = paths;
    // The entry's block by its address, not by its place: the blocks are in
    // address order, and a region formed at a return address has the call
    // site's block below it -- seeding the first block left the entry's own
    // x87 with no state and every form in it refused.
    const entry = index.get(region.entry) ?? 0;
    // By call block, its return address's block when the call is a wasm call, or -1; by
    // block, the call block whose return address it is, or -1.
    const returnOf = wordTable(count, -1);
    const callerOf = wordTable(count, -1);
    for (let i = 0; i < count; i++)
    {
        const block = blocks[i];
        const { kind, next } = block.exit;
        returnOf[i] = callReturn && callsOut(block, index) ? index.get(next) ?? -1 : -1;
        // A call through a register or a slot as one by its address: a virtual
        // method returns its float as any function does.
        const calls = kind === 'call' || kind === 'indirect' && endsInCall(block);
        const j = calls ? index.get(next) : undefined;
        if (j !== undefined && callerOf[j] < 0)
        {
            callerOf[j] = i;
        }
    }
    /**
     * The blocks the propagation starts from, each with its state, in the order they
     * became seeds: the entry, and every block guarded. None of them is cut by an edge
     * that arrives with another top.
     */
    const seed = wordTable(count, -1);
    const seeds = wordTable(count);
    seed[entry] = withTop(IDENTITY, entryTop);
    seeds[0] = entry;
    /** @type {Map<number, number>} */
    const guarded = new Map();
    // Where tops are guessed no block is ever cut.
    /** @type {Set<number>} */
    const cut = guess ? UNCUT : new Set();
    const tables = { blocks, first, to, returnOf, seed, seeds, seedCount: 1, cut, guarded,
        pending: wordTable(count), ends: wordTable(count), seen: u8Table(count),
        work: wordTable(2 * count) };
    // A block met with two tops is guarded as the propagation meets it. What
    // no tracked edge reaches is guessed after, and the propagation run again
    // from it: a pass for each such block in a chain of them, at most.
    for (let pass = 0; pass <= count; pass++)
    {
        propagate(tables, guess);
        if (!guess)
        {
            break;
        }
        let added = false;
        for (let j = 0; j < count; j++)
        {
            if (stateAt(tables, j) >= 0 || seed[j] >= 0 || instructionCount(blocks[j]) === 0)
            {
                continue;
            }
            const caller = callerOf[j];
            if (caller >= 0 && stateAt(tables, caller) < 0
                && instructionCount(blocks[caller]) > 0)
            {
                // Its call's block has no state yet and is guessed in this pass or
                // a later one: the pass after that knows the top the block ends
                // with. Guessed beside it, a return address took the entry's top
                // whatever the callee leaves, and the test after the call (which
                // takes a float returned into account) never passed: every such
                // return left for the host.
                continue;
            }
            const end = caller < 0 ? -1 : tables.ends[caller];
            const top = caller < 0 ? entryTop
                : topAfterCall(blocks[j], end < 0 ? entryTop : end & 7);
            guarded.set(j, top);
            seed[j] = withTop(IDENTITY, top);
            seeds[tables.seedCount++] = j;
            added = true;
        }
        if (!added)
        {
            break;
        }
    }
    /** @type {(StackState | null)[]} */
    const states = new Array(count);
    /** @type {(StackState | null)[]} */
    const ends = new Array(count);
    for (let i = 0; i < count; i++)
    {
        const state = stateAt(tables, i);
        states[i] = state < 0 ? null : unpackState(state);
        ends[i] = tables.ends[i] < 0 ? null : unpackState(tables.ends[i]);
    }
    return { states, cut, ends, guarded };
}

/** No block, for every region whose tops are guessed: nothing writes it. @type {Set<number>} */
const UNCUT = new Set();

/**
 * The state a block starts in after `propagate`, packed, or -1.
 *
 * @param {Tracking} t @param {number} i
 */
const stateAt = (t, i)=>(t.cut.has(i) || t.pending[i] < 0 ? -1 : t.pending[i]);

/**
 * Every state the seeds reach, as a fixed point, into `pending` and `ends`. With
 * `guess`, a block two tops meet at joins the seeds with the first.
 *
 * @param {Tracking} t @param {boolean} guess
 */
function propagate(t, guess){
    const { blocks, first, to, returnOf, seed, seeds, cut, guarded, pending, ends, seen,
        work } = t;
    const count = blocks.length;
    // A fixed point rather than one forward sweep. A block met with two
    // different tops is cut, and a cut block seeds nothing -- so the sweep is
    // repeated whenever a cut is found, this time not letting the cut block
    // hand its state to a successor that another, agreeing predecessor should
    // decide. Without the repetition the first predecessor to arrive poisoned
    // the join: a block was cut after it had already propagated, and the join
    // kept a state the region could no longer justify. At most one round per
    // block, since every round that does not stop the loop adds a cut.
    for (let round = 0; round <= count; round++)
    {
        fillWords(pending, -2, 0, count);
        seen.fill(0);
        fillWords(ends, -1, 0, count);
        let head = 0;
        let tail = 0;
        for (let s = 0; s < t.seedCount; s++)
        {
            pending[seeds[s]] = seed[seeds[s]];
            work[tail++] = seeds[s];
        }
        let addedCut = false;
        while (head < tail)
        {
            const i = work[head++];
            if (seen[i] !== 0 || cut.has(i) || pending[i] === -2)
            {
                continue;
            }
            seen[i] = 1;
            // By the transition forming folded of the block: no record of it is read.
            const state = afterBlock(blocks[i], pending[i]);
            ends[i] = state;
            if (state < 0)
            {
                // Tracking stopped inside the block: its successors are not
                // reached from here with a known state; whatever else reaches
                // them decides. (The block itself exits before the instruction.)
                continue;
            }
            const after = returnOf[i];
            for (let e = first[i], last = first[i + 1] + (after >= 0 ? 1 : 0); e < last; e++)
            {
                const j = e < first[i + 1] ? to[e] : after;
                const known = pending[j];
                if (known === -2)
                {
                    pending[j] = j === after
                        ? withTop(IDENTITY, topAfterCall(blocks[j], state & 7)) : state;
                    work[tail++] = j;
                }
                else if (known !== -1 && (known & 7) !== (state & 7))
                {
                    if (seed[j] >= 0)
                    {
                        // The region's own entry block is compiled for the
                        // top the region was formed at, whatever other path
                        // reaches it: the edge that arrives with a different
                        // top leaves at the entry (see `x87Edge`), and the
                        // runtime forms a region there for the top it has.
                        // Cutting the entry instead would publish no entry at
                        // all and the miss would repeat forever. A guarded
                        // block keeps its top the same way.
                        continue;
                    }
                    if (guess)
                    {
                        // The state that came first is the block's, and was
                        // handed on already: the block tests the top instead.
                        seed[j] = known;
                        seeds[t.seedCount++] = j;
                        guarded.set(j, known & 7);
                        continue;
                    }
                    // Two tops meet: the block cannot be compiled for both.
                    cut.add(j);
                    pending[j] = -1;
                    addedCut = true;
                }
                // A different permutation with the same top is fixed on the edge.
            }
        }
        if (!addedCut)
        {
            break;
        }
    }
}
