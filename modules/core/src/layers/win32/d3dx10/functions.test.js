/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NoRoom } from '@bottlify/cellar';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { createD3dx10Functions } from './functions.js';
import { DIMENSION } from './dds10.js';
import { dds10 } from './dds10.fixture.js';
import { D3DX11_PROFILE } from '../d3dx11/functions.js';
import { guestOver } from '../common/guest.fixture.js';

/**
 * Guest memory from `base`, a bump heap, and a device whose vtable's slot N
 * holds N, so that a call's entry says which method was called. A create
 * reads its D3D10_SUBRESOURCE_DATA records as d3d10.h lays them out: pSysMem,
 * then the two pitches, at the process's width.
 *
 * @param {4 | 8} [pointerSize] @param {number} [base]
 */
function machine(pointerSize = 4, base = 0){
    const memory = new Uint8Array(1 << 20);
    const view = new DataView(memory.buffer);
    const guest = guestOver(memory, pointerSize, [], 0, base);
    let next = base + 0x10000;
    const vtable = base + 0x100;
    const device = base + 0x80;
    for (let slot = 0; slot < 100; slot++)
    {
        guest.setPtr(vtable + slot * pointerSize, slot);
    }
    guest.setPtr(device, vtable);
    const record = pointerSize === 8 ? 16 : 12;
    /** @type {{ slot: number, args: number[], desc: number[], data: number[][] }[]} */
    const calls = [];
    const host = {
        guest,
        heap: {
            allocate: (/** @type {number} */ bytes)=>{
                const at = next;
                next += (bytes + 15) & ~15;
                return at;
            },
            free: ()=>{},
        },
        divergence: ()=>{},
        callGuest: async(/** @type {{ entry: number, args: number[] }} */ { entry, args })=>{
            const [, desc, data, out] = args;
            const words = Array.from({ length: 11 }, (_, i)=>guest.u32(desc + i * 4));
            const levels = words[2] * words[3];
            calls.push({ slot: entry, args, desc: words,
                data: Array.from({ length: levels }, (_, i)=>[guest.ptr(data + i * record),
                    guest.u32(data + i * record + pointerSize),
                    guest.u32(data + i * record + pointerSize + 4)]) });
            guest.setPtr(out, base + 0xabc0);
            return 0;
        },
    };
    return { memory, view, host, device, calls };
}

/** A DDS file of A8R8G8B8 texels, one level. @param {number} width @param {number} height */
function dds(width, height){
    const bytes = new Uint8Array(128 + width * height * 4);
    const view = new DataView(bytes.buffer);
    bytes.set([0x44, 0x44, 0x53, 0x20]);
    view.setUint32(4, 124, true);
    view.setUint32(8, 0x1007, true);
    view.setUint32(12, height, true);
    view.setUint32(16, width, true);
    view.setUint32(76, 32, true);
    view.setUint32(80, 0x41, true);
    view.setUint32(88, 32, true);
    view.setUint32(92, 0xff0000, true);
    view.setUint32(96, 0xff00, true);
    view.setUint32(100, 0xff, true);
    view.setUint32(104, 0xff000000, true);
    bytes.fill(0x7f, 128);
    return bytes;
}

test('D3DX10CreateTextureFromMemory makes a 2D texture with the full chain through'
    + ' CreateTexture2D', async()=>{
    const { host, device, calls, view, memory } = machine();
    const fns = createD3dx10Functions(host, 34);
    const file = dds(4, 2);
    memory.set(file, 0x8000);
    const hr = await fns.D3DX10CreateTextureFromMemory.handler([device, 0x8000, file.length, 0,
        0, 0x200, 0x204]);
    assert.equal(hr, 0);
    assert.equal(view.getUint32(0x204, true), 0);
    assert.equal(view.getUint32(0x200, true), 0xabc0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].slot, 73);
    // Width, Height, MipLevels, ArraySize, Format, SampleDesc, Usage, BindFlags, CPU, Misc.
    // A8R8G8B8 is made R8G8B8A8, as D3DX 10 makes every classic 32-bit colour.
    assert.deepEqual(calls[0].desc, [4, 2, 3, 1, 28, 1, 0, 0, 0x8, 0, 0]);
    assert.deepEqual(calls[0].data.map(([, pitch])=>pitch), [16, 8, 4]);
    // Each level's texels after the one before's: 4x2, then the halved 2x1 and 1x1.
    assert.deepEqual(calls[0].data.map(([at])=>at - calls[0].data[0][0]), [0, 32, 40]);
});

test('64-bit D3DX10CreateTextureFromMemory hands its levels and texture over whole', async()=>{
    const base = 2 ** 32;
    const { host, device, calls } = machine(8, base);
    const fns = createD3dx10Functions(host, 34);
    const file = dds(4, 2);
    host.guest.setBytes(base + 0x8000, file);
    const hr = await fns.D3DX10CreateTextureFromMemory.handler([device, base + 0x8000,
        file.length, 0, 0, base + 0x200, base + 0x208]);
    assert.equal(hr, 0);
    assert.equal(host.guest.ptr(base + 0x200), base + 0xabc0);
    assert.deepEqual(calls[0].data.map(([, pitch, slice])=>[pitch, slice]),
        [[16, 32], [8, 8], [4, 4]]);
    assert.ok(calls[0].data.every(([at])=>at > base), 'each pSysMem whole');
    assert.equal(calls[0].args[2] % 8, 0, 'the records at a pointer\'s alignment');
    assert.deepEqual(calls[0].data.map(([at])=>at - calls[0].data[0][0]), [0, 32, 40]);
});

