/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceRooms } from '../../cache/testing.fixture.js';
import {
    D3DCUBEMAP_FACE, D3DERR_INVALIDCALL, D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3D_OK, FORMAT_INFO,
    blockAligned, offsetOfRect, pitchedRows, surfaceBytes, surfacePitch, tightRows,
} from './constants.js';
import { createDirect3D9 } from './device.js';
import {
    HeldBindings, createReferenceCount, createSurface, createTexture, createVolumeTexture, packBits,
    packColour, packPixels, pixelsWritten, rectMoveOf, writePixels,
} from './resources.js';
import { SURFACE_TYPE } from './validity.js';
import { fromHalf, toHalf } from '../../../system/floats.js';
import { portOver } from '../../memory/pointers.fixture.js';

/**
 * Memory whose writes go to `write`: what a read-back hands the program.
 *
 * @param {(address: number, bytes: Uint8Array) => void} write
 */
const writesTo = write=>portOver(new Uint8Array(0), { writeBytes: write });

const SIZE = 128;
const BYTES_PER_PIXEL = 4;
const PITCH = SIZE * BYTES_PER_PIXEL;

/** A rectangle wholly inside the surface, and one that does not overlap it. */
const RECT = { left: 60, top: 60, right: 68, bottom: 68 };
const OTHER_RECT = { left: 0, top: 0, right: 8, bottom: 8 };

/** Sentinels: a failed lock must leave the caller's record exactly as it was. */
const SENTINEL_BITS = 0xdeadbeef;
const SENTINEL_PITCH = 1;

function createDevice(){
    const d3d = createDirect3D9(deviceRooms());
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD }, out), D3D_OK);
    return out.device;
}

/**
 * @param {any} device
 */
function assertFullyReleased(device){
    assert.equal(device.release(), 0, 'the device reached a reference count of zero');
}

/**
 * The three ways to arrive at a surface. They differ in exactly one observable
 * way -- what a second unlock answers -- so every lock test walks all three.
 *
 * @param {any} device
 * @param {number} pool
 */
function surfaceSources(device, pool){
    /** @type {{ surface?: any }} */
    const plain = {};
    assert.equal(
        device.CreateOffscreenPlainSurface(SIZE, SIZE, D3DFMT.A8R8G8B8, pool, plain), D3D_OK);

    /** @type {{ texture?: any }} */
    const texture = {};
    assert.equal(
        device.CreateTexture(SIZE, SIZE, 1, 0, D3DFMT.A8R8G8B8, pool, texture), D3D_OK);
    /** @type {{ surface?: any }} */
    const level = {};
    assert.equal(texture.texture.GetSurfaceLevel(0, level), D3D_OK);

    /** @type {{ texture?: any }} */
    const cube = {};
    assert.equal(device.CreateCubeTexture(SIZE, 1, 0, D3DFMT.A8R8G8B8, pool, cube), D3D_OK);
    /** @type {{ surface?: any }} */
    const face = {};
    assert.equal(
        cube.texture.GetCubeMapSurface(D3DCUBEMAP_FACE.NEGATIVE_X, 0, face), D3D_OK);

    return [
        {
            name: 'offscreen plain surface',
            surface: plain.surface,
            forgivesDoubleUnlock: false,
            release: ()=>plain.surface.release(),
        },
        {
            name: 'surface level of a texture',
            surface: level.surface,
            forgivesDoubleUnlock: true,
            release: ()=>{
                level.surface.release();
                texture.texture.release();
            },
        },
        {
            name: 'face of a cube texture',
            surface: face.surface,
            forgivesDoubleUnlock: false,
            release: ()=>{
                face.surface.release();
                cube.texture.release();
            },
        },
    ];
}

test('a second lock fails and leaves the caller\'s record untouched', ()=>{
    const device = createDevice();

    for (const source of surfaceSources(device, D3DPOOL.SYSTEMMEM))
    {
        const locked = { pBits: 0, Pitch: 0 };
        assert.equal(source.surface.LockRect(locked, null, 0), D3D_OK, source.name);

        const second = { pBits: SENTINEL_BITS, Pitch: SENTINEL_PITCH };
        assert.equal(source.surface.LockRect(second, null, 0), D3DERR_INVALIDCALL, source.name);
        assert.equal(second.pBits, SENTINEL_BITS, source.name);
        assert.equal(second.Pitch, SENTINEL_PITCH, source.name);

        assert.equal(source.surface.UnlockRect(), D3D_OK, source.name);
        source.release();
    }

    assertFullyReleased(device);
});

test('a second lock of a rectangle that overlaps nothing fails too', ()=>{
    const device = createDevice();

    for (const source of surfaceSources(device, D3DPOOL.SYSTEMMEM))
    {
        const first = { pBits: 0, Pitch: 0 };
        assert.equal(source.surface.LockRect(first, RECT, 0), D3D_OK, source.name);

        const second = { pBits: SENTINEL_BITS, Pitch: SENTINEL_PITCH };
        // The lock is on the surface, not on the area: the two rectangles being
        // disjoint buys nothing.
        assert.equal(
            source.surface.LockRect(second, OTHER_RECT, 0), D3DERR_INVALIDCALL, source.name);
        assert.equal(second.pBits, SENTINEL_BITS, source.name);

        assert.equal(source.surface.UnlockRect(), D3D_OK, source.name);
        source.release();
    }

    assertFullyReleased(device);
});

test('an unlock owed nothing fails, in every pool', ()=>{
    const device = createDevice();

    for (const pool of [D3DPOOL.DEFAULT, D3DPOOL.SCRATCH, D3DPOOL.SYSTEMMEM])
    {
        /** @type {{ surface?: any }} */
        const out = {};
        assert.equal(
            device.CreateOffscreenPlainSurface(64, 64, D3DFMT.X8R8G8B8, pool, out), D3D_OK);

        assert.equal(out.surface.UnlockRect(), D3DERR_INVALIDCALL, `pool ${pool}`);

        const locked = { pBits: 0, Pitch: 0 };
        assert.equal(out.surface.LockRect(locked, null, 0), D3D_OK, `pool ${pool}`);
        assert.equal(out.surface.UnlockRect(), D3D_OK, `pool ${pool}`);
        assert.equal(out.surface.UnlockRect(), D3DERR_INVALIDCALL, `pool ${pool}`);

        out.surface.release();
    }

    assertFullyReleased(device);
});

test('a second unlock is forgiven only through a texture', ()=>{
    const device = createDevice();

    // System memory, because an offscreen plain surface cannot live in the
    // managed pool at all and the three sources have to be comparable.
    for (const source of surfaceSources(device, D3DPOOL.SYSTEMMEM))
    {
        const locked = { pBits: 0, Pitch: 0 };
        assert.equal(source.surface.LockRect(locked, null, 0), D3D_OK, source.name);
        assert.equal(source.surface.UnlockRect(), D3D_OK, source.name);

        const expected = source.forgivesDoubleUnlock ? D3D_OK : D3DERR_INVALIDCALL;
        assert.equal(source.surface.UnlockRect(), expected, source.name);

        source.release();
    }

    assertFullyReleased(device);
});

test('a partial lock reports the pixel it names, at an unchanged pitch', ()=>{
    const device = createDevice();
    /** @type {{ surface?: any }} */
    const out = {};
    assert.equal(
        device.CreateOffscreenPlainSurface(SIZE, SIZE, D3DFMT.A8R8G8B8, D3DPOOL.SCRATCH, out),
        D3D_OK);

    const whole = { pBits: 0, Pitch: 0 };
    assert.equal(out.surface.LockRect(whole, null, 0), D3D_OK);
    assert.equal(whole.Pitch, PITCH);
    const base = whole.pBits;
    assert.equal(out.surface.UnlockRect(), D3D_OK);

    const part = { pBits: 0, Pitch: 0 };
    assert.equal(out.surface.LockRect(part, RECT, 0), D3D_OK);
    assert.equal(part.pBits - base, (RECT.top * PITCH) + (RECT.left * BYTES_PER_PIXEL));
    assert.equal(part.Pitch, PITCH, 'a sub-rectangle does not change the row stride');
    assert.equal(out.surface.UnlockRect(), D3D_OK);

    out.surface.release();
    assertFullyReleased(device);
});

