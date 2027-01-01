/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * `graphics.lockTouches` over a program of its own: it locks its back buffer three times, reads a
 * pixel of it and writes one two pages on, and the report says so, for Direct3D 8 and 9.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { IDIRECT3DDEVICE8_SLOTS, IDIRECT3DSURFACE8_SLOTS }
    from './layers/graphics/seam/vtables.js';
import { IDIRECT3DDEVICE9_SLOTS, IDIRECT3DSURFACE9_SLOTS }
    from './layers/graphics/d3d9/interfaces.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const LOCKS = 3;

/** @param {number} value */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];
/** @param {readonly any[]} slots @param {string} name */
const slot = (slots, name)=>3 + slots.findIndex(([entry])=>entry === name);

/** @param {8 | 9} version */
function program(version){
    const library = version === 8 ? 'D3D8.dll' : 'D3D9.dll';
    const create = `Direct3DCreate${version}`;
    const [device, surface] = version === 8 ? [IDIRECT3DDEVICE8_SLOTS, IDIRECT3DSURFACE8_SLOTS]
        : [IDIRECT3DDEVICE9_SLOTS, IDIRECT3DSURFACE9_SLOTS];
    // Size, X8R8G8B8, one back buffer, no multisampling (9: and its quality), DISCARD, the
    // window, windowed, no depth (and its format), LOCKABLE_BACKBUFFER, the rate, the interval.
    const present = [64, 64, 22, 1, 0, ...version === 9 ? [0] : [], 1, 0, 1, 0, 0, 1, 0, 0];
    const window = (version === 8 ? 6 : 7) * 4;
    return buildExe({
        imports: { 'USER32.dll': ['RegisterClassA', 'CreateWindowExA', 'DefWindowProcA'],
            [library]: [create], 'KERNEL32.dll': ['ExitProcess'] },
        codeSize: 0x400,
        data: { className: [...Buffer.from('BottlifyLock'), 0], wndclass: new Array(40).fill(0),
            present: present.flatMap(u32), device: u32(0), surface: u32(0),
            locked: [...u32(0), ...u32(0)] },
        code: ({ iat, at })=>{
            const push = (/** @type {number} */ value)=>[0x68, ...u32(value)];
            const call = (/** @type {string} */ name)=>[0xff, 0x15, ...u32(iat(name))];
            /** What ends the program with 1, stepped over where the method answered 0. */
            const refused = [...push(1), ...call('ExitProcess')];
            /** A method of the interface in ESI, its arguments left to right. */
            const method = (/** @type {number} */ index, /** @type {number[][]} */ args)=>[
                ...args.slice().reverse().flat(), 0x56, 0x8b, 0x06, 0xff, 0x90, ...u32(index * 4),
                0x85, 0xc0, 0x74, refused.length, ...refused]; // test eax, eax; je
            const held = [
                ...method(slot(surface, 'LockRect'), [push(at('locked')), push(0), push(0)]),
                0xa1, ...u32(at('locked') + 4), //          mov eax, [locked.pBits]
                0x8b, 0x08, 0x41, //                        mov ecx, [eax]; inc ecx
                0x01, 0x88, ...u32(0x2000), //              add [eax + 0x2000], ecx
                ...method(slot(surface, 'UnlockRect'), []),
            ];
            return [
                0xa1, ...u32(iat('DefWindowProcA')), 0xa3, ...u32(at('wndclass') + 4),
                0xc7, 0x05, ...u32(at('wndclass') + 36), ...u32(at('className')),
                ...push(at('wndclass')), ...call('RegisterClassA'),
                ...push(0), ...push(0), ...push(0), ...push(0), ...push(64), ...push(64),
                ...push(0), ...push(0), ...push(0x00cf0000), ...push(at('className')),
                ...push(at('className')), ...push(0), ...call('CreateWindowExA'),
                0xa3, ...u32(at('present') + window), 0x89, 0xc7, // mov edi, eax
                ...push(version === 8 ? 220 : 32), ...call(create), 0x89, 0xc6, // mov esi, eax
                ...method(version === 8 ? 15 : 16, [push(0), push(1), [0x57], push(0x20),
                    push(at('present')), push(at('device'))]),
                0x8b, 0x35, ...u32(at('device')),
                ...method(slot(device, 'GetBackBuffer'), [...version === 9 ? [push(0)] : [],
                    push(0), push(0), push(at('surface'))]),
                0x8b, 0x35, ...u32(at('surface')),
                ...Array(LOCKS).fill(held).flat(),
                ...push(0), ...call('ExitProcess'),
            ];
        },
    });
}

for (const version of /** @type {const} */ ([8, 9]))
{
    test(`what a Direct3D ${version} program touches of its locked back buffer is counted`,
        { timeout: 60_000 }, async()=>{
            const gpu = createFakeDevice();
            const app = await createApp({ executable: program(version),
                graphics: { lockTouches: true },
                device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
                    canvas: gpu.canvas,
                    adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' } } });
            try
            {
                assert.equal(await app.run({ timeoutMs: 50_000 }), 0);
                const graphics = app.debug.tables().find((/** @type {any} */ layer)=>
                    layer.name === 'graphics');
                const lines = graphics?.metrics?.shadow?.lockTouches;
                assert.equal(lines?.length, 1, JSON.stringify(lines));
                assert.match(lines[0], new RegExp(`^format 22 64x64 flags 0x0: ${LOCKS} locks, 0 of`
                    + ' them not watched, 0 never touched; of [45] pages a lock 2\\.0 touched,'
                    + ' 1\\.0 changed'));
                // The program's own code between them, and nothing it asks of the host.
                const [, each, most] = /between them (\d+) instructions of all threads, the most (\d+)/
                    .exec(lines[0]) ?? [];
                assert.ok(Number(each) > 0 && Number(most) < 500, lines[0]);
                assert.ok(lines[0].includes(`(${LOCKS} to 500, `)
                    && lines[0].endsWith(', 0.0 calls of the host'), lines[0]);
            }
            finally
            {
                await app.dispose();
            }
        });
}
