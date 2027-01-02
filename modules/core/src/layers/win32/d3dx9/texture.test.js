/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import { NoRoom } from '@bottlify/cellar';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import assert from 'node:assert/strict';
import { openRunCache } from '../../../process/run-cache.js';
import { cacheSpace } from '../../cache/module.js';
import { freshSpace } from '../../cache/testing.fixture.js';
import { createTextureLoader } from './texture.js';
import { D3DX_DEFAULT, D3DX_FROM_FILE } from './image-levels.js';
import { FMT } from './formats.js';
import { texelsOf } from '../images-rust/texels.js';
import { createTextureFills } from './fill-texture.js';
import { deviceRig } from './device.fixture.js';
import { writeDds } from './save-texture.fixture.js';
import { guestOver } from '../common/guest.fixture.js';
import { liesIn } from '../../../system/buffer-now.js';

const D3DXERR_INVALIDDATA = 0x88760b59;

/**
 * Guest memory, a heap, and a device whose methods are reached the way a
 * program's are: through the vtable a pointer leads to, each slot a number
 * the fake bridge dispatches on.
 * @param {import('../../cache/module.js').CacheSpace} [images]
 */
function rig(images = freshSpace('d3dx-images')){
    const memory = new Uint8Array(1 << 20);
    const view = new DataView(memory.buffer);
    let next = 0x1000;
    const heap = {
        allocate: (/** @type {number} */ bytes)=>{
            const at = next;
            next += (bytes + 15) & ~15;
            return at;
        },
        free: ()=>{},
    };
    /** @type {any[]} */
    const calls = [];
    /** @type {Map<number, any>} */
    const textures = new Map();
    /** An object whose vtable's slot `n` holds the entry 0xE0000 + n. @param {any} state */
    const object = state=>{
        const at = heap.allocate(4);
        const vtable = heap.allocate(64 * 4);
        view.setUint32(at, vtable, true);
        for (let slot = 0; slot < 64; slot++)
        {
            view.setUint32(vtable + slot * 4, 0xe0000 + slot, true);
        }
        textures.set(at, state);
        return at;
    };
    const device = object({ device: true });
    /**
     * A surface of 32-bit texels; one of pool 0 will not lock, as a render
     * target's does not.
     *
     * @param {number} width @param {number} height @param {number} format @param {number} pool
     * @returns {number}
     */
    const surface = (width, height, format, pool = 1)=>object({ surface: true, width, height,
        format, pool, data: heap.allocate(width * height * 4) });
    // The bridge finds the stack for a call into the guest from the host call in
    // flight, which a handler's is only once it has returned its promise.
    let inHandler = false;
    let failSlot = -1;
    let rejectRelease = false;
    const callGuest = async(/** @type {{ entry: number, args: number[] }} */ { entry, args })=>{
        if (inHandler)
        {
            throw new Error('a call into the guest before the handler returned');
        }
        const slot = entry - 0xe0000;
        if (slot === 2 && rejectRelease)
        {
            throw new Error('release failed');
        }
        if (slot === failSlot)
        {
            throw new Error('device lost');
        }
        const self = textures.get(args[0]);
        if (self.device && slot === 23)
        {
            const [, width, height, levels, usage, format, pool, out] = args;
            const texture = object({ width, height, levels, usage, format, pool, released: false,
                data: Array.from({ length: levels }, (_, level)=>heap.allocate(
                    Math.max(1, width >> level) * Math.max(1, height >> level) * 4)) });
            calls.push(['CreateTexture', width, height, levels, usage, format, pool]);
            view.setUint32(out, texture, true);
            return 0;
        }
        if (self.device && slot === 31)
        {
            const [, from, to] = args;
            calls.push(['UpdateTexture']);
            const source = textures.get(from);
            const target = textures.get(to);
            source.data.forEach((/** @type {number} */ at, /** @type {number} */ level)=>{
                memory.copyWithin(target.data[level], at, at + 4096);
            });
            return 0;
        }
        if (self.surface && slot === 3)
        {
            calls.push(['GetDevice']);
            view.setUint32(args[1], device, true);
            return 0;
        }
        if (self.device && slot === 36)
        {
            const [, width, height, format, pool, out] = args;
            calls.push(['CreateOffscreenPlainSurface', width, height, format, pool]);
            view.setUint32(out, surface(width, height, format, pool), true);
            return 0;
        }
        if (self.device && (slot === 32 || slot === 34))
        {
            // GetRenderTargetData, which one of several samples refuses, and StretchRect.
            const [, from, second, third] = args;
            const source = textures.get(from);
            const target = textures.get(slot === 32 ? second : third);
            calls.push([slot === 32 ? 'GetRenderTargetData' : 'StretchRect']);
            if (source.lost || slot === 32
                && (source.samples || source.pool !== 0 || target.pool !== 2))
            {
                return 0x8876086c;
            }
            if (slot === 34)
            {
                // Rectangles of one size, as a copy that is no stretch has them.
                const [, , from4, , to4] = args;
                const corner = (/** @type {number} */ rect)=>(rect === 0 ? [0, 0]
                    : [view.getUint32(rect, true), view.getUint32(rect + 4, true)]);
                const [left, top] = corner(from4);
                const [toLeft, toTop] = corner(to4);
                const width = from4 === 0 ? source.width : view.getUint32(from4 + 8, true) - left;
                const height = from4 === 0 ? source.height : view.getUint32(from4 + 12, true) - top;
                for (let row = 0; row < height; row++)
                {
                    const at = source.data + ((top + row) * source.width + left) * 4;
                    memory.copyWithin(target.data + ((toTop + row) * target.width + toLeft) * 4,
                        at, at + width * 4);
                }
                return target.takes === false ? 0x8876086c : 0;
            }
            memory.copyWithin(target.data, source.data,
                source.data + source.width * source.height * 4);
            return 0;
        }
        if (self.device && slot === 28)
        {
            const [, width, height, format, , , , out] = args;
            calls.push(['CreateRenderTarget', width, height, format]);
            view.setUint32(out, surface(width, height, format, 0), true);
            return 0;
        }
        if (self.device && slot === 30)
        {
            // The source whole onto the destination at the point, both 32-bit.
            const [, from, rect, to, point] = args;
            const source = textures.get(from);
            const target = textures.get(to);
            const x = view.getInt32(point, true);
            const y = view.getInt32(point + 4, true);
            calls.push(['UpdateSurface', rect === 0 ? 'whole' : 'rect', x, y]);
            for (let row = 0; row < source.height; row++)
            {
                memory.copyWithin(target.data + ((y + row) * target.width + x) * 4,
                    source.data + row * source.width * 4,
                    source.data + (row + 1) * source.width * 4);
            }
            return 0;
        }
        if (self.surface && slot === 12)
        {
            const [, desc] = args;
            // Of the default pool these are all render targets.
            [self.format, 1, self.pool === 0 ? 1 : 0, self.pool, 0, 0, self.width, self.height]
                .forEach((value, i)=>view.setUint32(desc + i * 4, value, true));
            return 0;
        }
        if (self.surface && slot === 13)
        {
            const [, locked, rect, flags] = args;
            calls.push(['LockRect', rect === 0 ? 'whole' : 'rect', flags]);
            if (self.pool === 0)
            {
                return 0x8876086c;
            }
            const left = rect === 0 ? 0 : view.getUint32(rect, true);
            const top = rect === 0 ? 0 : view.getUint32(rect + 4, true);
            view.setUint32(locked, self.width * 4, true);
            view.setUint32(locked + 4, self.data + top * self.width * 4 + left * 4, true);
            return 0;
        }
        if (self.surface && slot === 14)
        {
            calls.push(['UnlockRect']);
            return 0;
        }
        if (slot === 19)
        {
            const [, level, locked] = args;
            const pitch = Math.max(1, self.width >> level) * (self.format === FMT.DXT1 ? 2 : 4);
            view.setUint32(locked, pitch, true);
            view.setUint32(locked + 4, self.data[level], true);
            calls.push(['LockRect', level]);
            return 0;
        }
        if (slot === 20)
        {
            calls.push(['UnlockRect', args[1]]);
            return 0;
        }
        if (slot === 2)
        {
            self.released = true;
            calls.push(['Release']);
            return 0;
        }
        throw new Error(`unexpected slot ${slot}`);
    };
    /** @type {string[]} */
    const diverged = [];
    const guest = guestOver(memory);
    const created = createTextureLoader({ images, guest,
        divergence: (api, detail)=>diverged.push(`${api}: ${detail}`),
        heap, callGuest,
    });
    const loader = {
        /** @param {number[]} args */
        fromMemory: args=>{
            inHandler = true;
            try
            {
                return created.fromMemory(args);
            }
            finally
            {
                inHandler = false;
            }
        },
        imageInfo: created.imageInfo,
        /** @param {number[]} args */
        loadSurfaceFromMemory: args=>{
            inHandler = true;
            try
            {
                return created.loadSurfaceFromMemory(args);
            }
            finally
            {
                inHandler = false;
            }
        },
        /** @param {number[]} args */
        loadSurface: args=>{
            inHandler = true;
            try
            {
                return created.loadSurface(args);
            }
            finally
            {
                inHandler = false;
            }
        },
    };
    /** @param {number[]} bytes */
    const place = bytes=>{
        const at = heap.allocate(bytes.length);
        memory.set(bytes, at);
        return at;
    };
    return { memory, view, heap, device, textures, calls, diverged, loader, place, surface,
        guest, images, fail: (/** @type {number} */ slot)=>{ failSlot = slot; },
        failRelease: ()=>{ rejectRelease = true; } };
}