test('a malformed lock rectangle is refused in video memory, and the record left alone; in'
    + ' other pools it is taken (test_surface_blocks, test_lockrect_invalid)', ()=>{
    /**
     * Shapes the later runtime rejects: empty, inverted, off either edge. A
     * Direct3D 9 device refuses them in video memory before the lock is
     * taken, so the caller's record keeps whatever it held and no unlock is
     * owed; system, scratch and managed memory take them, as Windows XP did.
     */
    const malformed = [
        { left: 60, top: 60, right: 60, bottom: 68 },
        { left: 60, top: 60, right: 68, bottom: 60 },
        { left: 68, top: 60, right: 60, bottom: 68 },
        { left: 60, top: 68, right: 68, bottom: 60 },
        { left: -8, top: 60, right: 0, bottom: 68 },
        { left: 60, top: -8, right: 68, bottom: 0 },
        { left: 60, top: 60, right: 136, bottom: 68 },
        { left: 60, top: 136, right: 68, bottom: 144 },
    ];
    const device = createDevice();
    /** @type {{ surface?: any }} */
    const scratch = {};
    assert.equal(device.CreateOffscreenPlainSurface(SIZE, SIZE, D3DFMT.A8R8G8B8,
        D3DPOOL.SCRATCH, scratch), D3D_OK);
    for (const rect of malformed)
    {
        const locked = { pBits: 7, Pitch: 7 };
        assert.equal(scratch.surface.LockRect(locked, rect, 0), D3D_OK);
        assert.equal(locked.pBits - scratch.surface.base,
            rect.top * PITCH + rect.left * BYTES_PER_PIXEL, 'located as it was given');
        assert.equal(scratch.surface.UnlockRect(), D3D_OK);
    }
    scratch.surface.release();

    /** @type {{ surface?: any }} */
    const out = {};
    assert.equal(
        device.CreateOffscreenPlainSurface(SIZE, SIZE, D3DFMT.A8R8G8B8, D3DPOOL.DEFAULT, out),
        D3D_OK);

    for (const rect of malformed)
    {
        const locked = { pBits: 7, Pitch: 7 };
        const label = `${rect.left},${rect.top},${rect.right},${rect.bottom}`;
        assert.equal(out.surface.LockRect(locked, rect, 0), D3DERR_INVALIDCALL, label);
        assert.deepEqual(locked, { pBits: 7, Pitch: 7 }, label);
        assert.equal(out.surface.UnlockRect(), D3DERR_INVALIDCALL, `${label}: nothing to unlock`);
    }
    // A rectangle that is one is still located exactly.
    const locked = { pBits: 0, Pitch: 0 };
    assert.equal(out.surface.LockRect(locked, { left: 60, top: 60, right: 68, bottom: 68 }, 0),
        D3D_OK);
    assert.equal(locked.pBits - out.surface.base, (60 * PITCH) + (60 * BYTES_PER_PIXEL));
    assert.equal(out.surface.UnlockRect(), D3D_OK);

    out.surface.release();
    assertFullyReleased(device);
});

test('a surface made without the rule accepts a malformed rectangle, as the earlier runtime did',
    ()=>{
        const lenient = createSurface({
            type: SURFACE_TYPE.PLAIN, width: SIZE, height: SIZE, format: D3DFMT.A8R8G8B8,
            pool: D3DPOOL.SCRATCH, usage: 0, base: 0x1000, count: createReferenceCount(),
        });
        const locked = { pBits: 0, Pitch: 0 };
        assert.equal(lenient.LockRect(locked, { left: 68, top: 60, right: 60, bottom: 68 }, 0),
            D3D_OK);
        assert.equal(locked.pBits - 0x1000, (60 * PITCH) + (68 * BYTES_PER_PIXEL));
        assert.equal(lenient.UnlockRect(), D3D_OK);
    });

test('locking a texture level and locking its surface are one lock', ()=>{
    const device = createDevice();
    /** @type {{ texture?: any }} */
    const texture = {};
    assert.equal(
        device.CreateTexture(SIZE, SIZE, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, texture), D3D_OK);
    /** @type {{ surface?: any }} */
    const level = {};
    assert.equal(texture.texture.GetSurfaceLevel(0, level), D3D_OK);

    const locked = { pBits: 0, Pitch: 0 };
    assert.equal(texture.texture.LockRect(0, locked, null, 0), D3D_OK);

    const second = { pBits: SENTINEL_BITS, Pitch: SENTINEL_PITCH };
    assert.equal(level.surface.LockRect(second, null, 0), D3DERR_INVALIDCALL);
    assert.equal(second.pBits, SENTINEL_BITS);

    assert.equal(texture.texture.UnlockRect(0), D3D_OK);

    level.surface.release();
    texture.texture.release();
    assertFullyReleased(device);
});

test('a lock keeps the flags it was given, so a backend can honour them', ()=>{
    const device = createDevice();
    /** @type {{ surface?: any }} */
    const out = {};
    assert.equal(
        device.CreateOffscreenPlainSurface(64, 64, D3DFMT.A8R8G8B8, D3DPOOL.SCRATCH, out), D3D_OK);

    const locked = { pBits: 0, Pitch: 0 };
    assert.equal(out.surface.LockRect(locked, null, 0x2000), D3D_OK);
    assert.equal(out.surface.lockFlags, 0x2000, 'lock flags are a contract, not decoration');
    assert.equal(out.surface.UnlockRect(), D3D_OK);

    out.surface.release();
    assertFullyReleased(device);
});

/** A GDI that hands out numbered contexts and remembers what it was shown. */
function fakeGdi(){
    /** @type {any[]} */
    const made = [];
    /** @type {number[]} */
    const deleted = [];
    return {
        made,
        deleted,
        /** @param {any} attributes */
        createSurfaceDc: attributes=>{
            made.push(attributes);
            return 0x100 + made.length;
        },
        /** @param {number} handle */
        deleteSurfaceDc: handle=>{
            deleted.push(handle);
        },
    };
}

test('GetDC answers for the formats GDI draws into, and refuses the rest untouched', ()=>{
    // Wine's d3d9 test_getdc: supported for A8R8G8B8, X8R8G8B8, R5G6B5,
    // X1R5G5B5 and A1R5G5B5 among what is made here, and a failed call leaves
    // the handle.
    const device = createDevice();
    const gdi = fakeGdi();
    for (const [format, bitCount, layout] of /** @type {[number, number, string | null][]} */ ([
        [D3DFMT.A8R8G8B8, 32, null], [D3DFMT.X8R8G8B8, 32, null], [D3DFMT.R5G6B5, 16, '565'],
        [D3DFMT.X1R5G5B5, 16, '555'], [D3DFMT.A1R5G5B5, 16, '555'],
        [D3DFMT.A2R10G10B10, 0, null], [D3DFMT.L8, 0, null], [D3DFMT.DXT1, 0, null],
    ]))
    {
        /** @type {{ surface?: any }} */
        const plain = {};
        assert.equal(device.CreateOffscreenPlainSurface(64, 64, format, D3DPOOL.SYSTEMMEM, plain),
            D3D_OK);
        const surface = plain.surface;
        /** @type {{ dc?: number }} */
        const out = { dc: 0x1234 };
        if (bitCount === 0)
        {
            assert.equal(surface.GetDC(gdi, out), D3DERR_INVALIDCALL, `format ${format}`);
            assert.equal(out.dc, 0x1234);
        }
        else
        {
            assert.equal(surface.GetDC(gdi, out), D3D_OK, `format ${format}`);
            const shown = gdi.made[gdi.made.length - 1];
            assert.equal(out.dc, 0x100 + gdi.made.length);
            assert.deepEqual([shown.width, shown.height, shown.bitCount, shown.bits, shown.pitch],
                [64, 64, bitCount, surface.base, surfacePitch(format, 64)]);
            if (layout)
            {
                assert.equal(shown.format, layout);
            }
            // The section says no image size, and a 16-bit one its masks.
            assert.deepEqual([shown.sizeImage, shown.compression, shown.bitfields],
                bitCount === 16
                    ? [0, 3, layout === '565' ? [0xf800, 0x07e0, 0x001f] : [0x7c00, 0x03e0, 0x001f]]
                    : [0, undefined, undefined]);
            assert.equal(surface.ReleaseDC(out.dc, gdi), D3D_OK);
            assert.equal(gdi.deleted[gdi.deleted.length - 1], out.dc);
        }
        surface.release();
    }
    assertFullyReleased(device);
});