test('a 64-bit compile with no compiler writes its error blob\'s pointer whole', async()=>{
    const base = 2 ** 32;
    const published = new Map();
    const { host } = machine(8, base);
    const fns = createD3dx10Functions({ ...host, vtables: { publish: (/** @type {any} */ object)=>{
        published.set(base + 0x9000, object);
        return base + 0x9000;
    } } }, 34);
    host.guest.fill(base + 0x300, 0xff, 16);
    assert.equal(await fns.D3DX10CompileFromMemory.handler([0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        base + 0x300, base + 0x308, 0]), 0x80004005);
    assert.equal(host.guest.ptr(base + 0x300), 0, 'no shader');
    assert.equal(host.guest.ptr(base + 0x308), base + 0x9000);
});

test('D3DX10CreateTextureFromResource takes a name past 2 GiB as a name, not a number', async()=>{
    // The bridge hands a dword argument as a signed number: a name string's address past 2 GiB,
    // in a program linked /LARGEADDRESSAWARE, is negative there, and `name < 0x10000` took it
    // for MAKEINTRESOURCE's number.
    const { host, device, memory } = machine();
    /** @type {unknown[]} */
    const asked = [];
    // The low megabyte stands for every address: 0x9000_8000 reads what 0x8000 holds.
    const low = host.guest;
    host.guest = { ...low, text: (at, wide, limit, counted)=>low.text((at >>> 0) & 0xfffff, wide,
        limit, counted) };
    /** @type {any} */ (host).resource = async(/** @type {number} */ _, /** @type {unknown} */ name)=>{
        asked.push(name);
        return null;
    };
    const fns = createD3dx10Functions(host, 34);
    memory.set([0x54, 0x45, 0x58, 0], 0x8000);
    await fns.D3DX10CreateTextureFromResourceA.handler([device, 0x400000, 0x9000_8000 | 0, 0, 0,
        0x200, 0x204]);
    assert.deepEqual(asked, ['TEX']);
});

test('D3DX10GetImageInfoFromMemory says a DX10 DDS file\'s own DXGI format', async()=>{
    // 3DMark Vantage's lookup table: 256x1 R8_UNORM, no mip-count flag.
    const { host, view, memory } = machine();
    const fns = createD3dx10Functions(host, 34);
    const file = dds10({ width: 256, format: 61, bytes: 256 });
    memory.set(file, 0x8000);
    assert.equal(await fns.D3DX10GetImageInfoFromMemory.handler([0x8000, file.length, 0, 0x300,
        0]), 0);
    // Width, Height, Depth, ArraySize, MipLevels, MiscFlags, Format, ResourceDimension, IFF.
    assert.deepEqual(Array.from({ length: 9 }, (_, i)=>view.getUint32(0x300 + i * 4, true)),
        [256, 1, 1, 1, 1, 0, 61, 3, 4]);

    const cubes = dds10({ width: 1, height: 1, format: 10, misc: 0x4, bytes: 48 });
    memory.set(cubes, 0x8000);
    assert.equal(await fns.D3DX10GetImageInfoFromMemory.handler([0x8000, cubes.length, 0, 0x300,
        0]), 0);
    assert.deepEqual(Array.from({ length: 9 }, (_, i)=>view.getUint32(0x300 + i * 4, true)),
        [1, 1, 1, 6, 1, 0x4, 10, 3, 4], 'a cube: six slices, TEXTURECUBE');
});

