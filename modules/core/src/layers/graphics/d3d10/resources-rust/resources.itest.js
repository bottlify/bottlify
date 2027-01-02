/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { rustModule } from '../../../../system/rust-module.js';
import { devicesRun, testHold } from '../../../cache/testing.fixture.js';
import { portOver } from '../../../memory/pointers.fixture.js';
import { miscFlagsIn, miscFlagsOut } from '../../seam/d3d11.js';
import { ASTC_BLOCKS } from '../../webgpu/internal/astc.js';
import { createBlocks } from '../blocks-rust/blocks.js';
import { convertTexels } from '../blocks.js';
import { D3D10_SDK_VERSION, E_INVALIDARG, E_OUTOFMEMORY, FORMAT_INFO, FORMAT_KIND, IID,
    formatPitch } from '../constants.js';
import { D3D10CreateDevice, D3D11CreateDevice } from '../device.js';
import { copyCompatible, gpuRenderable, multisampleQualityLevels, resolvable, textureStorage,
    viewFormatOf } from '../gpuformats.js';
import { heldKind } from '../held-bytes.js';
import { readViewDesc, VIEW_UNION, writeViewDesc } from '../structs.js';
import { fullMipChainLength, levelExtent } from '../validity.js';
import { RESOURCES_32, RESOURCES_64, SOURCE_SHA256 } from './resources.bytes.js';
import { createResources } from './resources.js';

const HIGH = 2 ** 32;
const SIZE = 32768;
const ARG = E_INVALIDARG | 0;
const CLASSES = ['mapped-buffer', 'mapped-texture', 'buffer-later', 'buffer-given',
    'texture-undrawn', 'texture-depth', 'texture-converted', 'texture-later', 'texture-given'];

/** @typedef {ReturnType<typeof createResources>} Owner */
/** @typedef {import('@bottlify/cellar').MemoryHandle} Run */
/** @typedef {{ left: number, top: number, front: number, right: number, bottom: number,
 *     back: number }} Box */
/** @typedef {{ pSysMem: Uint8Array, SysMemPitch: number, SysMemSlicePitch: number }} Initial */
/** @typedef {ReturnType<typeof import('../resources.js').createResource>} Resource */
/** @typedef {ReturnType<typeof import('../resources.js').createView> & { bound?: number }} View */
/** @typedef {{ id: number, resource: Resource, actual: Uint8Array, expected: Uint8Array,
 *     dim: number, levels: number, slices: number, size: number }} Pair */

/** @param {number} n */
const high = n=>Math.floor(n / HIGH);
/** @param {number} seed */
const random = seed=>(/** @type {number} */ below)=>{
    seed = Math.imul(seed, 1664525) + 1013904223 >>> 0;
    return Math.floor(seed / HIGH * below);
};

test('both resource builds match the source and need only memory and relocation bases', ()=>{
    assert.equal(SOURCE_SHA256, sourceDigest(PARTS.resources));
    for (const bytes of [RESOURCES_32, RESOURCES_64])
    {
        const module = new WebAssembly.Module(/** @type {BufferSource} */ (bytes));
        assert.deepEqual(WebAssembly.Module.imports(module).map(entry=>entry.name),
            ['memory', '__memory_base', '__table_base']);
    }
});

/** @param {Run} run @param {number} pool @param {number} api @param {number} level */
function harness(run, pool, api, level){
    const owner = createResources(run, { slots: 12, pool, size: SIZE, api, level });
    const buffer = run.memory.buffer;
    const table = new Uint8Array(buffer, owner.word * 4, owner.bytes);
    const resident = new Uint8Array(buffer, pool, SIZE).fill(0xc5);
    const scratch = new Uint8Array(buffer, pool + SIZE, SIZE).fill(0x9a);
    const source = new Uint8Array(buffer, pool - SIZE, SIZE).fill(0xab);
    const raw = scratch.byteOffset + 3;
    const output = raw + 96;
    const initial = raw + 256;
    const box = raw + 2048;
    const input = source.byteOffset + 5;
    /** @param {number} at @param {number[]} words */
    function write(at, words){
        const data = new DataView(buffer, at, words.length * 4);
        words.forEach((value, i)=>data.setUint32(i * 4, value, true));
    }
    /** @param {number} id @param {number} what @param {number} length */
    function read(id, what, length, index = 0){
        const bytes = new Uint8Array(buffer, output - 1, length + 2).fill(0xe4);
        assert.equal(owner.describe(id, what, index, output >>> 0, high(output), length), 0);
        assert.equal(bytes[0], 0xe4);
        assert.equal(bytes.at(-1), 0xe4);
        return [...new Uint32Array(bytes.slice(1, -1).buffer)];
    }
    /** @param {number} answer @param {() => number} call */
    function unchanged(answer, call){
        const areas = [table, resident, scratch, source];
        const before = areas.map(area=>area.slice());
        for (let attempt = 0; attempt < 2; attempt++)
        {
            assert.equal(call(), answer);
            areas.forEach((area, i)=>assert.deepEqual(area, before[i]));
        }
    }

    // Observe the actual host storage taken by render.js, including every lower mip.
    /** @type {Uint8Array[]} */
    const held = [];
    /** @type {string[]} */
    const reports = [];
    /** @type {import('../device.js').DeviceOptions} */
    const options = {
        run: devicesRun,
        holds(name, length){
            const one = testHold(name, length);
            if (name.startsWith('d3d10/resource/'))
            {
                held.push(one.bytes);
            }
            return one;
        },
        divergence: (name, detail)=>reports.push(detail),
    };
    /** @type {import('../device.js').DeviceRequest11} */
    const out = { wantDevice: true, wantContext: false };
    const hr = api === 11 ? D3D11CreateDevice(null, 1, null, 0, [level], out, options)
        : D3D10CreateDevice(null, 0, null, 0, D3D10_SDK_VERSION, out, options);
    assert.equal(hr, 0);
    return { run, api, level, owner, table, resident, scratch, source, pool, raw, input, output,
        initial, box, read, write, unchanged, device: out.device, held, reports };
}

/** @typedef {ReturnType<typeof harness>} Side */

