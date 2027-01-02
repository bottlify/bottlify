/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of textures whose bytes are the GPU's alone (`d3d10/render.js`, `unkept`): seeded
 * programs that make, update, copy, map and let go of textures, every read of a staging one held
 * to a model that keeps all bytes and does each call as it is made. Drawn here, and recorded and
 * played on another device; the program's bytes are overwritten as each call returns.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScratches } from '../../cache/scratch.js';
import { devicesRun, testCache, testScratch } from '../../cache/testing.fixture.js';
import {
    D3D10_BIND, D3D10_CPU_ACCESS, D3D10_MAP, D3D10_SDK_VERSION, D3D10_USAGE, DXGI_FORMAT, S_OK,
} from '../d3d10/constants.js';
import { createDirect3D10 } from '../d3d10/root.js';
import { GuestSpan } from '../internal/guest-span.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { playedAtOnce } from './direct3d.js';
import { playedDirect3D10, recordedDirect3D10 } from './d3d10.js';
import { guestMemory, random } from './played-fixtures.js';
import { createRenderer as createRenderer10 } from '../d3d10/render.js';

/** Bytes of a texel or block, texels along a block's side; `with`: copied to
 * and from; `kept`: its bytes are held here too. */
const FORMATS = [
    { format: DXGI_FORMAT.R8G8B8A8_UNORM, bytes: 4, edge: 1 },
    { format: DXGI_FORMAT.R8_UNORM, bytes: 1, edge: 1 },
    { format: DXGI_FORMAT.R16G16B16A16_UINT, bytes: 8, edge: 1 },
    { format: DXGI_FORMAT.BC1_UNORM, bytes: 8, edge: 4, with: DXGI_FORMAT.R16G16B16A16_UINT },
    { format: DXGI_FORMAT.BC3_UNORM, bytes: 16, edge: 4 },
    { format: DXGI_FORMAT.R32_FLOAT, bytes: 4, edge: 1, kept: true },
    { format: DXGI_FORMAT.R16G16B16A16_UNORM, bytes: 8, edge: 1, kept: true },
];

/** Where the program keeps what it hands a call, past the start of its memory. */
const PROGRAM_AT = 0x800;
const PROGRAM_BYTES = 0xf000;

/**
 * @param {number} seed @param {boolean} recorded @param {boolean} eleven
 * @param {32 | 64} bits  the program's width
 */