test('a held context is the resource\'s one lock: no second, no lock, no other level\'s', ()=>{
    // Wine's d3d9 test_getdc, over two surfaces of one cube texture.
    const device = createDevice();
    const gdi = fakeGdi();
    /** @type {{ texture?: any }} */
    const cube = {};
    assert.equal(device.CreateCubeTexture(64, 3, 0, D3DFMT.X8R8G8B8, D3DPOOL.MANAGED, cube),
        D3D_OK);
    /** @type {{ surface?: any }} */
    const first = {};
    /** @type {{ surface?: any }} */
    const second = {};
    assert.equal(cube.texture.GetCubeMapSurface(D3DCUBEMAP_FACE.POSITIVE_X, 0, first), D3D_OK);
    assert.equal(cube.texture.GetCubeMapSurface(D3DCUBEMAP_FACE.NEGATIVE_Y, 2, second), D3D_OK);
    const surface = first.surface;
    const other = second.surface;
    /** @type {{ dc?: number }} */
    const held = {};
    /** @type {{ dc?: number }} */
    const again = { dc: 0x1234 };
    const locked = { Pitch: 0, pBits: 0 };

    assert.equal(surface.GetDC(gdi, held), D3D_OK);
    assert.equal(surface.GetDC(gdi, again), D3DERR_INVALIDCALL);
    assert.equal(again.dc, 0x1234);
    assert.equal(other.GetDC(gdi, again), D3DERR_INVALIDCALL, 'nor another surface of it');
    assert.equal(surface.LockRect(locked, null, 0), D3DERR_INVALIDCALL);
    assert.equal(other.LockRect(locked, null, 0), D3DERR_INVALIDCALL);
    assert.equal(other.UnlockRect(), D3D_OK, 'the texture is locked, so an unlock is owed');
    assert.equal(other.ReleaseDC(held.dc, gdi), D3DERR_INVALIDCALL, 'not the holder');
    assert.equal(surface.ReleaseDC(held.dc, gdi), D3D_OK);
    assert.equal(surface.ReleaseDC(held.dc, gdi), D3DERR_INVALIDCALL, 'released once');
    assert.equal(other.UnlockRect(), D3DERR_INVALIDCALL);

    assert.equal(other.LockRect(locked, null, 0), D3D_OK);
    assert.equal(surface.GetDC(gdi, again), D3DERR_INVALIDCALL, 'a lock anywhere in it');
    assert.equal(surface.LockRect(locked, null, 0), D3D_OK, 'locks do not exclude each other');
    assert.equal(surface.UnlockRect(), D3D_OK);
    assert.equal(other.UnlockRect(), D3D_OK);
    assert.equal(surface.GetDC(gdi, again), D3D_OK);
    assert.equal(surface.ReleaseDC(again.dc, gdi), D3D_OK);

    first.surface.release();
    second.surface.release();
    cube.texture.release();
    assertFullyReleased(device);
});

test('releasing a context is an unlock after a write, so what GDI drew is taken up', ()=>{
    const device = createDevice();
    const gdi = fakeGdi();
    /** @type {{ texture?: any }} */
    const texture = {};
    assert.equal(device.CreateTexture(8, 8, 1, 0, D3DFMT.X8R8G8B8, D3DPOOL.MANAGED, texture),
        D3D_OK);
    /** @type {{ surface?: any }} */
    const level = {};
    assert.equal(texture.texture.GetSurfaceLevel(0, level), D3D_OK);
    const surface = level.surface;
    let unlocks = 0;
    const unlock = surface.UnlockRect;
    // What a renderer tracking the level puts in place.
    surface.UnlockRect = ()=>{
        const hr = unlock.call(surface);
        unlocks += hr === D3D_OK ? 1 : 0;
        return hr;
    };
    /** @type {{ dc?: number }} */
    const held = {};
    assert.equal(surface.GetDC(gdi, held), D3D_OK);
    assert.equal(unlocks, 0);
    assert.equal(surface.ReleaseDC(held.dc, gdi), D3D_OK);
    assert.equal(unlocks, 1);
    surface.release();
    texture.texture.release();
    assertFullyReleased(device);
});

test('a texture gives its storage back when the last reference goes', ()=>{
    // The arena a texture's pixels come out of is the one the program's own
    // allocator draws from, and GlobalMemoryStatus reports what is left of it.
    // Holding the pixels of a texture nobody references does not merely leak
    // address space -- it tells the program it is running out of memory, and a
    // program told that evicts its own assets and loads them again. Measured on
    // a real title's steady menu: a fifth of every guest instruction retired
    // was re-reading and re-decoding textures it already had.
    /** @type {number[]} */
    const freed = [];
    let next = 0x1000;
    const texture = createTexture({
        width: 8, height: 8, levels: 2, format: D3DFMT.A8R8G8B8,
        pool: D3DPOOL.MANAGED, usage: 0,
        count: ()=>createReferenceCount(),
        /** @param {number} bytes */
        allocate: bytes=>{
            const at = next;
            next += bytes;
            return at;
        },
        /** @param {number} address */
        free: address=>freed.push(address),
    });

    /** @type {{ surface?: any }} */
    const level0 = {};
    /** @type {{ surface?: any }} */
    const level1 = {};
    texture.GetSurfaceLevel(0, level0);
    texture.GetSurfaceLevel(1, level1);
    assert.equal(level1.surface.base, level0.surface.base + 8 * 8 * 4,
        'the chain is one block, each level after the one before it');
    assert.equal(freed.length, 0, 'nothing is given back while it is referenced');

    // A level handed out takes a reference of its own; the storage goes back
    // when the last of them does.
    while (texture.refCount > 0)
    {
        texture.release();
    }
    assert.deepEqual(freed, [level0.surface.base], 'the chain goes back whole, once');
});

test('a texture\'s storage goes back when its last reference goes through a level', ()=>{
    // A program releases the texture and then the surface it asked for: the
    // last reference is the level's, and the storage must go with it. Kept,
    // Wine's d3d8 visual test ran the arena out after some hundred targets.
    /** @type {number[]} */
    const freed = [];
    let next = 0x1000;
    const arena = {
        /** @param {number} bytes */
        allocate: bytes=>{
            const at = next;
            next += bytes;
            return at;
        },
        /** @param {number} address */
        free: (/** @type {number} */ address)=>freed.push(address),
    };
    const texture = createTexture({
        width: 8, height: 8, levels: 1, format: D3DFMT.A8R8G8B8,
        pool: D3DPOOL.DEFAULT, usage: 0, count: ()=>createReferenceCount(), ...arena,
    });
    /** @type {{ surface?: any }} */
    const level = {};
    texture.GetSurfaceLevel(0, level);
    assert.equal(texture.release(), 1);
    assert.equal(freed.length, 0, 'the level still holds it');
    assert.equal(level.surface.release(), 0);
    assert.deepEqual(freed, [level.surface.base]);

    const volumes = createVolumeTexture({
        width: 4, height: 4, depth: 2, levels: 1, format: D3DFMT.A8R8G8B8,
        pool: D3DPOOL.MANAGED, usage: 0, count: ()=>createReferenceCount(), ...arena,
    });
    /** @type {{ volume?: any }} */
    const box = {};
    volumes.GetVolumeLevel(0, box);
    volumes.release();
    box.volume.release();
    assert.equal(freed.length, 2, 'a volume texture\'s the same way');
});

// --- how a compressed level is measured ---