/** @param {number} f @param {number} flags */
function spelling(f, flags){
    if (!f)
    {
        return null;
    }
    if (f >= 512)
    {
        return spellingBase(f - 512, flags) + '-srgb';
    }
    return spellingBase(f, flags);
}

/** @param {number} f @param {number} flags */
function spellingBase(f, flags){
    if (f === 256 || f === 257)
    {
        return ASTC_BLOCKS + (f === 257 ? '-srgb' : '');
    }
    const kept = textureStorage(f, 0, { compressed: !!(flags & 1) });
    assert.ok(kept);
    return kept.format;
}

/** @param {Owner} owner */
function formats(owner){
    assert.equal(owner.layoutBytes, 108);
    assert.equal(owner.rangeBytes, 48);
    /** @type {Map<number, string>} */
    const codes = new Map();
    for (let f = 0; f <= 101; f++)
    {
        assert.equal(owner.family(f), FORMAT_INFO[f]?.family ?? 0);
        assert.equal(owner.unitBytes(f), FORMAT_INFO[f]?.bytesPerPixel ?? 0);
        for (const samples of [0, 1, 2, 4, 8])
        {
            assert.equal(owner.qualityLevels(f, samples), multisampleQualityLevels(f, samples));
        }
        for (const flags of [0, 1, 2, 4, 8, 15])
        {
            for (const bind of [0, 64])
            {
                const js = textureStorage(f, bind, { compressed: !!(flags & 1),
                    astc: !!(flags & 2), depth32Stencil: !(flags & 4),
                    formatsTier1: !(flags & 8) });
                const code = owner.storage(f, bind, flags);
                assert.equal(spelling(code, flags), js?.format ?? null, `${f}/${bind}/${flags}`);
                if (js)
                {
                    codes.set(code, js.format);
                }
            }
        }
    }
    for (const [code, name] of codes)
    {
        assert.equal(owner.resolvable(code), Number(resolvable(name)));
        for (const tier of [0, 1, 2])
        {
            for (const rg of [0, 1])
            {
                const flags = { formatsTier1: tier === 2 ? undefined : !!tier,
                    rg11b10Renderable: !!rg };
                assert.equal(owner.renderable(code, tier, rg), Number(gpuRenderable(name, flags)));
            }
        }
        for (const [other, format] of codes)
        {
            assert.equal(owner.copyCompatible(code, other), Number(copyCompatible(name, format)));
        }
    }
}

/** @param {number} dim @param {number[]} words @param {number} api */
function descriptor(dim, words, api){
    const start = [0, 1, 4, 7, 5][dim];
    const [Usage, BindFlags, CPUAccessFlags, misc] = words.slice(start);
    const flags = api === 11 ? miscFlagsIn(misc) : { MiscFlags: misc };
    const common = { Usage, BindFlags, CPUAccessFlags, ...flags };
    if (dim === 1)
    {
        return { ...common, ByteWidth: words[0], StructureByteStride: words[5] ?? 0 };
    }
    return { ...common, Width: words[0], Height: dim === 2 ? undefined : words[1],
        Depth: dim === 4 ? words[2] : undefined, MipLevels: words[dim - 1],
        ArraySize: dim === 4 ? undefined : words[dim], Format: words[dim === 2 ? 3 : 4],
        SampleDesc: dim === 3 ? { Count: words[5], Quality: words[6] } : undefined };
}

/** @param {Side} side @param {number} dim @param {number[]} words @param {number} base
 * @param {Initial[]} [given] @returns {Pair | null} */
function make(side, dim, words, base, given = []){
    const { owner, raw, input, initial, device, held, api, write, read, unchanged } = side;
    const desc = descriptor(dim, words, api);
    const method = dim === 1 ? 'CreateBuffer' : `CreateTexture${dim - 1}D`;
    /** @type {{ resource?: Resource | null }} */
    const out = {};
    held.length = 0;
    const hr = device[method](desc, given.length ? given : null, out);
    write(raw, words);
    let at = input;
    given.forEach(({ pSysMem, SysMemPitch, SysMemSlicePitch }, index)=>{
        new Uint8Array(side.run.memory.buffer, at, pSysMem.length).set(pSysMem);
        write(initial + index * 20,
            [at >>> 0, high(at), pSysMem.length, SysMemPitch, SysMemSlicePitch]);
        at += pSysMem.length + 1;
    });
    assert.ok(at <= side.pool);
    const len = words.length * 4;
    assert.equal(owner.descBytes(dim), len);
    const size = owner.required(dim, raw >>> 0, high(raw), len);
    const create = ()=>owner.create(dim, raw >>> 0, high(raw), len, base, size,
        initial >>> 0, high(initial), given.length * 20, given.length);
    if (hr !== 0)
    {
        assert.equal(hr, E_INVALIDARG);
        assert.equal(out.resource, null);
        unchanged(hr | 0, create);
        return null;
    }
    assert.equal(create(), hr, `dimension ${dim}, ${words}`);
    const id = owner.lastId();
    const resource = out.resource;
    assert.ok(resource);
    /** @type {{ desc?: any }} */
    const got = {};
    assert.equal(resource.GetDesc(got), 0);
    const resolved = got.desc;
    const levels = resolved.MipLevels;
    const slices = resolved.ArraySize ?? 1;
    const expectedDesc = words.slice();
    if (dim > 1)
    {
        expectedDesc[dim - 1] = levels;
    }
    else if (api === 11)
    {
        expectedDesc[5] = resolved.StructureByteStride;
    }
    if (api === 11)
    {
        expectedDesc[[0, 4, 7, 10, 8][dim]] = miscFlagsOut(resolved);
    }
    assert.deepEqual(read(id, 0, len), expectedDesc);
    const format = resolved.Format ?? 0;
    const storage = textureStorage(format, resolved.BindFlags);
    const kind = heldKind(resource, { format: storage?.format ?? null, storage }, !!given.length);
    const info = FORMAT_INFO[format];
    let offset = 0;
    for (let index = 0; index < levels * slices; index++)
    {
        const mip = index % levels;
        const w = levelExtent(resolved.Width ?? resolved.ByteWidth, mip);
        const h = levelExtent(resolved.Height ?? 1, mip);
        const z = levelExtent(resolved.Depth ?? 1, mip);
        const { rowPitch, rows } = dim === 1 ? { rowPitch: w, rows: 1 } : formatPitch(format, w, h);
        const result = read(id, 1, owner.layoutBytes, index);
        const start = side.pool + base;
        assert.deepEqual(result.slice(0, 15), [start >>> 0, high(start), size, offset, w, h, z,
            rowPitch, rows, rowPitch * rows, size / slices, levels, slices,
            info?.bytesPerPixel ?? 1, info?.blockEdge ?? 1]);
        assert.equal(spelling(result[16], 0), storage?.format ?? null);
        assert.equal(spelling(result[18], 0), storage?.viewFormats[0] ?? null);
        assert.equal(result[17] !== 0, !!storage?.conversion);
        if (result[17])
        {
            assert.equal(textureStorage(result[17], 0)?.conversion, storage?.conversion);
            assert.notEqual(FORMAT_INFO[result[17]].kind, FORMAT_KIND.TYPELESS);
        }
        assert.deepEqual(result.slice(19), [CLASSES.indexOf(kind), resource.GetUsage(),
            resource.GetEvictionPriority(), resource.refCount, 0, resource.dimension,
            Number(resource.supports(IID.IDXGISurface)), Number([88, 92, 93].includes(format))]);
        offset += rowPitch * rows * z;
    }
    assert.equal(offset, size);
    const actual = side.resident.subarray(base, base + size);
    const expected = held[0] ?? new Uint8Array(size);
    if (given.length)
    {
        assert.equal(held.length, 1);
    }
    assert.deepEqual(actual, expected);
    return { id, resource, actual, expected, dim, levels, slices, size };
}