/** A 2x2 TGA, 24 bits, top row first. @param {number[][]} texels  b, g, r each */
function tga(texels){
    const header = new Array(18).fill(0);
    header[2] = 2;
    header[12] = 2;
    header[14] = 2;
    header[16] = 24;
    header[17] = 0x20;
    return [...header, ...texels.flat()];
}

/** The Ex call's arguments. @param {Record<string, number>} a */
function exArgs(a){
    return [a.device, a.data, a.size, a.width ?? D3DX_DEFAULT, a.height ?? D3DX_DEFAULT,
        a.mips ?? D3DX_DEFAULT, a.usage ?? 0, a.format ?? 0, a.pool ?? 1, D3DX_DEFAULT,
        D3DX_DEFAULT, a.key ?? 0, a.info ?? 0, 0, a.out];
}

test('a TGA becomes a managed texture in its own format, with every level of the chain', async()=>{
    const { device, view, textures, calls, loader, place, heap, memory } = rig();
    const file = tga([[10, 20, 30], [30, 40, 50], [50, 60, 70], [70, 80, 90]]);
    const data = place(file);
    const out = heap.allocate(4);
    const info = heap.allocate(28);
    const answer = await loader.fromMemory(exArgs({ device, data, size: file.length, out, info }));
    assert.equal(answer, 0);
    const texture = textures.get(view.getUint32(out, true));
    assert.deepEqual(calls[0], ['CreateTexture', 2, 2, 2, 0, FMT.X8R8G8B8, 1]);
    assert.deepEqual([...memory.subarray(texture.data[0], texture.data[0] + 16)],
        [10, 20, 30, 255, 30, 40, 50, 255, 50, 60, 70, 255, 70, 80, 90, 255]);
    // The second level is the average of the four.
    assert.deepEqual([...memory.subarray(texture.data[1], texture.data[1] + 4)],
        [40, 50, 60, 255]);
    // D3DXIMAGE_INFO: 2x2, depth 1, one level, R8G8B8, a texture, a TGA.
    assert.deepEqual(Array.from({ length: 7 }, (_, i)=>view.getUint32(info + i * 4, true)),
        [2, 2, 1, 1, FMT.R8G8B8, 3, 2]);
});

test('a default-pool texture is filled through a system-memory copy and UpdateTexture', async()=>{
    const { device, view, textures, calls, loader, place, heap, memory } = rig();
    const file = tga([[1, 2, 3], [4, 5, 6], [7, 8, 9], [10, 11, 12]]);
    const data = place(file);
    const out = heap.allocate(4);
    const answer = await loader.fromMemory(exArgs({ device, data, size: file.length, out,
        pool: 0, mips: 1, format: FMT.A8R8G8B8 }));
    assert.equal(answer, 0);
    assert.deepEqual(calls.map(c=>c[0]), ['CreateTexture', 'LockRect', 'UnlockRect',
        'CreateTexture', 'UpdateTexture', 'Release']);
    assert.deepEqual(calls[0].slice(4), [0, FMT.A8R8G8B8, 2], 'the copy in system memory');
    assert.deepEqual(calls[3].slice(4), [0, FMT.A8R8G8B8, 0], 'the texture where asked');
    const placed = textures.get(view.getUint32(out, true));
    assert.equal(placed.pool, 0);
    assert.equal(placed.released, false);
    assert.deepEqual([...memory.subarray(placed.data[0], placed.data[0] + 4)], [1, 2, 3, 255]);
});

test('a DXT1 file goes into a DXT1 texture block for block, its levels from the file',
    async()=>{
        const { device, view, textures, calls, loader, place, heap, memory } = rig();
        const header = new Array(128).fill(0);
        header.splice(0, 4, 0x44, 0x44, 0x53, 0x20);
        const u32 = (/** @type {number} */ at, /** @type {number} */ v)=>{
            for (let k = 0; k < 4; k++)
            {
                header[at + k] = v >>> (k * 8) & 0xff;
            }
        };
        u32(4, 124);
        u32(8, 0x21007);
        u32(12, 4);
        u32(16, 4);
        u32(28, 1);
        u32(76, 32);
        u32(80, 4);
        u32(84, FMT.DXT1);
        const block = [0x1f, 0x00, 0x00, 0xf8, 0x1b, 0x2c, 0x3d, 0x4e];
        const file = [...header, ...block];
        const data = place(file);
        const out = heap.allocate(4);
        assert.equal(await loader.fromMemory(exArgs({ device, data, size: file.length, out,
            mips: D3DX_FROM_FILE })), 0);
        assert.deepEqual(calls[0], ['CreateTexture', 4, 4, 1, 0, FMT.DXT1, 1]);
        const texture = textures.get(view.getUint32(out, true));
        assert.deepEqual([...memory.subarray(texture.data[0], texture.data[0] + 8)], block);
    });

test('a colour key clears its texels; an unreadable file is refused and said', async()=>{
    const { device, view, textures, loader, place, heap, memory, diverged } = rig();
    const file = tga([[0, 0, 255], [1, 2, 3], [0, 0, 255], [4, 5, 6]]);
    const data = place(file);
    const out = heap.allocate(4);
    assert.equal(await loader.fromMemory(exArgs({ device, data, size: file.length, out, mips: 1,
        format: FMT.A8R8G8B8, key: 0xffff0000 })), 0);
    const texture = textures.get(view.getUint32(out, true));
    assert.deepEqual([...memory.subarray(texture.data[0], texture.data[0] + 8)],
        [0, 0, 0, 0, 1, 2, 3, 255]);

    const junk = place([0xff, 0xd8, 0xff, 0xe0]);
    view.setUint32(out, 0xaaaaaaaa, true);
    assert.equal(await loader.fromMemory(exArgs({ device, data: junk, size: 4, out })) >>> 0,
        D3DXERR_INVALIDDATA);
    assert.equal(view.getUint32(out, true), 0);
    assert.match(diverged.join('\n'), /D3DXCreateTextureFromFileInMemoryEx: answered D3DXERR_INVALIDDATA: a JPEG/);

    const info = heap.allocate(28);
    assert.equal(loader.imageInfo([data, file.length, info]), 0);
    assert.deepEqual([view.getUint32(info, true), view.getUint32(info + 24, true)], [2, 2]);
});

