/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate for BC1, BC2 and BC3 textures kept as ASTC's blocks on a device with no BC: seeded
 * programs of Direct3D 11 - textures of chains and arrays given whole, in part or not at all,
 * copied between, into texels as big as a block and back, read through a staging texture, drawn
 * with - run on a device with BC and on one with ASTC. Every byte read back must be the same, and
 * each texture drawn with must hold the same blocks as ASTC's, or their texels where a BC1 has its
 * fourth colour.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { testScratch } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { decodeS3tc } from '../../media/internal/s3tc.js';
import { D3D10_BIND, D3D10_CPU_ACCESS, D3D10_MAP, D3D10_RESOURCE_MISC, D3D10_USAGE,
    D3D_FEATURE_LEVEL, DXGI_FORMAT, S_OK } from './constants.js';
import { D3D11CreateDevice } from './device.js';
import { RESOURCE_DIMENSION, RETURN_TYPE } from './sm4.js';
import { SHADER_KIND, SYSTEM_VALUE } from './dxbc.js';
import { assemble, dclOutput, dclResource, dclTemps, l, ld, mov, o, passThroughVertexShader, r, ret,
    t } from './shader-fixtures.js';
import { createBackend } from '../webgpu/backend.js';
import { BLOCK_BYTES, blocksToAstc } from '../webgpu/internal/astc.js';
import { decodeAstc } from '../webgpu/internal/astc-decode.fixture.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';

/** @typedef {import('../webgpu/internal/astc.js').BlockKind} BlockKind */

/** @param {number} seed @returns {(below: number) => number} */
const random = seed=>below=>{
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) % below;
};

const { BC1_UNORM, BC1_UNORM_SRGB, BC1_TYPELESS, BC2_UNORM, BC2_TYPELESS, BC3_UNORM,
    BC3_UNORM_SRGB, BC3_TYPELESS, R32G32B32A32_UINT } = DXGI_FORMAT;
/** The formats of a program's textures, what each is viewed as, and its blocks. */
const FORMATS = /** @type {{ format: number, view: number, kind: BlockKind }[]} */ ([
    { format: BC1_UNORM, view: BC1_UNORM, kind: 'dxt1' },
    { format: BC1_TYPELESS, view: BC1_UNORM_SRGB, kind: 'dxt1' },
    { format: BC2_UNORM, view: BC2_UNORM, kind: 'dxt3' },
    { format: BC2_TYPELESS, view: BC2_UNORM, kind: 'dxt3' },
    { format: BC3_UNORM_SRGB, view: BC3_UNORM_SRGB, kind: 'dxt5' },
    { format: BC3_TYPELESS, view: BC3_UNORM, kind: 'dxt5' },
]);

const DEFAULTS = { MipLevels: 1, ArraySize: 1, SampleDesc: { Count: 1, Quality: 0 },
    Usage: D3D10_USAGE.DEFAULT, BindFlags: D3D10_BIND.SHADER_RESOURCE, CPUAccessFlags: 0,
    MiscFlags: 0 };

/**
 * A device over a fake GPU with a target and shaders bound, and its calls.
 *
 * @param {'bc' | 'astc'} family
 */