test('a compressed level is counted in whole blocks, not in pixels', ()=>{
    // DXT1 is eight bytes for each 4x4 block; DXT5 is sixteen.
    assert.equal(surfacePitch(D3DFMT.DXT1, 256), 64 * 8);
    assert.equal(surfaceBytes(D3DFMT.DXT1, 256, 256), 64 * 8 * 64);
    assert.equal(surfaceBytes(D3DFMT.DXT5, 256, 256), 64 * 16 * 64);
    // Four times less than the uncompressed surface the same art would need,
    // which is the whole reason a program keeps it compressed.
    assert.equal(surfaceBytes(D3DFMT.A8R8G8B8, 256, 256) / surfaceBytes(D3DFMT.DXT1, 256, 256), 8);
});

test('a level smaller than one block still costs a whole block', ()=>{
    // The tail of a mip chain, where counting by pixels leaves a level short of
    // its own last row and it samples as whatever lay after it.
    assert.equal(surfaceBytes(D3DFMT.DXT1, 1, 1), 8);
    assert.equal(surfaceBytes(D3DFMT.DXT1, 2, 2), 8);
    assert.equal(surfaceBytes(D3DFMT.DXT1, 5, 5), 4 * 8);
    assert.equal(surfaceBytes(D3DFMT.DXT5, 3, 9), 1 * 16 * 3);
});

test('a DXTn top level must be whole blocks; ATI1 and ATI2 may be any size', ()=>{
    // Wine's test_surface_blocks: the runtime size-checks the core block
    // formats in every pool, not the drivers' ATI ones, which its lock tests
    // then create at 257x257 and lock level by level.
    assert.equal(blockAligned(D3DFMT.DXT1, 257, 257), false);
    assert.equal(blockAligned(D3DFMT.DXT5, 8, 6), false);
    assert.equal(blockAligned(D3DFMT.DXT1, 256, 8), true);
    assert.equal(blockAligned(D3DFMT.ATI1, 257, 257), true);
    assert.equal(blockAligned(D3DFMT.ATI2, 5, 7), true);
    assert.equal(blockAligned(D3DFMT.A8R8G8B8, 3, 3), true);
    assert.equal(surfaceBytes(D3DFMT.ATI1, 257, 257), 65 * 65 * 8);
    assert.equal(surfacePitch(D3DFMT.ATI2, 257), 65 * 16);
});

test('an uncompressed row starts on four bytes', ()=>{
    // Wine's d3d9 test_surface_alignment: a 5-pixel R5G6B5 row is 12 bytes.
    assert.equal(surfacePitch(D3DFMT.A8R8G8B8, 10), 40);
    assert.equal(surfacePitch(D3DFMT.R5G6B5, 5), 12);
    assert.equal(surfaceBytes(D3DFMT.R5G6B5, 10, 4), 80);
    assert.equal(surfaceBytes(D3DFMT.A8, 7, 3), 24);
    // What an upload reads, and a read-back writes, is rows without the gap.
    const pitched = Uint8Array.of(1, 2, 3, 0, 4, 5, 6, 0);
    const tight = tightRows(pitched, D3DFMT.L8, 3, 2);
    assert.deepEqual([...tight], [1, 2, 3, 4, 5, 6]);
    assert.deepEqual([...pitchedRows(tight, D3DFMT.L8, 3, 2)], [...pitched]);
    const even = Uint8Array.of(1, 2, 3, 4);
    assert.equal(tightRows(even, D3DFMT.L8, 4, 1), even, 'a width with no gap is the bytes');
    assert.deepEqual([...tightRows(Uint8Array.of(1, 2, 3, 4, 5, 6), D3DFMT.L8, 3, 2, 3)],
        [1, 2, 3, 4, 5, 6], 'a surface\'s own pitch');
});

test('a surface in the program\'s own memory has tight rows', ()=>{
    // Wine's d3d9ex test_user_memory: an L8 texture 33 wide locks at 33.
    const surface = createSurface({
        type: SURFACE_TYPE.PLAIN, width: 33, height: 33, format: D3DFMT.L8,
        pool: D3DPOOL.SYSTEMMEM, usage: 0, base: 0x1000, count: createReferenceCount(),
        tight: true,
    });
    const locked = { pBits: 0, Pitch: 0 };
    assert.equal(surface.LockRect(locked, { left: 1, top: 2, right: 3, bottom: 4 }, 0), D3D_OK);
    assert.equal(locked.Pitch, 33);
    assert.equal(locked.pBits - 0x1000, 2 * 33 + 1);
    assert.equal(surface.UnlockRect(), D3D_OK);
    const own = createSurface({
        type: SURFACE_TYPE.PLAIN, width: 33, height: 33, format: D3DFMT.L8,
        pool: D3DPOOL.SYSTEMMEM, usage: 0, base: 0x1000, count: createReferenceCount(),
    });
    assert.equal(own.pitch, 36, 'the runtime\'s own memory starts each row on four bytes');
    const move = rectMoveOf(surface, { left: 0, top: 1, right: 33, bottom: 2 }, own,
        { x: 0, y: 1 });
    assert.deepEqual([move.from - 0x1000, move.fromPitch, move.to - 0x1000, move.toPitch],
        [33, 33, 36, 36], 'a copy between them goes by each one\'s own');
});

test('a rectangle into a compressed surface is addressed by block', ()=>{
    const pitch = surfacePitch(D3DFMT.DXT1, 256);
    assert.equal(offsetOfRect(D3DFMT.DXT1, pitch, { top: 0, left: 0 }), 0);
    // Row four of pixels is row one of blocks; column eight is block two.
    assert.equal(offsetOfRect(D3DFMT.DXT1, pitch, { top: 4, left: 8 }), pitch + 16);
    assert.equal(offsetOfRect(D3DFMT.A8R8G8B8, 1024, { top: 4, left: 8 }), 4096 + 32);
});

test('a write to a render target says the bytes are discarded, and a read says they are stale',
    ()=>{
        /** @type {string[]} */
        const said = [];
        /** @param {string} type */
        const target = type=>createSurface({
            type, width: SIZE, height: SIZE, format: D3DFMT.A8R8G8B8,
            pool: D3DPOOL.DEFAULT, usage: 0, base: 0x1000, lockable: true,
            count: createReferenceCount(),
            divergence: (_api, detail)=>said.push(detail),
        });
        const locked = { pBits: 0, Pitch: 0 };

        // Nothing uploads a standalone surface's bytes when the lock ends, so a
        // program drawing into one by hand loses what it drew -- and used to
        // lose it in silence, because only the read direction was reported.
        const written = target(SURFACE_TYPE.RENDER_TARGET);
        assert.equal(written.LockRect(locked, null, 0), D3D_OK);
        assert.equal(written.UnlockRect(), D3D_OK);
        assert.equal(said.length, 1);
        assert.match(said[0], /a write to a rendertarget surface/);
        assert.match(said[0], /discarded/);

        // A read-only lock discards nothing: reporting that it did would be a
        // false report of the worse fault.
        said.length = 0;
        const read = target(SURFACE_TYPE.RENDER_TARGET);
        assert.equal(read.LockRect(locked, null, 0x10), D3D_OK);
        assert.equal(said.length, 1);
        assert.match(said[0], /a read of a rendertarget surface/);
        assert.doesNotMatch(said[0], /discarded/);

        // A plain surface is not in this class at all: its bytes are read out of
        // guest memory by whatever copies from it, so a write into one arrives.
        said.length = 0;
        const plain = target(SURFACE_TYPE.PLAIN);
        assert.equal(plain.LockRect(locked, null, 0), D3D_OK);
        assert.equal(plain.UnlockRect(), D3D_OK);
        assert.deepEqual(said, []);
    });