async function run(seed, recorded, eleven, bits){
    const pick = random(seed);
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    const guest = await guestMemory(bits);
    const programStart = (bits === 64 ? 2 ** 32 : 0) + PROGRAM_AT;
    /** @type {string[]} */
    const said = [];
    const rooms = createScratches((await testCache()).space('scratch').hold);
    const own = createScratches((await testCache()).space('scratch').hold);
    /** @param {typeof rooms} from */
    const holding = from=>({ holds: (/** @type {string} */ name, /** @type {number} */ length,
        /** @type {boolean | undefined} */ whole)=>from.hold(name, length, whole) });
    const drawing = { ...holding(rooms), backend, compressedTextures: true,
        direct3d10Renderer: createRenderer10,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        divergence: (/** @type {string} */ api, /** @type {string} */ detail)=>
            said.push(`${api}: ${detail}`) };
    const root = recorded
        ? recordedDirect3D10(createDirect3D10, { ...holding(own), compressedTextures: true,
            guest: guest.storage, run: devicesRun, holdPages: guest.shared.holdPages },
        playedAtOnce(playedDirect3D10(createDirect3D10, { ...drawing,
            borrower: guest.shared.borrower, writeBack: guest.shared.raw.setBytes }),
        guest.shared))
        : createDirect3D10({ ...drawing, guest: guest.storage });
    const made = /** @type {any} */ ({ wantDevice: true, wantContext: true });
    assert.equal(eleven ? root.CreateDevice11(null, 1, null, 0, null, made)
        : root.CreateDevice(null, 0, null, 0, D3D10_SDK_VERSION, made), S_OK);
    const { device } = made;
    const context = made.context ?? device;

    let ids = 0;
    let programAt = programStart;
    /** The program's bytes for one call. @param {Uint8Array} bytes */
    const place = bytes=>{
        const at = programAt;
        programAt += bytes.length;
        assert.ok(programAt <= programStart + PROGRAM_BYTES);
        guest.store(at, bytes);
        return new GuestSpan(/** @type {any} */ (guest.storage.memory), at, bytes.length);
    };
    const returned = ()=>{
        if (programAt > programStart)
        {
            guest.store(programStart, new Uint8Array(programAt - programStart).fill(0xee));
        }
        programAt = programStart;
    };
    /** @param {number} length */
    const bytes = length=>Uint8Array.from({ length }, ()=>pick.below(256));

    /**
     * @typedef {{ resource: any, kind: typeof FORMATS[number], usage: number,
     *     blind: boolean, width: number,
     *     height: number, levels: number, slices: number, texels: Uint8Array[],
     *     id: number }} One
     */
    /** @type {One[]} */
    const live = [];
    /** A subresource's columns and rows of texels or blocks. @param {One} one @param {number} at */
    const shape = (one, at)=>{
        const width = Math.max(1, one.width >> at % one.levels);
        const height = Math.max(1, one.height >> at % one.levels);
        return { width, height, columns: Math.ceil(width / one.kind.edge),
            rows: Math.ceil(height / one.kind.edge) };
    };
    /** @param {number} usage @param {any} [like] @param {boolean} [readable] */
    const make = (usage, like, readable = false)=>{
        const kind = like?.kind ?? pick.pick(FORMATS);
        /** @type {One} */
        const one = { resource: null, kind, usage,
            // Staging the program only writes: where it writes it is where a copy takes it from.
            blind: usage === D3D10_USAGE.STAGING && !readable && ids % 2 === 0,
            width: 4 * (1 + pick.below(5)), height: 4 * (1 + pick.below(5)),
            levels: 1 + pick.below(3), slices: 1 + pick.below(2), texels: [], id: ids++,
            ...like && { width: like.width, height: like.height, levels: like.levels,
                slices: like.slices } };
        if (usage === D3D10_USAGE.DYNAMIC)
        {
            one.levels = one.slices = 1;
            // Over several pages, which the write watch tells apart, its rows across them.
            one.width = 4 * (1 + pick.below(24));
            one.height = 4 * (1 + pick.below(10));
        }
        const count = one.levels * one.slices;
        const given = usage === D3D10_USAGE.IMMUTABLE || pick.below(2) === 0;
        const data = [];
        for (let at = 0; at < count; at++)
        {
            const { columns, rows } = shape(one, at);
            const pitch = columns * kind.bytes + (given ? pick.below(3) * 4 : 0);
            const source = given ? bytes(pitch * rows) : new Uint8Array(pitch * rows);
            const texels = new Uint8Array(columns * kind.bytes * rows);
            for (let row = 0; row < rows; row++)
            {
                texels.set(source.subarray(row * pitch, row * pitch + columns * kind.bytes),
                    row * columns * kind.bytes);
            }
            one.texels.push(texels);
            if (given)
            {
                data.push({ pSysMem: place(source), SysMemPitch: pitch, SysMemSlicePitch: 0 });
            }
        }
        const staging = usage === D3D10_USAGE.STAGING;
        const access = one.blind ? D3D10_CPU_ACCESS.WRITE
            : staging ? D3D10_CPU_ACCESS.READ | D3D10_CPU_ACCESS.WRITE
                : usage === D3D10_USAGE.DYNAMIC ? D3D10_CPU_ACCESS.WRITE : 0;
        const out = /** @type {any} */ ({});
        assert.equal(device.CreateTexture2D({ Width: one.width, Height: one.height,
            MipLevels: one.levels, ArraySize: one.slices, Format: kind.format,
            SampleDesc: { Count: 1, Quality: 0 }, Usage: usage,
            BindFlags: staging ? 0 : D3D10_BIND.SHADER_RESOURCE,
            CPUAccessFlags: access,
            MiscFlags: 0 }, given ? data : null, out), S_OK);
        returned();
        one.resource = out.resource;
        live.push(one);
        trace.push(`make ${named(one)} ${given ? 'given' : ''}`);
        return one;
    };
    /** A box of whole blocks: its place and size in them. @param {One} one @param {number} at */
    const boxIn = (one, at)=>{
        const { columns, rows } = shape(one, at);
        const x = pick.below(columns);
        const y = pick.below(rows);
        return { x, y, w: 1 + pick.below(columns - x), h: 1 + pick.below(rows - y) };
    };
    /** @param {One} one @param {number} at @param {ReturnType<typeof boxIn>} b */
    const inTexels = (one, at, b)=>{
        const { edge } = one.kind;
        const { width, height } = shape(one, at);
        return { left: b.x * edge, top: b.y * edge, front: 0, back: 1,
            right: Math.min((b.x + b.w) * edge, width),
            bottom: Math.min((b.y + b.h) * edge, height) };
    };
    /**
     * @param {One} to @param {number} at @param {{ x: number, y: number }} where
     * @param {Uint8Array} source @param {number} start @param {number} pitch
     * @param {number} w @param {number} h
     */
    const put = (to, at, where, source, start, pitch, w, h)=>{
        const line = shape(to, at).columns * to.kind.bytes;
        for (let row = 0; row < h; row++)
        {
            to.texels[at].set(source.subarray(start + row * pitch,
                start + row * pitch + w * to.kind.bytes),
            (where.y + row) * line + where.x * to.kind.bytes);
        }
    };
    /** @param {One} one @param {number} at @param {boolean} write */
    const map = async(one, at, write)=>{
        trace.push(`map ${named(one)}:${at}`);
        await one.resource.pendingReadback?.();
        const out = /** @type {any} */ ({});
        assert.equal(await one.resource.Map(at, (write && pick.below(2) === 0) || one.blind
            ? D3D10_MAP.WRITE : D3D10_MAP.READ_WRITE, 0, out), S_OK);
        const { columns, rows } = shape(one, at);
        const row = columns * one.kind.bytes;
        /** @type {number[]} */
        const read = [];
        for (let y = 0; y < rows; y++)
        {
            const from = out.pData + y * out.rowPitch;
            read.push(...guest.load(from, row));
        }
        assert.deepEqual(read, [...one.texels[at]],
            `seed ${seed}, ${named(one)}:${at}\n${trace.join('\n')}`);
        if (write)
        {
            const y = pick.below(rows);
            const fresh = bytes(row);
            guest.store(out.pData + y * out.rowPitch, fresh);
            one.texels[at].set(fresh, y * row);
        }
        one.resource.Unmap(at);
    };

    /** The calls made on each texture, for who reads a failure. @type {string[]} */
    const trace = [];
    /** @param {One} one */
    const named = one=>`t${one.id}(${one.kind.format}/${one.usage} ${one.width}x${one.height}`
        + ` ${one.levels}l${one.slices}s)`;
    /**
     * A dynamic texture written in part, at any texel, after a DISCARD: what was not written is
     * what it was. Now and then nothing is written, or a frame goes while it is mapped.
     *
     * @param {One} one
     */
    const rewrite = async one=>{
        const out = /** @type {any} */ ({});
        assert.equal(await one.resource.Map(0, D3D10_MAP.WRITE_DISCARD, 0, out), S_OK);
        const { columns, rows } = shape(one, 0);
        const row = columns * one.kind.bytes;
        const times = pick.below(3);
        trace.push(`rewrite ${named(one)} ${times} times`);
        for (let time = 0; time < times; time++)
        {
            const y = pick.below(rows);
            const x = pick.below(columns) * one.kind.bytes;
            const fresh = bytes(row - x);
            guest.store(out.pData + y * out.rowPitch + x, fresh);
            one.texels[0].set(fresh, y * row + x);
            if (pick.below(4) === 0)
            {
                trace.push('flush while it is mapped');
                context.Flush();
            }
        }
        one.resource.Unmap(0);
    };

    for (let step = 0; step < 90; step++)
    {
        const choice = pick.below(12);
        const one = live.length > 0 ? pick.pick(live) : null;
        const at = one ? pick.below(one.levels * one.slices) : 0;
        if (!one || choice < 2 || live.length < 3)
        {
            make(pick.pick([D3D10_USAGE.DEFAULT, D3D10_USAGE.DEFAULT, D3D10_USAGE.IMMUTABLE,
                D3D10_USAGE.DYNAMIC, D3D10_USAGE.STAGING]));
        }
        else if (choice < 3)
        {
            make(pick.pick([D3D10_USAGE.DEFAULT, D3D10_USAGE.STAGING]), one);
        }
        else if (choice < 5 && one.usage === D3D10_USAGE.DEFAULT)
        {
            const box = boxIn(one, at);
            const pitch = box.w * one.kind.bytes + pick.below(3);
            const source = bytes(pitch * box.h);
            trace.push(`update ${named(one)}:${at} ${JSON.stringify(box)}`);
            context.UpdateSubresource(one.resource, at, inTexels(one, at, box), place(source),
                pitch, 0);
            returned();
            put(one, at, box, source, 0, pitch, box.w, box.h);
        }
        else if (choice < 7 && one.usage === D3D10_USAGE.DYNAMIC)
        {
            await rewrite(one);
        }
        else if (choice < 7 && one.usage === D3D10_USAGE.STAGING)
        {
            await map(one, at, true);
        }
        else if (choice < 10)
        {
            const others = live.filter(other=>other !== one
                && other.usage !== D3D10_USAGE.IMMUTABLE && other.usage !== D3D10_USAGE.DYNAMIC
                && (other.kind === one.kind
                    // Blocks to texels as wide is Direct3D 10.1's and later.
                    || (eleven && (other.kind.with === one.kind.format
                        || one.kind.with === other.kind.format))));
            const to = others.length > 0 ? pick.pick(others) : null;
            if (!to)
            {
                continue;
            }
            if (to.kind === one.kind && to.width === one.width && to.height === one.height
                && to.levels === one.levels && to.slices === one.slices)
            {
                trace.push(`copy ${named(to)} from ${named(one)}`);
                context.CopyResource(to.resource, one.resource);
                to.texels = one.texels.map(texels=>texels.slice());
                continue;
            }
            const into = pick.below(to.levels * to.slices);
            const box = boxIn(one, at);
            const room = shape(to, into);
            const where = { x: pick.below(room.columns), y: pick.below(room.rows) };
            box.w = Math.min(box.w, room.columns - where.x);
            box.h = Math.min(box.h, room.rows - where.y);
            trace.push(`copy ${named(to)}:${into} at ${JSON.stringify(where)}`
                + ` from ${named(one)}:${at} ${JSON.stringify(box)}`);
            context.CopySubresourceRegion(to.resource, into, where.x * to.kind.edge,
                where.y * to.kind.edge, 0, one.resource, at, inTexels(one, at, box));
            const pitch = shape(one, at).columns * one.kind.bytes;
            put(to, into, where, one.texels[at].slice(), box.y * pitch + box.x * one.kind.bytes,
                pitch, box.w, box.h);
        }
        else if (choice < 11)
        {
            live.splice(live.indexOf(one), 1);
            trace.push(`release ${named(one)}`);
            one.resource.release();
        }
        else
        {
            trace.push('flush');
            context.Flush();
        }
    }
    // Every texel of every texture, through a staging copy.
    for (const one of [...live])
    {
        const staging = one.usage === D3D10_USAGE.STAGING && !one.blind ? one
            : make(D3D10_USAGE.STAGING, one, true);
        if (staging !== one)
        {
            trace.push(`copy ${named(staging)} from ${named(one)}`);
            context.CopyResource(staging.resource, one.resource);
            staging.texels = one.texels;
        }
        for (let at = 0; at < one.levels * one.slices; at++)
        {
            await map(staging, at, false);
        }
    }
    assert.deepEqual(said, [], `seed ${seed}`);
    assert.deepEqual(gpu.errors, []);
    // Of a texture made and never mapped, no bytes stay but where the GPU keeps another format
    // or a depth buffer's family is concerned.
    const held = Object.keys(rooms.figures().byName);
    const kept = live.some(one=>one.usage !== D3D10_USAGE.STAGING && one.kind.kept);
    assert.deepEqual(held.filter(name=>!/mapped-texture$/.test(name)
        && !(kept && /texture-(converted|given|later)$/.test(name))), [], `seed ${seed}`);
    assert.deepEqual(Object.keys(own.figures().byName), [], 'the recording side keeps nothing');
}