function machine(family){
    const gpu = createFakeDevice({ features: [`texture-compression-${family}`] });
    /** @type {string[]} */
    const said = [];
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    /** @type {any} */
    const out = { wantDevice: true, wantContext: true };
    assert.equal(D3D11CreateDevice(null, 1, null, 0, [D3D_FEATURE_LEVEL.LEVEL_11_0], out, {
        ...deviceRooms(), backend, createSampler: descriptor=>({ kind: 'sampler', descriptor }),
        divergence: (_, detail)=>said.push(detail),
        compressedTextures: family === 'bc', astcTextures: family === 'astc',
    }), S_OK);
    const { device, context } = out;
    /** What a creation answered. @param {string} call @param {any[]} args */
    const make = (call, ...args)=>{
        /** @type {any} */
        const made = {};
        assert.equal(device[call](...args, made), S_OK, call);
        return made;
    };
    const target = make('CreateTexture2D', { ...DEFAULTS, Width: 8, Height: 8,
        Format: DXGI_FORMAT.R8G8B8A8_UNORM, BindFlags: D3D10_BIND.RENDER_TARGET }, null).resource;
    context.OMSetRenderTargets([make('CreateRenderTargetView', target, null).view], null);
    context.IASetVertexBuffers(0, [make('CreateBuffer', { ByteWidth: 48,
        Usage: D3D10_USAGE.DEFAULT, BindFlags: D3D10_BIND.VERTEX_BUFFER, CPUAccessFlags: 0,
        MiscFlags: 0 }, null).resource], [16], [0]);
    context.IASetInputLayout(make('CreateInputLayout', [{ SemanticName: 'POSITION',
        SemanticIndex: 0, Format: DXGI_FORMAT.R32G32B32A32_FLOAT, InputSlot: 0,
        AlignedByteOffset: 0, InputSlotClass: 0, InstanceDataStepRate: 0 }],
    passThroughVertexShader()).layout);
    context.VSSetShader(make('CreateVertexShader', passThroughVertexShader()).shader);
    context.PSSetShader(make('CreatePixelShader', assemble({
        kind: SHADER_KIND.PIXEL,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [
            dclResource(0, RESOURCE_DIMENSION.TEXTURE2DARRAY, RETURN_TYPE.FLOAT), dclOutput(o(0)),
            dclTemps(1), mov(r(0), l(0, 0, 0, 0)), ld(o(0), r(0), t(0)), ret(),
        ],
    })).shader);
    context.IASetPrimitiveTopology(4);
    context.RSSetViewports([{ TopLeftX: 0, TopLeftY: 0, Width: 8, Height: 8, MinDepth: 0,
        MaxDepth: 1 }]);
    return { gpu, said, device, context, make };
}

/** A view of all of a texture, as an array. @param {ReturnType<typeof machine>} m
 * @param {any} resource @param {number} format */
const viewOver = (m, resource, format)=>m.make('CreateShaderResourceView', resource, {
    Format: format, ViewDimension: 5, MostDetailedMip: 0, MipLevels: resource.desc.MipLevels,
    FirstArraySlice: 0, ArraySize: resource.desc.ArraySize }).view;

/** The GPU's view the last draw read through. @param {ReturnType<typeof machine>} m */
const lastView = m=>m.gpu.of('setBindGroup')
    .flatMap((/** @type {any} */ call)=>call.group.descriptor.entries)
    .map((/** @type {any} */ entry)=>entry.resource)
    .filter((/** @type {any} */ bound)=>/texture2d:(bc|astc|rgba8)/.test(
        bound?.texture?.descriptor.label ?? '')).at(-1);
/** The GPU's texture the last draw read. @param {ReturnType<typeof machine>} m */
const lastRead = m=>lastView(m)?.texture;

/** @param {Uint8Array} bytes */
const digest = bytes=>createHash('sha1').update(bytes).digest('hex').slice(0, 12);

/**
 * One run of a seeded program: what it read, and the texture behind each of its own at the end.
 *
 * @param {number} seed @param {'bc' | 'astc'} family
 */
