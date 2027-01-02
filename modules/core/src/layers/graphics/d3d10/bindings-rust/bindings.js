/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a device's contexts hold bound, in the run's memory, kept in Rust (`lib.rs`): blocks of
 * words, one a context, and a row for each object bound. `bound.js` is the state a device has of
 * it, with an object for each number.
 */

import { bufferReaching } from '@bottlify/cellar';
import { rustModule } from '../../../../system/rust-module.js';
import { BINDINGS_32, BINDINGS_64 } from './bindings.bytes.js';

/** Direct3D 11's contexts hold all they bind; Direct3D 10's device its rasterizer state alone. */
export const KEEPS_ALL = 1;
export const KEEPS_RASTERIZER = 2;

/** The numbers of the objects one run names, and the rows, there is room for at first: made twice
 * as much each time it is short. */
const NAMED = 1 << 10;
const FIRST_ROWS = 256;

/** What is said of a context in the module, as told by words.
 *
 * @typedef {{ walk: (head: number, context: number, at: number, end: number) => number,
 *     drawn: (head: number, context: number, count: number, instances: number) => void,
 *     fresh: (context: number) => void,
 *     copy: (from: number, to: number, count: number) => void,
 *     names: (context: number, into: number) => number,
 *     has: (context: number, object: number) => number }} Kept */
/**
 * What binds there and lets go.
 *
 * @typedef {{ bind: (head: number, at: number, count: number, list: number) => void,
 *     bind_views: (head: number, context: number, at: number, count: number, list: number) => void,
 *     bind_targets: (head: number, context: number, count: number, depth: number,
 *         list: number) => void,
 *     bind_rasterizer: (head: number, context: number, object: number) => void,
 *     hold_all: (head: number, context: number, more: number) => void }} Binds
 */

/** @param {import('../../../../system/slot-rows.js').Run} run */
export function createBindings(run){
    const exports = rustModule(run.memory, BINDINGS_32, BINDINGS_64);
    const calls = /** @type {Kept & Binds} */ (/** @type {unknown} */ (exports));
    /** @type {Record<string, number>} */
    const layout = {};
    for (const [name, value] of Object.entries(exports))
    {
        if (typeof value === 'function' && value.length === 0)
        {
            layout[name] = value();
        }
    }
    /** @type {Set<number>} */
    const places = new Set();
    /** @param {number} words */
    const placed = words=>{
        const at = run.place(words * 4, { name: 'binds' });
        places.add(at);
        return new Uint32Array(bufferReaching(run.memory, at + words * 4), at, words).fill(0);
    };
    /** @param {Uint32Array} words */
    const give = words=>{
        places.delete(words.byteOffset); // cold: a context, a copy or outgrown room ends.
        run.give(words.byteOffset);
    };
    const head = placed(layout.HEAD);
    const at = head.byteOffset / 4;
    let rows = placed(FIRST_ROWS * layout.ROW);
    let named = placed(NAMED);
    head[layout.ROWS] = rows.byteOffset / 4;
    head[layout.NAMED] = named.byteOffset / 4;
    return {
        layout: Object.freeze(layout),
        calls,
        head,
        /** The head's word, which every call is given first. */
        at,
        get rows(){
            return rows;
        },
        /** How many rows there are, the first of them nobody's. */
        get count(){
            return rows.length / layout.ROW;
        },
        get named(){
            return named;
        },
        /** Room for the rows of twice as many. */
        grow(){
            const more = placed(rows.length * 2);
            calls.copy(rows.byteOffset / 4, more.byteOffset / 4, rows.length);
            give(rows);
            rows = more;
            head[layout.ROWS] = rows.byteOffset / 4;
        },
        /** Room for the numbers of as many objects, what was there gone. @param {number} count */
        room(count){
            if (count > named.length)
            {
                give(named);
                named = placed(Math.max(count, named.length * 2));
                head[layout.NAMED] = named.byteOffset / 4;
            }
        },
        /** A context's block, fresh. */
        context(){
            const block = placed(layout.BLOCK);
            calls.fresh(block.byteOffset / 4);
            return block;
        },
        placed,
        give,
        dispose(){
            places.forEach(place=>run.give(place));
            places.clear();
        },
    };
}