for (const recorded of [false, true])
{
    test(`textures the GPU alone keeps read back as if all were kept, ${recorded
        ? 'recorded and played' : 'drawn here'}`, async()=>{
        for (let seed = 1; seed <= 24; seed++)
        {
            await run(seed, recorded, seed % 2 === 0, seed % 3 === 0 ? 64 : 32);
        }
    });
}

/**
 * A level's loading as a game makes it: STAGING textures the program only writes, made with first
 * bytes, copied out of whole and by a box, and let go of, where the cache has no run over 1 MiB.
 *
 * @param {boolean} recorded @param {32 | 64} bits
 */
async function loads(recorded, bits){
    const gpu = createFakeDevice();
    const guest = await guestMemory(bits, 32 << 20);
    /** @type {string[]} */
    const said = [];
    /** @type {Map<string, number>} */
    const asked = new Map();
    const rooms = createScratches((name, length)=>{
        const kind = name.replace(/\/\d+$/, '');
        asked.set(kind, Math.max(asked.get(kind) ?? 0, length <= 1 << 20 ? length : 0));
        return length <= 1 << 20 ? { bytes: new Uint8Array(length), release: ()=>{} } : null;
    });
    const holds = rooms.hold;
    const drawing = { holds, compressedTextures: true,
        backend: createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
            presentTo: ()=>{}, now: ()=>0 }),
        direct3d10Renderer: createRenderer10,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        divergence: (/** @type {string} */ _, /** @type {string} */ detail)=>
            void said.push(detail) };
    const root = recorded
        ? recordedDirect3D10(createDirect3D10, { holds, compressedTextures: true,
            guest: guest.storage, run: devicesRun, holdPages: guest.shared.holdPages },
        playedAtOnce(playedDirect3D10(createDirect3D10, { ...drawing,
            borrower: guest.shared.borrower, writeBack: guest.shared.raw.setBytes }),
        guest.shared))
        : createDirect3D10({ ...drawing, guest: guest.storage });
    const made = /** @type {any} */ ({ wantDevice: true, wantContext: true });
    assert.equal(root.CreateDevice11(null, 1, null, 0, null, made), S_OK);
    const { device, context } = made;
    const source = (bits === 64 ? 2 ** 32 : 0) + (24 << 20);
    /** @param {number} format @param {number} width @param {number} height @param {number} usage
     * @param {number} access @param {any} data */
    const texture = (format, width, height, usage, access, data)=>{
        const out = /** @type {any} */ ({});
        assert.equal(device.CreateTexture2D({ Width: width, Height: height, MipLevels: 1,
            ArraySize: 1, Format: format, SampleDesc: { Count: 1, Quality: 0 }, Usage: usage,
            BindFlags: usage === D3D10_USAGE.DEFAULT ? D3D10_BIND.SHADER_RESOURCE : 0,
            CPUAccessFlags: access, MiscFlags: 0 }, data, out), S_OK);
        return out.resource;
    };
    for (const [format, bytes, edge] of [[DXGI_FORMAT.R8G8B8A8_UNORM, 4, 1],
        [DXGI_FORMAT.BC3_UNORM, 16, 4]])
    {
        const [columns, rows] = [1024, 512];
        const pitch = columns * bytes;
        const content = Uint8Array.from({ length: pitch * rows }, (_, at)=>
            at * 13 + (at >> 10) & 0xff);
        guest.store(source, content);
        const staging = texture(format, columns * edge, rows * edge, D3D10_USAGE.STAGING,
            D3D10_CPU_ACCESS.WRITE, [{ pSysMem: new GuestSpan(
                /** @type {any} */ (guest.storage.memory), source, content.length),
            SysMemPitch: pitch, SysMemSlicePitch: 0 }]);
        guest.store(source, new Uint8Array(content.length).fill(0xee));
        const target = texture(format, columns * edge, rows * edge, D3D10_USAGE.DEFAULT, 0, null);
        context.CopyResource(target, staging);
        // Its last rows once more, at the top, once the program wrote one of them.
        const out = /** @type {any} */ ({});
        assert.equal(await staging.Map(0, D3D10_MAP.WRITE, 0, out), S_OK);
        const row = new Uint8Array(pitch).fill(0x77);
        guest.store(out.pData + (rows - 1) * pitch, row);
        staging.Unmap(0);
        context.CopySubresourceRegion(target, 0, 0, 0, 0, staging, 0, { left: 0,
            right: columns * edge, top: (rows - 2) * edge, bottom: rows * edge, front: 0,
            back: 1 });
        staging.release();
        const want = content.slice();
        want.set(content.subarray((rows - 2) * pitch, (rows - 1) * pitch));
        want.set(row, pitch);
        // Read a sixteenth at a time: a STAGING texture that is read is held as well.
        for (let at = 0; at < rows; at += rows / 16)
        {
            const part = texture(format, columns * edge, rows / 16 * edge, D3D10_USAGE.STAGING,
                D3D10_CPU_ACCESS.READ, null);
            context.CopySubresourceRegion(part, 0, 0, 0, 0, target, 0, { left: 0,
                right: columns * edge, top: at * edge, bottom: (at + rows / 16) * edge, front: 0,
                back: 1 });
            await part.pendingReadback?.(D3D10_MAP.READ);
            const read = /** @type {any} */ ({});
            assert.equal(await part.Map(0, D3D10_MAP.READ, 0, read), S_OK);
            assert.ok(Buffer.from(guest.load(read.pData, pitch * rows / 16)).equals(
                want.subarray(at * pitch, (at + rows / 16) * pitch)),
            `format ${format}, row ${at}`);
            part.Unmap(0);
            part.release();
        }
        target.release();
    }
    assert.deepEqual(said, []);
    assert.deepEqual(gpu.errors, []);
    return asked;
}