/** @param {Side} side @param {Pair} pair */
function release(side, pair){
    assert.equal(side.owner.reference(pair.id, 2), pair.resource.release());
    assert.equal(side.owner.children(), side.device.refCount - 1);
}

/** @param {Side} side @param {Pair} pair @param {number} kind @param {number[]} [words] */
function makeView(side, pair, kind, words){
    const { owner, raw, api, write, read, unchanged, device } = side;
    const { id, resource } = pair;
    const name = kind === 8 ? 'SHADER_RESOURCE' : kind === 32 ? 'RENDER_TARGET'
        : kind === 64 ? 'DEPTH_STENCIL' : 'UNORDERED_ACCESS';
    const union = VIEW_UNION[name + (api === 11 && (kind === 8 || kind === 64) ? '11' : '')];
    assert.equal(owner.descBytes(kind), union.size);
    const bytes = new Uint8Array(union.size);
    const port = portOver(bytes);
    if (words)
    {
        new Uint32Array(bytes.buffer).set(words);
        write(raw, [...new Uint32Array(bytes.buffer)]);
    }
    const desc = words ? readViewDesc(port, 0, union) : null;
    const method = kind === 8 ? 'CreateShaderResourceView' : kind === 32 ? 'CreateRenderTargetView'
        : kind === 64 ? 'CreateDepthStencilView' : 'CreateUnorderedAccessView';
    /** @type {{ view?: View | null }} */
    const out = {};
    const before = resource.refCount;
    const hr = device[method](resource, desc, out);
    const call = ()=>words ? owner.view(id, kind, raw >>> 0, high(raw), union.size)
        : owner.view(id, kind);
    if (hr !== 0)
    {
        assert.equal(hr, E_INVALIDARG);
        assert.equal(out.view, null);
        unchanged(hr | 0, call);
        return null;
    }
    assert.equal(call(), hr);
    assert.ok(out.view);
    const view = owner.lastId();
    assert.notEqual(view, id);
    assert.equal(resource.refCount, before);
    assert.equal(read(id, 1, owner.layoutBytes)[22], before);
    assert.equal(owner.children(), device.refCount - 1);
    /** @type {{ desc?: any }} */
    const got = {};
    assert.equal(out.view.GetDesc(got), 0);
    writeViewDesc(port, 0, union, got.desc);
    assert.deepEqual(read(view, 0, union.size), [...new Uint32Array(bytes.buffer)]);
    const range = out.view.range;
    const answer = read(view, 2, owner.rangeBytes);
    assert.deepEqual(answer.slice(0, 9), [id, kind, range?.mip ?? 0, range?.levels ?? 0,
        range?.first ?? got.desc.FirstElement, range?.count ?? got.desc.NumElements,
        got.desc.elementBytes ?? 0, out.view.refCount, 0]);
    const storage = textureStorage(resource.desc.Format, resource.desc.BindFlags);
    if (storage)
    {
        const chosen = viewFormatOf(storage, got.desc.Format);
        assert.equal(spelling(answer[9], 0), chosen.format ?? null);
        assert.equal(answer[10], chosen.aspect === 'depth-only' ? 1
            : chosen.aspect === 'stencil-only' ? 2 : 0);
        assert.equal(answer[11], Number(chosen.reinterpreted));
    }
    return { id: view, js: out.view };
}