test('a surface says its own length in bytes, for a caller that sizes a copy from it', ()=>{
    const surface = createSurface({
        type: SURFACE_TYPE.PLAIN, width: SIZE, height: SIZE, format: D3DFMT.A8R8G8B8,
        pool: D3DPOOL.SCRATCH, usage: 0, base: 0x1000, count: createReferenceCount(),
    });
    /** @type {{ desc?: any }} */
    const described = {};
    assert.equal(surface.GetDesc(described), D3D_OK);
    // D3D8's structure has a slot for this and D3D9 dropped it, so it is filled
    // whichever version asks: a field left unwritten is read back out of the
    // caller's own stack, and this is the one that decides a length.
    assert.equal(described.desc.Size, surfaceBytes(D3DFMT.A8R8G8B8, SIZE, SIZE));
    assert.equal(described.desc.Size, surfacePitch(D3DFMT.A8R8G8B8, SIZE) * SIZE);
    assert.equal(described.desc.MultiSampleType, 0);
    assert.equal(described.desc.MultiSampleQuality, 0);
});

test("packColour gives a pixel of a format's width, listed layout or not", ()=>{
    assert.deepEqual([...packColour(D3DFMT.X8R8G8B8, 0x00123456)], [0x56, 0x34, 0x12, 0x00]);
    assert.deepEqual([...packColour(D3DFMT.R5G6B5, 0xffff0000)], [0x00, 0xf8]);
    assert.deepEqual([...packColour(D3DFMT.L8, 0xff123456)], [0x12]);
    assert.equal(packColour(D3DFMT.D16, 0xff123456).length, 2, 'a two-byte format packColour'
        + ' has no layout for still packs to two bytes');
    assert.equal(packColour(D3DFMT.A2R10G10B10, 0xff123456).length, 4);
});

test('packColour gives a wide format each channel as its fraction of 255, red first, in the'
    + ' format\'s own precision', ()=>{
    // Red 255, green 0, blue 51 (0.2), alpha 128: a 32-bit float keeps the
    // fraction whole and a 16-bit one spreads the byte over both of its bytes
    // (Wine's d3d9 test_colorfill).
    const colour = 0x80ff0033;
    const half = (/** @type {Uint8Array} */ bytes)=>[...new Uint16Array(bytes.buffer)];
    const float = (/** @type {Uint8Array} */ bytes)=>[...new Float32Array(bytes.buffer)];
    assert.deepEqual(half(packColour(D3DFMT.A16B16G16R16F, colour)),
        [0x3c00, 0, toHalf(0.2), toHalf(128 / 255)]);
    assert.deepEqual(half(packColour(D3DFMT.G16R16F, colour)), [0x3c00, 0]);
    assert.deepEqual(half(packColour(D3DFMT.R16F, colour)), [0x3c00]);
    assert.deepEqual(float(packColour(D3DFMT.A32B32G32R32F, colour)),
        [1, 0, Math.fround(51 / 255), Math.fround(128 / 255)]);
    assert.deepEqual(float(packColour(D3DFMT.G32R32F, colour)), [1, 0]);
    assert.deepEqual(float(packColour(D3DFMT.R32F, colour)), [1]);
    assert.deepEqual(half(packColour(D3DFMT.A16B16G16R16, colour)),
        [0xffff, 0, 0x3333, 0x8080]);
    assert.deepEqual(half(packColour(D3DFMT.G16R16, colour)), [0xffff, 0]);
});

test('writePixels turns a wide target\'s half floats into the format it was made in', ()=>{
    const width = 3;
    const height = 2;
    // Every texel's channels distinct: 1, 0.5, 2, -1, 0.25, ... in turn.
    const values = [1, 0.5, 2, -1, 0.25, 0, 65504, 0.125];
    for (const { format, channels, decode, expected } of [
        { format: D3DFMT.A16B16G16R16F, channels: 4,
            decode: (/** @type {Uint8Array} */ b)=>[...new Uint16Array(b.buffer)].map(fromHalf),
            expected: (/** @type {number} */ v)=>v },
        { format: D3DFMT.G16R16F, channels: 2,
            decode: (/** @type {Uint8Array} */ b)=>[...new Uint16Array(b.buffer)].map(fromHalf),
            expected: (/** @type {number} */ v)=>v },
        { format: D3DFMT.A32B32G32R32F, channels: 4,
            decode: (/** @type {Uint8Array} */ b)=>[...new Float32Array(b.buffer)],
            expected: (/** @type {number} */ v)=>v },
        { format: D3DFMT.G32R32F, channels: 2,
            decode: (/** @type {Uint8Array} */ b)=>[...new Float32Array(b.buffer)],
            expected: (/** @type {number} */ v)=>v },
        { format: D3DFMT.A16B16G16R16, channels: 4,
            decode: (/** @type {Uint8Array} */ b)=>[...new Uint16Array(b.buffer)],
            expected: (/** @type {number} */ v)=>Math.round(Math.max(0, Math.min(1, v)) * 0xffff) },
        { format: D3DFMT.G16R16, channels: 2,
            decode: (/** @type {Uint8Array} */ b)=>[...new Uint16Array(b.buffer)],
            expected: (/** @type {number} */ v)=>Math.round(Math.max(0, Math.min(1, v)) * 0xffff) },
    ])
    {
        const base = 0x4000;
        const surface = createSurface({
            type: SURFACE_TYPE.RENDER_TARGET, width, height, format,
            pool: D3DPOOL.DEFAULT, usage: 0, base, lockable: true,
            count: createReferenceCount(),
        });
        const read = Array.from({ length: width * height * channels },
            (_, index)=>values[index % values.length]);
        const pixels = new Uint8Array(Uint16Array.from(read, toHalf).buffer);
        const arrived = new Uint8Array(surfacePitch(format, width) * height);
        writePixels(surface, pixels,
            writesTo((address, bytes)=>arrived.set(bytes, address - base)));
        assert.deepEqual(decode(arrived), read.map(expected), `format ${format}`);
    }
});

test('writePixels keeps an L16 surface\'s red from the four halves a texel the GPU holds', ()=>{
    const base = 0x4000;
    const surface = createSurface({
        type: SURFACE_TYPE.RENDER_TARGET, width: 2, height: 1, format: D3DFMT.L16,
        pool: D3DPOOL.DEFAULT, usage: 0, base, lockable: true, count: createReferenceCount(),
    });
    const pixels = new Uint8Array(Uint16Array.from([1, 0, 0, 1, 0.5, 1, 1, 1], toHalf).buffer);
    const arrived = new Uint8Array(4);
    writePixels(surface, pixels, writesTo((address, bytes)=>arrived.set(bytes, address - base)));
    assert.deepEqual([...new Uint16Array(arrived.buffer)], [0xffff, 0x8000]);
});

/**
 * A read-back's rows land in guest memory in the surface's own layout: the
 * four-byte case byte for byte as the GPU handed them over, the packed cases
 * one pixel at a time through the format's bit layout.
 */
for (const { format, name, pack } of [
    {
        format: D3DFMT.A8R8G8B8, name: 'A8R8G8B8',
        /** @param {number[]} bgra */
        pack: bgra=>bgra,
    },
    {
        format: D3DFMT.R5G6B5, name: 'R5G6B5',
        /** @param {number[]} bgra */
        pack: ([b, g, r])=>{
            const bits = ((r >>> 3) << 11) | ((g >>> 2) << 5) | (b >>> 3);
            return [bits & 0xff, bits >>> 8];
        },
    },
    {
        format: D3DFMT.A1R5G5B5, name: 'A1R5G5B5',
        /** @param {number[]} bgra */
        pack: ([b, g, r, a])=>{
            const bits = ((a >>> 7) << 15) | ((r >>> 3) << 10) | ((g >>> 3) << 5) | (b >>> 3);
            return [bits & 0xff, bits >>> 8];
        },
    },
])
{
    test(`writePixels lays a read-back out in guest memory as ${name}`, ()=>{
        const width = 5;
        const height = 3;
        const base = 0x4000;
        const surface = createSurface({
            type: SURFACE_TYPE.RENDER_TARGET, width, height, format,
            pool: D3DPOOL.DEFAULT, usage: 0, base, lockable: true,
            count: createReferenceCount(),
        });
        // Every channel distinct in every pixel, so a swapped byte or a row
        // written at the wrong pitch changes what arrives.
        const given = Uint8Array.from({ length: width * height * 4 },
            (_, i)=>(i * 37 + 11) & 0xff);
        // The read-back is given up to the call, which packs it where it lies.
        const pixels = given.slice();
        /** @type {{ address: number, bytes: Uint8Array }[]} */
        const writes = [];
        writePixels(surface, given,
            writesTo((address, bytes)=>writes.push({ address, bytes: bytes.slice() })));

        const pitch = surfacePitch(format, width);
        const arrived = new Uint8Array(pitch * height);
        for (const { address, bytes } of writes)
        {
            arrived.set(bytes, address - base);
        }
        /** @type {number[]} */
        const expected = [];
        for (let y = 0; y < height; y++)
        {
            for (let x = 0; x < width; x++)
            {
                const at = (y * width + x) * 4;
                expected.push(...pack([...pixels.subarray(at, at + 4)]));
            }
            // Each row starts on four bytes: R5G6B5's ten are followed by two of nothing.
            while (expected.length % pitch !== 0)
            {
                expected.push(0);
            }
        }
        assert.deepEqual([...arrived], expected);
    });
}