test('D3DX10CreateTextureFromMemory makes a DX10 DDS texture in the file\'s format, its bytes'
    + ' as they are', async()=>{
    const { host, device, calls, view, memory } = machine();
    /** @type {string[]} */
    const said = [];
    const fns = createD3dx10Functions({ ...host, divergence: (/** @type {string} */ api,
        /** @type {string} */ detail)=>said.push(`${api}: ${detail}`) }, 34);
    // R16G16B16A16_FLOAT 4x2 with its three levels.
    const file = dds10({ width: 4, height: 2, format: 10, mips: 3, bytes: 88 });
    memory.set(file, 0x8000);
    assert.equal(await fns.D3DX10CreateTextureFromMemory.handler([device, 0x8000, file.length,
        0, 0, 0x200, 0]), 0);
    assert.equal(calls[0].slot, 73);
    assert.deepEqual(calls[0].desc, [4, 2, 3, 1, 10, 1, 0, 0, 0x8, 0, 0]);
    assert.deepEqual(calls[0].data.map(([, pitch])=>pitch), [32, 16, 8]);
    const first = calls[0].data[0][0];
    assert.deepEqual(calls[0].data.map(([at])=>[at - first, memory[at]]), [[0, 0], [64, 64],
        [80, 80]], 'each level the file\'s own bytes');
    assert.deepEqual(said, []);

    // R8_UNORM with one level: the rest averaged from it, byte for byte.
    const single = dds10({ width: 4, height: 4, format: 61, bytes: 16 });
    memory.set(single, 0x8000);
    calls.length = 0;
    assert.equal(await fns.D3DX10CreateTextureFromMemory.handler([device, 0x8000, single.length,
        0, 0, 0x200, 0]), 0);
    assert.deepEqual(calls[0].desc.slice(0, 5), [4, 4, 3, 1, 61]);
    const second = calls[0].data[1][0];
    // The file's bytes are 0..15 row by row: 0, 1, 4, 5 average to 3 (rounded).
    assert.deepEqual([...memory.subarray(second, second + 4)], [3, 5, 11, 13]);
    assert.deepEqual(said, [], 'averaging bytes is the box filter for R8');

    // BC7 is D3DX 11's: D3DX 10 does not read it; D3DX 11 keeps the one level the file has,
    // no codec making the others, and that is said.
    const blocks = dds10({ width: 8, height: 8, format: 98, bytes: 64 });
    memory.set(blocks, 0x8000);
    calls.length = 0;
    assert.equal(await fns.D3DX10CreateTextureFromMemory.handler([device, 0x8000, blocks.length,
        0, 0, 0x200, 0]) >>> 0, 0x80004005);
    // deepEqual above narrowed `said` to never[]; the array is the same.
    const heard = /** @type {string[]} */ (said);
    const eleven = createD3dx10Functions({ ...host, divergence: (/** @type {string} */ api,
        /** @type {string} */ detail)=>heard.push(`${api}: ${detail}`) }, 43, D3DX11_PROFILE);
    assert.equal(await eleven.D3DX11CreateTextureFromMemory.handler([device, 0x8000,
        blocks.length, 0, 0, 0x200, 0]), 0);
    assert.equal(calls[0].desc[2], 1, 'the one level the file has');
    assert.match(said.join('\n'), /3 levels of format 98 left out/);

    // A 1D file is a 1D texture: Width, MipLevels, ArraySize, Format, Usage, Bind, CPU, Misc.
    const line = dds10({ width: 8, format: 61, dimension: DIMENSION.TEXTURE1D, mips: 4,
        bytes: 15 });
    memory.set(line, 0x8000);
    calls.length = 0;
    assert.equal(await fns.D3DX10CreateTextureFromMemory.handler([device, 0x8000, line.length,
        0, 0, 0x200, 0]), 0);
    assert.equal(calls[0].slot, 72);
    assert.deepEqual(calls[0].desc.slice(0, 8), [8, 4, 1, 61, 0, 0x8, 0, 0]);
    assert.equal(view.getUint32(0x200, true), 0xabc0);
});