/** @param {Side} side */
function views(side){
    const { owner, api, level, unchanged } = side;
    const cube = api === 11 && level >= 0xa100 ? 13 : 6;
    /** @type {[number, number[], number, (number[] | undefined)[]][]} */
    const cases = [
        [2, [17, 0, 5, 28, 0, 40, 0, 0], 8, [undefined, [0, 3, 1, -1, 2, -1],
            [0, 3, 0, 0, 1, 1], [29, 2, 0, 1], [28, 5, 1, 1, 1, 1]]],
        [3, [8, 8, 0, cube, 27, 1, 0, 0, 40, 0, 4], 8, [undefined,
            [29, 9, 0, -1], [28, 10, 1, -1, 1, -1], [28, 10, 1, -1, 2, 2],
            [30, 5, 1, 1, 0, -1], [27, 9, 0, -1], [0, 5, 1, 1, 0, 1]]],
        [3, [7, 5, 1, 1, 44, 1, 0, 0, 72, 0, 0], 64, [undefined,
            api === 11 ? [45, 3, 3, 0] : [45, 3, 0], [45, 7, 0], [40, 3, 0]]],
        [3, [7, 5, 1, 1, 44, 1, 0, 0, 72, 0, 0], 8,
            [[46, 4, 0, 1], [47, 4, 0, 1], [0, 4, 0, 1]]],
        [3, [7, 5, 1, 1, 28, 4, 0, 0, 40, 0, 0], 32,
            [undefined, [0, 4, 0], [0, 6, 123, 123], [0, 7, 0, -1]]],
        [4, [9, 8, 11, 0, 28, 0, 40, 0, 0], 32, [undefined,
            [0, 8, 1, 1, -1], [28, 8, 2, 2, 1], [28, 8, 0, 0, 0]]],
        [4, [7, 6, 5, 0, 28, 0, 40, 0, 0], 8, [undefined, [28, 8, 2, -1]]],
        [1, api === 11 ? [96, 0, 8, 0, 0, 24] : [96, 0, 8, 0, 0], 8,
            [undefined, [28, 1, 0, 24], [28, 1, 1, 24], [27, 1, 0, 24], [28, 1, -1, 1]]],
    ];
    if (api === 11)
    {
        cases.push([1, [96, 0, 8, 0, 32, 0], 8,
            [[39, 11, 3, 21, 1], [39, 11, 3, 22, 1], [39, 11, 3, 21, 0]]]);
        cases.push([1, [96, 0, 8, 0, 64, 12], 8,
            [undefined, [0, 1, 2, 6], [28, 1, 0, 8]]]);
        if (level >= 0xb000)
        {
            cases.push([1, [96, 0, 136, 0, 64, 12], 128, [undefined, [0, 1, 0, 8, 2]]]);
        }
    }
    let accepted = 0;
    let refused = 0;
    for (const [dim, words, kind, requests] of cases)
    {
        const pair = make(side, dim, words, 0);
        assert.ok(pair);
        for (const request of requests)
        {
            const v = makeView(side, pair, kind, request);
            if (v)
            {
                accepted++;
                assert.equal(owner.reference(v.id, 2), v.js.release());
                unchanged(ARG, ()=>owner.reference(v.id, 1));
            }
            else
            {
                refused++;
            }
        }
        release(side, pair);
    }
    assert.ok(accepted >= 10 && refused >= 10);
}

/** @param {Side} side */
function cubeFaces(side){
    const { owner, read, api, level } = side;
    if (api !== 11 || level < 0xa100)
    {
        return;
    }
    const pair = make(side, 3, [4, 4, 0, 12, 28, 1, 0, 0, 8, 0, 4], 0);
    assert.ok(pair);
    const all = makeView(side, pair, 8);
    assert.ok(all);
    assert.deepEqual(read(all.id, 0, owner.descBytes(8)), [28, 10, 0, 3, 0, 2]);
    assert.deepEqual(read(all.id, 2, owner.rangeBytes).slice(2, 6), [0, 3, 0, 12]);
    // Starting at face 1 leaves one whole cube. At face 7 only five faces remain.
    const one = makeView(side, pair, 8, [28, 10, 0, -1, 1, -1]);
    assert.ok(one);
    assert.deepEqual(read(one.id, 0, owner.descBytes(8)), [28, 10, 0, 3, 1, 1]);
    assert.deepEqual(read(one.id, 2, owner.rangeBytes).slice(2, 6), [0, 3, 1, 6]);
    assert.equal(makeView(side, pair, 8, [28, 10, 0, -1, 7, -1]), null);
    assert.equal(owner.reference(one.id, 2), one.js.release());
    assert.equal(owner.reference(all.id, 2), all.js.release());
    release(side, pair);
}

/** @param {Side} side */
function lifetime(side){
    const { owner, read, unchanged, device } = side;
    const pair = make(side, 3, [5, 7, 1, 1, 28, 1, 0, 0, 40, 0, 0], 7);
    assert.ok(pair);
    const { id, resource, size } = pair;
    const kind = read(id, 1, owner.layoutBytes)[19];
    const v = makeView(side, pair, 32);
    assert.ok(v);
    resource.SetEvictionPriority(0xfedcba98);
    assert.equal(owner.setPriority(id, 0xfedcba98), 0);
    assert.equal(read(id, 1, owner.layoutBytes)[21], resource.GetEvictionPriority());
    assert.equal(owner.reference(id, 1), resource.addRef());
    release(side, pair);
    release(side, pair);
    assert.equal(owner.held(kind, 0), 1);
    assert.equal(owner.held(kind, 1), size);
    assert.ok(owner.held(kind, 2) >= size);
    unchanged(0, ()=>owner.reference(id, 2));
    /** @type {{ resource?: Resource }} */
    const got = {};
    assert.equal(v.js.GetResource(got), 0);
    assert.equal(got.resource, resource);
    assert.equal(owner.reference(v.id, 5), id);
    assert.equal(read(id, 1, owner.layoutBytes)[22], resource.refCount);
    assert.equal(owner.children(), device.refCount - 1);
    v.js.bound = 1;
    assert.equal(owner.reference(v.id, 3), 1);
    assert.equal(owner.reference(v.id, 2), v.js.release());
    release(side, pair);
    assert.equal(owner.held(kind, 1), size);
    v.js.bound = 0;
    v.js.unbound();
    assert.equal(owner.reference(v.id, 4), 0);
    assert.equal(owner.held(kind, 0), 0);
    assert.equal(owner.held(kind, 1), 0);
    unchanged(ARG, ()=>owner.reference(id, 1));
    unchanged(ARG, ()=>owner.reference(v.id, 5));
}

/** @param {Side} side @param {Box | null} bounds */
function placeBox(side, bounds){
    if (!bounds)
    {
        return 0;
    }
    side.write(side.box, [bounds.left, bounds.top, bounds.front, bounds.right,
        bounds.bottom, bounds.back]);
    return side.box;
}

/** @param {Side} side @param {Pair} pair @param {number} index @param {Box | null} bounds
 * @param {Uint8Array} bytes @param {number} pitch @param {number} slice */
