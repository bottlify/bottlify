/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a device's contexts hold bound, in the run's memory, kept by a walk in Rust over the records
 * of the program's ring (`lib.rs`): an object is a number here, and a record names it by the
 * program's pointer. Nothing of it is joined yet (roadmap/d3d10-recorded-in-rust.md).
 */

import { bufferReaching } from '@bottlify/cellar';
import { rustModule } from '../../../../system/rust-module.js';
import { BINDINGS_32, BINDINGS_64 } from './bindings.bytes.js';

/** Direct3D 11's contexts hold all they bind; Direct3D 10's device its rasterizer state alone. */
export const KEEPS_ALL = 1;
export const KEEPS_RASTERIZER = 2;

/** @typedef {{ walk: (head: number, context: number, at: number, end: number) => number,
 *     name: (head: number, pointer: number, object: number) => void,
 *     drawn: (head: number, context: number, count: number, instances: number) => void,
 *     fresh: (context: number) => void }} Calls */

/**
 * @param {import('../../../../system/slot-rows.js').Run} run
 * @param {{ objects: number, keeps: number }} how  how many objects there may be at once, and what
 *     a context keeps alive
 */
export function createBindings(run, { objects, keeps }){
    const exports = rustModule(run.memory, BINDINGS_32, BINDINGS_64);
    const calls = /** @type {Calls} */ (/** @type {unknown} */ (exports));
    /** @type {Record<string, number>} */
    const layout = {};
    for (const [name, value] of Object.entries(exports))
    {
        if (typeof value === 'function' && value.length === 0)
        {
            layout[name] = value();
        }
    }
    /** @type {number[]} */
    const places = [];
    /** @param {number} words */
    const placed = words=>{
        const at = run.place(words * 4, { name: 'binds' });
        places.push(at);
        return new Uint32Array(bufferReaching(run.memory, at + words * 4), at, words).fill(0);
    };
    // Half empty at the most: a pointer is found in a look or two.
    const pairs = 2 ** Math.ceil(Math.log2(objects * 2));
    const head = placed(layout.HEAD);
    const rows = placed((objects + 1) * layout.ROW);
    const names = placed(pairs * 2);
    head[layout.ROWS] = rows.byteOffset / 4;
    head[layout.ROW_COUNT] = objects + 1;
    head[layout.NAMES] = names.byteOffset / 4;
    head[layout.MASK] = pairs - 1;
    head[layout.KEEPS] = keeps;
    const at = head.byteOffset / 4;
    return {
        layout: Object.freeze(layout),
        head,
        rows,
        /** A context's block, fresh. */
        context(){
            const block = placed(layout.BLOCK);
            calls.fresh(block.byteOffset / 4);
            return block;
        },
        /** What a pointer of the program's names, 0 for nothing. @param {number} pointer
         * @param {number} object */
        name: (pointer, object)=>calls.name(at, pointer, object),
        /**
         * Walks records, and says where it stopped: at `end`, or where the host has lists to empty
         * first, or a record to refuse.
         *
         * @param {Uint32Array} block @param {number} from  a word of the run's memory
         * @param {number} end
         */
        walk: (block, from, end)=>calls.walk(at, block.byteOffset / 4, from, end) >>> 0,
        dispose(){
            places.splice(0).forEach(place=>run.give(place));
        },
    };
}
