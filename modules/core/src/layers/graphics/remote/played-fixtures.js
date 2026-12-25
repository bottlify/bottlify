/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the gates of Direct3D 10 and 11 drawn elsewhere share
 * (`d3d10-played.itest.js`, `d3d11-played.itest.js`): a seeded program's
 * choices, guest memory in a run's memory with the engine's write watch, and a shader.
 */

import { createHash } from 'node:crypto';
import { sharedGuest } from './lending.fixture.js';
import { SHADER_KIND, SYSTEM_VALUE } from '../d3d10/dxbc.js';
import {
    assemble, cb, dclConstantBuffer, dclOutput, mov, o, ret,
} from '../d3d10/shader-fixtures.js';

/** @param {number} seed */
export const random = seed=>{
    let drawn = 0;
    const next = ()=>createHash('sha256').update(`${seed}:${drawn++}`).digest()
        .readUInt32LE(0) / 4294967296;
    return {
        /** @param {number} n */
        below: n=>Math.floor(next() * n),
        /** @template T @param {T[]} list @returns {T} */
        pick: list=>list[Math.floor(next() * list.length)],
        float: ()=>next() * 2 - 1,
    };
};

/** The processes the gates are run in. */
export const WIDTHS = /** @type {const} */ ([32, 64]);

/**
 * Guest memory as the engine gives it: a bump heap in a run's memory both sides
 * read (`sharedGuest`), and the engine's write watch at page grain. A 64-bit process's lies
 * past 4 GiB, where an address cut to its low dword is another's.
 *
 * @param {32 | 64} [bits]
 */
export async function guestMemory(bits = 32, ramBytes = 1 << 20){
    const long = bits === 64;
    const base = long ? 2 ** 32 : 0;
    const shared = await sharedGuest({ ramBytes, base, pointerSize: long ? 8 : 4 });
    let next = base + 0x10000;
    /** A store of the program's, after the holds over it. @param {number} address @param {Uint8Array} bytes */
    const store = (address, bytes)=>{
        shared.writing(address, bytes.length);
        shared.ram.set(bytes, address - base);
    };
    return {
        /** What the program reads at an address. @param {number} address @param {number} length */
        load: (address, length)=>shared.ram.subarray(address - base, address - base + length),
        store,
        shared,
        /** @type {import('../d3d10/render.js').GuestStorage} */
        storage: {
            allocate: bytes=>{
                const at = next;
                next += Math.ceil(bytes / 0x1000) * 0x1000;
                return at;
            },
            free: ()=>{},
            memory: shared.guest,
            watchWrites: shared.watchWrites,
        },
    };
}

/** A pixel shader whose colour is the first register of cb0. */
export const constantPixelShader = ()=>assemble({
    kind: SHADER_KIND.PIXEL,
    outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
    instructions: [dclConstantBuffer(0, 1), dclOutput(o(0)), mov(o(0), cb(0, 0)), ret()],
});