function update(side, pair, index, bounds, bytes, pitch, slice, refused = false){
    const { input, owner, unchanged, device } = side;
    const b = placeBox(side, bounds);
    const n = b ? 24 : 0;
    const target = new Uint8Array(side.run.memory.buffer, input, bytes.length);
    target.set(bytes);
    /** @param {number} length */
    const call = length=>owner.update(pair.id, index, b >>> 0, high(b), n, input >>> 0,
        high(input), length, pitch, slice);
    if (refused)
    {
        unchanged(ARG, ()=>call(bytes.length));
    }
    else
    {
        const length = owner.updateBytes(pair.id, index, b >>> 0, high(b), n, pitch, slice);
        assert.ok(length <= bytes.length);
        if (length)
        {
            unchanged(6, ()=>call(length - 1));
        }
        assert.equal(call(length), 0);
    }
    assert.equal(device.UpdateSubresource(pair.resource, index, bounds, bytes, pitch, slice),
        undefined);
    assert.deepEqual(pair.actual, pair.expected);
    assert.deepEqual(target, bytes);
}

/** @param {Side} side @param {Pair} dst @param {number} to @param {number} x
 * @param {number} y @param {number} z @param {Pair} src @param {number} from
 * @param {Box | null} bounds */
function region(side, dst, to, x, y, z, src, from, bounds, refused = false){
    const b = placeBox(side, bounds);
    const call = ()=>side.owner.copyRegion(dst.id, to, x, y, z, src.id, from, b >>> 0,
        high(b), b ? 24 : 0);
    if (refused)
    {
        side.unchanged(ARG, call);
    }
    else
    {
        assert.equal(call(), 0);
    }
    assert.equal(side.device.CopySubresourceRegion(dst.resource, to, x, y, z, src.resource,
        from, bounds), undefined);
    assert.deepEqual(dst.actual, dst.expected);
    assert.deepEqual(src.actual, src.expected);
}

/** @param {Side} side @param {Pair} dst @param {Pair} src */
function whole(side, dst, src, refused = false){
    const call = ()=>side.owner.copyResource(dst.id, src.id);
    if (refused)
    {
        side.unchanged(ARG, call);
    }
    else
    {
        assert.equal(call(), 0);
    }
    assert.equal(side.device.CopyResource(dst.resource, src.resource), undefined);
    assert.deepEqual(dst.actual, dst.expected);
    assert.deepEqual(src.actual, src.expected);
}

/** @param {Side} side @param {number} seed */
function program(side, seed){
    const pick = random(0xb10c * seed + side.level);
    const dim = 1 + (seed - 1) % 4;
    const w = 5 + pick(9);
    const h = dim >= 3 ? 5 + pick(7) : 1;
    const z = dim === 4 ? 2 + pick(3) : 1;
    const slices = dim === 4 || dim === 1 ? 1 : 2;
    const formatsOfLevel = [28, 61, 71, 77, 80, 84, 6, 65, 87, 27, 74, 56];
    if (side.level >= 0xb000)
    {
        formatsOfLevel.push(95, 98);
    }
    const f = formatsOfLevel[Math.floor((seed - 1) / 4) % formatsOfLevel.length];
    const levels = dim === 1 ? 1 : fullMipChainLength(w, h, z);
    const words = dim === 1 ? [w, 0, 8, 0, 0] : dim === 2 ? [w, 0, slices, f, 0, 8, 0, 0]
        : dim === 3 ? [w, h, 0, slices, f, 1, 0, 0, 8, 0, 0] : [w, h, z, 0, f, 0, 8, 0, 0];
    if (dim === 1 && side.api === 11)
    {
        words.push(24);
    }
    /** @param {number} n */
    const bytes = n=>Uint8Array.from({ length: n }, ()=>pick(256));
    function given(){
        return Array.from({ length: levels * slices }, (_, i)=>{
            const m = i % levels;
            const { rowPitch, rows } = dim === 1 ? { rowPitch: w, rows: 1 }
                : formatPitch(f, levelExtent(w, m), levelExtent(h, m));
            const depth = levelExtent(z, m);
            const pitch = rowPitch + pick(8);
            const slice = pitch * rows + pick(9);
            const length = (depth - 1) * slice + (rows - 1) * pitch + rowPitch;
            return { pSysMem: bytes(length), SysMemPitch: pitch, SysMemSlicePitch: slice };
        });
    }
    const a = make(side, dim, words, 1, given());
    const b = make(side, dim, words, 16385, given());
    assert.ok(a && b);
    assert.ok(a.size < 16384);
    const guard = side.resident.slice();
    for (let turn = 0; turn < 16; turn++)
    {
        const dst = pick(2) ? a : b;
        const src = dst === a ? b : a;
        const index = pick(levels * slices);
        const mip = index % levels;
        const width = levelExtent(w, mip);
        const height = levelExtent(h, mip);
        const depth = levelExtent(z, mip);
        const left = pick(width);
        const top = pick(height);
        const front = pick(depth);
        const box = { left, top, front, right: left + 1 + pick(width - left),
            bottom: top + 1 + pick(height - top), back: front + 1 + pick(depth - front) };
        if (turn % 4 === 0)
        {
            whole(side, dst, src);
        }
        else if (turn % 4 === 1)
        {
            const to = pick(levels * slices);
            region(side, dst, to, pick(width), pick(height), pick(depth),
                turn === 5 && index !== to ? dst : src, index, pick(2) ? box : null);
        }
        else
        {
            const pitch = turn % 3 ? 16 * width + pick(12) : 0;
            const slice = turn % 5 ? (16 * width + 12) * height + 3 : 0;
            update(side, dst, index, turn % 2 ? box : null, bytes(12288), pitch, slice);
        }
        assert.deepEqual(a.actual, a.expected, `seed ${seed}, call ${turn}, first`);
        assert.deepEqual(b.actual, b.expected, `seed ${seed}, call ${turn}, second`);
        guard.set(a.expected, 1);
        guard.set(b.expected, 16385);
        assert.deepEqual(side.resident, guard);
    }
    release(side, a);
    release(side, b);
    side.unchanged(ARG, ()=>side.owner.reference(a.id, 1));
}

/** @param {number} n */
function initialBytes(n){
    return [{ pSysMem: Uint8Array.from({ length: n }, (_, i)=>i * 13 + 19),
        SysMemPitch: 0, SysMemSlicePitch: 0 }];
}