test('D3DXLoadSurfaceFromSurface copies a whole surface into a rectangle of another, in its'
    + ' format', async()=>{
    const { textures, calls, loader, place, surface, memory } = rig();
    const source = surface(2, 2, FMT.X8R8G8B8);
    const dest = surface(4, 2, FMT.A8R8G8B8);
    memory.set([1, 2, 3, 0, 4, 5, 6, 0, 7, 8, 9, 0, 10, 11, 12, 0], textures.get(source).data);
    const rect = place([2, 0, 0, 0, 0, 0, 0, 0, 4, 0, 0, 0, 2, 0, 0, 0]);
    // dest, its palette and rectangle, source, its palette and rectangle, FILTER_NONE, no key
    assert.equal(await loader.loadSurface([dest, 0, rect, source, 0, 0, 1, 0]), 0);
    const at = textures.get(dest).data;
    assert.deepEqual([...memory.subarray(at, at + 32)], [
        0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 255, 4, 5, 6, 255,
        0, 0, 0, 0, 0, 0, 0, 0, 7, 8, 9, 255, 10, 11, 12, 255,
    ], 'X8R8G8B8 read as opaque, written at the rectangle');
    assert.deepEqual(calls, [['LockRect', 'whole', 0x10], ['UnlockRect'], ['LockRect', 'rect', 0],
        ['UnlockRect']]);
});

for (const samples of [0, 4])
{
    test(`a render target of ${samples} samples, which will not lock, is read through a copy in`
        + ' system memory, its rectangle alone', async()=>{
        const { textures, calls, diverged, loader, place, surface, memory } = rig();
        const target = surface(4, 2, FMT.A8R8G8B8, 0);
        textures.get(target).samples = samples;
        memory.set(Array.from({ length: 32 }, (_, k)=>k + 1), textures.get(target).data);
        const dest = surface(2, 2, FMT.A8R8G8B8);
        const rect = place([2, 0, 0, 0, 0, 0, 0, 0, 4, 0, 0, 0, 2, 0, 0, 0]);
        assert.equal(await loader.loadSurface([dest, 0, 0, target, 0, rect, 1, 0]), 0);
        const at = textures.get(dest).data;
        assert.deepEqual([...memory.subarray(at, at + 16)],
            [9, 10, 11, 12, 13, 14, 15, 16, 25, 26, 27, 28, 29, 30, 31, 32]);
        assert.deepEqual(calls.map(([name])=>name), ['GetDevice',
            'CreateOffscreenPlainSurface', 'GetRenderTargetData', ...samples === 0 ? []
                : ['CreateRenderTarget', 'StretchRect', 'GetRenderTargetData', 'Release'],
            'LockRect', 'UnlockRect', 'Release', 'Release', 'LockRect', 'UnlockRect']);
        assert.deepEqual(calls.at(1), ['CreateOffscreenPlainSurface', 4, 2, FMT.A8R8G8B8, 2]);
        assert.deepEqual(diverged, []);
    });
}

test('between two render targets the device copies, and the program\'s memory sees none of it: the'
    + ' texels are those the way through memory brings', async()=>{
    const { textures, calls, diverged, loader, place, surface, memory } = rig();
    const source = surface(4, 4, FMT.A8R8G8B8, 0);
    memory.set(Array.from({ length: 64 }, (_, k)=>k + 1), textures.get(source).data);
    const from = place([1, 0, 0, 0, 1, 0, 0, 0, 3, 0, 0, 0, 3, 0, 0, 0]);
    const to = place([2, 0, 0, 0, 0, 0, 0, 0, 4, 0, 0, 0, 2, 0, 0, 0]);
    /** @param {boolean} takes  whether the device takes the copy @param {number[]} rects */
    const loaded = async(takes, ...rects)=>{
        const dest = surface(4, 4, FMT.A8R8G8B8, 0);
        textures.get(dest).takes = takes;
        calls.length = 0;
        assert.equal(await loader.loadSurface([dest, 0, rects[1], source, 0, rects[0],
            1, 0]), 0);
        const at = textures.get(dest).data;
        return [...memory.subarray(at, at + 64)];
    };
    for (const rects of [[0, 0], [from, to]])
    {
        const copied = await loaded(true, ...rects);
        assert.deepEqual(calls, [['GetDevice'], ['StretchRect'], ['Release']]);
        assert.deepEqual(copied, await loaded(false, ...rects));
        assert.ok(calls.some(([name])=>name === 'UpdateSurface'), 'the way through memory');
    }
    // Another size, another format and a colour to leave out are no copy of a device's.
    for (const [format, rects, key] of /** @type {[number, number[], number][]} */ ([
        [FMT.A8R8G8B8, [from, 0], 0], [FMT.X8R8G8B8, [0, 0], 0],
        [FMT.A8R8G8B8, [0, 0], 0xff000000]]))
    {
        const dest = surface(4, 4, format, 0);
        calls.length = 0;
        assert.equal(await loader.loadSurface([dest, 0, rects[1], source, 0, rects[0], 1, key]), 0);
        assert.ok(!calls.some(([name])=>name === 'StretchRect'), `${format} ${rects} ${key}`);
    }
    assert.deepEqual(diverged, []);
});

test('a surface neither locked nor copied is answered as its lock was, and said', async()=>{
    const { textures, diverged, loader, surface } = rig();
    const target = surface(2, 2, FMT.A8R8G8B8, 0);
    textures.get(target).samples = 4;
    textures.get(target).lost = true;
    const dest = surface(2, 2, FMT.A8R8G8B8);
    assert.equal(await loader.loadSurface([dest, 0, 0, target, 0, 0, 1, 0]), 0x8876086c);
    assert.match(diverged.join(' | '), /the source would not lock .* nor be copied/);
});

test('a destination that will not lock is written through a system-memory surface and'
    + ' UpdateSurface, at the rectangle\'s corner', async()=>{
    // What D3DX does for a render target's surface, which no LockRect opens
    // (Wine's d3dx9 lock_surface and unlock_surface): a program sets a render
    // target's texels this way - XNA's Texture2D.SetData on a RenderTarget2D,
    // which a game's map is made with - and was answered D3DERR_INVALIDCALL.
    const { textures, calls, diverged, loader, place, surface, memory } = rig();
    const source = surface(2, 2, FMT.A8R8G8B8);
    const target = surface(4, 2, FMT.A8R8G8B8, 0);
    memory.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16], textures.get(source).data);
    const rect = place([2, 0, 0, 0, 0, 0, 0, 0, 4, 0, 0, 0, 2, 0, 0, 0]);
    assert.equal(await loader.loadSurface([target, 0, rect, source, 0, 0, 1, 0]), 0);
    const at = textures.get(target).data;
    assert.deepEqual([...memory.subarray(at, at + 32)], [
        0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8,
        0, 0, 0, 0, 0, 0, 0, 0, 9, 10, 11, 12, 13, 14, 15, 16,
    ]);
    assert.deepEqual(calls.slice(2), [['LockRect', 'rect', 0], ['GetDevice'],
        ['CreateOffscreenPlainSurface', 2, 2, FMT.A8R8G8B8, 2], ['LockRect', 'whole', 0],
        ['UnlockRect'], ['UpdateSurface', 'whole', 2, 0], ['Release'], ['Release']],
    'the copy and the device let go');
    assert.deepEqual(diverged, []);
});