/** @type {Set<number>} */
const PACKED = new Set([D3DFMT.R5G6B5, D3DFMT.X1R5G5B5, D3DFMT.A1R5G5B5, D3DFMT.A4R4G4B4,
    D3DFMT.X4R4G4B4, D3DFMT.A8, D3DFMT.L8]);

test('the place named for a read-back before it is the one write writePixels makes of it', ()=>{
    let formats = 0;
    for (const [name, format] of Object.entries(D3DFMT))
    {
        const info = FORMAT_INFO[format];
        if (!info?.bytesPerPixel || !(info.wide || info.bytesPerPixel === 4 || PACKED.has(format)))
        {
            continue;
        }
        formats++;
        for (const [width, height] of [[1, 1], [5, 3], [64, 2], [33, 7]])
        {
            const surface = createSurface({ type: SURFACE_TYPE.RENDER_TARGET, width, height, format,
                pool: D3DPOOL.DEFAULT, usage: 0, base: 0x4000, lockable: true,
                count: createReferenceCount() });
            /** @type {{ address: number, length: number }[]} */
            const writes = [];
            const texel = info.wide ? (info.wide.luminance ? 4 : info.wide.channels) * 2 : 4;
            writePixels(surface, new Uint8Array(width * height * texel),
                writesTo((address, bytes)=>writes.push({ address, length: bytes.length })));
            assert.deepEqual(writes, [pixelsWritten(surface)], `${name} ${width}x${height}`);
        }
    }
    assert.ok(formats > 10, `${formats} formats`);
});

test('writePixels hands a four-byte read-back to guest memory whole, not a view per pixel', ()=>{
    const surface = createSurface({
        type: SURFACE_TYPE.RENDER_TARGET, width: 4, height: 2, format: D3DFMT.X8R8G8B8,
        pool: D3DPOOL.DEFAULT, usage: 0, base: 0x4000, lockable: true,
        count: createReferenceCount(),
    });
    const pixels = new Uint8Array(4 * 2 * 4);
    /** @type {Uint8Array[]} */
    const handed = [];
    writePixels(surface, pixels, writesTo((_address, bytes)=>handed.push(bytes)));
    // The rows are contiguous at the surface's pitch, so the read-back is the
    // surface's bytes already: one write of it, and nothing copied in between.
    assert.equal(handed.length, 1);
    assert.equal(handed[0], pixels);
});

test('writePixels hands a packed read-back to guest memory in one write, rows at the pitch', ()=>{
    // A program that locks its back buffer every frame waits for this write,
    // and a write a row was a message a row to the program's thread.
    const width = 5;
    const height = 4;
    const pitch = surfacePitch(D3DFMT.R5G6B5, width);
    const surface = createSurface({
        type: SURFACE_TYPE.RENDER_TARGET, width, height, format: D3DFMT.R5G6B5,
        pool: D3DPOOL.DEFAULT, usage: 0, base: 0x4000, lockable: true,
        count: createReferenceCount(),
    });
    const pixels = Uint8Array.from({ length: width * height * 4 }, (_, i)=>(i * 53 + 7) & 0xff);
    const expected = new Uint8Array(pitch * height);
    for (let i = 0; i < width * height; i++)
    {
        const at = i * 4;
        const bits = packBits(D3DFMT.R5G6B5, ((pixels[at + 3] << 24) | (pixels[at + 2] << 16)
            | (pixels[at + 1] << 8) | pixels[at]) >>> 0);
        const out = Math.floor(i / width) * pitch + (i % width) * 2;
        expected[out] = bits & 0xff;
        expected[out + 1] = bits >>> 8;
    }
    /** @type {{ address: number, bytes: Uint8Array }[]} */
    const handed = [];
    writePixels(surface, pixels,
        writesTo((address, bytes)=>handed.push({ address, bytes: bytes.slice() })));
    assert.equal(handed.length, 1);
    assert.equal(handed[0].address, 0x4000);
    assert.deepEqual([...handed[0].bytes], [...expected]);
});

test('packPixels packs each format a read-back is packed into as packBits does', ()=>{
    const colours = [0x00000000, 0xffffffff, 0x80402010, 0x7f3fc1e3, 0x12345678, 0xfedcba98];
    const bgra = new Uint8Array(colours.length * 4);
    colours.forEach((colour, i)=>new DataView(bgra.buffer).setUint32(i * 4, colour, true));
    for (const format of [D3DFMT.R5G6B5, D3DFMT.X1R5G5B5, D3DFMT.A1R5G5B5, D3DFMT.A4R4G4B4,
        D3DFMT.X4R4G4B4, D3DFMT.A8, D3DFMT.L8, D3DFMT.A8L8, D3DFMT.A4L4,
        D3DFMT.A8R8G8B8, D3DFMT.X8R8G8B8])
    {
        const width = FORMAT_INFO[format].bytesPerPixel;
        const packed = new Uint8Array(colours.length * width);
        packPixels(format, bgra, 0, packed, 0, colours.length);
        colours.forEach((colour, i)=>{
            const bits = packBits(format, colour);
            for (let byte = 0; byte < width; byte++)
            {
                assert.equal(packed[i * width + byte], (bits >>> (byte * 8)) & 0xff,
                    `format ${format}, colour ${colour.toString(16)}, byte ${byte}`);
            }
        });
    }
});