/** @param {Side} side */
function zeroPitches(side){
    const { owner, raw, read } = side;
    const bytes = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
    const initial = [{ pSysMem: bytes, SysMemPitch: 0, SysMemSlicePitch: 0 }];
    // On memory64 the second plane starts above 4 GiB.
    const pair = make(side, 4, [2, 2, 2, 1, 61, 0, 8, 0, 0], 40, initial);
    assert.ok(pair);
    assert.equal(owner.required(4, raw >>> 0, high(raw), owner.descBytes(4), 0, 0, 0), 8);
    assert.deepEqual(read(pair.id, 1, owner.layoutBytes).slice(4, 10), [2, 2, 2, 2, 2, 4]);
    assert.deepEqual(pair.actual, bytes);
    assert.equal(owner.updateBytes(pair.id, 0, 0, 0, 0, 0, 0), 2);
    update(side, pair, 0, null, bytes, 0, 0);
    assert.deepEqual(pair.actual, Uint8Array.of(1, 2, 1, 2, 1, 2, 1, 2));
    release(side, pair);
}

/** @param {Side} side */
function edges(side){
    const { api, level, owner, device, reports } = side;
    const bc = make(side, 3, [9, 7, 1, 1, 70, 1, 0, 0, 8, 0, 0], 0, initialBytes(48));
    const texels = make(side, 3, [3, 2, 1, 1, 10, 1, 0, 0, 8, 0, 0], 100, initialBytes(48));
    const volume = make(side, 4, [9, 7, 3, 1, 71, 0, 8, 0, 0], 200, initialBytes(144));
    const other = make(side, 3, [8, 7, 1, 1, 71, 1, 0, 0, 8, 0, 0], 400, initialBytes(32));
    const fixed = make(side, 3, [9, 7, 1, 1, 71, 1, 0, 1, 8, 0, 0], 500, initialBytes(48));
    assert.ok(bc && texels && volume && other && fixed);
    const box = { left: 3, top: 4, front: 0, right: 9, bottom: 7, back: 1 };
    const source = new Uint8Array(64).fill(0x5d);
    update(side, bc, 0, box, source, 31, 0);
    update(side, volume, 0, null, source, 0, 0);
    region(side, volume, 0, 4, 0, 1, bc, 0, box);
    region(side, other, 0, 3, 4, 0, volume, 0, { ...box, front: 1, back: 4, right: 50 });
    region(side, texels, 0, 0, 0, 0, bc, 0, box, level < 0xa100);
    whole(side, bc, texels, level < 0xa100);
    whole(side, bc, other, true);
    whole(side, fixed, bc, true);
    whole(side, volume, bc, true);
    whole(side, other, other, true);
    region(side, bc, 0, 0, 0, 0, bc, 0, box, true);
    update(side, fixed, 0, null, source, 24, 0, true);
    update(side, bc, 1, box, source, 24, 0, true);
    update(side, bc, 0, { ...box, right: 10 }, source, 24, 0, true);
    update(side, bc, 0, { ...box, back: 0 }, source, 24, 0);
    assert.ok(reports.some(line=>line.includes('immutable')));
    assert.ok(reports.some(line=>line.includes('box past')));
    assert.ok(reports.some(line=>line.includes('itself')));
    // Give the existing Rust decoder one resident, typeless subresource by its resolved type.
    const g = side.read(bc.id, 1, owner.layoutBytes);
    const blocks = createBlocks(side.run);
    try
    {
        const out = side.input;
        assert.equal(g[17], 71);
        assert.equal(blocks.convert(g[17], 0, g[4], g[5], g[0], g[1], g[2], g[7],
            out >>> 0, high(out), 9 * 7 * 4, 0), 0);
        assert.deepEqual(new Uint8Array(side.run.memory.buffer, out, 9 * 7 * 4),
            convertTexels('bc1', bc.expected, 9, 7));
    }
    finally
    {
        blocks.release();
    }
    for (const pair of [bc, texels, volume, other, fixed])
    {
        release(side, pair);
    }
    const shared = make(side, 2, [7, 1, 1, 67, 0, 8, 0, 0], 0, initialBytes(28));
    const word = make(side, 2, [7, 1, 1, 42, 0, 8, 0, 0], 40, initialBytes(28));
    assert.ok(shared && word);
    update(side, word, 0, null, source, 0, 0);
    whole(side, shared, word, api !== 11);
    release(side, shared);
    release(side, word);
    const mip = make(side, 3, [9, 7, 0, 2, 28, 1, 0, 0, 40, 0, 1], 0, initialBytes(252));
    assert.ok(mip);
    const srv = makeView(side, mip, 8, [28, 5, 0, -1, 0, 1]);
    assert.ok(srv);
    assert.equal(device.GenerateMips(srv.js), undefined);
    assert.equal(owner.generateMips(srv.id), 0);
    assert.deepEqual(mip.actual, mip.expected);
    assert.equal(owner.reference(srv.id, 2), srv.js.release());
    release(side, mip);
    const narrow = make(side, 2, [5, 0, 1, 61, 0, 40, 0, 1], 0, initialBytes(5));
    assert.ok(narrow);
    const unsupported = makeView(side, narrow, 8);
    assert.ok(unsupported);
    const before = side.table.slice();
    assert.throws(()=>owner.generateMips(unsupported.id), /Unsupported Direct3D mip/);
    assert.deepEqual(side.table, before);
    assert.equal(owner.reference(unsupported.id, 2), unsupported.js.release());
    release(side, narrow);
}