test('D3DX10CreateTextureFromMemory resizes a file to the size asked, then makes its chain',
    async()=>{
        const { host, device, calls, view, memory } = machine();
        /** @type {string[]} */
        const said = [];
        const fns = createD3dx10Functions({ ...host, divergence: (/** @type {string} */ api,
            /** @type {string} */ detail)=>said.push(`${api}: ${detail}`) }, 34);
        const file = dds(4, 2);
        memory.set(file, 0x8000);
        // D3DX10_IMAGE_LOAD_INFO: Width 8, Height 4, the rest D3DX10_DEFAULT.
        for (let i = 0; i < 12; i++)
        {
            view.setUint32(0x400 + i * 4, 0xffffffff, true);
        }
        view.setUint32(0x430, 0, true);
        view.setUint32(0x400, 8, true);
        view.setUint32(0x404, 4, true);
        assert.equal(await fns.D3DX10CreateTextureFromMemory.handler([device, 0x8000,
            file.length, 0x400, 0, 0x200, 0]), 0);
        assert.deepEqual(calls[0].desc.slice(0, 5), [8, 4, 4, 1, 28]);
        assert.deepEqual(calls[0].data.map(([, pitch])=>pitch), [32, 16, 8, 4]);
        const top = calls[0].data[0][0];
        assert.deepEqual([...memory.subarray(top, top + 4)], [0x7f, 0x7f, 0x7f, 0x7f],
            'the file\'s texels, stretched');

        // Vantage's lookup table: 256x1 R8_UNORM asked as 128x4, stretched texel by texel.
        view.setUint32(0x400, 128, true);
        const table = dds10({ width: 256, format: 61, bytes: 256 });
        memory.set(table, 0x8000);
        calls.length = 0;
        assert.equal(await fns.D3DX10CreateTextureFromMemory.handler([device, 0x8000,
            table.length, 0x400, 0, 0x200, 0]), 0);
        assert.deepEqual(calls[0].desc.slice(0, 5), [128, 4, 8, 1, 61]);
        const row = calls[0].data[0][0];
        assert.deepEqual([...memory.subarray(row, row + 3)], [1, 3, 5], 'every other texel');
        assert.deepEqual([...memory.subarray(row + 128, row + 131)], [1, 3, 5],
            'each row the same');

        // BC3_UNORM_SRGB 32x32 asked as 16x16: through its texels, back into blocks.
        view.setUint32(0x400, 16, true);
        view.setUint32(0x404, 16, true);
        const srgb = dds10({ width: 32, height: 32, format: 78, bytes: 1024 });
        srgb.fill(0, 148);
        memory.set(srgb, 0x8000);
        calls.length = 0;
        assert.equal(await fns.D3DX10CreateTextureFromMemory.handler([device, 0x8000,
            srgb.length, 0x400, 0, 0x200, 0]), 0);
        assert.deepEqual(calls[0].desc.slice(0, 5), [16, 16, 5, 1, 78]);
        assert.deepEqual(calls[0].data.map(([, pitch])=>pitch), [64, 32, 16, 16, 16]);

        // Vantage's ground height map: R8_UNORM asked as R32_FLOAT, each byte over 255.
        view.setUint32(0x400, 0xffffffff, true);
        view.setUint32(0x404, 0xffffffff, true);
        view.setUint32(0x424, 41, true);
        const height = dds10({ width: 2, height: 2, format: 61, bytes: 4 });
        height.set([0, 51, 102, 255], 148);
        memory.set(height, 0x8000);
        calls.length = 0;
        assert.equal(await fns.D3DX10CreateTextureFromMemory.handler([device, 0x8000,
            height.length, 0x400, 0, 0x200, 0]), 0);
        assert.deepEqual(calls[0].desc.slice(0, 5), [2, 2, 2, 1, 41]);
        assert.deepEqual(calls[0].data.map(([, pitch])=>pitch), [8, 4]);
        const texels = calls[0].data[0][0];
        assert.deepEqual([0, 4, 8, 12].map(at=>view.getFloat32(texels + at, true)),
            [0, Math.fround(0.2), Math.fround(0.4), 1]);
        view.setUint32(0x424, 0xffffffff, true);

        // A size the file holds as a level is filtered down from the first all the same,
        // as D3DX does: BC5 16x16 with its whole chain asked as 8x8.
        view.setUint32(0x400, 8, true);
        view.setUint32(0x404, 8, true);
        const chain = dds10({ width: 16, height: 16, format: 83, mips: 5, bytes: 368 });
        memory.set(chain, 0x8000);
        calls.length = 0;
        assert.equal(await fns.D3DX10CreateTextureFromMemory.handler([device, 0x8000,
            chain.length, 0x400, 0, 0x200, 0]), 0);
        assert.deepEqual(calls[0].desc.slice(0, 5), [8, 8, 4, 1, 83]);

        // BC5 8x8 of one level asked as 4x4: through its two channels and back. Red's
        // blocks have ends 200 and 40, green's 100 and 40, every index 0: all texels
        // (200, 100).
        view.setUint32(0x400, 4, true);
        view.setUint32(0x404, 4, true);
        const bc5 = dds10({ width: 8, height: 8, format: 83, bytes: 64 });
        for (let block = 0; block < 8; block++)
        {
            bc5.set([block & 1 ? 100 : 200, 40, 0, 0, 0, 0, 0, 0], 148 + block * 8);
        }
        memory.set(bc5, 0x8000);
        calls.length = 0;
        assert.equal(await fns.D3DX10CreateTextureFromMemory.handler([device, 0x8000,
            bc5.length, 0x400, 0, 0x200, 0]), 0);
        assert.deepEqual(calls[0].desc.slice(0, 5), [4, 4, 3, 1, 83]);
        const made = calls[0].data[0][0];
        assert.deepEqual([memory[made], memory[made + 1], memory[made + 8], memory[made + 9]],
            [200, 200, 100, 100], 'one value a block: both ends hold it, each channel its own');

        // BC7 has no codec here: a size its file holds as a level takes that level
        // (decision A234); any other is refused, and said.
        const eleven = createD3dx10Functions({ ...host, divergence: (/** @type {string} */ api,
            /** @type {string} */ detail)=>said.push(`${api}: ${detail}`) }, 43, D3DX11_PROFILE);
        view.setUint32(0x400, 4, true);
        view.setUint32(0x404, 4, true);
        const levels = dds10({ width: 8, height: 8, format: 98, mips: 2, bytes: 80 });
        memory.set(levels, 0x8000);
        calls.length = 0;
        assert.equal(await eleven.D3DX11CreateTextureFromMemory.handler([device, 0x8000,
            levels.length, 0x400, 0, 0x200, 0]), 0);
        assert.deepEqual(calls[0].desc.slice(0, 5), [4, 4, 1, 1, 98]);
        assert.equal(memory[calls[0].data[0][0]], 64, 'the file\'s second level as it is');
        view.setUint32(0x400, 8, true);
        const blocks = dds10({ width: 4, height: 4, format: 98, bytes: 16 });
        memory.set(blocks, 0x8000);
        assert.equal(await eleven.D3DX11CreateTextureFromMemory.handler([device, 0x8000,
            blocks.length, 0x400, 0, 0x200, 0]) >>> 0, 0x80004005);
        assert.match(said.join('\n'), /format 98 made format 98 or another size: this loader has/);
    });

test('a file held in its own deep format is made in the DXGI format laid out as it',
    async()=>{
        const { host, device, calls, memory } = machine();
        const fns = createD3dx10Functions(host, 34);
        // G16R16: 32 bits, masks 0xffff and 0xffff0000.
        const file = dds(2, 2);
        const view = new DataView(file.buffer);
        view.setUint32(80, 0x40, true);
        [0xffff, 0xffff0000, 0, 0].forEach((mask, i)=>view.setUint32(92 + i * 4, mask, true));
        memory.set(file, 0x8000);
        assert.equal(await fns.D3DX10CreateTextureFromMemory.handler([device, 0x8000,
            file.length, 0, 0, 0x200, 0]), 0);
        assert.equal(calls[0].desc[4], 35, 'DXGI_FORMAT_R16G16_UNORM');
        assert.equal(calls[0].desc[2], 2, 'its chain made through its own texels');
    });