test('D3DXLoadSurfaceFromSurface between two surfaces of one compressed format and size copies'
    + ' the blocks as they are', async()=>{
    const { textures, loader, surface, memory } = rig();
    const source = surface(4, 4, FMT.DXT1);
    const dest = surface(4, 4, FMT.DXT1);
    // Red and blue at the ends and every texel two thirds of the way: one
    // colour, which a block encoded afresh says with other ends.
    const block = [0x00, 0xf8, 0x1f, 0x00, 0xaa, 0xaa, 0xaa, 0xaa];
    memory.set(block, textures.get(source).data);
    assert.equal(await loader.loadSurface([dest, 0, 0, source, 0, 0, 1, 0]), 0);
    const at = textures.get(dest).data;
    assert.deepEqual([...memory.subarray(at, at + 8)], block, 'byte for byte, not encoded again');
});

test('D3DXLoadSurfaceFromSurface copies a format it does not convert into the same format and size,'
    + ' and refuses it any other way, said', async()=>{
    const { textures, loader, surface, memory, diverged } = rig();
    const source = surface(2, 1, FMT.YUY2);
    const dest = surface(2, 1, FMT.YUY2);
    const texels = [1, 2, 3, 4];
    memory.set(texels, textures.get(source).data);
    assert.equal(await loader.loadSurface([dest, 0, 0, source, 0, 0, 1, 0]), 0);
    const at = textures.get(dest).data;
    assert.deepEqual([...memory.subarray(at, at + 4)], texels, 'byte for byte');
    const other = surface(2, 1, FMT.A8R8G8B8);
    assert.equal(await loader.loadSurface([dest, 0, 0, other, 0, 0, 1, 0]), 0x8876086c);
    assert.match(diverged.join(' | '), /format 21 into format 844715353 is not a conversion/);
});

test('D3DXLoadSurfaceFromMemory reads the source rectangle of an image at its pitch into a'
    + ' surface, in its format; a null source rectangle is refused', async()=>{
    const { textures, calls, loader, place, surface, memory } = rig();
    const dest = surface(2, 1, FMT.A8R8G8B8);
    // A 3x2 X8R8G8B8 image, rows 16 bytes apart (4 bytes of padding each).
    const image = place([
        1, 1, 1, 0, 2, 2, 2, 0, 3, 3, 3, 0, 9, 9, 9, 9,
        4, 4, 4, 0, 5, 5, 5, 0, 6, 6, 6, 0, 9, 9, 9, 9,
    ]);
    const rect = place([1, 0, 0, 0, 1, 0, 0, 0, 3, 0, 0, 0, 2, 0, 0, 0]);
    // dest, its palette and rectangle, memory, format, pitch, palette, rectangle, FILTER_NONE, key
    assert.equal(await loader.loadSurfaceFromMemory([dest, 0, 0, image, FMT.X8R8G8B8, 16, 0, rect,
        1, 0]), 0);
    const at = textures.get(dest).data;
    assert.deepEqual([...memory.subarray(at, at + 8)], [5, 5, 5, 255, 6, 6, 6, 255],
        'the second row from its second texel, made opaque');
    assert.deepEqual(calls, [['LockRect', 'whole', 0], ['UnlockRect']]);

    assert.equal(loader.loadSurfaceFromMemory([dest, 0, 0, image, FMT.X8R8G8B8, 16, 0, 0, 1, 0]),
        0x8876086c);
});

/**
 * The loaders as functions.js exports them, on the device rig, with files and
 * resources the test names.
 *
 * @param {{ files?: Record<string, number[] | Uint8Array>,
 *     resources?: Record<string, number[] | Uint8Array
 *         | import('../common/image-work.js').ResourceRange> }} given
 *     Resources by `type:name`.
 */
function exported(given){
    const r = deviceRig();
    /** @type {any[][]} */
    const asked = [];
    const loader = createTextureLoader({ images: freshSpace('d3dx-images'), ...r.host,
        withHeldFile: async(path, use)=>{
            asked.push(['file', path]);
            const bytes = given.files?.[path];
            return bytes ? use(Uint8Array.from(bytes)) : null;
        },
        resource: (module, name, type)=>{
            asked.push(['resource', module, name, type]);
            const bytes = given.resources?.[`${type}:${name}`];
            return bytes && 'address' in bytes ? bytes : bytes ? Uint8Array.from(bytes) : null;
        } });
    /** @param {string} text @param {boolean} [wide] */
    const string = (text, wide = false)=>{
        const at = r.heap.allocate((text.length + 1) * 2);
        [...text, '\0'].forEach((c, i)=>(wide ? r.view.setUint16(at + i * 2, c.charCodeAt(0), true)
            : r.memory[at + i] = c.charCodeAt(0)));
        return at;
    };
    /** @param {string} name @param {number[]} args */
    const call = (name, args)=>r.call(/** @type {any} */ (loader.exports[name]), args);
    /** A surface's texels, packed. @param {number} at */
    const texels = at=>{
        const surface = r.objects.get(at);
        return [...r.memory.subarray(surface.data, surface.data + surface.pitch * surface.height)];
    };
    return { r, loader, asked, string, call, texels };
}

/** An A8R8G8B8 DDS file of one level, or a cube map of six such faces. @param {number[][]} faces */
function dds(faces, edge = 2){
    const file = writeDds(FMT.A8R8G8B8, [{ width: edge, height: edge,
        bytes: Uint8Array.from(faces[0]) }]);
    if (faces.length === 1)
    {
        return file;
    }
    const cube = new Uint8Array(file.length + faces.slice(1).flat().length);
    cube.set(file);
    cube.set(faces.slice(1).flat(), file.length);
    new DataView(cube.buffer).setUint32(112, 0x200 | 0xfc00, true);
    return cube;
}

/** A face of 2x2 texels, each B, G, R, A the face's number. @param {number} n */
const face = n=>new Array(16).fill(n);

test('D3DXCreateTextureFromFile reads the file the program names and makes a managed texture of'
    + ' it; a file not there answers D3DXERR_INVALIDDATA, the texture null', async()=>{
    const pixels = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
    const { r, asked, string, call, texels } = exported({ files: { 'art\\a.dds': dds([pixels]) } });
    const out = r.heap.allocate(4);
    assert.equal(await call('D3DXCreateTextureFromFileA', [r.device, string('art\\a.dds'), out]),
        0);
    const texture = r.objects.get(r.view.getUint32(out, true));
    assert.deepEqual([texture.width, texture.height, texture.format, texture.pool,
        texture.surfaces.length], [2, 2, FMT.A8R8G8B8, 1, 2], 'a full chain, managed');
    assert.deepEqual(texels(texture.surfaces[0]), pixels);
    assert.deepEqual(asked, [['file', 'art\\a.dds']]);

    r.view.setUint32(out, 0xaaaaaaaa, true);
    assert.equal(await call('D3DXCreateTextureFromFileW', [r.device, string('gone.dds', true),
        out]), D3DXERR_INVALIDDATA);
    assert.equal(r.view.getUint32(out, true), 0);
    assert.deepEqual(asked.at(-1), ['file', 'gone.dds'], 'the wide name read as wide');
    assert.equal(call('D3DXCreateTextureFromFileA', [r.device, 0, out]), 0x8876086c);
});

