/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GDI+'s exports over a fake guest memory, for the families' tests: a call
 * by name with REALs passed as their bits, as the guest passes them, and
 * the shapes the API hands back read out of memory. A 64-bit machine's
 * memory may lie past 4 GiB (`at`), where an address cut to its low dword
 * reaches nothing; `view` and `memory` are its bytes from its first.
 */

import { guestOver } from '../common/guest.fixture.js';
import { createGdiplusFunctions } from './functions.js';

/**
 * @param {Record<string, any>} [more]
 * @param {{ pointerSize?: 4 | 8, at?: number }} [width]  the process's pointer
 *     width, and the address its memory begins at
 */
export function gdiplusMachine(more = {}, { pointerSize = 4, at: base = 0 } = {}){
    const memory = new Uint8Array(0x40000);
    const view = new DataView(memory.buffer);
    const guest = guestOver(memory, pointerSize, [], 0, base);
    let heap = base + 0x20000;
    /** @type {string[]} */
    const said = [];
    const fns = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
        /** @type {unknown} */ (createGdiplusFunctions({
            guest,
            allocate: bytes=>{
                const at = heap;
                heap += Math.ceil(bytes / 16) * 16;
                return at;
            },
            free: ()=>{},
            divergence: (api, detail)=>said.push(`${api}: ${detail}`),
            ...more,
        })));
    /** A scratch slot for each out-parameter, far from what tests write. */
    let scratch = base + 0x1000;
    const slot = (size = 16)=>{
        const at = scratch;
        scratch += Math.ceil(size / 16) * 16;
        guest.fill(at, 0, size);
        return at;
    };
    const m = {
        memory, view, guest, fns, said, slot,
        /** A REAL's bits, as an argument. @param {number} value */
        real: value=>new Uint32Array(Float32Array.of(value).buffer)[0],
        /** @param {string} name @param {number[]} args */
        call: (name, args)=>fns[name].handler(args),
        /**
         * Calls an export that writes a handle, and hands back the handle.
         *
         * @param {string} name @param {number[]} args  the out-parameter is added last
         */
        make(name, args){
            const out = slot(8);
            const status = fns[name].handler([...args, out]);
            if (status !== 0)
            {
                throw new Error(`${name} answered ${status}`);
            }
            return guest.ptr(out);
        },
        /** @param {number} at */
        u32: at=>guest.u32(at),
        /** @param {number} at */
        i32: at=>guest.i32(at),
        /** @param {number} at @param {number} count */
        f32s: (at, count)=>Array.from({ length: count }, (_, i)=>guest.f32(at + i * 4)),
        /** Points written into a new slot, its address. @param {number[][]} points */
        points(points){
            const at = slot(points.length * 8);
            points.flat().forEach((value, i)=>guest.setF32(at + i * 4, value));
            return at;
        },
        /** @param {number[]} values */
        reals(values){
            const at = slot(values.length * 4);
            values.forEach((value, i)=>guest.setF32(at + i * 4, value));
            return at;
        },
        /** @param {number[]} values */
        dwords(values){
            const at = slot(values.length * 4);
            guest.set32s(at, values);
            return at;
        },
        /**
         * A path's points and types.
         *
         * @param {number} path @returns {{ points: number[][], types: number[] }}
         */
        pathData(path){
            const countAt = slot(4);
            fns.GdipGetPointCount.handler([path, countAt]);
            const count = guest.i32(countAt);
            if (count === 0)
            {
                return { points: [], types: [] };
            }
            const pointsAt = slot(count * 8);
            const typesAt = slot(count);
            fns.GdipGetPathPoints.handler([path, pointsAt, count]);
            fns.GdipGetPathTypes.handler([path, typesAt, count]);
            const flat = m.f32s(pointsAt, count * 2);
            return { points: Array.from({ length: count }, (_, i)=>[flat[i * 2], flat[i * 2 + 1]]),
                types: [...guest.snapshot(typesAt, count)] };
        },
    };
    return m;
}