async function run(seed, family){
    const next = random(seed);
    const m = machine(family);
    const { context } = m;
    /** Blocks, BC1's of four stops but for a few. @param {number} length @param {BlockKind} kind */
    const blocksOf = (length, kind)=>{
        const bytes = Uint8Array.from({ length }, ()=>next(256));
        if (kind !== 'dxt1' || next(16) === 0)
        {
            return bytes;
        }
        for (let at = 0; at < length; at += 8)
        {
            bytes[at + 1] |= 0x80;
            bytes[at + 3] &= 0x7f;
        }
        return bytes;
    };
    const levelBlocks = (/** @type {number} */ side, /** @type {number} */ level)=>
        Math.max(1, Math.ceil((side >> level) / 4));
    const made = Array.from({ length: 6 }, ()=>{
        const one = FORMATS[next(FORMATS.length)];
        const side = 8 << next(3);
        const MipLevels = 1 + next(Math.log2(side) + 1);
        const ArraySize = 1 + next(2);
        const block = BLOCK_BYTES[one.kind];
        const given = next(3) === 0 ? null
            : Array.from({ length: MipLevels * ArraySize }, (_, index)=>{
                const across = levelBlocks(side, index % MipLevels);
                return { pSysMem: blocksOf(across * across * block, one.kind),
                    SysMemPitch: across * block, SysMemSlicePitch: 0 };
            });
        const { resource } = m.make('CreateTexture2D', { ...DEFAULTS, Width: side, Height: side,
            MipLevels, ArraySize, Format: one.format }, given);
        return { ...one, side, block, resource, levels: MipLevels, slices: ArraySize,
            view: viewOver(m, resource, one.view) };
    });
    const texels = m.make('CreateTexture2D', { ...DEFAULTS, Width: 16, Height: 16,
        Format: R32G32B32A32_UINT }, null).resource;
    /** @type {string[]} */
    const read = [];
    const draw = (/** @type {typeof made[number]} */ one)=>{
        context.PSSetShaderResources(0, [one.view]);
        context.Draw(3, 0);
    };
    const settle = async()=>{
        context.Flush();
        await m.device.idle();
    };
    for (let step = 0; step < 40; step++)
    {
        const one = made[next(made.length)];
        const level = next(one.levels);
        const index = next(one.slices) * one.levels + level;
        const across = levelBlocks(one.side, level);
        const act = next(8);
        if (act === 0)
        {
            context.UpdateSubresource(one.resource, index, null,
                blocksOf(across * across * one.block, one.kind), across * one.block, 0);
        }
        else if (act === 1 && one.side >> level >= 4)
        {
            const [left, top] = [next(across), next(across)];
            const [wide, high] = [1 + next(across - left), 1 + next(across - top)];
            context.UpdateSubresource(one.resource, index, { left: left * 4, top: top * 4,
                front: 0, right: (left + wide) * 4, bottom: (top + high) * 4, back: 1 },
            blocksOf(wide * high * one.block, one.kind), wide * one.block, 0);
        }
        else if (act === 2)
        {
            // Of the same level of another, or of another slice of its own.
            const other = made.find(two=>two !== one && two.kind === one.kind
                && two.levels > level && two.side === one.side) ?? one;
            const from = next(other.slices) * other.levels + level;
            if (other !== one || from !== index)
            {
                context.CopySubresourceRegion(one.resource, index, 0, 0, 0, other.resource, from,
                    null);
            }
        }
        else if (act === 3 && one.block === 16 && one.side >> level >= 4)
        {
            // Into texels as big as a block, or out of them.
            const size = Math.min(across, 16);
            if (next(2) === 0)
            {
                context.CopySubresourceRegion(texels, 0, 0, 0, 0, one.resource, index,
                    { left: 0, top: 0, front: 0, right: size * 4, bottom: size * 4, back: 1 });
            }
            else
            {
                context.CopySubresourceRegion(one.resource, index, 0, 0, 0, texels, 0,
                    { left: 0, top: 0, front: 0, right: size, bottom: size, back: 1 });
            }
        }
        else if (act === 4)
        {
            const staging = m.make('CreateTexture2D', { ...DEFAULTS, Width: one.side,
                Height: one.side, MipLevels: one.levels, ArraySize: one.slices,
                Format: one.format, Usage: D3D10_USAGE.STAGING, BindFlags: 0,
                CPUAccessFlags: D3D10_CPU_ACCESS.READ }, null).resource;
            if (next(2) === 0)
            {
                context.CopyResource(staging, one.resource);
            }
            else
            {
                context.CopySubresourceRegion(staging, index, 0, 0, 0, one.resource, index, null);
            }
            /** @type {any} */
            const mapped = {};
            assert.equal(await staging.Map(index, D3D10_MAP.READ, 0, mapped), S_OK);
            read.push(`${step} ${digest(mapped.data)}`);
            staging.Unmap(index);
        }
        else if (act === 5)
        {
            await settle();
        }
        else
        {
            draw(one);
        }
    }
    const held = [];
    for (const one of made)
    {
        draw(one);
        await settle();
        held.push({ ...one, texture: lastRead(m) });
    }
    assert.deepEqual(m.gpu.errors, [], `seed ${seed}, ${family}`);
    assert.deepEqual(m.said, [], `seed ${seed}, ${family}`);
    return { read, held };
}