test('a volume texture is made and locks by the pool and usage it was made with', ()=>{
    // Wine's d3d8 and d3d9 test_volume_locking.
    const device = createDevice();
    const DYNAMIC = 0x200;
    const rows = [
        [D3DPOOL.DEFAULT, 0, D3D_OK, D3DERR_INVALIDCALL],
        [D3DPOOL.DEFAULT, DYNAMIC, D3D_OK, D3D_OK],
        [D3DPOOL.SYSTEMMEM, 0, D3D_OK, D3D_OK],
        [D3DPOOL.SYSTEMMEM, DYNAMIC, D3D_OK, D3D_OK],
        [D3DPOOL.MANAGED, 0, D3D_OK, D3D_OK],
        [D3DPOOL.MANAGED, DYNAMIC, D3DERR_INVALIDCALL, 0],
        [D3DPOOL.SCRATCH, 0, D3D_OK, D3D_OK],
        [D3DPOOL.SCRATCH, DYNAMIC, D3DERR_INVALIDCALL, 0],
    ];
    for (const [pool, usage, created, locks] of rows)
    {
        /** @type {{ texture?: any }} */
        const out = {};
        assert.equal(device.CreateVolumeTexture(4, 4, 4, 1, usage, D3DFMT.A8R8G8B8, pool, out),
            created, `pool ${pool} usage ${usage}`);
        if (created !== D3D_OK)
        {
            continue;
        }
        /** @type {any} */
        const locked = {};
        assert.equal(out.texture.LockBox(0, locked, null, 0), locks, `pool ${pool} usage ${usage}`);
        if (locks === D3D_OK)
        {
            assert.equal(out.texture.UnlockBox(0), D3D_OK);
        }
        assert.equal(out.texture.release(), 0);
    }
    /** @type {{ texture?: any }} */
    const out = {};
    for (const [usage, format] of [[0x1, D3DFMT.A8R8G8B8], [0x2, D3DFMT.D24S8],
        [0x8, D3DFMT.A8R8G8B8], [0, D3DFMT.D24S8]])
    {
        assert.equal(device.CreateVolumeTexture(4, 4, 4, 1, usage, format, D3DPOOL.SCRATCH, out),
            D3DERR_INVALIDCALL, `usage ${usage} format ${format}`);
    }
    // A compressed volume: the scratch pool's, whole blocks across, locked by blocks.
    assert.equal(device.CreateVolumeTexture(4, 4, 4, 1, 0, D3DFMT.DXT1, D3DPOOL.MANAGED, out),
        D3DERR_INVALIDCALL);
    assert.equal(device.CreateVolumeTexture(6, 4, 4, 1, 0, D3DFMT.DXT1, D3DPOOL.SCRATCH, out),
        D3DERR_INVALIDCALL);
    assert.equal(device.CreateVolumeTexture(8, 8, 3, 1, 0, D3DFMT.DXT1, D3DPOOL.SCRATCH, out),
        D3D_OK);
    /** @type {any} */
    const whole = {};
    assert.equal(out.texture.LockBox(0, whole, null, 0), D3D_OK);
    assert.deepEqual([whole.RowPitch, whole.SlicePitch], [16, 32], 'two blocks a row, two rows');
    assert.equal(out.texture.UnlockBox(0), D3D_OK);
    /** @type {any} */
    const inner = {};
    assert.equal(out.texture.LockBox(0, inner,
        { left: 4, top: 4, front: 2, right: 8, bottom: 8, back: 3 }, 0), D3D_OK);
    assert.equal(inner.pBits - whole.pBits, 2 * 32 + 16 + 8);
    assert.equal(out.texture.UnlockBox(0), D3D_OK);
    assert.equal(out.texture.LockBox(0, inner,
        { left: 2, top: 0, front: 0, right: 8, bottom: 8, back: 1 }, 0), D3DERR_INVALIDCALL,
    'a box that starts inside a block');
    assert.equal(out.texture.release(), 0);
    assert.equal(device.CreateVolumeTexture(4, 4, 0, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, out),
        D3DERR_INVALIDCALL, 'no depth');
    assert.equal(device.CreateVolumeTexture(512, 4, 4, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED,
        out), D3DERR_INVALIDCALL, 'past MaxVolumeExtent');
    assert.equal(device.CreateVolumeTexture(4, 4, 4, 4, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, out),
        D3DERR_INVALIDCALL, 'more levels than a 4x4x4 volume has');
    assertFullyReleased(device);
});

test('a volume checks every box it is locked with, and locks it at the box\'s corner', ()=>{
    // Wine's d3d8 and d3d9 test_lockbox_invalid, over a 4x4x2 volume.
    const device = createDevice();
    /** @type {{ texture?: any }} */
    const out = {};
    assert.equal(device.CreateVolumeTexture(4, 4, 2, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.SCRATCH, out),
        D3D_OK);
    const texture = out.texture;
    /** @type {any} */
    const whole = {};
    assert.equal(texture.LockBox(0, whole, null, 0), D3D_OK);
    assert.equal(texture.UnlockBox(0), D3D_OK);
    /** @param {number[]} edges left, top, right, bottom, front, back */
    const box = ([left, top, right, bottom, front, back])=>
        ({ left, top, right, bottom, front, back });
    const rows = [
        [[0, 0, 2, 2, 0, 1], D3D_OK], [[0, 0, 4, 4, 0, 1], D3D_OK],
        [[0, 0, 0, 4, 0, 1], D3DERR_INVALIDCALL], [[0, 0, 4, 0, 0, 1], D3DERR_INVALIDCALL],
        [[0, 0, 4, 4, 1, 1], D3DERR_INVALIDCALL], [[4, 0, 0, 4, 0, 1], D3DERR_INVALIDCALL],
        [[0, 4, 4, 0, 0, 1], D3DERR_INVALIDCALL], [[0, 0, 4, 4, 1, 0], D3DERR_INVALIDCALL],
        [[0, 0, 8, 4, 0, 1], D3DERR_INVALIDCALL], [[0, 0, 4, 8, 0, 1], D3DERR_INVALIDCALL],
        [[0, 0, 4, 4, 0, 3], D3DERR_INVALIDCALL], [[8, 0, 16, 4, 0, 1], D3DERR_INVALIDCALL],
        [[0, 8, 4, 16, 0, 1], D3DERR_INVALIDCALL], [[0, 0, 4, 4, 2, 4], D3DERR_INVALIDCALL],
        [[1, 2, 3, 4, 1, 2], D3D_OK],
    ];
    for (const [edges, expected] of /** @type {[number[], number][]} */ (rows))
    {
        /** @type {any} */
        const locked = {};
        const asked = box(edges);
        assert.equal(texture.LockBox(0, locked, asked, 0), expected, edges.join(','));
        if (expected === D3D_OK)
        {
            assert.equal(locked.pBits - whole.pBits, asked.front * locked.SlicePitch
                + asked.top * locked.RowPitch + asked.left * 4);
            assert.equal(texture.UnlockBox(0), D3D_OK);
        }
    }
    /** @type {any} */
    const held = {};
    assert.equal(texture.LockBox(0, held, box([0, 0, 2, 2, 0, 1]), 0), D3D_OK);
    assert.equal(texture.LockBox(0, held, box([2, 2, 4, 4, 0, 1]), 0), D3DERR_INVALIDCALL,
        'a second lock, of another box');
    assert.equal(texture.UnlockBox(0), D3D_OK);
    assert.equal(texture.UnlockBox(0), D3DERR_INVALIDCALL);
    assert.equal(texture.LockBox(1, held, null, 0), D3DERR_INVALIDCALL, 'no such level');
    assert.equal(texture.release(), 0);
    assertFullyReleased(device);
});

