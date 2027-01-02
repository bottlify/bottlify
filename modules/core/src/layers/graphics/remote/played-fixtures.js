/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the gates of Direct3D 10 and 11 drawn elsewhere share
 * (`d3d10-played.itest.js`, `d3d11-played.itest.js`): a seeded program's
 * choices, guest memory in a run's memory with the engine's write watch, and a shader.
 *
 * cold: tests alone.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { sharedGuest } from './lending.fixture.js';
import { D3D10_BIND, D3D10_QUERY, D3D10_USAGE, S_OK } from '../d3d10/constants.js';
import { SHADER_KIND, SYSTEM_VALUE } from '../d3d10/dxbc.js';
import {
    assemble, cb, colouredGeometryShader, dclConstantBuffer, dclOutput, mov, o, ret,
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
 * @param {32 | 64} [bits] @param {number} [ramBytes]
 * @param {boolean} [lentAlone]  what the played side was not lent is out on the disk: a read of it
 *     fails the test (`fence.js`, `alone`)
 */
export async function guestMemory(bits = 32, ramBytes = 1 << 20, lentAlone = false){
    const long = bits === 64;
    const base = long ? 2 ** 32 : 0;
    const shared = await sharedGuest({ ramBytes, base, pointerSize: long ? 8 : 4,
        putOut: lentAlone, unread: detail=>assert.fail(detail) });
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

/**
 * Draws through a geometry shader, and what one streams out drawn again and counted: each object
 * made for it and let go of as it is bound.
 *
 * @param {any} device @param {any} context  the device itself, by Direct3D 10
 * @param {() => void} draw @param {number} stride  of what is streamed out
 * @returns {any} the query that counts it
 */
export function streamedDraws(device, context, draw, stride){
    /** @param {string} method @param {any[]} args */
    const made = (method, ...args)=>{
        const held = /** @type {any} */ ({});
        assert.equal(device[method](...args, held), S_OK, method);
        return held.shader ?? held.resource ?? held.query;
    };
    const query = made('CreateQuery', { Query: D3D10_QUERY.SO_STATISTICS, MiscFlags: 0 });
    const through = made('CreateGeometryShader', colouredGeometryShader());
    const out = made('CreateGeometryShaderWithStreamOutput', colouredGeometryShader(),
        ['SV_POSITION', 'COLOR'].map(SemanticName=>({ Stream: 0, SemanticName, SemanticIndex: 0,
            StartComponent: 0, ComponentCount: 4, OutputSlot: 0 })), [stride], 0);
    const into = made('CreateBuffer', { ByteWidth: 4096, Usage: D3D10_USAGE.DEFAULT,
        BindFlags: D3D10_BIND.VERTEX_BUFFER | D3D10_BIND.STREAM_OUTPUT, CPUAccessFlags: 0,
        MiscFlags: 0 }, null);
    context.GSSetShader(through);
    draw();
    query.Begin();
    context.GSSetShader(out);
    context.SOSetTargets([into], [0]);
    draw();
    // After what it has.
    context.SOSetTargets([into], [-1]);
    draw();
    query.End();
    context.SOSetTargets([], []);
    context.GSSetShader(null);
    context.IASetVertexBuffers(0, [into], [stride], [0]);
    context.DrawAuto();
    [through, out, into].forEach(one=>one.release());
    draw();
    return query;
}