test('the Ex form makes what it is asked: size, levels, format, pool, and the image info',
    async()=>{
        const { r, string, call } = exported({ files: { 'a.dds': dds([face(9)]) } });
        const out = r.heap.allocate(4);
        const info = r.heap.allocate(28);
        // Width, Height, MipLevels, Usage, Format, Pool, Filter, MipFilter, ColorKey, info,
        // palette, out.
        assert.equal(await call('D3DXCreateTextureFromFileExA', [r.device, string('a.dds'), 4, 4,
            1, 0, FMT.X8R8G8B8, 2, D3DX_DEFAULT, D3DX_DEFAULT, 0, info, 0, out]), 0);
        const texture = r.objects.get(r.view.getUint32(out, true));
        assert.deepEqual([texture.width, texture.height, texture.format, texture.pool,
            texture.surfaces.length], [4, 4, FMT.X8R8G8B8, 2, 1]);
        assert.deepEqual(Array.from({ length: 7 }, (_, i)=>r.view.getUint32(info + i * 4, true)),
            [2, 2, 1, 1, FMT.A8R8G8B8, 3, 4], 'the file: 2x2, one level, a texture, a DDS');
    });

test('D3DXCreateTextureFromResource looks in RT_RCDATA, then RT_BITMAP, whose DIB is read as the'
    + ' bitmap file it would be', async()=>{
    // A 1x1 24-bit DIB: BITMAPINFOHEADER, one row of B, G, R and a byte of padding.
    const dib = new Array(40).fill(0);
    [40, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 24, 0].forEach((v, i)=>(dib[i] = v));
    const { r, asked, string, call, texels } = exported({ resources: {
        '10:7': dds([face(5)]), '2:LOGO': [...dib, 30, 20, 10, 0] } });
    const out = r.heap.allocate(4);
    assert.equal(await call('D3DXCreateTextureFromResourceA', [r.device, 0x400000, 7, out]), 0);
    assert.deepEqual(asked, [['resource', 0x400000, 7, 10]], 'an ordinal, RT_RCDATA');
    assert.equal(await call('D3DXCreateTextureFromResourceW', [r.device, 0x400000,
        string('LOGO', true), out]), 0);
    assert.deepEqual(asked.slice(1), [['resource', 0x400000, 'LOGO', 10],
        ['resource', 0x400000, 'LOGO', 2]]);
    const texture = r.objects.get(r.view.getUint32(out, true));
    assert.equal(texture.format, FMT.X8R8G8B8);
    assert.deepEqual(texels(texture.surfaces[0]), [30, 20, 10, 255]);
    assert.equal(await call('D3DXCreateTextureFromResourceA', [r.device, 0, 99, out]),
        D3DXERR_INVALIDDATA);
});

test('a cube texture is made of a DDS cube map, face by face, and a flat one of its first; a cube'
    + ' of a flat image is refused', async()=>{
    const faces = [0, 1, 2, 3, 4, 5].map(face);
    const cube = dds(faces);
    const flat = dds([face(7)]);
    const { r, string, call, texels, loader } = exported({ files: { 'sky.dds': cube,
        'flat.dds': flat } });
    const out = r.heap.allocate(4);
    assert.equal(await call('D3DXCreateCubeTextureFromFileA', [r.device, string('sky.dds'), out]),
        0);
    const made = r.objects.get(r.view.getUint32(out, true));
    assert.equal(made.kind, 'cube');
    assert.deepEqual([made.width, made.format, made.pool, made.faces[0].length],
        [2, FMT.A8R8G8B8, 1, 2]);
    made.faces.forEach((/** @type {number[]} */ levels, /** @type {number} */ n)=>{
        assert.deepEqual(texels(levels[0]), faces[n], `face ${n}`);
        assert.deepEqual(texels(levels[1]), [n, n, n, n], `face ${n}'s second level`);
    });
    assert.ok(r.calls.some(c=>c[0] === 'CreateCubeTexture' && c[1] === 2));

    const data = r.heap.allocate(cube.length);
    r.memory.set(cube, data);
    const info = r.heap.allocate(28);
    // Size, MipLevels, Usage, Format, Pool, Filter, MipFilter, ColorKey, info, palette, out.
    assert.equal(await call('D3DXCreateCubeTextureFromFileInMemoryEx', [r.device, data,
        cube.length, 4, 1, 0, 0, 1, D3DX_DEFAULT, D3DX_DEFAULT, 0, info, 0, out]), 0);
    assert.equal(r.objects.get(r.view.getUint32(out, true)).width, 4);
    assert.equal(r.view.getUint32(info + 20, true), 5, 'D3DRTYPE_CUBETEXTURE');
    assert.equal(loader.imageInfo([data, cube.length, info]), 0);
    assert.equal(r.view.getUint32(info + 20, true), 5);

    assert.equal(await call('D3DXCreateCubeTextureFromFileA', [r.device, string('flat.dds'),
        out]), 0x80004005);
    assert.equal(r.view.getUint32(out, true), 0);
    assert.match(r.diverged.map(d=>d.join(': ')).join('\n'),
        /D3DXCreateCubeTextureFromFileA: answered E_FAIL: the file is not a cube/);
    assert.equal(await call('D3DXCreateTextureFromFileA', [r.device, string('sky.dds'), out]), 0);
    const first = r.objects.get(r.view.getUint32(out, true));
    assert.deepEqual([first.kind, texels(first.surfaces[0])], ['texture', faces[0]]);
});

test('a surface loaded from a cube reports cube metadata after releasing the other faces',
    async()=>{
        const faces = Array.from({ length: 6 }, (_, index)=>new Array(16).fill(10 + index));
        const cube = dds(faces);
        for (const split of [false, true])
        {
            const { r, call, texels } = exported({});
            const data = r.heap.allocate(cube.length);
            const info = r.heap.allocate(28);
            const dest = r.surface({ width: 2, height: 2, format: FMT.A8R8G8B8,
                usage: 0, pool: 1 });
            r.memory.set(cube, data);
            r.host.guest.contiguous = (address, length)=>split ? null
                : r.memory.subarray(address, address + length);
            const loaded = call('D3DXLoadSurfaceFromFileInMemory',
                [dest, 0, 0, data, cube.length, 0, 1, 0, info]);
            r.memory.fill(0, data, data + cube.length);
            assert.equal(await loaded, 0);
            assert.equal(r.view.getUint32(info + 20, true), 5, 'D3DRTYPE_CUBETEXTURE');
            assert.deepEqual(texels(dest), faces[0]);
        }
    });

test('D3DXGetImageInfoFromFile describes the file it names; D3DXLoadSurfaceFromFileInMemory puts'
    + ' a rectangle of an image into a surface', async()=>{
    const pixels = [1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4];
    const file = dds([pixels]);
    const { r, string, call, texels } = exported({ files: { 'b.dds': file } });
    const info = r.heap.allocate(28);
    assert.equal(await call('D3DXGetImageInfoFromFileA', [string('b.dds'), info]), 0);
    assert.deepEqual([r.view.getUint32(info, true), r.view.getUint32(info + 4, true)], [2, 2]);
    assert.equal(await call('D3DXGetImageInfoFromFileW', [string('none', true), info]),
        D3DXERR_INVALIDDATA);

    const data = r.heap.allocate(file.length);
    r.memory.set(file, data);
    const dest = r.surface({ width: 1, height: 2, format: FMT.A8R8G8B8, usage: 0, pool: 1 });
    const rect = r.heap.allocate(16);
    [1, 0, 2, 2].forEach((v, i)=>r.view.setUint32(rect + i * 4, v, true));
    assert.equal(await call('D3DXLoadSurfaceFromFileInMemory', [dest, 0, 0, data, file.length,
        rect, 1, 0, info]), 0);
    assert.deepEqual(texels(dest), [2, 2, 2, 2, 4, 4, 4, 4], 'the right-hand column');
    const wide = r.surface({ width: 2, height: 1, format: FMT.A8R8G8B8, usage: 0, pool: 1 });
    assert.equal(await call('D3DXLoadSurfaceFromFileA', [wide, 0, 0, string('b.dds'), 0, 1, 0,
        0]), 0);
    assert.deepEqual(texels(wide), [1, 1, 1, 1, 2, 2, 2, 2], 'no filter: what fits of it');
});

