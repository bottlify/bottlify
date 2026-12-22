/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    DDPF_PALETTEINDEXED8,
    DDPF_RGB,
    DDPF_ZBUFFER,
    DDSCAPS2_TEXTUREMANAGE,
    DDSCAPS_OFFSCREENPLAIN,
    DDSD_CAPS,
    DDSD_HEIGHT,
    DDSD_PIXELFORMAT,
    DDSD_WIDTH,
} from './constants.js';
import {
    DDPIXELFORMAT,
    DDSURFACEDESC,
    DDSURFACEDESC2,
    bytesPerPixel,
    readPixelFormat,
    readSurfaceDesc,
    writePixelFormat,
    writeSurfaceDesc,
} from './structs.js';
import { bufferPort } from '../../../system/port.js';

const DESC = 0x20000;

/** Fills a buffer so that "wrote nothing" is distinguishable from "wrote zero". */
const UNTOUCHED = 0xa5a5a5a5;

/** Guest memory as a flat array, behind the port the readers take. */
function fakeMemory(size = 0x21000){
    const bytes = new Uint8Array(size);
    const port = bufferPort(bytes);
    return {
        bytes,
        port,
        /** @param {number} address @param {number} count */
        fill(address, count){
            for (let index = 0; index < count; index++)
            {
                port.set32(address + (index * 4), UNTOUCHED);
            }
        },
    };
}

/**
 * @param {ReturnType<typeof fakeMemory>} memory
 * @param {typeof DDSURFACEDESC | typeof DDSURFACEDESC2} layout
 * @param {{ size?: number }} [options]
 */
function putDesc(memory, layout, options = {}){
    memory.fill(DESC, layout.SIZE / 4);
    memory.port.set32(DESC + layout.dwSize, options.size ?? layout.SIZE);
    memory.port.set32(DESC + layout.dwFlags, DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT
        | DDSD_PIXELFORMAT);
    memory.port.set32(DESC + layout.dwWidth, 128);
    memory.port.set32(DESC + layout.dwHeight, 64);
    memory.port.set32(DESC + layout.lPitch, 512);
    memory.port.set32(DESC + layout.dwBackBufferCount, 3);
    memory.port.set32(DESC + layout.dwMipMapCount, 5);
    memory.port.set32(DESC + layout.dwCaps, DDSCAPS_OFFSCREENPLAIN);
    if ('dwCaps2' in layout)
    {
        memory.port.set32(DESC + layout.dwCaps2, DDSCAPS2_TEXTUREMANAGE);
    }

    const format = DESC + layout.ddpfPixelFormat;
    memory.port.set32(format + DDPIXELFORMAT.dwSize, DDPIXELFORMAT.SIZE);
    memory.port.set32(format + DDPIXELFORMAT.dwFlags, DDPF_RGB);
    memory.port.set32(format + DDPIXELFORMAT.dwRGBBitCount, 16);
    memory.port.set32(format + DDPIXELFORMAT.dwRBitMask, 0xf800);
    memory.port.set32(format + DDPIXELFORMAT.dwGBitMask, 0x07e0);
    memory.port.set32(format + DDPIXELFORMAT.dwBBitMask, 0x001f);
    memory.port.set32(format + DDPIXELFORMAT.dwRGBAlphaBitMask, 0);
}

test('the two descriptor layouts differ where they are documented to', ()=>{
    // Everything up to the capabilities is shared; the caps field is where one
    // structure grew a second word and a texture stage behind it.
    const older = /** @type {Record<string, number>} */ (DDSURFACEDESC);
    const newer = /** @type {Record<string, number>} */ (DDSURFACEDESC2);
    for (const field of ['dwSize', 'dwFlags', 'dwHeight', 'dwWidth', 'lPitch',
        'dwBackBufferCount', 'dwMipMapCount', 'dwAlphaBitDepth', 'lpSurface',
        'ddckCKDestBlt', 'ddpfPixelFormat', 'dwCaps'])
    {
        assert.equal(newer[field], older[field], `${field} sits at one offset`);
    }
    assert.equal(DDSURFACEDESC.SIZE, 0x6c);
    assert.equal(DDSURFACEDESC2.SIZE, 0x7c);
    assert.equal(DDSURFACEDESC2.dwCaps2, 0x6c);
    assert.equal(DDSURFACEDESC2.dwTextureStage, 0x78);
    assert.equal(DDPIXELFORMAT.SIZE, 0x20);
});

