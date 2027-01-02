/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FVF } from '../webgpu/internal/vertexformat.js';
import { drawsSeen } from '../webgpu/internal/draws-seen.fixture.js';
import { D3DPT } from '../d3d8/constants.js';
import { DDSCAPS_OFFSCREENPLAIN, DDSCAPS_TEXTURE, DDSD_CAPS, DDSD_HEIGHT,
    DDSD_WIDTH } from '../ddraw/constants.js';
import { D3D_OK } from './constants.js';
import { recordedDevice } from './recorded.fixture.js';

const D3DRENDERSTATE_TEXTUREHANDLE = 1;

// Windows' hardware devices take a surface made for no texture, and draw as with none (Wine's
// test_texture_wrong_caps).
for (const version of /** @type {const} */ ([2, 3, 7]))
{
    test(`Direct3D ${version}: a surface without DDSCAPS_TEXTURE is not drawn with`, async()=>{
        const { gpu, draw, handles, device } = recordedDevice(version);
        const older = version !== 7;
        const drawnWith = [];
        for (const caps of [DDSCAPS_TEXTURE, DDSCAPS_OFFSCREENPLAIN])
        {
            const { hr, surface } = draw.createSurface({ caps, width: 16, height: 16,
                flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT });
            assert.equal(hr, D3D_OK);
            device.BeginScene();
            assert.equal(older
                ? device.setRenderState(D3DRENDERSTATE_TEXTUREHANDLE, handles.handleOf(surface))
                : device.SetTexture(0, surface),
            D3D_OK);
            const before = drawsSeen(gpu).length;
            assert.equal(device[older ? 'drawPrimitive' : 'DrawPrimitive'](D3DPT.TRIANGLELIST,
                FVF.XYZ | 1 << FVF.TEXCOUNT_SHIFT, new Uint8Array(60), 3, ...older ? [0] : []),
            D3D_OK);
            device.EndScene();
            await (older ? device.inner : device).idle();
            const [seen] = drawsSeen(gpu).slice(before);
            drawnWith.push(seen.textures.some(one=>one.width === 16));
        }
        assert.deepEqual(drawnWith, [true, false]);
        assert.deepEqual(gpu.errors, []);
    });
}