test('gate: BC1 to BC3 read back the same from a device with ASTC and no BC, and lie there as the'
    + ' same blocks of ASTC\'s', { timeout: 240_000 }, async()=>{
    /** @type {Record<string, number>} */
    const compared = { dxt1: 0, dxt3: 0, dxt5: 0, decoded: 0 };
    let reads = 0;
    for (let seed = 1; seed <= 40; seed++)
    {
        const bc = await run(seed, 'bc');
        const astc = await run(seed, 'astc');
        assert.deepEqual(astc.read, bc.read, `seed ${seed}: the bytes read back`);
        reads += bc.read.length;
        bc.held.forEach(({ kind, texture, levels, slices, side }, at)=>{
            const got = astc.held[at].texture;
            assert.match(texture.format, /^bc/);
            if (!/^astc/.test(got.format))
            {
                assert.deepEqual([kind, /^rgba8unorm/.test(got.format)], ['dxt1', true]);
                for (let index = 0; got.levels && index < levels * slices; index++)
                {
                    const key = `${index % levels}:${Math.floor(index / levels)}`;
                    // One nothing was written into is no block there, but zeros.
                    if (texture.blocks.has(key) && got.levels.has(key))
                    {
                        const wide = side >> index % levels;
                        assert.deepEqual(got.levels.get(key), decodeS3tc(texture.blocks.get(key),
                            'dxt1', wide, wide), `seed ${seed}: texture ${at}, ${key}`);
                        compared.decoded++;
                    }
                }
                return;
            }
            assert.equal(got.format.endsWith('-srgb'), texture.format.endsWith('-srgb'));
            for (let index = 0; index < levels * slices; index++)
            {
                const key = `${index % levels}:${Math.floor(index / levels)}`;
                const across = Math.max(1, Math.ceil((side >> index % levels) / 4));
                const blocks = texture.blocks.get(key)
                    ?? new Uint8Array(across * across * BLOCK_BYTES[kind]);
                const words = new Uint32Array(across * across * 4);
                blocksToAstc(kind, blocks, 0, words, 0, across * across);
                assert.deepEqual(got.blocks.get(key), new Uint8Array(words.buffer),
                    `seed ${seed}: texture ${at}, ${key}`);
                compared[kind]++;
            }
        });
    }
    assert.ok(reads > 40, `${reads} reads`);
    for (const [kind, count] of Object.entries(compared))
    {
        assert.ok(count > 10, `${kind}: ${count}`);
    }
});

/**
 * Random blocks of any two colours: BC1's of four stops or of three, none with a fourth colour,
 * the others' of one alpha each, or of eight.
 *
 * @param {BlockKind} kind @param {number} count @param {boolean} plain
 * @param {(below: number) => number} next
 */
const colours = (kind, count, plain, next)=>{
    const size = BLOCK_BYTES[kind];
    const bytes = Uint8Array.from({ length: count * size }, ()=>next(256));
    for (let at = 0; at < bytes.length; at += size)
    {
        if (kind === 'dxt1')
        {
            for (let row = at + 4; row < at + 8; row++)
            {
                bytes[row] &= ~((bytes[row] & bytes[row] >> 1 & 0x55) << 1);
            }
        }
        else if (plain)
        {
            const alpha = next(256);
            bytes.fill(kind === 'dxt3' ? alpha % 16 * 17 : 0, at, at + 8);
            bytes[at] = kind === 'dxt5' ? alpha : bytes[at];
        }
    }
    return bytes;
};