test('D3DXGetImageInfoFromFileInMemory describes a volume DDS, and a flat texture is its first'
    + ' slice', async()=>{
    // A program reads the info first and makes its texture from what it says;
    // refused, the info stayed unwritten and the texture was asked in format 0.
    const file = dds([[7, 8, 9].flatMap(slice=>new Array(16).fill(slice))]);
    const view = new DataView(file.buffer);
    view.setUint32(8, view.getUint32(8, true) | 0x800000, true);
    view.setUint32(24, 3, true);
    view.setUint32(112, 0x200000, true);
    const { r, string, call, texels } = exported({ files: { 'v.dds': file } });
    const data = r.heap.allocate(file.length);
    r.memory.set(file, data);
    const info = r.heap.allocate(28);
    assert.equal(await call('D3DXGetImageInfoFromFileInMemory', [data, file.length, info]), 0);
    assert.deepEqual(Array.from({ length: 7 }, (_, i)=>r.view.getUint32(info + i * 4, true)),
        [2, 2, 3, 1, FMT.A8R8G8B8, 4 /* D3DRTYPE_VOLUMETEXTURE */, 4]);
    const out = r.heap.allocate(4);
    assert.equal(await call('D3DXCreateTextureFromFileA', [r.device, string('v.dds'), out]), 0);
    assert.deepEqual(texels(r.objects.get(r.view.getUint32(out, true)).surfaces[0]),
        new Array(16).fill(7));
});

test('a volume DDS becomes a volume texture slice by slice, of the size asked; a flat image is one'
    + ' slice', async()=>{
    const slices = [1, 2, 3].flatMap(n=>new Array(16).fill(n));
    const file = dds([slices]);
    const view = new DataView(file.buffer);
    view.setUint32(8, view.getUint32(8, true) | 0x800000, true);
    view.setUint32(24, 3, true);
    view.setUint32(112, 0x200000, true);
    const { r, call } = exported({});
    const data = r.heap.allocate(file.length);
    r.memory.set(file, data);
    const out = r.heap.allocate(4);
    /** @param {number} at @param {number} length @param {number[]} ask */
    const volumeOf = async(at, length, ask)=>{
        assert.equal(await call('D3DXCreateVolumeTextureFromFileInMemoryEx',
            [r.device, at, length, ...ask, 1, 0, FMT.UNKNOWN, 1, 1, D3DX_DEFAULT, 0, 0, 0,
                out]), 0);
        const volume = r.objects.get(r.view.getUint32(out, true));
        assert.deepEqual([volume.kind, volume.format, volume.levels.length],
            ['volume', FMT.A8R8G8B8, 1]);
        const level = r.objects.get(volume.levels[0]);
        assert.equal(level.locked, false);
        return { depth: level.depth, bytes: [...r.memory.subarray(level.data,
            level.data + level.width * level.height * level.depth * 4)] };
    };
    const FROM_FILE = new Array(3).fill(D3DX_FROM_FILE);
    assert.deepEqual(await volumeOf(data, file.length, FROM_FILE), { depth: 3, bytes: slices });
    // With no filter the file's texels lie in the corner of a larger volume.
    const larger = await volumeOf(data, file.length, [2, 2, 4]);
    assert.deepEqual(larger, { depth: 4, bytes: [...slices, ...new Array(16).fill(0)] });
    const flat = dds([face(7)]);
    const flatAt = r.heap.allocate(flat.length);
    r.memory.set(flat, flatAt);
    assert.deepEqual(await volumeOf(flatAt, flat.length, FROM_FILE),
        { depth: 1, bytes: face(7) });
});

test('a palette-indexed DDS becomes A8R8G8B8, keeping the alpha its palette holds', async()=>{
    // P8's palette entries carry an alpha in peFlags; the nearest format with room for
    // it is A8R8G8B8, and D3DXIMAGE_INFO still names the file's own P8.
    const { device, view, textures, calls, loader, place, heap, memory, guest } = rig();
    const run = await trackedRun();
    guest.run = run;
    const header = new Array(128).fill(0);
    [0x44, 0x44, 0x53, 0x20].forEach((x, i)=>{
        header[i] = x;
    });
    const put = (/** @type {number} */ at, /** @type {number} */ value)=>{
        for (let k = 0; k < 4; k++)
        {
            header[at + k] = (value >>> (k * 8)) & 0xff;
        }
    };
    put(4, 124);
    put(8, 0x1007);
    put(12, 1);
    put(16, 1);
    put(76, 32);
    put(80, 0x20);
    put(88, 8);
    const palette = new Array(1024).fill(0);
    palette.splice(4, 4, 200, 100, 50, 128);
    const file = [...header, ...palette, 1];
    const data = place(file);
    const out = heap.allocate(4);
    const info = heap.allocate(28);
    assert.equal(await loader.fromMemory(exArgs({ device, data, size: file.length, mips: 1,
        out, info })), 0);
    assert.equal(calls[0][5], FMT.A8R8G8B8);
    const texture = textures.get(view.getUint32(out, true));
    assert.deepEqual([...memory.subarray(texture.data[0], texture.data[0] + 4)],
        [50, 100, 200, 128]);
    assert.equal(view.getUint32(info + 16, true), FMT.P8);
    run.place = ()=>assert.fail('decoded a plane for the header');
    guest.contiguous = (address, length)=>{
        assert.equal(length, 128);
        return null;
    };
    guest.snapshot = ()=>assert.fail('staged a split header');
    guest.set32(info + 16, 0);
    assert.equal(loader.imageInfo([data, file.length, info]), 0);
    assert.equal(view.getUint32(info + 16, true), FMT.P8);
    assert.equal(loader.imageInfo([data, file.length - 1, info]), D3DXERR_INVALIDDATA);
    assert.equal(loader.imageInfo([data, 128, info]), D3DXERR_INVALIDDATA);
    run.close();
});

test('a memory texture decodes before yielding without retaining the file', async()=>{
    const run = await trackedRun();
    texelsOf(run);
    const kept = run.count();
    const { guest, device, place, heap, loader, memory, textures } = rig();
    guest.run = run;
    guest.snapshot = ()=>assert.fail('staged the file');
    const file = tga([[1, 2, 3], [4, 5, 6], [7, 8, 9], [10, 11, 12]]);
    const data = place(file);
    const out = heap.allocate(4);
    const info = heap.allocate(28);
    assert.equal(loader.imageInfo([data, file.length, info]), 0);
    assert.equal(run.count(), kept);
    const args = exArgs({ device, data, size: file.length, out, mips: 1, format: FMT.A8R8G8B8 });
    const answer = loader.fromMemory(args);
    assert.equal(run.count(), kept + 2, 'the file\'s plane and the texture\'s');
    memory.fill(0, data, data + file.length);
    assert.equal(await answer, 0);
    const bits = textures.get(guest.u32(out)).data[0];
    assert.deepEqual([...memory.subarray(bits, bits + 4)], [1, 2, 3, 255]);
    assert.equal(run.count(), kept);
    memory.set(file, data);
    memory[data + 18]++;
    run.place = size=>{ throw new NoRoom('frame', size, 'after'); };
    assert.equal(loader.imageInfo([data, file.length, info]), 0, 'a header needs no room');
    assert.equal(await loader.fromMemory(args), 0x8007000e);
    assert.equal(guest.u32(out), 0);
    texelsOf(run).dispose();
    run.close();
});

