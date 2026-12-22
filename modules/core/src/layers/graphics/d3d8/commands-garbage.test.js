/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run of a Direct3D ring makes nothing on its way to the device: every call of every set,
 * from guest memory, on a device whose methods do nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D3D8_COMMANDS } from './commands.js';
import { D3D7_COMMANDS } from '../d3d7/commands.js';
import * as d3d9 from '../d3d9/commands.js';
import { D3D10_COMMANDS } from '../d3d10/commands.js';
import { GuestSpan } from '../internal/guest-span.js';
import { settledBytes } from '../opengl/allocation.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';

const RING = 0x1000;
const RECORDS = 64;
const ROUNDS = 100;

test('the structures a run hands a device are what its records hold, over seeded words and one'
    + ' call after another', ()=>{
    let seed = 0x7a31c5;
    const next = ()=>{
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 4 ^ seed << 13) >>> 0;
    };
    const guest = portOver(new Uint8Array(0x8000));
    /** @type {any[]} */
    const seen = [];
    const spy = new Proxy({}, { get: (_, method)=>(/** @type {any[]} */ ...args)=>{
        // As it stands at the call: the next fills it again.
        seen.push([method, ...structuredClone(args)]);
        return 0;
    } });
    /** The reader of a record's copy, a field at a time. @param {number} at */
    const read = at=>{
        const f = (/** @type {number} */ k)=>guest.f32(at + k * 4);
        const u = (/** @type {number} */ k)=>guest.u32(at + k * 4);
        const colour = (/** @type {number} */ k)=>({ r: f(k), g: f(k + 1), b: f(k + 2),
            a: f(k + 3) });
        const vector = (/** @type {number} */ k)=>({ x: f(k), y: f(k + 1), z: f(k + 2) });
        const rect = (/** @type {number} */ k)=>({ left: u(k), top: u(k + 1), right: u(k + 2),
            bottom: u(k + 3) });
        return { f, u, colour, vector, rect };
    };
    /**
     * Each call: its arguments' words, the words copied, and what the device is to be given.
     *
     * @type {Record<string, [number[], number, (copy: ReturnType<typeof read>) => any[]]>}
     */
    const CASES = {
        SetLight: [[3, 0x100], 26, ({ f, u, colour, vector })=>[3, { Type: u(0),
            Diffuse: colour(1), Specular: colour(5), Ambient: colour(9), Position: vector(13),
            Direction: vector(16), Range: f(19), Falloff: f(20), Attenuation0: f(21),
            Attenuation1: f(22), Attenuation2: f(23), Theta: f(24), Phi: f(25) }]],
        SetMaterial: [[0x100], 17, ({ f, colour })=>[{ Diffuse: colour(0), Ambient: colour(4),
            Specular: colour(8), Emissive: colour(12), Power: f(16) }]],
        SetViewport: [[0x100], 6, ({ f, u })=>[{ X: u(0), Y: u(1), Width: u(2), Height: u(3),
            MinZ: f(4), MaxZ: f(5), MinZWord: u(4), MaxZWord: u(5) }]],
        SetScissorRect: [[0x100], 4, ({ rect })=>[rect(0)]],
        StretchRect: [[1, 0x100, 2, 0x200, 1], 8, ({ rect })=>['object', rect(0), 'object',
            rect(4), 1]],
        Clear: [[2, 0x100, 7, 0xff112233, 0x3f000000, 9], 8, ({ u })=>[2, [0, 4].map(k=>({
            x1: u(k) | 0, y1: u(k + 1) | 0, x2: u(k + 2) | 0, y2: u(k + 3) | 0 })), 7, 0xff112233,
        0.5, 9]],
    };
    for (let round = 0; round < 200; round++)
    {
        // Two of each in one run, so that one's values left in place would show in the next.
        const names = Object.keys(CASES);
        const calls = [...names, ...names];
        let at = RING;
        /** @type {any[]} */
        const wanted = [];
        for (const name of calls)
        {
            const [args, copied, given] = CASES[name];
            guest.set32s(at, [d3d9.commandSlot(name), 8 + (args.length + copied) * 4, ...args]);
            const copy = at + 8 + args.length * 4;
            for (let k = 0; k < copied; k++)
            {
                guest.set32(copy + k * 4, next());
            }
            wanted.push([name, ...given(read(copy))]);
            at = copy + copied * 4;
        }
        seen.length = 0;
        d3d9.runCommands(spy, new GuestSpan(guest, RING, at - RING),
            new Array(8).fill('object'), ()=>assert.fail('every call is taken'));
        assert.deepEqual(seen, wanted, `round ${round}`);
    }
});

