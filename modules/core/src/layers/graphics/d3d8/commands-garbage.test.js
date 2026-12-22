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
import { bytesAllocatedBy } from '../opengl/allocation.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';

const RING = 0x1000;
const RECORDS = 64;
const ROUNDS = 100;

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
                    // Two of whatever a call counts, a fraction where it takes one.
                    view.setUint32(at + 8 + k * 4, 2, true);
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
            const made = await bytesAllocatedBy(play, { windows: 6 }) / (ROUNDS * RECORDS);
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