/** @param {Side} side */
function creation(side){
    const { api, level, owner } = side;
    const pick = random(level + api);
    for (const key of Object.keys(FORMAT_INFO))
    {
        const format = Number(key);
        const pair = make(side, 3, [5, 3, 0, 1, format, 1, 0, 0, 8, 0, 0], 43);
        if (pair)
        {
            const v = makeView(side, pair, 8);
            if (v)
            {
                assert.equal(owner.reference(v.id, 2), v.js.release());
            }
            release(side, pair);
        }
    }
    let refused = 0;
    let made = 0;
    for (let i = 0; i < 128; i++)
    {
        const dim = 1 + i % 4;
        const f = [28, 27, 44, 45, 54, 66, 70, 89, 95, 98, 91, 61][pick(12)];
        const usage = pick(4);
        const cpu = [0, 0, 0x10000, 0x20000][usage];
        const bind = [0, 8, 32, 64, 72, 128, 40, 4][pick(8)];
        const misc = [0, 0, 1, 4, 0x20, 0x80, 0x800][pick(7)];
        const tail = [usage, bind, cpu, misc];
        const words = dim === 1 ? [i + 1, ...tail] : dim === 2 ? [7, 0, 2, f, ...tail]
            : dim === 3 ? [7, 3, 1, 1, f, 1, 0, ...tail] : [5, 6, 3, 2, f, ...tail];
        if (dim === 1 && api === 11)
        {
            words.push(pick(8) * 4);
        }
        const pair = make(side, dim, words, 32);
        if (pair)
        {
            made++;
            release(side, pair);
        }
        else
        {
            refused++;
        }
    }
    assert.ok(made > 0 && refused > 0);
    for (const [samples, quality, count, mips] of [[4, 1, 1, 1], [4, 0, 2, 1],
        [4, 0, 1, 2], [4, 0xffffffff, 1, 1], [0, 0, 1, 1], [1, 0, 1, 12]])
    {
        const words = [3, 2, mips, count, 28, samples, quality, 0, 32, 0, 0];
        const pair = make(side, 3, words, 0);
        if (pair)
        {
            release(side, pair);
        }
    }
    if (api === 11)
    {
        for (const stride of [0, 2, 6, 12, 16, 20, 4096])
        {
            const pair = make(side, 1, [96, 0, 8, 0, 64, stride], 0);
            if (pair)
            {
                release(side, pair);
            }
        }
    }
    assert.equal(owner.children(), 0);
}

/** @param {Side} side */
function retries(side){
    const { raw, input, output, initial, box, pool, owner, write, read, unchanged, table } = side;
    const kernel = /** @type {import('./resources.js').Kernel} */ (/** @type {unknown} */ (
        rustModule(side.run.memory, RESOURCES_32, RESOURCES_64)));
    assert.equal(kernel.room_bytes(12), table.length);
    assert.equal(kernel.room_bytes(0), 0);
    assert.equal(kernel.room_bytes(0xffffffff), 0);
    unchanged(-3, ()=>kernel.open(owner.word, table.length, 0, side.api, side.level,
        0, pool >>> 0, high(pool), SIZE));
    unchanged(-3, ()=>kernel.open(owner.word, table.length - 1, 12, side.api, side.level,
        0, pool >>> 0, high(pool), SIZE));
    unchanged(-3, ()=>kernel.open(owner.word, table.length, 12, side.api, side.level,
        0, owner.word * 4, 0, SIZE));
    unchanged(-3, ()=>kernel.reference(0xffffffff, 1, 1));
    table[0] ^= 1;
    unchanged(-3, ()=>owner.create(2, raw >>> 0, high(raw), 32, 0, 8));
    table[0] ^= 1;
    const first = owner.lastId();
    for (const [width, slices] of [[0, 1], [4, 0]])
    {
        assert.equal(make(side, 2, [width, 0, slices, 61, 0, 8, 0, 0], 0), null);
        assert.equal(owner.required(2, raw >>> 0, high(raw), owner.descBytes(2), 0), 0);
    }
    write(raw, [4, 0, 0xffffffff, 61, 0, 8, 0, 0]);
    assert.equal(owner.required(2, raw >>> 0, high(raw), owner.descBytes(2)), 0);
    unchanged(E_OUTOFMEMORY | 0, ()=>owner.create(2, raw >>> 0, high(raw), 32, 0, SIZE));
    write(raw, [7, 5, 3, 2, 28, 0, 8, 0, 0]);
    const size = owner.required(4, raw >>> 0, high(raw), 36);
    assert.equal(size, 444);
    const need = owner.required(4, raw >>> 0, high(raw), 36, 0, 31, 170);
    assert.equal(need, 492);
    const next = input + 600;
    write(initial, [input >>> 0, high(input), need, 31, 170, next >>> 0, high(next), 23, 0, 0]);
    /** @param {number} capacity */
    const call = (capacity, n = 36, ready = 40)=>owner.create(4, raw >>> 0, high(raw), n,
        2, capacity, initial >>> 0, high(initial), ready, 2);
    unchanged(2, ()=>call(size, 35));
    unchanged(5, ()=>call(size, 36, 39));
    unchanged(1, ()=>call(size - 1));
    unchanged(7, ()=>call(size));
    write(initial + 28, [24]);
    write(initial + 8, [need - 1]);
    unchanged(6, ()=>call(size));
    write(initial + 8, [need]);
    for (const at of [pool, raw, initial, owner.word * 4, side.run.memory.buffer.byteLength - 1])
    {
        write(initial + 20, [at >>> 0, high(at)]);
        unchanged(-2, ()=>call(size));
    }
    write(initial + 20, [0, 0]);
    unchanged(ARG, ()=>call(size));
    write(initial + 20, [next >>> 0, high(next)]);
    write(initial + 12, [0xffffffff, 0xffffffff]);
    unchanged(-2, ()=>call(size));
    write(initial + 12, [31, 170]);
    assert.equal(owner.lastId(), first);
    assert.equal(call(size), 0);
    const id = owner.lastId();
    assert.equal(id, first + 1);
    const bytes = side.resident.subarray(2, 2 + size);
    const buffer = side.run.memory.buffer;
    // The last word changed by publishing this sole resource seals its record.
    let last = table.length - 1;
    while (last > 0 && !table[last])
    {
        last--;
    }
    assert.ok(last > 0);
    table[last] ^= 1;
    unchanged(ARG, ()=>owner.setPriority(id, 1));
    unchanged(ARG, ()=>owner.update(id, 1, 0, 0, 0, input >>> 0, high(input), 24, 12, 0));
    table[last] ^= 1;
    for (let z = 0; z < 3; z++)
    {
        for (let y = 0; y < 5; y++)
        {
            const offset = z * 140 + y * 28;
            assert.deepEqual(bytes.subarray(offset, offset + 28),
                new Uint8Array(buffer, input + z * 170 + y * 31, 28));
        }
    }
    assert.deepEqual(bytes.subarray(420), new Uint8Array(buffer, next, 24));
    unchanged(-2, ()=>call(size));
    unchanged(-2, ()=>owner.create(4, raw >>> 0, high(raw), 36, SIZE - 2, 50));
    unchanged(-2, ()=>owner.create(4, raw >>> 0, high(raw), 36, 1024, size,
        raw >>> 0, high(raw), 40, 2));
    unchanged(4, ()=>owner.describe(id, 1, 1, output >>> 0, high(output), owner.layoutBytes - 1));
    assert.deepEqual(read(id, 1, owner.layoutBytes, 1).slice(3, 10), [420, 3, 2, 1, 12, 2, 24]);
    unchanged(ARG, ()=>owner.describe(id, 1, 2, output >>> 0, high(output), owner.layoutBytes));
    write(box, [0, 0, 0, 3, 2, 1]);
    /** @param {number} at */
    const updateFrom = (at, n = 24, pitch = 12)=>owner.update(id, 1, box >>> 0, high(box), 24,
        at >>> 0, high(at), n, pitch, 0);
    for (const at of [pool - 23, pool + SIZE - 1, owner.word * 4 - 20,
        owner.word * 4 + table.length - 1, box + 19, buffer.byteLength - 8, input + 2 * HIGH])
    {
        unchanged(-2, ()=>updateFrom(at));
    }
    unchanged(-2, ()=>owner.update(id, 1, 0, 0, 0, -8, -1, 24, 0, 0));
    unchanged(-2, ()=>owner.describe(id, 0, 0, pool >>> 0, high(pool), 48));
    unchanged(-2, ()=>updateFrom(input, 24, 0xffffffff));
    assert.equal(owner.updateBytes(id, 1, 0, 0, 0, 0xffffffff, 0), 0);
    assert.equal(owner.updateBytes(id, 1, 0, 0, 0, 0x80000000, 0), 0x8000000c);
    unchanged(3, ()=>owner.update(id, 1, box >>> 0, high(box), 23, input >>> 0, high(input),
        24, 12, 0));
    unchanged(6, ()=>updateFrom(input, 23));
    assert.equal(updateFrom(input), 0);
    assert.deepEqual(bytes.subarray(420), new Uint8Array(buffer, input, 24));
    // The source is wholly above 4 GiB on the wide run, with an unaligned low half.
    new Uint8Array(buffer, output, 24).fill(0x36);
    assert.equal(updateFrom(output), 0);
    assert.deepEqual(bytes.subarray(420), new Uint8Array(24).fill(0x36));
    unchanged(3, ()=>owner.copyRegion(id, 1, 0, 0, 0, id, 0, box >>> 0, high(box), 23));
    assert.equal(owner.copyRegion(id, 1, 0, 0, 0, id, 0, box >>> 0, high(box), 24), 0);
    assert.deepEqual(bytes.subarray(420, 432), bytes.subarray(0, 12));
    assert.deepEqual(bytes.subarray(432), bytes.subarray(28, 40));
    write(raw, [28, 8, 0, -1, 0, 0]);
    unchanged(2, ()=>owner.view(id, 8, raw >>> 0, high(raw), 23));
    unchanged(-2, ()=>owner.view(id, 8, pool >>> 0, high(pool), 24));
    const viewIds = [];
    for (let i = 0; i < 11; i++)
    {
        assert.equal(owner.view(id, 8, raw >>> 0, high(raw), 24), 0);
        viewIds.push(owner.lastId());
    }
    unchanged(E_OUTOFMEMORY | 0, ()=>owner.view(id, 8));
    const retired = viewIds[0];
    assert.equal(owner.reference(retired, 2), 0);
    assert.equal(owner.view(id, 8), 0);
    unchanged(ARG, ()=>owner.reference(retired, 1));
    viewIds[0] = owner.lastId();
    for (const v of viewIds)
    {
        assert.equal(owner.reference(v, 2), 0);
    }
    assert.equal(owner.reference(id, 2), 0);
    write(raw, [16384, 16384, 1, 1, 2, 1, 0, 0, 0, 0, 0]);
    unchanged(side.level === 0xb000 ? E_OUTOFMEMORY | 0 : ARG,
        ()=>owner.create(3, raw >>> 0, high(raw), 44, 0, SIZE));
}

