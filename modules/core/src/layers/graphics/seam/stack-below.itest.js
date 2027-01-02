/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a Direct3D call leaves below the caller's stack pointer. On Windows a method that makes an
 * object goes down into the driver on the caller's stack and writes over what was there; a
 * program that reads a local it never set lives by that. So do ours (`usesStack`), and the calls
 * a frame is made of do not: they stay as quick as they were.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import { at, held, u32, widthProgram } from '../../../../../../tools/fixtures/width-program.mjs';
import { describe } from './vtables.js';
import * as eight from './vtables.js';
import * as nine from '../d3d9/interfaces.js';

const MARK = 0x5a5a1234;
/** Where the mark lies under the stack pointer, past what the call itself pushes. */
const BELOW = -0x200;
const E_MINE = 7;

const IID_IDIRECTDRAW7 = [0xc0, 0x5e, 0xe6, 0x15, 0x9c, 0x3b, 0xd2, 0x11, 0xb9, 0x2f, 0, 0x60,
    0x97, 0x97, 0xea, 0x5b];
const IID_IDIRECT3D7 = [0x77, 0x9e, 0x04, 0xf5, 0x61, 0x48, 0xd2, 0x11, 0xa4, 0x07, 0, 0xa0,
    0xc9, 0x06, 0x29, 0xa8];

/** Each Direct3D: its object made into `object`, a method that makes something, asked with nothing
 * to make it from, and one that answers of itself.
 * @type {Record<string, { imports: Record<string, string[]>, makes: [number, any[]],
 *     says: [number, any[]],
 *     open: (w: import('../../../../../../tools/fixtures/width-program.mjs').Writer) => void }>} */
const VERSIONS = {
    'Direct3D 7': { imports: { 'DDRAW.dll': ['DirectDrawCreateEx'] },
        makes: [5, [0, 0, 0]], says: [7, []], open: w=>{
            w.call('DirectDrawCreateEx', [0, at('draw'), at('iidDraw'), 0]);
            w.method('draw', 0, [at('iid3d'), at('object')]);
        } },
    'Direct3D 8': { imports: { 'D3D8.dll': ['Direct3DCreate8'] },
        makes: [15, [0, 1, 0, 0, 0, 0]], says: [4, []], open: w=>{
            w.call('Direct3DCreate8', [220]);
            w.keep('object');
        } },
    'Direct3D 9': { imports: { 'D3D9.dll': ['Direct3DCreate9'] },
        makes: [16, [0, 1, 0, 0, 0, 0]], says: [4, []], open: w=>{
            w.call('Direct3DCreate9', [32]);
            w.keep('object');
        } },
};

/** A program that leaves the mark under its stack, makes the call and exits with what is there.
 * @param {32 | 64} bits @param {keyof typeof VERSIONS} version @param {'makes' | 'says'} which
 * @param {{ mask?: number, atEnd?: boolean }} [how]  the processor it runs on; the call made with
 *     less of the stack left than it would wipe, and the program then ends with its own code */
const program = (bits, version, which, { mask = 1, atEnd = false } = {})=>{
    const { imports, open, [which]: [slot, args] } = VERSIONS[version];
    return widthProgram(bits, {
        imports: { ...imports, 'KERNEL32.dll': ['GetCurrentThread', 'SetThreadAffinityMask',
            'Sleep', 'ExitProcess'] },
        data: { draw: 8, object: 8, self: 8, seen: 8, iidDraw: IID_IDIRECTDRAW7,
            iid3d: IID_IDIRECT3D7 },
    }, w=>{
        w.call('GetCurrentThread', []);
        w.keep('self');
        w.call('SetThreadAffinityMask', [held('self'), mask]);
        // It goes to that processor.
        w.call('Sleep', [30]);
        open(w);
        if (atEnd)
        {
            // The thread block's StackLimit, and the stack pointer a little above it.
            w.put(...bits === 64 ? [0x65, 0x48, 0x8b, 0x04, 0x25, ...u32(0x10), 0x48]
                : [0x64, 0xa1, ...u32(0x08)], 0x8d, 0xa0, ...u32(0x180));
        }
        else
        {
            w.put(0xc7, 0x84, 0x24, ...u32(BELOW), ...u32(MARK));
        }
        w.method('object', slot, args);
        if (atEnd)
        {
            w.call('ExitProcess', [E_MINE]);
            return;
        }
        w.put(0x8b, 0x84, 0x24, ...u32(BELOW));
        w.keep('seen');
        w.call('ExitProcess', [held('seen')]);
    });
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    // Windows has no Direct3D 8 for 64 bits.
    for (const version of Object.keys(VERSIONS).filter(one=>bits === 32 || !one.endsWith('8')))
    {
        /** @param {any} t @param {Uint8Array} executable */
        const ends = async(t, executable)=>{
            const app = await createApp({ executable, exitNotice: false,
                cpu: { cores: 2, eager: true } });
            t.after(()=>app.dispose());
            return app.run({ timeoutMs: 60_000 });
        };
        for (const mask of [1, 2])
        {
            test(`${version}'s making call writes over the stack below it, and a plain one leaves`
                + ` it, ${bits} bits, processor ${mask - 1}`, async t=>{
                assert.equal(await ends(t, program(bits, version, 'makes', { mask })), 0);
                assert.equal(await ends(t, program(bits, version, 'says', { mask })), MARK);
            });
        }
        test(`${version}'s making call at the end of the stack stays within it, ${bits} bits`,
            async t=>assert.equal(
                await ends(t, program(bits, version, 'makes', { atEnd: true })), E_MINE));
    }
}

test('what makes an object or asks the card goes on the stack, and no call answered in the guest',
    ()=>{
        for (const [slots, makes] of /** @type {[any, string[]][]} */ ([
            [eight.IDIRECT3D7_SLOTS, ['CreateDevice', 'CreateVertexBuffer']],
            [eight.IDIRECT3DDEVICE7_SLOTS, ['ValidateDevice', 'CreateStateBlock']],
            [eight.IDIRECT3DDEVICE8_SLOTS, ['CreateAdditionalSwapChain', 'CreateTexture',
                'CreateVolumeTexture', 'CreateCubeTexture', 'CreateVertexBuffer',
                'CreateIndexBuffer', 'CreateRenderTarget', 'CreateDepthStencilSurface',
                'CreateImageSurface', 'ValidateDevice', 'CreateStateBlock', 'CreateVertexShader',
                'CreatePixelShader']],
            [nine.IDIRECT3DDEVICE9_SLOTS, ['CreateAdditionalSwapChain', 'CreateTexture',
                'CreateVolumeTexture', 'CreateCubeTexture', 'CreateVertexBuffer',
                'CreateIndexBuffer', 'CreateRenderTarget', 'CreateDepthStencilSurface',
                'CreateOffscreenPlainSurface', 'CreateStateBlock', 'ValidateDevice',
                'CreateVertexDeclaration', 'CreateVertexShader', 'CreatePixelShader',
                'CreateQuery']],
        ]))
        {
            const marked = describe('x', slots).methods.filter(one=>one.usesStack);
            assert.deepEqual(marked.map(one=>one.name).sort(), makes.sort());
        }
    });