test('the union members of a pixel format share the offsets they are documented to share', ()=>{
    assert.equal(DDPIXELFORMAT.dwZBufferBitDepth, DDPIXELFORMAT.dwRGBBitCount);
    assert.equal(DDPIXELFORMAT.dwStencilBitDepth, DDPIXELFORMAT.dwRBitMask);
    assert.equal(DDPIXELFORMAT.dwZBitMask, DDPIXELFORMAT.dwGBitMask);
    assert.equal(DDPIXELFORMAT.dwStencilBitMask, DDPIXELFORMAT.dwBBitMask);
    assert.equal(DDPIXELFORMAT.dwRGBZBitMask, DDPIXELFORMAT.dwRGBAlphaBitMask);

    // The older descriptor keeps a Z depth where the newer one has only a mip
    // count and a refresh rate, and all of them are the same four bytes.
    assert.equal(DDSURFACEDESC.dwZBufferBitDepth, DDSURFACEDESC.dwMipMapCount);
    assert.equal(DDSURFACEDESC.dwRefreshRate, DDSURFACEDESC.dwMipMapCount);
    assert.equal(DDSURFACEDESC2.dwDepth, DDSURFACEDESC2.dwBackBufferCount);
    assert.equal(DDSURFACEDESC2.dwFVF, DDSURFACEDESC2.ddpfPixelFormat);
});

test('both layouts read back the values they were given', ()=>{
    const memory = fakeMemory();

    for (const layout of [DDSURFACEDESC, DDSURFACEDESC2])
    {
        putDesc(memory, layout);
        const desc = readSurfaceDesc(memory.port, DESC, layout);
        assert.ok(desc);
        assert.equal(desc.width, 128);
        assert.equal(desc.height, 64);
        assert.equal(desc.pitch, 512);
        assert.equal(desc.backBufferCount, 3);
        assert.equal(desc.mipMapCount, 5);
        assert.equal(desc.caps, DDSCAPS_OFFSCREENPLAIN);
        assert.equal(desc.pixelFormat.flags, DDPF_RGB);
        assert.equal(desc.pixelFormat.bitCount, 16);
        assert.equal(desc.pixelFormat.redMask, 0xf800);
    }

    putDesc(memory, DDSURFACEDESC);
    assert.equal(readSurfaceDesc(memory.port, DESC, DDSURFACEDESC)?.caps2, 0,
        'the older layout has no second caps word and reports none');
});

test('a size that is not exactly the layout\'s own is refused', ()=>{
    const memory = fakeMemory();

    for (const layout of [DDSURFACEDESC, DDSURFACEDESC2])
    {
        for (const size of [layout.SIZE - 1, layout.SIZE + 1, 0])
        {
            putDesc(memory, layout, { size });
            assert.equal(readSurfaceDesc(memory.port, DESC, layout), null);
        }
    }

    // The two layouts share their first 0x68 bytes, so each other's size is
    // exactly the mistake that would otherwise parse into believable values.
    putDesc(memory, DDSURFACEDESC, { size: DDSURFACEDESC2.SIZE });
    assert.equal(readSurfaceDesc(memory.port, DESC, DDSURFACEDESC), null);
    putDesc(memory, DDSURFACEDESC2, { size: DDSURFACEDESC.SIZE });
    assert.equal(readSurfaceDesc(memory.port, DESC, DDSURFACEDESC2), null);
});

test('the second caps word is read from the offset the newer layout gave it', ()=>{
    const memory = fakeMemory();
    putDesc(memory, DDSURFACEDESC2);

    const desc = readSurfaceDesc(memory.port, DESC, DDSURFACEDESC2);
    assert.equal(desc?.caps2, DDSCAPS2_TEXTUREMANAGE);
    assert.equal(memory.port.u32(DESC + 0x6c), DDSCAPS2_TEXTUREMANAGE,
        'which is four bytes past the first, not four bytes past the end');
});