test('UpdateTexture carries a volume texture\'s dirty box, level by level and slice by slice',
    ()=>{
        const device = createDevice();
        /** @param {number} pool @param {number} [levels] @param {number} [size] */
        const volume = (pool, levels = 2, size = 4)=>{
            /** @type {{ texture?: any }} */
            const out = {};
            assert.equal(device.CreateVolumeTexture(size, size, size, levels, 0, D3DFMT.A8R8G8B8,
                pool, out), D3D_OK);
            return out.texture;
        };
        const source = volume(D3DPOOL.SYSTEMMEM);
        const destination = volume(D3DPOOL.DEFAULT);
        /** @param {any} texture @param {number} level */
        const levelOf = (texture, level)=>{
            /** @type {{ volume?: any }} */
            const held = {};
            assert.equal(texture.GetVolumeLevel(level, held), D3D_OK);
            held.volume.release();
            return held.volume;
        };
        /** @type {{ moves?: any[] }} */
        const out = {};
        assert.equal(device.UpdateTexture(source, destination, out), D3D_OK);
        assert.equal(out.moves?.length, 4 + 2, 'all of it at first: a move per slice per level');
        assert.equal(out.moves?.[0].from, levelOf(source, 0).base);
        assert.equal(out.moves?.[0].to, levelOf(destination, 0).base);
        assert.equal(device.UpdateTexture(source, destination, out), D3D_OK);
        assert.deepEqual(out.moves, [], 'and nothing once carried');

        /** @type {any} */
        const locked = {};
        const part = { left: 2, top: 1, right: 4, bottom: 3, front: 2, back: 3 };
        assert.equal(source.LockBox(0, locked, part, 0), D3D_OK);
        assert.equal(source.UnlockBox(0), D3D_OK);
        assert.equal(device.UpdateTexture(source, destination, out), D3D_OK);
        const [top, next] = /** @type {any[]} */ (out.moves);
        assert.equal(out.moves?.length, 2);
        assert.deepEqual([top.rowBytes, top.rows], [8, 2], 'the box, one slice of it');
        assert.equal(top.from, levelOf(source, 0).base + 2 * 64 + 16 + 8);
        assert.deepEqual([next.rowBytes, next.rows], [4, 2],
            'and at the next level the texels it covers, taken outward');
        assert.equal(next.to, levelOf(destination, 1).base + 16 + 4, 'slice 1, row 0, texel 1');

        assert.equal(source.LockBox(0, locked, null, 0x10), D3D_OK);
        assert.equal(source.UnlockBox(0), D3D_OK);
        assert.equal(destination.AddDirtyBox(null), D3D_OK);
        assert.equal(device.UpdateTexture(source, destination, out), D3D_OK);
        assert.deepEqual(out.moves, [], 'a read-only lock, and the destination\'s box, carry none');
        assert.equal(source.AddDirtyBox({ left: 0, top: 0, right: 4, bottom: 4, front: 0,
            back: 5 }), D3DERR_INVALIDCALL);

        // Wine's d3d9 test_update_texture_pool: system memory into the default
        // pool and nothing else; a volume into a texture of one face never.
        const managed = volume(D3DPOOL.MANAGED);
        assert.equal(device.UpdateTexture(source, managed), D3DERR_INVALIDCALL);
        assert.equal(device.UpdateTexture(managed, destination), D3DERR_INVALIDCALL);
        // Levels of two sizes are taken, what overlaps carried (Wine's
        // test_update_volumetexture, case 6).
        const larger = volume(D3DPOOL.DEFAULT, 2, 8);
        assert.equal(device.UpdateTexture(source, larger), D3D_OK, 'levels of two sizes');
        /** @type {{ texture?: any }} */
        const flat = {};
        assert.equal(device.CreateTexture(4, 4, 2, 0, D3DFMT.A8R8G8B8, D3DPOOL.DEFAULT, flat),
            D3D_OK);
        assert.equal(device.UpdateTexture(source, flat.texture), D3DERR_INVALIDCALL);
        for (const texture of [source, destination, managed, larger, flat.texture])
        {
            assert.equal(texture.release(), 0);
        }
        assertFullyReleased(device);
    });

test('a compressed rectangle that starts inside a block moves every block it touches', ()=>{
    // A DXT1 level 16 wide is 4 blocks of 8 bytes a row; (2,2)-(6,6) lies
    // across the first two blocks of the first two block rows.
    const surface = (/** @type {number} */ base)=>/** @type {any} */ ({
        base, GetDesc(/** @type {any} */ out){
            out.desc = { Format: D3DFMT.DXT1, Width: 16, Height: 16 };
        },
    });
    const move = rectMoveOf(surface(0x1000), { left: 2, top: 2, right: 6, bottom: 6 },
        surface(0x2000), { x: 2, y: 2 });
    assert.equal(move.from, 0x1000);
    assert.equal(move.to, 0x2000);
    assert.equal(move.rowBytes, 16, 'two blocks a row');
    assert.equal(move.rows, 2, 'two block rows');
});

test('a count kept in the guest is moved by compare-and-swap past the guest\'s own on another '
    + 'executor', ()=>{
    // The host reads 3 to take a reference; before it stores 4, a thread on
    // another executor releases one in the guest (3 -> 2). The count ends at 3,
    // not 4; and a release meanwhile an AddRef ends where both leave it.
    let word = 0;
    /** @type {(() => void) | null} */
    let between = null;
    const count = createReferenceCount();
    count.addRef();
    count.addRef();
    // Placed, the count goes into the word: 3.
    count.place({
        address: 0x1000,
        read: ()=>word,
        write: value=>{
            word = value >>> 0;
        },
        exchange: (expected, value)=>{
            const meanwhile = between;
            between = null;
            meanwhile?.();
            const held = word;
            if (held === expected)
            {
                word = value >>> 0;
            }
            return held;
        },
    });
    between = ()=>{
        word -= 1;
    };
    assert.equal(count.addRef(), 3, 'its own reference on top of the 2 left');
    assert.equal(word, 3);
    between = ()=>{
        word += 1;
    };
    assert.equal(count.release(), 3, 'one gone from the 4 the guest\'s AddRef made');
    assert.equal(word, 3);
    assert.equal(count.destroyed, false);
});

test('wide readbacks reuse the exact input range for half and fixed-point surfaces', ()=>{
    for (const format of [D3DFMT.L16, D3DFMT.G16R16, D3DFMT.G16R16F])
    {
        const surface = createSurface({
            type: SURFACE_TYPE.RENDER_TARGET, width: 1, height: 2, format,
            pool: D3DPOOL.DEFAULT, usage: 0, base: 0x4000, lockable: true,
            count: createReferenceCount(),
        });
        const luma = format === D3DFMT.L16;
        const buffer = new Uint8Array((luma ? 16 : 8) + 2).fill(0xa7);
        const pixels = buffer.subarray(1, -1);
        const values = luma ? [1, 0, 0, 0, 0.5, 1, 1, 1] : [1, 0, 0.5, NaN];
        const view = new DataView(buffer.buffer, 1, pixels.length);
        values.forEach((v, i)=>view.setUint16(i * 2, toHalf(v), true));
        const expected = format === D3DFMT.G16R16F ? [...pixels] : [255, 255, 0, 0, 0, 128, 0, 0];
        let calls = 0;
        writePixels(surface, pixels, writesTo((address, bytes)=>{
            calls++;
            assert.equal(address, 0x4000);
            assert.equal(bytes.buffer, buffer.buffer);
            assert.equal(bytes.byteOffset, 1);
            assert.deepEqual([...bytes], expected);
        }));
        assert.equal(calls, 1);
        assert.equal(buffer[0], 0xa7);
        assert.equal(buffer.at(-1), 0xa7);
    }
});

test('a run of bindings leaves held what every binding counted at once leaves held', ()=>{
    // Seeded: sets, unbindings and clears of a few keys, in and out of runs, one run within
    // another, over resources some of which the program has let go of already.
    let state = 7;
    /** @param {number} n */
    const below = n=>{
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        return (state >>> 16) % n;
    };
    for (let program = 0; program < 200; program++)
    {
        const make = ()=>({ map: new HeldBindings(), all: Array.from({ length: 5 },
            ()=>createReferenceCount()) });
        const runs = make();
        const plain = make();
        let open = 0;
        let kept = 5;
        for (let step = 0; step < 60; step++)
        {
            const roll = below(12);
            const key = below(3);
            const which = below(5);
            if (roll < 6)
            {
                // A pointer whose object is gone resolves to none.
                const live = !plain.all[which].destroyed;
                plain.map.set(key, live ? plain.all[which] : null);
                runs.map.set(key, live ? runs.all[which] : null);
            }
            else if (roll < 8)
            {
                plain.map.delete(key);
                runs.map.delete(key);
            }
            else if (roll === 8)
            {
                plain.map.clear();
                runs.map.clear();
            }
            else if (roll < 11)
            {
                runs.map.begin();
                open++;
            }
            if (open > 0 && below(5) === 0)
            {
                runs.map.settle();
                open--;
            }
            if (open === 0)
            {
                assert.deepEqual(runs.all.map(one=>[one.held, one.destroyed]),
                    plain.all.map(one=>[one.held, one.destroyed]), `program ${program}, ${step}`);
                // The program's own Release, which no run is open for.
                if (below(6) === 0 && kept > 0)
                {
                    kept--;
                    plain.all[kept].release();
                    runs.all[kept].release();
                }
            }
        }
    }
});

test('a resource whose last reference was its device\'s too ends once', ()=>{
    // The device's end unbinds what it bound, inside the resource's own last Release.
    let ended = 0;
    const device = createReferenceCount({ onLastRef: ()=>buffer.letGo?.() });
    const buffer = createReferenceCount({ onZero: ()=>void device.release(),
        onLastRef: ()=>{
            ended++;
        } });
    buffer.hold?.();
    assert.equal(buffer.release(), 0);
    assert.deepEqual([ended, buffer.destroyed, device.destroyed], [1, true, true]);
});