for (const address of ['i32', 'i64'])
{
    test(`D3D10 and D3D11 resources in Cellar ${address}, resident operations and retries`,
        async t=>{
            const wide = address === 'i64';
            const run = await createMemory({ memory: { hot: 32 << 20, reserve: wide ? HIGH : 0 } });
            assert.equal(run.address, address);
            const near = run.place(SIZE * 4, { name: 'test' });
            try
            {
                if (wide)
                {
                    const far = run.place(HIGH - 65536, { reaching: true });
                    run.reach(far, HIGH - far - 65536, HIGH - far + 65536);
                }
                const pool = wide ? HIGH - 43 : near + SIZE + 7;
                for (const [api, level] of [[10, 0xa000], [11, 0xa100], [11, 0xb000]])
                {
                    const side = harness(run, pool, api, level);
                    const { owner, table } = side;
                    try
                    {
                        formats(owner);
                        creation(side);
                        views(side);
                        cubeFaces(side);
                        lifetime(side);
                        zeroPitches(side);
                        edges(side);
                        for (let seed = 1; seed <= 56; seed++)
                        {
                            program(side, seed);
                        }
                        retries(side);
                        assert.equal(owner.children(), 0);
                        assert.equal(side.device.release(), 0);
                        t.diagnostic(`D3D${api} level ${level.toString(16)}, 56 seeded programs`);
                    }
                    finally
                    {
                        owner.dispose();
                    }
                    const saved = owner.reference;
                    const next = createResources(run, { slots: 12, pool, size: SIZE, api, level });
                    try
                    {
                        const before = table.slice();
                        owner.dispose();
                        assert.equal(saved(1, 1), -3);
                        assert.equal(owner.word, 0);
                        assert.deepEqual(table, before);
                    }
                    finally
                    {
                        next.dispose();
                    }
                }
            }
            finally
            {
                run.give(near);
                run.close();
            }
        });
}
