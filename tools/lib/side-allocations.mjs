/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What each side of a command path allocates when both run in one thread under V8's
 * sampling heap profiler: the engine's thread recording and the graphics worker playing.
 * A side is told by marks in the samples' order - an array of a length nothing else
 * makes, large enough to be sampled for certain - because a profile's stacks lose what
 * V8 inlined and the order of its samples does not. Each mark opens or closes its side.
 * What the fake GPU makes, and what it calls makes, is the bench's stand-in, no side's.
 */

import { nodeSites } from './heap-sites.mjs';
import { makeOne } from
    '../../modules/core/src/layers/graphics/opengl/allocation-control.fixture.js';

/** The calls a profile's control makes: some 100 KB of garbage, no side's. */
const CONTROLS = 2000;
const controlled = { made: /** @type {number[] | null} */ (null) };
/** Garbage made in a small function of another file: where it is booked says if sites can be told. */
function control(){
    for (let k = 0; k < CONTROLS; k++)
    {
        makeOne(controlled, k);
    }
}

/** What `allocatedBySide` tells of sites it can tell apart. */
const SITES_TOLD = 'sites: each booked on the function that allocated';

/** The mark of each side, by its length in elements. */
export const MARKS = { engine: 1531, worker: 1543 };

/**
 * Whether a sample is a mark of `length` elements: its elements' store, alone or made in
 * one piece by optimised code with the array and its memento. Elements are 8 bytes in
 * node's V8 and 4 in a browser's, whose pointers are compressed (Electron's).
 * @param {number} size @param {number} length
 */
const isMark = (size, length)=>{
    const wide = size - (16 + 8 * length);
    const narrow = size - (8 + 4 * length);
    return wide === 0 || wide === 32 || wide === 48 || narrow === 0 || narrow === 16
        || narrow === 24;
};

/**
 * The marks of one profiled run: `mark` makes one while `marking` is on, `side` runs
 * work between two of a side's.
 */
export function createMarks(){
    /** Where a mark is kept, so that it is made. */
    const kept = { mark: /** @type {unknown} */ (null), marking: false };
    // Compiled before the profile, as what it stands for is.
    for (let k = 0; k < 50; k++)
    {
        control();
    }
    /** @param {number} length */
    const mark = length=>{
        if (kept.marking)
        {
            kept.mark = new Array(length);
        }
    };
    return {
        mark,
        /** @param {boolean} on */
        marking: on=>{
            kept.marking = on;
            if (on)
            {
                control();
            }
        },
        /**
         * A side's work, marked.
         * @template T @param {'engine' | 'worker'} name @param {(value?: any) => T} work
         * @param {any} [value]
         */
        side: (name, work, value = undefined)=>{
            mark(MARKS[name]);
            try
            {
                return work(value);
            }
            finally
            {
                mark(MARKS[name]);
            }
        },
    };
}

/**
 * The bytes a sampled profile says each side allocated, its samples taken in order between
 * the marks: the worker's while it is open, else the engine's while that is open, else the
 * bench's own; what the fake device makes, and what it calls makes, is no side's. Throws
 * when a side is left open: then the sides cannot be told apart, and no figure is given.
 * @param {any} profile
 * @returns {{ engine: number, worker: number,
 *     sites: { engine: Map<string, number>, worker: Map<string, number> }, told: string }}
 *     `told`: whether each site is the function that allocated, by the profile's control
 */
export function allocatedBySide(profile){
    /** @type {Map<number, number>} */
    const selfBytes = new Map();
    /** The control's garbage: on its own function, and on the one that calls it. */
    let booked = 0;
    let strayed = 0;
    /** What the fake device made, and what it called made: the bench's GPU, not ours. */
    const device = new Set();
    const builtIn = new Set();
    /** @param {any} node @param {boolean} inDevice */
    const walk = (node, inDevice)=>{
        selfBytes.set(node.id, node.selfSize);
        const frame = node.callFrame;
        booked += frame.url.endsWith('/allocation-control.fixture.js') ? node.selfSize : 0;
        strayed += frame.functionName === 'control' ? node.selfSize : 0;
        // The inspector's own answer has been as long as a mark: none is made by a built-in.
        if (frame.url === '' || frame.url.startsWith('node:'))
        {
            builtIn.add(node.id);
        }
        const here = inDevice || /\/fake-device[^/]*\.js$/.test(frame.url);
        if (here)
        {
            device.add(node.id);
        }
        for (const child of node.children)
        {
            walk(child, here);
        }
    };
    walk(profile.head, false);
    const places = nodeSites(profile);
    /**
     * A site by its file's name; a built-in's with its JS caller's
     * (`next :0 <- uniformsOf gpu.js:3470`). @param {number} id
     */
    const siteOf = id=>{
        const { site, via } = /** @type {any} */ (places.get(id));
        const short = site.replace(/ [^ ]*\//, ' ');
        return via ? `${via} :0 <- ${short}` : short;
    };
    /** @type {Map<number, number>} */
    const sampled = new Map();
    for (const sample of profile.samples)
    {
        sampled.set(sample.nodeId, (sampled.get(sample.nodeId) ?? 0) + sample.size);
    }
    const samples = [...profile.samples].sort((a, b)=>a.ordinal - b.ordinal);
    const sides = { engine: 0, worker: 0 };
    /** Bytes by allocating site (`function file:line`), each side's. */
    const sites = { engine: new Map(), worker: new Map() };
    let engine = false;
    let worker = false;
    for (const sample of samples)
    {
        const marked = !builtIn.has(sample.nodeId);
        if (marked && isMark(sample.size, MARKS.engine))
        {
            engine = !engine;
        }
        else if (marked && isMark(sample.size, MARKS.worker))
        {
            worker = !worker;
        }
        else if ((worker || engine) && !device.has(sample.nodeId))
        {
            const side = worker ? 'worker' : 'engine';
            const size = sample.size * /** @type {number} */ (selfBytes.get(sample.nodeId))
                / /** @type {number} */ (sampled.get(sample.nodeId));
            sides[side] += size;
            const site = siteOf(sample.nodeId);
            sites[side].set(site, (sites[side].get(site) ?? 0) + size);
        }
    }
    if (engine || worker)
    {
        throw new Error('a mark was not sampled: the sides cannot be told apart');
    }
    return { ...sides, sites, told: booked >= CONTROLS * 16 && strayed <= booked / 2 ? SITES_TOLD
        : 'sites: a function compiled into its caller is booked on the caller; for each its own'
            + ' run node with --no-turbo-inlining --no-maglev-inlining' };
}