/** Which argument of a clear is its depth. @type {Record<string, number>} */
const DEPTHS = { Clear: 4, ClearDepthStencilView: 2 };

/** Calls that hand on the bytes the program drew from as they lie: a view of them a call. */
const BYTES_ON = /UP$|^DrawPrimitive$|^DrawIndexedPrimitiveVB$|^UpdateSubresource$/;

for (const [name, set, viewed] of /** @type {[string, any, RegExp | null][]} */ ([
    ['7', D3D7_COMMANDS, BYTES_ON], ['8', D3D8_COMMANDS, /UP$/], ['9', d3d9, /UP$/],
    ['10', D3D10_COMMANDS, BYTES_ON]]))
{
    test(`no call a Direct3D ${name} ring carries leaves anything for the collector on its way to`
        + ' the device', async()=>{
        const bytes = new Uint8Array(new SharedArrayBuffer(0x80000));
        const guest = portOver(bytes);
        const view = new DataView(bytes.buffer);
        const calls = Object.keys(set.COMMANDS);
        /** Every method any call asks for, on the device or an object. @type {any} */
        const device = {};
        const asked = new Proxy({}, { get: (_, key)=>{
            device[key] ??= ()=>0;
            return device[key];
        } });
        /** @param {string} call */
        const runOf = call=>{
            const entry = set.COMMANDS[call];
            const copied = 32 * 4;
            const length = 8 + entry.args * 4 + copied;
            for (let n = 0, at = RING; n < RECORDS; n++, at += length)
            {
                view.setUint32(at, set.commandSlot(call), true);
                view.setUint32(at + 4, length, true);
                for (let k = 0; k < entry.args; k++)
                {
                    // Two of whatever a call counts, and a clear's depth 1: a fraction there is
                    // one number on the heap, as the device takes it for an argument.
                    view.setUint32(at + 8 + k * 4, k === DEPTHS[call] ? 0x3f800000 : 2, true);
                }
                for (let k = 0; k < copied; k += 4)
                {
                    view.setFloat32(at + 8 + entry.args * 4 + k, 0.3 + k + n * 0.01, true);
                }
            }
            return new GuestSpan(guest, RING, length * RECORDS);
        };
        const refused = ()=>{};
        for (let round = 0; round < 30; round++)
        {
            const objects = new Array(RECORDS * 8).fill(round === 0 ? asked : device);
            for (const call of calls)
            {
                set.runCommands(round === 0 ? asked : device, runOf(call), objects, refused);
            }
        }
        const objects = new Array(RECORDS * 8).fill(device);
        const left = [];
        for (const call of calls.filter(one=>!viewed?.test(one)))
        {
            const run = runOf(call);
            const play = ()=>{
                for (let round = 0; round < ROUNDS; round++)
                {
                    set.runCommands(device, run, objects, refused);
                }
            };
            play();
            play();
            const made = await settledBytes(play, 4 * ROUNDS * RECORDS) / (ROUNDS * RECORDS);
            if (made > 4)
            {
                left.push(`${call} ${made.toFixed(0)}`);
            }
        }
        // SetLight made its structures and two closures, 425 bytes a call; Clear 298 for two
        // rectangles, IASetVertexBuffers 387 for two views and a list, RSSetViewports 528.
        assert.deepEqual(left, [], 'bytes a call');
    });
}