test('a cache loan outlives the source and its name without staging another file', async()=>{
    const run = await trackedRun();
    const { guest, images, device, place, heap, loader, memory, textures } = rig();
    guest.run = run;
    const file = tga([[1, 2, 3], [4, 5, 6], [7, 8, 9], [10, 11, 12]]);
    const out = heap.allocate(4);
    const data = place(file);
    const args = exArgs({ device, data, size: file.length, out, mips: 1 });
    assert.equal(await loader.fromMemory(args), 0);
    const read = images.with;
    let key = '';
    images.with = (name, use)=>{
        key = name;
        return read(name, use);
    };
    run.place = ()=>assert.fail('staged another file or plane');
    guest.contiguous = ()=>assert.fail('requested a window on a cache hit');
    guest.snapshot = ()=>assert.fail('copied a cache hit');
    const pending = loader.fromMemory(args);
    assert.ok(key);
    memory.fill(0, data, data + file.length);
    images.drop(key);
    assert.equal(await pending, 0);
    const at = textures.get(guest.u32(out)).data[0];
    assert.deepEqual([...memory.subarray(at, at + 4)], [1, 2, 3, 255]);
    assert.equal(images.look(key), null);
    texelsOf(run).dispose();
    run.close();
});

test('DDS texture and surface keep the original texels when the caller overwrites them', async()=>{
    const pixels = Array.from({ length: 16 }, (_, i)=>i + 1);
    const file = dds([pixels]);
    const { guest, memory, heap, device, loader, textures } = rig();
    const run = await trackedRun();
    guest.run = run;
    const data = heap.allocate(file.length);
    const out = heap.allocate(4);
    memory.set(file, data);
    const pending = loader.fromMemory(exArgs({ device, data, size: file.length, out, mips: 1 }));
    memory.fill(0, data, data + file.length);
    assert.equal(await pending, 0);
    const at = textures.get(guest.u32(out)).data[0];
    assert.deepEqual([...memory.subarray(at, at + 16)], pixels);
    assert.equal(run.count(), 0);

    guest.contiguous = ()=>null;
    memory.set(file, data);
    const split = loader.fromMemory(exArgs({ device, data, size: file.length, out, mips: 1 }));
    assert.equal(run.count(), 1, 'work owns just the file, with its native level inside it');
    memory.fill(0, data, data + file.length);
    assert.equal(await split, 0);
    const next = textures.get(guest.u32(out)).data[0];
    assert.deepEqual([...memory.subarray(next, next + 16)], pixels);
    assert.equal(run.count(), 0);
    run.close();

    const { r, call, texels } = exported({});
    const input = r.heap.allocate(file.length);
    r.memory.set(file, input);
    const dest = r.surface({ width: 2, height: 2, format: FMT.A8R8G8B8, usage: 0, pool: 1 });
    const surface = call('D3DXLoadSurfaceFromFileInMemory',
        [dest, 0, 0, input, file.length, 0, 1, 0, 0]);
    r.memory.fill(0, input, input + file.length);
    assert.equal(await surface, 0);
    assert.deepEqual(texels(dest), pixels);
});

test('a guest exception during a cache hit returns the loan and all unpublished textures',
    async()=>{
        const active = await openRunCache({ budget: 16 << 20 });
        try
        {
            const images = cacheSpace(active.reader, 'd3dx-images');
            const { loader, place, device, fail, calls, heap, guest } = rig(images);
            const file = tga([[1, 2, 3], [4, 5, 6], [7, 8, 9], [10, 11, 12]]);
            const data = place(file);
            const out = heap.allocate(4);
            const args = { device, data, size: file.length, out, mips: 1 };
            assert.equal(await loader.fromMemory(exArgs(args)), 0);
            for (const slot of [19, 20, 31])
            {
                fail(slot);
                calls.length = 0;
                const answer = loader.fromMemory(exArgs({ ...args, pool: slot === 31 ? 0 : 1 }));
                assert.equal(active.reader.figures().holding, 1);
                await assert.rejects(Promise.resolve(answer), /device lost/);
                assert.equal(active.reader.figures().holding, 0);
                assert.equal(guest.u32(out), 0);
                assert.equal(calls.filter(([op])=>op === 'Release').length, slot === 31 ? 2 : 1);
            }
        }
        finally
        {
            active.close();
        }
    });

test('cleanup failures do not replace the original device exception', async()=>{
    const { loader, place, device, fail, failRelease, heap, diverged } = rig();
    const file = tga([[1, 2, 3], [4, 5, 6], [7, 8, 9], [10, 11, 12]]);
    const args = exArgs({ device, data: place(file), size: file.length, out: heap.allocate(4),
        mips: 1, pool: 0 });
    failRelease();
    fail(31);
    await assert.rejects(Promise.resolve(loader.fromMemory(args)), /device lost/);
    assert.equal(diverged.filter(s=>s.includes('release failed')).length, 2);
    fail(-1);
    await assert.rejects(Promise.resolve(loader.fromMemory(args)), /release failed/);
});

test('surface copy retains the run plane until destination unlock, including failure', async()=>{
    const { guest, loader, calls, surface, textures } = rig();
    const run = await trackedRun();
    Object.assign(guest, { run });
    const source = surface(2, 2, FMT.A8R8G8B8);
    const dest = surface(2, 2, FMT.A8R8G8B8);
    const load = ()=>loader.loadSurface([dest, 0, 0, source, 0, 0, 1, 0]);
    const set = guest.setBytes;
    let writes = 0;
    guest.setBytes = (at, bytes)=>{
        if (at === textures.get(dest).data)
        {
            assert.ok(liesIn(bytes, run.memory));
            assert.equal(run.count(), 1);
            if (++writes === 2)
            {
                throw new Error('forced surface write');
            }
        }
        set(at, bytes);
    };
    assert.equal(await load(), 0);
    assert.equal(run.count(), 0);
    await assert.rejects(Promise.resolve(load()), /forced surface write/);
    assert.equal(calls.at(-1)?.[0], 'UnlockRect');
    assert.equal(run.count(), 0);
    run.place = size=>{ throw new NoRoom('surface', size, 'after'); };
    const before = calls.length;
    assert.equal(await load(), 0x8007000e);
    assert.deepEqual(calls.slice(before), [['LockRect', 'whole', 0x10], ['UnlockRect']]);
    run.close();
});