for (const recorded of [false, true])
{
    test('a STAGING texture the program only writes has no copy beside its own: 2 and 8 MB go up'
        + ` through less than 1, ${recorded ? 'recorded and played' : 'drawn here'}`,
    async()=>{
        for (const bits of /** @type {const} */ ([32, 64]))
        {
            const asked = await loads(recorded, bits);
            assert.ok((asked.get('d3d10/passing') ?? 0) > 0);
            // Those read back alone.
            assert.deepEqual([...asked.keys()].filter(name=>!/^d3d10\/passing$|mapped-texture$/
                .test(name)), []);
            assert.ok([...asked.values()].every(bytes=>bytes <= 1 << 20));
        }
    });
}

test('an update of a texture held here, after a copy into it still on its way, stays over what the'
    + ' copy brings', async()=>{
    const gpu = createFakeDevice();
    const guest = await guestMemory();
    /** @type {string[]} */
    const said = [];
    const rooms = createScratches((await testCache()).space('scratch').hold);
    const root = createDirect3D10({ holds: (/** @type {string} */ name,
        /** @type {number} */ length)=>rooms.hold(name, length), guest: guest.storage,
    direct3d10Renderer: createRenderer10,
    backend: createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 }),
    createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
    divergence: (/** @type {string} */ _, /** @type {string} */ detail)=>void said.push(detail) });
    const made = /** @type {any} */ ({ wantDevice: true, wantContext: true });
    assert.equal(root.CreateDevice11(null, 1, null, 0, null, made), S_OK);
    const { device, context } = made;
    /** @param {number} format @param {number} usage @param {Uint8Array} [bytes] */
    const texture = (format, usage, bytes)=>{
        const out = /** @type {any} */ ({});
        assert.equal(device.CreateTexture2D({ Width: 4, Height: 4, MipLevels: 1, ArraySize: 1,
            Format: format, SampleDesc: { Count: 1, Quality: 0 }, Usage: usage,
            BindFlags: usage === D3D10_USAGE.DEFAULT ? D3D10_BIND.SHADER_RESOURCE : 0,
            CPUAccessFlags: usage === D3D10_USAGE.STAGING ? D3D10_CPU_ACCESS.READ : 0,
            MiscFlags: 0 }, bytes ? [{ pSysMem: bytes, SysMemPitch: 32, SysMemSlicePitch: 0 }]
            : null, out), S_OK);
        return out.resource;
    };
    const { R16G16B16A16_UINT: whole, R16G16B16A16_UNORM: held } = DXGI_FORMAT;
    const onGpu = texture(whole, D3D10_USAGE.DEFAULT, new Uint8Array(128).fill(1));
    const between = texture(whole, D3D10_USAGE.STAGING);
    const target = texture(held, D3D10_USAGE.DEFAULT, new Uint8Array(128).fill(2));
    context.CopyResource(between, onGpu);
    context.CopyResource(target, between);
    const row = new Uint8Array(32).fill(3);
    context.UpdateSubresource(target, 0, { left: 0, right: 4, top: 1, bottom: 2, front: 0,
        back: 1 }, row, 32, 0);
    row.fill(0xee);
    const read = texture(held, D3D10_USAGE.STAGING);
    context.CopyResource(read, target);
    await read.pendingReadback?.(D3D10_MAP.READ);
    const out = /** @type {any} */ ({});
    assert.equal(await read.Map(0, D3D10_MAP.READ, 0, out), S_OK);
    assert.deepEqual([0, 1, 2, 3].map(at=>[...new Set(guest.load(out.pData + at * out.rowPitch,
        32))]), [[1], [3], [1], [1]]);
    assert.deepEqual(said, []);
    assert.deepEqual(gpu.errors, []);
});
