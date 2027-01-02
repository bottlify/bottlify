/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a draw samples is what the program has written: textures of every format Direct3D 9 keeps
 * unlike the GPU or in blocks, written whole and in part between draws of one frame and of the
 * next, beside new ones given all of it at once.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { random } from '../remote/played-fixtures.js';
import { machineHere } from '../remote/drawn-here.fixture.js';
import { D3DPT } from '../d3d8/constants.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { drawsSeen } from '../webgpu/internal/draws-seen.fixture.js';
import { FVF } from '../webgpu/internal/vertexformat.js';
import { D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3D_OK, FORMAT_INFO, surfaceBytes } from './constants.js';

const BASE = 0x40000000;
const NAMES = /** @type {const} */ (['A8R8G8B8', 'X8R8G8B8', 'R5G6B5', 'X1R5G5B5', 'A1R5G5B5',
    'A4R4G4B4', 'X4R4G4B4', 'A2R10G10B10', 'A8', 'L8', 'A8L8', 'A4L4', 'V8U8', 'L6V5U5', 'Q8W8V8U8',
    'L16', 'DXT1', 'DXT3', 'DXT5']);
const ok = (/** @type {number} */ hr)=>assert.equal(hr, D3D_OK);

for (const compressedTextures of [true, false])
{
    for (const name of NAMES)
    {
        test(`${name}${compressedTextures ? '' : ', no blocks on the GPU'}: a draw samples what was`
            + ' written, whole or in part', async()=>{
            const gpu = createFakeDevice();
            const here = machineHere({ gpu, base: BASE });
            let next = BASE;
            const d3d = here.createDirect3D9({ compressedTextures,
                backend: createBackend({ scratches: testScratch, device: gpu.device,
                    queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 }),
                allocate: (/** @type {number} */ bytes)=>{
                    const at = next;
                    next += bytes + 0x100;
                    return at;
                } });
            /** @type {any} */
            const out = {};
            ok(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
                backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out));
            const { device } = out;
            const { below } = random(name.length * 7 + 1);
            const format = D3DFMT[name], side = 32;
            const { blockSize = 1, blockBytes } = FORMAT_INFO[format];
            const unit = blockBytes ?? FORMAT_INFO[format].bytesPerPixel;
            const row = side / blockSize * unit;
            const made = ()=>{
                ok(device.CreateTexture(side, side, 1, 0, format, D3DPOOL.MANAGED, out));
                return out.texture;
            };
            /** Blocks or texels of a part, as the program writes them by a lock of it.
             * @param {any} texture @param {Uint8Array} bytes  the whole level's
             * @param {number[]} part  left, top, right and bottom, in blocks */
            const write = (texture, bytes, [left, top, right, bottom])=>{
                const whole = right - left === side / blockSize && bottom - top === right - left;
                /** @type {any} */
                const lock = {};
                const rect = { left: left * blockSize, top: top * blockSize,
                    right: right * blockSize, bottom: bottom * blockSize };
                ok(texture.LockRect(0, lock, whole ? null : rect, 0));
                for (let y = top; y < bottom; y++)
                {
                    here.guest.setBytes(lock.pBits + (y - top) * lock.Pitch,
                        bytes.subarray(y * row + left * unit, y * row + right * unit));
                }
                ok(texture.UnlockRect(0));
            };
            /** What the draw has of it on the GPU. @param {any} texture */
            const drawn = async texture=>{
                device.BeginScene();
                ok(device.SetTexture(0, texture));
                ok(device.SetFVF(FVF.XYZRHW | 1 << FVF.TEXCOUNT_SHIFT));
                ok(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(72), 24));
                device.EndScene();
                below(2) && ok(device.Present());
                await device.idle();
                return drawsSeen(gpu).at(-1)?.textures.filter(one=>one.width === side).at(-1);
            };
            const level = new Uint8Array(surfaceBytes(format, side, side));
            const texture = made();
            const across = side / blockSize;
            for (let round = 0; round < 8; round++)
            {
                const part = round === 0 ? [0, 0, across, across]
                    : [below(across >> 1), below(across >> 1),
                        across - below(across >> 2), across - below(across >> 2)];
                for (let y = part[1]; y < part[3]; y++)
                {
                    for (let x = part[0] * unit; x < part[2] * unit; x++)
                    {
                        level[y * row + x] = below(256);
                    }
                }
                write(texture, level, part);
                const written = await drawn(texture);
                const fresh = made();
                write(fresh, level, [0, 0, across, across]);
                const given = await drawn(fresh);
                assert.notEqual(written, given);
                assert.ok(written.bytes.some((/** @type {number} */ one)=>one !== 0));
                assert.deepEqual(written.bytes, given.bytes, `round ${round}, ${part}`);
            }
            assert.deepEqual(gpu.errors, []);
        });
    }
}