test('D3DX10CompileFromMemory with no compiler refuses, with an error blob and the HRESULT',
    async()=>{
        const { host, view, memory } = machine();
        /** @type {any[]} */
        const published = [];
        const fns = createD3dx10Functions({ ...host, vtables: { publish: object=>{
            published.push(object);
            return 0x5000;
        } } }, 34);
        memory.set([...'ps_4_0\0'].map(c=>c.charCodeAt(0)), 0x300);
        view.setUint32(0x400, 0xdead, true);
        const hr = await fns.D3DX10CompileFromMemory.handler([0x1000, 10, 0, 0, 0, 0, 0x300, 0,
            0, 0, 0x400, 0x404, 0x408]);
        assert.equal(hr >>> 0, 0x80004005);
        assert.equal(view.getUint32(0x400, true), 0);
        assert.equal(view.getUint32(0x404, true), 0x5000);
        assert.equal(view.getUint32(0x408, true), 0x80004005);
        assert.equal(published.length, 1);
    });

test('a compile from a file asks the process\'s D3DCompile on the thread that called', async()=>{
    for (const pointerSize of /** @type {const} */ ([4, 8]))
    {
        const { host } = machine(pointerSize);
        const { guest } = host;
        const caller = { name: 'caller' };
        let inHandler = false;
        /** @type {any[]} */
        const asked = [];
        const fns = createD3dx10Functions({ ...host, compiler: async()=>0x7000,
            currentThread: ()=>(inHandler ? caller : undefined),
            readIntoHeap: async()=>({ at: 0x2000, size: 4 }),
            callGuest: async call=>{
                asked.push([call.entry, call.thread]);
                return 0;
            } }, 43);
        guest.writeAnsi(0x400, 'a.hlsl', 16);
        guest.writeAnsi(0x300, 'main', 16);
        guest.writeAnsi(0x320, 'ps_4_0', 16);
        for (const [name, source] of /** @type {const} */ ([['File', [0x400]],
            ['Memory', [0x2000, 4, 0]]]))
        {
            inHandler = true;
            // The bridge hands a handler its frame after the arguments.
            const answer = /** @type {any} */ (fns[`D3DX10CompileFrom${name}${name === 'File'
                ? 'A' : ''}`]).handler([...source, 0, 0, 0x300, 0x320, 0, 0, 0, 0x500, 0x510, 0],
                { frame: true });
            inHandler = false;
            assert.equal(await answer, 0);
            assert.deepEqual(asked.splice(0), [[0x7000, caller]], `${name}, ${pointerSize * 8}`);
        }
    }
});

test('D3DX10CompileFromMemory hands its compile to the process\'s D3DCompile', async()=>{
    // d3dx10_43 calls d3dcompiler_43's D3DCompile with its own arguments but
    // the thread pump; the answer is the call's and pHResult's both.
    const { host, view } = machine();
    /** @type {{ entry: number, args: number[] }[]} */
    const called = [];
    const fns = createD3dx10Functions({ ...host, compiler: async()=>0x7000,
        callGuest: async(/** @type {any} */ { entry, args })=>{
            called.push({ entry, args });
            return 0;
        } }, 43);
    const args = [0x1000, 10, 0x1100, 0x1200, 0x1300, 0x1400, 0x1500, 0x8, 0x9, 0xbeef,
        0x400, 0x404, 0x408];
    assert.equal(await fns.D3DX10CompileFromMemory.handler(args), 0);
    assert.deepEqual(called, [{ entry: 0x7000,
        args: [0x1000, 10, 0x1100, 0x1200, 0x1300, 0x1400, 0x1500, 0x8, 0x9, 0x400, 0x404] }]);
    assert.equal(view.getUint32(0x408, true), 0);
});

test('D3DX10UnsetAllDeviceObjects unbinds through the device\'s own setters', async()=>{
    const { host, device } = machine();
    /** @type {number[]} */
    const slots = [];
    const fns = createD3dx10Functions({ ...host,
        callGuest: async(/** @type {any} */ { entry, args })=>{
            assert.equal(args[0], device, 'each a method of the device');
            slots.push(entry);
            return 0;
        } }, 43);
    assert.equal(await fns.D3DX10UnsetAllDeviceObjects.handler([device]), 0);
    // VS, PS and GS: constant buffers, resources, samplers, shader; then the
    // input assembler, stream output, the output merger and the rasterizer.
    assert.deepEqual(slots, [3, 19, 20, 7, 10, 4, 6, 5, 16, 22, 23, 17, 12, 13, 11, 27, 24, 25,
        26, 29, 21]);
    assert.equal(await fns.D3DX10UnsetAllDeviceObjects.handler([0]) >>> 0, 0x80070057);
});

test('D3DX10CheckVersion holds the program to its own SDK versions', ()=>{
    const fns = createD3dx10Functions(machine().host, 34);
    assert.equal(fns.D3DX10CheckVersion.handler([29, 34]), 1);
    assert.equal(fns.D3DX10CheckVersion.handler([29, 33]), 0);
});