test('the colours a shader reads of BC1 to BC3 kept as ASTC are within two steps of the program\'s,'
    + ' and within six where a block has many alphas', async()=>{
    const [WIDE, HIGH, LEVELS] = [64, 32, 3];
    const next = random(11);
    for (const { format, view, kind } of FORMATS)
    {
        for (const plain of kind === 'dxt1' ? [true] : [true, false])
        {
            const m = machine('astc');
            const block = BLOCK_BYTES[kind];
            const own = Array.from({ length: LEVELS }, (_, level)=>
                colours(kind, (WIDE >> level) * (HIGH >> level) / 16, plain, next));
            const { resource } = m.make('CreateTexture2D', { ...DEFAULTS, Width: WIDE,
                Height: HIGH, MipLevels: LEVELS, Format: format }, own.map((pSysMem, level)=>
                ({ pSysMem, SysMemPitch: (WIDE >> level) / 4 * block, SysMemSlicePitch: 0 })));
            m.context.PSSetShaderResources(0, [viewOver(m, resource, view)]);
            m.context.Draw(3, 0);
            // A rectangle of the top level written over once it was drawn with.
            const part = colours(kind, 6, plain, next);
            m.context.UpdateSubresource(resource, 0, { left: 8, top: 4, front: 0, right: 20,
                bottom: 12, back: 1 }, part, 3 * block, 0);
            for (let row = 0; row < 2; row++)
            {
                own[0].set(part.subarray(row * 3 * block, (row + 1) * 3 * block),
                    ((1 + row) * WIDE / 4 + 2) * block);
            }
            m.context.Draw(3, 0);
            m.context.Flush();
            await m.device.idle();
            const read = lastView(m);
            const kept = read.texture;
            const srgb = view === BC1_UNORM_SRGB || view === BC3_UNORM_SRGB;
            assert.equal(read.viewDescriptor.format ?? kept.format,
                `astc-4x4-unorm${srgb ? '-srgb' : ''}`);
            own.forEach((blocks, level)=>{
                const [wide, high] = [WIDE >> level, HIGH >> level];
                const got = decodeAstc(kept.blocks.get(`${level}:0`), wide, high);
                const want = /** @type {Uint8Array} */ (decodeS3tc(blocks, kind, wide, high));
                const off = [0, 0, 0, 0];
                want.forEach((value, at)=>{
                    off[at & 3] = Math.max(off[at & 3], Math.abs(value - got[at]));
                });
                const said = `${kind} level ${level}, ${plain ? 'one alpha' : 'many'}: ${off}`;
                assert.ok(Math.max(...off.slice(0, 3)) <= (plain ? 2 : 6), said);
                assert.ok(!plain || off[3] === 0, said);
                // A sixth of the widest span, and the ends' own three steps.
                assert.ok(off[3] <= 255 / 6 + 4, said);
            });
            assert.deepEqual([m.gpu.errors, m.said], [[], []]);
        }
    }
});

test('a volume, and a texture another device may open, are of texels', async()=>{
    const m = machine('astc');
    const block = Uint8Array.from({ length: 16 }, (_, at)=>at * 7);
    m.make('CreateTexture3D', { Width: 4, Height: 4, Depth: 1, MipLevels: 1, Format: BC3_UNORM,
        Usage: D3D10_USAGE.DEFAULT, BindFlags: D3D10_BIND.SHADER_RESOURCE, CPUAccessFlags: 0,
        MiscFlags: 0 }, [{ pSysMem: block, SysMemPitch: 16, SysMemSlicePitch: 16 }]);
    m.make('CreateTexture2D', { ...DEFAULTS, Width: 4, Height: 4, Format: BC3_UNORM,
        MiscFlags: D3D10_RESOURCE_MISC.SHARED },
    [{ pSysMem: block, SysMemPitch: 16, SysMemSlicePitch: 0 }]);
    const formats = m.gpu.of('createTexture').slice(-2).map((/** @type {any} */ call)=>
        call.descriptor.format);
    assert.deepEqual(formats, ['rgba8unorm', 'rgba8unorm']);
    m.context.Flush();
    await m.device.idle();
    assert.deepEqual([m.gpu.errors, m.said], [[], []]);
});