test('writing a descriptor fills the fields a reader will look at', ()=>{
    const memory = fakeMemory();
    memory.fill(DESC, DDSURFACEDESC2.SIZE / 4 + 1);

    writeSurfaceDesc(memory.port, DESC, DDSURFACEDESC2, {
        flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT,
        width: 320,
        height: 200,
        pitch: 1280,
        backBufferCount: 2,
        mipMapCount: 0,
        caps: DDSCAPS_OFFSCREENPLAIN,
        caps2: DDSCAPS2_TEXTUREMANAGE,
        surfacePointer: 0x40001000,
        pixelFormat: {
            size: DDPIXELFORMAT.SIZE,
            flags: DDPF_PALETTEINDEXED8,
            fourCC: 0,
            bitCount: 8,
            redMask: 0,
            greenMask: 0,
            blueMask: 0,
            alphaMask: 0,
        },
    });

    const readBack = readSurfaceDesc(memory.port, DESC, DDSURFACEDESC2);
    assert.ok(readBack, 'the size it wrote is the one the reader demands');
    assert.equal(readBack.width, 320);
    assert.equal(readBack.height, 200);
    assert.equal(readBack.caps2, DDSCAPS2_TEXTUREMANAGE);
    assert.equal(readBack.pixelFormat.flags, DDPF_PALETTEINDEXED8);
    assert.equal(memory.port.u32(DESC + DDSURFACEDESC2.lpSurface), 0x40001000);
    assert.equal(memory.port.u32(DESC + DDSURFACEDESC2.dwTextureStage), 0,
        'the texture stage is written as the first one (test_surface_desc_size)');
    assert.equal(memory.port.u32(DESC + DDSURFACEDESC2.SIZE), UNTOUCHED,
        'and it stops where the structure it was asked for stops');
});

test('a pixel format survives a round trip through guest memory', ()=>{
    const memory = fakeMemory();
    const zBuffer = {
        size: DDPIXELFORMAT.SIZE,
        flags: DDPF_ZBUFFER,
        fourCC: 0,
        bitCount: 16,
        redMask: 8,
        greenMask: 0x0000ffff,
        blueMask: 0x00ff0000,
        alphaMask: 0,
    };

    writePixelFormat(memory.port, DESC, zBuffer);
    assert.deepEqual(readPixelFormat(memory.port, DESC), zBuffer);
    assert.equal(memory.port.u32(DESC + DDPIXELFORMAT.dwZBufferBitDepth), 16,
        'a depth written as a bit count is read back under its own name');
    assert.equal(memory.port.u32(DESC + DDPIXELFORMAT.dwZBitMask), 0x0000ffff);
});

test('a format that names no bit count has no bytes per pixel to give', ()=>{
    /** @param {number} bitCount */
    const format = bitCount=>({
        size: DDPIXELFORMAT.SIZE,
        flags: DDPF_RGB,
        fourCC: 0,
        bitCount,
        redMask: 0,
        greenMask: 0,
        blueMask: 0,
        alphaMask: 0,
    });

    assert.equal(bytesPerPixel(format(8)), 1);
    assert.equal(bytesPerPixel(format(16)), 2);
    assert.equal(bytesPerPixel(format(24)), 3);
    assert.equal(bytesPerPixel(format(32)), 4);
    assert.equal(bytesPerPixel(format(4)), 1, 'a sub-byte format still occupies one');
    assert.equal(bytesPerPixel(format(0)), 0,
        'and a compressed one says nothing rather than something plausible');
});

test('the older descriptor of a depth buffer names its depth in the mip count\'s place, the newer'
    + ' one does not (test_d32_support)', ()=>{
    const memory = fakeMemory();
    const depth = { size: 0x20, flags: DDPF_ZBUFFER, fourCC: 0, bitCount: 32, redMask: 0,
        greenMask: 0xffffffff, blueMask: 0, alphaMask: 0 };
    const fields = { flags: DDSD_CAPS | DDSD_PIXELFORMAT, width: 64, height: 64, pitch: 256,
        backBufferCount: 0, mipMapCount: 0, caps: 0x20000, caps2: 0, pixelFormat: depth };
    writeSurfaceDesc(memory.port, DESC, DDSURFACEDESC, fields);
    // Its flags name the depth and not the format, filled in all the same (Wine's dsurface
    // zbufferbitdepth_test).
    assert.equal(memory.port.u32(DESC + DDSURFACEDESC.dwFlags), DDSD_CAPS | 0x40);
    assert.equal(memory.port.u32(DESC + DDSURFACEDESC.ddpfPixelFormat + 4), DDPF_ZBUFFER);
    assert.equal(memory.port.u32(DESC + DDSURFACEDESC.dwZBufferBitDepth), 32);
    writeSurfaceDesc(memory.port, DESC, DDSURFACEDESC2, fields);
    assert.equal(memory.port.u32(DESC + DDSURFACEDESC2.dwFlags), DDSD_CAPS | DDSD_PIXELFORMAT);
    assert.equal(memory.port.u32(DESC + DDSURFACEDESC2.dwMipMapCount), 0);
});