test('a texture from caller memory reaches the device before yielding and stays borrowed',
    async()=>{
        const { host, device, memory, calls } = machine();
        const file = dds(4, 2);
        memory.set(file, 0x8000);
        const live = new Set();
        const fns = createD3dx10Functions({ ...host, heap: {
            allocate: bytes=>{
                const at = host.heap.allocate(bytes);
                live.add(at);
                return at;
            },
            free: at=>assert.ok(live.delete(at), 'only release owned storage'),
        } }, 34);
        const pending = fns.D3DX10CreateTextureFromMemory.handler([device, 0x8000, file.length,
            0, 0, 0x200, 0x204]);
        assert.equal(calls.length, 1, 'device already called');
        assert.equal(live.size, 1, 'one block for the descriptors and generated levels');
        assert.equal(await pending, 0);
        assert.equal(live.size, 0);
        assert.deepEqual(memory.subarray(0x8000, 0x8000 + file.length), file);
    });

test('immediate image information reads guest memory without keeping another file', async()=>{
    const base = 2 ** 32;
    const { host } = machine(8, base);
    const file = dds10({ width: 4, height: 2, format: 10, mips: 3, bytes: 88 });
    const data = base + 0x8000;
    const out = base + 0x300;
    host.guest.setBytes(data, file);
    host.heap.allocate = ()=>assert.fail('staged an immediate information query');
    const fns = createD3dx10Functions(host, 34);
    const result = fns.D3DX10GetImageInfoFromMemory.handler([data, file.length, 0, out, 0]);
    host.guest.fill(data, 0, file.length);
    assert.equal(await result, 0);
    assert.equal(host.guest.u32(out), 4);
    assert.equal(host.guest.u32(out + 4), 2);
    assert.equal(host.guest.u32(out + 24), 10);
});

test('a failed view of a file gives the heap block back on both load paths', async()=>{
    for (const info of [true, false])
    {
        const { host, device } = machine();
        const file = 0x50000;
        /** @type {number[]} */
        const freed = [];
        const fns = createD3dx10Functions({ ...host,
            heap: { ...host.heap, free: at=>freed.push(at) },
            readIntoHeap: async()=>({ at: file, size: 128 }),
        }, 34);
        const view = host.guest.contiguous;
        host.guest.contiguous = (at, size)=>{
            if (at === file)
            {
                throw new Error('test page unavailable');
            }
            return view(at, size);
        };
        const status = info ? fns.D3DX10GetImageInfoFromFileA.handler([0x400, 0, 0x500, 0])
            : fns.D3DX10CreateTextureFromFileA.handler([device, 0x400, 0, 0, 0x500, 0]);
        await assert.rejects(status, /test page unavailable/);
        assert.deepEqual(freed, [file]);
    }
});

test('unchanged DDS levels point into the original guest file at both pointer widths', async()=>{
    for (const base of [0, 2 ** 32])
    {
        const { host, device, calls } = machine(base ? 8 : 4, base);
        const file = dds10({ width: 4, height: 2, format: 10, mips: 3, bytes: 88 });
        host.guest.setBytes(base + 0x8000, file);
        /** @type {number[]} */
        const allocations = [];
        const fns = createD3dx10Functions({ ...host, heap: {
            allocate: size=>{
                allocations.push(size);
                return host.heap.allocate(size);
            },
            free: host.heap.free,
        } }, 34);
        host.guest.setBytes = ()=>assert.fail('staged an unchanged DDS level');
        assert.equal(await fns.D3DX10CreateTextureFromMemory.handler(
            [device, base + 0x8000, file.length, 0, 0, base + 0x200, 0]), 0);
        const start = base + 0x8000 + 148;
        assert.deepEqual(calls[0].data.map(([at])=>at), [start, start + 64, start + 80]);
        assert.deepEqual(allocations, [base ? 48 + 3 * 16 : 44 + 3 * 12]);
    }
});