test('x64 volume upload and fill preserve the object, lock and callback pointers', async()=>{
    const r = deviceRig({ pointerSize: 8 });
    const high = 2 ** 32;
    const { guest, callGuest } = r.host;
    const { method, setBytes } = guest;
    const fill = r.guestFunction(([out, , , context])=>{
        assert.equal(context, high);
        assert.ok(out >= lock + 16, 'the callback cannot overwrite pBits');
        r.putFloats(out, [1, 0, 0, 1]);
        return 0;
    });
    let volume = 0;
    let lock = 0;
    let writes = 0;
    guest.method = (object, slot)=>method(object >>> 0, slot);
    guest.setBytes = (at, bytes)=>{
        if (at >= high)
        {
            writes++;
        }
        setBytes(at >>> 0, bytes);
    };
    r.host.callGuest = async request=>{
        const { entry, args, thread } = request;
        if (entry === fill + high)
        {
            return callGuest({ entry: fill, args, thread });
        }
        assert.notEqual(entry, fill, 'the function pointer was truncated');
        const result = await callGuest(request);
        if (entry === method(r.device, 24))
        {
            volume = guest.ptr(args[8]);
            guest.setPtr(args[8], high + volume);
        }
        if (entry === method(r.device, 19))
        {
            assert.equal(args[0], high + volume);
            lock = args[2];
            assert.equal(lock % 8, 0);
            guest.setPtr(lock + 8, high + guest.ptr(lock + 8));
        }
        return result;
    };
    const loader = createTextureLoader({ ...r.host, images: freshSpace('d3dx-images') });
    const file = dds([new Array(32).fill(7)]);
    const view = new DataView(file.buffer);
    view.setUint32(8, view.getUint32(8, true) | 0x800000, true);
    view.setUint32(24, 2, true);
    view.setUint32(112, 0x200000, true);
    const data = r.heap.allocate(file.length);
    r.memory.set(file, data);
    const out = r.heap.allocate(8);
    const api = /** @type {any} */ (loader.exports);
    assert.equal(await r.call(api.D3DXCreateVolumeTextureFromFileInMemory,
        [r.device, data, file.length, out]), 0);
    assert.equal(guest.ptr(out), high + volume);
    assert.equal(writes, 2, 'one packed upload a level through the full pBits');
    const level = r.objects.get(r.objects.get(volume).levels[0]);
    assert.deepEqual([...r.memory.subarray(level.data, level.data + 32)], new Array(32).fill(7));
    const fills = /** @type {any} */ (createTextureFills(r.host, ()=>null));
    assert.equal(await r.call(fills.D3DXFillVolumeTexture,
        [high + volume, high + fill, high]), 0);
    assert.equal(writes, 5, 'one more for each slice of both levels');
    assert.deepEqual([...r.memory.subarray(level.data + 28, level.data + 32)], [0, 0, 255, 255]);
    assert.equal(level.locked, false);
});

test('what a level was made of is let go of once the next is, and no level is made twice',
    async()=>{
        const { r, call } = exported({});
        const run = await trackedRun();
        texelsOf(run);
        const kept = run.count();
        const { place } = run;
        /** What the loader keeps, beside what its texels are lent for a call.
         * @type {number[][]} */
        const requests = [];
        run.place = (/** @type {number} */ size, /** @type {any} */ how)=>{
            how?.name === 'texels' || requests.push([size, run.count() - kept]);
            return place(size, how);
        };
        const guest = r.host.guest;
        guest.run = run;
        guest.contiguous = (at, length)=>r.memory.subarray(at, at + length);
        const file = writeDds(FMT.DXT1, [16, 8].map(width=>{
            const bytes = new Uint8Array(width * width / 2);
            const view = new DataView(bytes.buffer);
            for (let i = 0; i < bytes.length; i += 8)
            {
                view.setUint16(i, width === 16 ? 0xf800 : 0x001f, true);
            }
            return { width, height: width, bytes };
        }));
        const at = r.heap.allocate(file.length);
        r.memory.set(file, at);
        const out = r.heap.allocate(4);
        const request = [r.device, at, file.length, 16, 16, 5, 0, FMT.R5G6B5, 1,
            1, 5, 0, 0, 0, out];
        assert.equal(await call('D3DXCreateTextureFromFileInMemoryEx', request), 0);
        const levels = r.objects.get(guest.ptr(out)).surfaces;
        const colours = levels.map((/** @type {number} */ address)=>
            r.view.getUint16(r.objects.get(address).data, true));
        assert.deepEqual(colours, [0xf800, 0x001f, 0x001f, 0x001f, 0x001f]);
        // The five levels, and beside them no more than one conversion takes.
        assert.ok(Math.max(...requests.map(([, held])=>held)) <= 7, `${requests}`);
        assert.equal(run.count(), kept);

        const raw = dds([Array.from({ length: 64 }, (_, n)=>n)], 4);
        r.memory.set(raw, at);
        assert.equal(await call('D3DXCreateTextureFromFileInMemoryEx',
            [r.device, at, raw.length, 4, 4, 3, 0, FMT.R5G6B5, 1, 1, 5, 0, 0, 0, out]), 0);
        assert.deepEqual(r.memory.subarray(at, at + raw.length), raw,
            'the input BGRA bytes are never a reusable plane');
        texelsOf(run).dispose();
        run.close();
    });

test('a 64x64x8 BGRA volume converts directly into one RGB565 level in the run', async()=>{
    const width = 64;
    const depth = 8;
    const bytes = new Uint8Array(width * width * depth * 4);
    for (let i = 0; i < bytes.length; i += 4)
    {
        bytes[i + 2] = 255;
    }
    const file = writeDds(FMT.A8R8G8B8, [{ width, height: width, bytes }]);
    const view = new DataView(file.buffer);
    view.setUint32(8, view.getUint32(8, true) | 0x800000, true);
    view.setUint32(24, depth, true);
    view.setUint32(112, 0x200000, true);
    const { r, call } = exported({});
    const run = await trackedRun();
    texelsOf(run);
    const kept = run.count();
    const { place } = run;
    /** @type {number[]} */
    const sizes = [];
    run.place = (/** @type {number} */ size, /** @type {any} */ how)=>{
        how?.name === 'texels' || sizes.push(size);
        return place(size, how);
    };
    const guest = r.host.guest;
    guest.run = run;
    guest.contiguous = (at, length)=>r.memory.subarray(at, at + length);
    const at = r.heap.allocate(file.length);
    r.memory.set(file, at);
    const out = r.heap.allocate(4);
    const request = [r.device, at, file.length, width, width, depth, 1, 0, FMT.R5G6B5, 1,
        1, 1, 0, 0, 0, out];
    assert.equal(await call('D3DXCreateVolumeTextureFromFileInMemoryEx', request), 0);
    const level = r.objects.get(r.objects.get(guest.ptr(out)).levels[0]);
    assert.deepEqual(sizes, [65536 + 8], 'one final level and its allocation link');
    assert.equal(r.view.getUint16(level.data, true), 0xf800);
    assert.equal(r.view.getUint16(level.data + 65534, true), 0xf800);
    assert.equal(run.count(), kept);
    r.memory[at + 128]++;
    run.place = size=>{ throw new NoRoom('volume', size, 'after'); };
    assert.equal(await call('D3DXCreateVolumeTextureFromFileInMemoryEx', request), 0x8007000e);
    assert.equal(guest.ptr(out), 0);
    texelsOf(run).dispose();
    run.close();
});

test('a split DDS resource describes only its header and a mapped DIB needs no BMP copy',
    async()=>{
        const file = dds([face(5)]);
        const { r, call, texels } = exported({ resources: {
            '10:5': { address: 0x2ffd, size: file.length },
            '2:6': { address: 0x4501, size: 44 },
        } });
        const info = r.heap.allocate(28);
        r.memory.set(file, 0x2ffd);
        const port = r.host.guest;
        port.snapshot = ()=>assert.fail('staged a resource');
        const contiguous = port.contiguous;
        port.contiguous = ()=>null;
        assert.equal(await call('D3DXGetImageInfoFromResourceA', [0, 5, info]), 0);
        assert.equal(port.u32(info), 2);
        port.contiguous = contiguous;
        const dib = 0x4501;
        r.memory.fill(0, dib, dib + 44);
        port.set32s(dib, [40, 1, 1, 1 | (24 << 16)]);
        r.memory.set([30, 20, 10, 0], dib + 40);
        assert.equal(await call('D3DXCreateTextureFromResourceA', [r.device, 0, 6, info]), 0);
        const texture = r.objects.get(port.u32(info));
        assert.deepEqual(texels(texture.surfaces[0]), [30, 20, 10, 255]);
    });