test('a queued DDS retains guest bytes through a pending device call and replacement', async()=>{
    const { host, device, memory } = machine();
    const file = dds10({ width: 4, height: 2, format: 10, mips: 3, bytes: 88 });
    const run = await trackedRun();
    host.guest.run = run;
    memory.set(file, 0x8000);
    /** @type {Map<string, any>} */
    const methods = new Map();
    /** @type {number[]} */
    const freed = [];
    let finish = ()=>{};
    const pending = new Promise(resolve=>{ finish = ()=>resolve(0); });
    let pixels = 0;
    /** @type {number[]} */
    const allocations = [];
    const fns = createD3dx10Functions({ ...host,
        heap: { allocate: size=>{
            allocations.push(size);
            return host.heap.allocate(size);
        }, free: at=>freed.push(at) },
        vtables: { publish: (object, id)=>{
            if (id === 'ID3DXDataProcessor')
            {
                for (const method of object.interfaceFor(id).methods)
                {
                    methods.set(method.name, method.invoke);
                }
            }
            return 0x5000;
        } },
        callGuest: async({ entry, args })=>{
            if (entry === 3)
            {
                return 0;
            }
            assert.equal(entry, 73);
            pixels = host.guest.ptr(args[2]);
            return Number(await pending);
        },
    }, 34);
    assert.equal(await fns.D3DX10CreateTextureFromMemory.handler(
        [device, 0x8000, file.length, 0, device, 0x200, 0]), 0);
    const process = methods.get('Process');
    const create = methods.get('CreateDeviceObject');
    assert.equal(process(null, [0x8000, file.length]), 0);
    const creating = create(null, [0x204]);
    assert.ok(pixels);
    const held = pixels;
    assert.equal(held, 0x10010);
    assert.deepEqual(allocations, [8, 88, 80], 'pair, final levels, device records');
    memory.fill(0, 0x8000, 0x8000 + file.length);
    assert.equal(memory[pixels + 5], 5);
    assert.equal(process(null, [0x8000, 3]) >>> 0, 0x80004005);
    assert.equal(await create(null, [0x208]) >>> 0, 0x80004005);
    assert.equal(allocations.length, 3, 'no allocation on a failed decode');
    memory.set(file, 0x8000);
    const copy = host.guest.copy;
    host.guest.copy = ()=>{ throw new Error('test copy failed'); };
    assert.throws(()=>process(null, [0x8000, file.length]), /test copy failed/);
    host.guest.copy = copy;
    assert.equal(freed.length, 2, 'pair and partially filled block');
    assert.equal(await create(null, [0x208]) >>> 0, 0x80004005);
    const replacement = dds(4, 2);
    memory.set(replacement, 0x8000);
    assert.equal(process(null, [0x8000, replacement.length]), 0);
    assert.equal(allocations[4], 32 + 8 + 4, 'generated levels kept without the file');
    const bmp = twoPixels();
    memory.set(bmp, 0x8000);
    assert.equal(process(null, [0x8000, bmp.length]), 0);
    assert.equal(run.count(), 0, 'only the guest levels survive Process');
    run.place = size=>{ throw new NoRoom('frame', size, 'after'); };
    assert.equal(process(null, [0x8000, bmp.length]), 0x8007000e);
    run.close();
    methods.get('Destroy')(null, []);
    assert.equal(freed.length, 4, 'replacement levels released');
    assert.equal(freed.includes(held), false);
    finish();
    assert.equal(await creating, 0);
    assert.equal(freed.filter(at=>at === held).length, 1);
});

test('a DDS read from disk keeps its guest block through the asynchronous device call',
    async()=>{
        const { host, device, calls } = machine();
        const file = dds10({ width: 4, height: 2, format: 10, mips: 3, bytes: 88 });
        const at = 0x70000;
        host.guest.setBytes(at, file);
        const freed = new Set();
        const fns = createD3dx10Functions({ ...host,
            heap: { ...host.heap, free: address=>freed.add(address) },
            readIntoHeap: async()=>({ at, size: file.length }),
            callGuest: async call=>{
                await Promise.resolve();
                assert.equal(freed.has(at), false);
                return host.callGuest(call);
            },
        }, 34);
        assert.equal(await fns.D3DX10CreateTextureFromFileA.handler(
            [device, 0x400, 0, 0, 0x500, 0]), 0);
        assert.equal(calls[0].data[0][0], at + 148);
        assert.equal(freed.has(at), true);
    });

test('a failed shader view releases its temporary texture on both devices', async()=>{
    for (const profile of [undefined, D3DX11_PROFILE])
    {
        for (const throws of [false, true])
        {
            const { host, device, memory } = machine();
            const file = dds(4, 2);
            memory.set(file, 0x8000);
            const texture = 0xabc0;
            host.guest.setPtr(texture, host.guest.ptr(device));
            /** @type {number[]} */
            const calls = [];
            const freed = new Set();
            const fns = createD3dx10Functions({ ...host,
                heap: { ...host.heap, free: address=>freed.add(address) },
                callGuest: async call=>{
                    calls.push(call.entry);
                    if (call.entry === (profile ? 5 : 73))
                    {
                        return host.callGuest(call);
                    }
                    if (call.entry === 2)
                    {
                        assert.deepEqual(call.args, [texture]);
                        return 0;
                    }
                    assert.equal(call.args[1], texture);
                    if (throws)
                    {
                        throw new Error('test device stopped');
                    }
                    return 0x80004005;
                },
            }, 34, profile);
            const api = (profile?.prefix ?? 'D3DX10') + 'CreateShaderResourceViewFromMemory';
            const task = fns[api].handler([device, 0x8000, file.length, 0, 0, 0x200, 0]);
            if (throws)
            {
                await assert.rejects(task, /test device stopped/);
            }
            else
            {
                assert.equal(await task >>> 0, 0x80004005);
            }
            assert.deepEqual(calls, profile ? [5, 7, 2] : [73, 75, 2]);
            assert.equal(freed.size, 2);
        }
    }
});

function twoPixels(){
    return Uint8Array.of(0x42, 0x4d, 62, 0, 0, 0, 0, 0, 0, 0, 54, 0, 0, 0, 40, 0, 0, 0, 2, 0,
        0, 0, 1, 0, 0, 0, 1, 0, 24, 0, 0, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0xff, 0, 0, 0, 0, 0xff, 0, 0);
}

test('D3DX10 and 11 return decoded planes before the device call, including at 64 bits', async()=>{
    for (const profile of [undefined, D3DX11_PROFILE])
    {
        const run = await trackedRun();
        const { host, calls, device, memory } = machine(profile ? 8 : 4);
        const place = run.place;
        const sizes = /** @type {number[]} */ ([]);
        run.place = size=>{
            sizes.push(size);
            return place(size);
        };
        host.guest.run = run;
        const call = host.callGuest;
        host.callGuest = args=>{
            assert.equal(run.count(), 0);
            return call(args);
        };
        const file = twoPixels();
        memory.set(file, 0x8000);
        const fns = createD3dx10Functions(host, 43, profile);
        const prefix = profile?.prefix ?? 'D3DX10';
        const info = fns[prefix + 'GetImageInfoFromMemory'].handler;
        const create = fns[prefix + 'CreateTextureFromMemory'].handler;
        const args = [device, 0x8000, file.length, 0, 0, 0x200, 0x210];
        assert.equal(await info([0x8000, file.length, 0, 0x300, 0x210]), 0);
        assert.equal(run.count(), 0);
        assert.equal(await create(args), 0);
        assert.deepEqual(sizes, [16, 16], 'one 8-byte plane plus link per decode');
        const at = calls[0].data[0][0];
        assert.deepEqual([...memory.subarray(at, at + 8)], [0, 0, 255, 255, 255, 0, 0, 255]);
        assert.deepEqual(memory.subarray(0x8000, 0x8000 + file.length), file);
        host.guest.contiguous = ()=>null;
        assert.equal(await create(args), 0);
        assert.equal(run.count(), 0, 'the staged file and its decode ended before the call');
        assert.deepEqual(sizes.slice(2), [file.length + 8, 16]);
        run.place = size=>{ throw new NoRoom('frame', size, 'after'); };
        assert.equal(await create(args), 0x8007000e);
        assert.equal(host.guest.u32(0x210), 0x8007000e);
        assert.equal(await info([0x8000, file.length, 0, 0x300, 0x210]), 0x8007000e);
        assert.equal(calls.length, 2);
        run.close();
    }
});

test('a guest device failure is distinct from a refused decode', async()=>{
    const run = await trackedRun();
    const { host, device, memory } = machine();
    host.guest.run = run;
    const failure = new NoRoom('device', 64, 'after');
    host.callGuest = async()=>{ throw failure; };
    const fns = createD3dx10Functions(host, 34);
    const file = twoPixels();
    memory.set(file, 0x8000);
    host.guest.set32(0x210, 0x1234);
    await assert.rejects(fns.D3DX10CreateTextureFromMemory.handler(
        [device, 0x8000, file.length, 0, 0, 0x200, 0x210]),
    (/** @type {unknown} */ error)=>error === failure);
    assert.equal(host.guest.u32(0x210), 0x1234);
    run.close();
});

test('a split DDS passes its original levels to the device without borrowing the texels',
    async()=>{
        const { host, calls, device } = machine();
        const file = dds10({ width: 64, height: 64, format: 28, mips: 7, bytes: 21844 });
        const at = 0x20ffd;
        host.guest.setBytes(at, file);
        const run = await trackedRun();
        host.guest.run = run;
        run.place = ()=>assert.fail('staged a native DDS level');
        host.guest.contiguous = (address, length)=>{
            if (address === at)
            {
                assert.ok(length <= 148, 'only a DDS header can be requested');
            }
            return null;
        };
        const fns = createD3dx10Functions(host, 34);
        const make = fns.D3DX10CreateTextureFromMemory.handler;
        assert.equal(await make([device, at, file.length, 0, 0, 0x200, 0]), 0);
        const start = at + 148;
        assert.deepEqual(calls[0].data.map(([address])=>address),
            [start, start + 16384, start + 20480, start + 21504, start + 21760,
                start + 21824, start + 21840]);
        assert.equal(await make([device, at, file.length - 1, 0, 0, 0x200, 0]) >>> 0, 0x80004005);
        assert.equal(calls.length, 1, 'a truncated last level must be refused');
        run.close();
    });

test('a 64-bit module supplies DDS resource headers and levels from its mapped pages', async()=>{
    const base = 2 ** 32;
    const { host, calls, device } = machine(8, base);
    const file = dds10({ width: 64, height: 64, format: 28, mips: 1, bytes: 16384 });
    const address = base + 0x20ffd;
    for (let i = 148; i < file.length; i++)
    {
        file[i] = (i - 148) & 255;
    }
    host.guest.setBytes(address, file);
    host.guest.snapshot = ()=>assert.fail('staged a mapped DDS');
    host.guest.contiguous = ()=>null;
    const fns = createD3dx10Functions({ ...host, resource: (module, name, type)=>{
        assert.deepEqual([module, name, type], [base, 7, 10]);
        return { address, size: file.length };
    } }, 34);
    const info = base + 0x400;
    assert.equal(await fns.D3DX10GetImageInfoFromResourceA.handler([base, 7, 0, info, 0]), 0);
    assert.equal(host.guest.u32(info), 64);
    assert.equal(await fns.D3DX10CreateTextureFromResourceW.handler(
        [device, base, 7, 0, 0, base + 0x200, 0]), 0);
    const levels = calls[0].data;
    assert.equal(levels.length, 7);
    assert.equal(levels[0][0], address + 148);
    assert.equal(host.guest.u8(levels[1][0]), 2);
    assert.equal(host.guest.u8(levels[6][0]), 126, 'each mip reads its immediate predecessor');
});
