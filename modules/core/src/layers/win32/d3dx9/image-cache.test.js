/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the images D3DX's texture loaders keep decoded in the run's
 * cache (`image-cache.js`): seeded programs that make textures, cube textures
 * and volume textures of a few files - TGAs, DDS files in A8R8G8B8 with their
 * mip chains, DXT1, a cube map, a volume - again and again, asked other sizes,
 * levels, formats, colour keys and pools, run with the run's cache under the
 * loaders and without one. Everything the program observes must be the same:
 * every answer, every call the device was given, the image info written, and
 * the bytes of every level of every texture made.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTextureLoader } from './texture.js';
import { D3DX_DEFAULT, D3DX_FROM_FILE } from './image-levels.js';
import { FMT, layoutOf } from './formats.js';
import { deviceRig } from './device.fixture.js';
import { writeDds } from './save-texture.fixture.js';
import { openRunCache } from '../../../process/run-cache.js';
import { cacheSpace } from '../../cache/module.js';
import { createImageCache, decodedFrom, D3DRTYPE_TEXTURE } from './image-cache.js';
import { testCache } from '../../cache/testing.fixture.js';

/** @param {number} seed @returns {() => number} 0 up to 2^32 */
function random(seed){
    let state = seed >>> 0 || 1;
    return ()=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return state >>> 0;
    };
}

/** @param {() => number} next @param {number} n */
const noise = (next, n)=>new Uint8Array(n).map(()=>next() & 0xff);

/**
 * A TGA of 24 bits, top row first.
 *
 * @param {number} width @param {number} height @param {Uint8Array} texels  b, g, r each
 */
function tga(width, height, texels){
    const file = new Uint8Array(18 + texels.length);
    file[2] = 2;
    file[12] = width;
    file[14] = height;
    file[16] = 24;
    file[17] = 0x20;
    file.set(texels, 18);
    return file;
}

/**
 * A DDS file whose one level of A8R8G8B8 is the faces of a cube map, or the
 * slices of a volume.
 *
 * @param {number} edge @param {Uint8Array[]} parts @param {'cube' | 'volume'} kind
 */
function stacked(edge, parts, kind){
    const head = writeDds(FMT.A8R8G8B8, [{ width: edge, height: edge, bytes: parts[0] }]);
    const file = new Uint8Array(head.length + parts.slice(1).reduce((sum, p)=>sum + p.length, 0));
    file.set(head);
    let at = head.length;
    for (const part of parts.slice(1))
    {
        file.set(part, at);
        at += part.length;
    }
    const view = new DataView(file.buffer);
    if (kind === 'cube')
    {
        view.setUint32(112, 0x200 | 0xfc00, true);
    }
    else
    {
        view.setUint32(8, view.getUint32(8, true) | 0x800000, true);
        view.setUint32(24, parts.length, true);
        view.setUint32(112, 0x200000, true);
    }
    return file;
}

/**
 * The files a program makes its textures of, the same for every seed: each
 * with the loader it goes through.
 *
 * @returns {{ file: Uint8Array, kind: 'texture' | 'cube' | 'volume' }[]}
 */
function files(){
    const next = random(99);
    /** @param {number} side */
    const chain = side=>{
        /** @type {{ width: number, height: number, bytes: Uint8Array }[]} */
        const levels = [];
        for (let edge = side; edge >= 1; edge >>= 1)
        {
            levels.push({ width: edge, height: edge, bytes: noise(next, edge * edge * 4) });
        }
        return levels;
    };
    return [
        { file: tga(32, 32, noise(next, 32 * 32 * 3)), kind: 'texture' },
        { file: tga(48, 16, noise(next, 48 * 16 * 3)), kind: 'texture' },
        { file: writeDds(FMT.A8R8G8B8, chain(32)), kind: 'texture' },
        { file: writeDds(FMT.DXT1, [{ width: 32, height: 32, bytes: noise(next, 512) }]),
            kind: 'texture' },
        { file: stacked(16, Array.from({ length: 6 }, ()=>noise(next, 16 * 16 * 4)), 'cube'),
            kind: 'cube' },
        { file: stacked(16, Array.from({ length: 4 }, ()=>noise(next, 16 * 16 * 4)), 'volume'),
            kind: 'volume' },
    ];
}

/** The formats a create asks for. */
const FORMATS = [FMT.UNKNOWN, D3DX_FROM_FILE, FMT.A8R8G8B8, FMT.X8R8G8B8, FMT.R5G6B5,
    FMT.A4R4G4B4, FMT.L8, FMT.DXT1, FMT.DXT5];
/** The level counts: a full chain, the file's, one, two. */
const MIPS = [D3DX_DEFAULT, D3DX_FROM_FILE, 1, 2];
/** Sizes: the file's rounded up, the file's, a size of its own. */
const SIZES = [D3DX_DEFAULT, 0, 16, 64];

/**
 * A level's bytes as the device holds them.
 *
 * @param {Uint8Array} memory @param {any} surface  a surface, or a volume's level
 */
const levelBytes = (memory, surface)=>{
    const length = surface.slicePitch ? surface.slicePitch * surface.depth
        : surface.pitch * layoutOf(surface.format, surface.width, surface.height).rows;
    return [...memory.subarray(surface.data, surface.data + length)].join(',');
};

/**
 * One run of a seeded program: everything it observed, and how many creates
 * the cache answered.
 *
 * @param {number} seed @param {boolean} cached
 * @param {{ mutate?: boolean }} [options]  `mutate`: the cache's read of a body is wrong
 *     in its last byte, a level's, which the gate must see
 */
async function run(seed, cached, { mutate = false } = {}){
    const next = random(seed);
    const r = deviceRig();
    const runCache = cached ? await openRunCache({ budget: 16 << 20 }) : null;
    const counts = { found: 0, kept: 0 };
    // A cache with no room: every create decodes.
    /** @type {import('../../cache/module.js').CacheSpace} */
    let images = (await testCache({ budget: 0 })).space('d3dx-images');
    if (runCache)
    {
        const space = cacheSpace(runCache.reader, 'd3dx-images');
        images = {
            ...space,
            with: (key, read, options)=>space.with(key, body=>{
                counts.found++;
                if (!mutate)
                {
                    return read(body);
                }
                const wrong = body.slice();
                wrong[wrong.length - 1] ^= 0xff;
                return read(wrong);
            }, options),
            fill: (key, length, write)=>{
                counts.kept++;
                return space.fill(key, length, write);
            },
        };
    }
    const loader = createTextureLoader({ ...r.host, images });
    const pool = files();
    const placed = pool.map(({ file })=>{
        const at = r.heap.allocate(file.length);
        r.memory.set(file, at);
        return at;
    });
    const out = r.heap.allocate(8);
    const info = r.heap.allocate(28);
    /** @type {string[]} */
    const observed = [];
    // A few ways the program asks for its files, each made more than once:
    // the pool and usage, which a decode does not depend on, at every create.
    const asks = Array.from({ length: 6 + next() % 4 }, ()=>({ which: next() % pool.length,
        size: SIZES[next() % SIZES.length], mips: MIPS[next() % MIPS.length],
        format: FORMATS[next() % FORMATS.length],
        key: next() % 3 === 0 ? (0xff000000 | next() & 0xffffff) >>> 0 : 0 }));
    const creates = 16 + next() % 8;
    for (let create = 0; create < creates; create++)
    {
        const { which, size, mips, format, key } = asks[next() % asks.length];
        const { file, kind } = pool[which];
        const usage = next() % 4 === 0 ? 0x200 : 0;
        const where = next() % 3;
        r.memory.fill(0xcd, info, info + 28);
        const args = kind === 'volume'
            ? [r.device, placed[which], file.length, size, size, 0, mips, usage, format, where,
                D3DX_DEFAULT, D3DX_DEFAULT, key, info, 0, out]
            : kind === 'cube'
                ? [r.device, placed[which], file.length, size, mips, usage, format, where,
                    D3DX_DEFAULT, D3DX_DEFAULT, key, info, 0, out]
                : [r.device, placed[which], file.length, size, size, mips, usage, format, where,
                    D3DX_DEFAULT, D3DX_DEFAULT, key, info, 0, out];
        const name = { texture: 'D3DXCreateTextureFromFileInMemoryEx',
            cube: 'D3DXCreateCubeTextureFromFileInMemoryEx',
            volume: 'D3DXCreateVolumeTextureFromFileInMemoryEx' }[kind];
        const answer = await r.call(/** @type {any} */ (loader.exports[name]), args);
        const made = r.objects.get(r.view.getUint32(out, true));
        const levels = !made ? [] : made.kind === 'cube' ? made.faces.flat()
            : made.kind === 'volume'
                ? made.levels.map((/** @type {number} */ level)=>r.objects.get(level))
                : made.surfaces;
        observed.push(JSON.stringify({ name, answer, format: made?.format, pool: made?.pool,
            info: [...r.memory.subarray(info, info + 28)],
            levels: levels.map((/** @type {any} */ level)=>levelBytes(r.memory, level)) }));
    }
    runCache?.close();
    return { observed, calls: r.calls.map(call=>JSON.stringify(call)),
        diverged: [...new Set(r.diverged.map(said=>said.join(': ')))].sort(), counts };
}

const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];

test('a texture made again of the same file reads its levels decoded in the run\'s cache, and the '
    + 'program observes what a decode of its own would give it', { timeout: 120_000 }, async()=>{
    let found = 0;
    let kept = 0;
    for (const seed of SEEDS)
    {
        const plain = await run(seed, false);
        const cached = await run(seed, true);
        assert.equal(cached.observed.length, plain.observed.length);
        for (let at = 0; at < plain.observed.length; at++)
        {
            assert.equal(cached.observed[at], plain.observed[at], `seed ${seed}: create ${at}`);
        }
        assert.deepEqual(cached.calls, plain.calls, `seed ${seed}: the device's calls`);
        // A decode the cache answered says once what the first one said.
        assert.deepEqual(cached.diverged, plain.diverged, `seed ${seed}`);
        found += cached.counts.found;
        kept += cached.counts.kept;
    }
    assert.ok(kept > 0, 'decodes kept');
    assert.ok(found > kept, 'creates answered from the run\'s cache');
});

test('the gate sees a wrong read of the run\'s cache', { timeout: 120_000 }, async()=>{
    let differed = 0;
    for (const seed of SEEDS)
    {
        const plain = await run(seed, false);
        const wrong = await run(seed, true, { mutate: true });
        differed += wrong.observed.some((seen, at)=>seen !== plain.observed[at]) ? 1 : 0;
    }
    assert.ok(differed > 0, 'a level read wrong reaches the texture');
});

test('a DDS in the format asked is not kept: its levels are the file\'s own bytes', async()=>{
    const r = deviceRig();
    const runCache = await openRunCache({ budget: 16 << 20 });
    const space = cacheSpace(runCache.reader, 'd3dx-images');
    let puts = 0;
    const loader = createTextureLoader({ ...r.host, images: { ...space,
        fill: (key, length, write)=>{
            puts++;
            return space.fill(key, length, write);
        } } });
    const file = files()[2].file;
    const at = r.heap.allocate(file.length);
    r.memory.set(file, at);
    const out = r.heap.allocate(8);
    const args = [r.device, at, file.length, 0, 0, D3DX_FROM_FILE, 0, FMT.A8R8G8B8, 1,
        D3DX_DEFAULT, D3DX_DEFAULT, 0, 0, 0, out];
    // A8R8G8B8 is the working form: the file's levels are views of its bytes.
    const call = ()=>r.call(/** @type {any} */ (loader.exports.D3DXCreateTextureFromFileInMemoryEx),
        args);
    assert.equal(await call(), 0);
    assert.equal(puts, 0, 'nothing decoded, nothing kept');
    args[7] = FMT.X8R8G8B8;
    assert.equal(await call(), 0);
    assert.equal(puts, 1, 'converted, the levels are kept');
    runCache.close();
});

const ask = { width: 1, height: 1, mips: 1, format: FMT.A8R8G8B8, colorKey: 0 };
const information = [1, 1, 1, 1, FMT.A8R8G8B8, D3DRTYPE_TEXTURE, 0];

test('cache levels can share the run buffer with a file without belonging to it', async()=>{
    const bytes = new Uint8Array(512).fill(0xa6);
    const file = bytes.subarray(8, 24);
    const parsed = { info: information, w: 1, h: 1, depth: 0, count: 1,
        target: FMT.A8R8G8B8, cube: false, faces: [[file.subarray(12)]] };
    assert.equal(decodedFrom(parsed, file), false);
    const level = bytes.subarray(24, 28);
    level.set([1, 2, 3, 4]);
    parsed.faces = [[level]];
    assert.equal(decodedFrom(parsed, file), true);
    let held = bytes.subarray(64, 64);
    const space = (await testCache({ budget: 0 })).space('d3dx-images');
    const cache = createImageCache({ ...space,
        put: ()=>assert.fail('staged the whole body'),
        fill: (name, count, write)=>{
            held = bytes.subarray(64, 64 + count);
            write(held);
            return true;
        },
        with: (name, read)=>read(held),
    });
    assert.ok(cache.keep(D3DRTYPE_TEXTURE, ask, file, parsed));
    assert.ok(bytes.subarray(0, 8).every(b=>b === 0xa6));
    assert.equal(bytes[64 + held.length], 0xa6);
    assert.equal(await cache.use(D3DRTYPE_TEXTURE, ask, file, async plan=>{
        await null;
        assert.deepEqual([...plan.level(0, 0)], [1, 2, 3, 4]);
        return 0;
    }), 0);
    /** @type {import('../../../system/port.js').FoldBytes} */
    const fold = (address, length, take, state)=>{
        state = take(state, 0, bytes.subarray(address, address + 5));
        return take(state, 5, bytes.subarray(address + 5, address + length));
    };
    const pieces = { fold, address: 8, length: file.length };
    assert.equal(await cache.use(D3DRTYPE_TEXTURE, ask, pieces, async()=>17), 17);
    file[file.length - 1]++;
    // This fake cache deliberately returns the same body for every key.
    const invalid = ()=>assert.fail('accepted different bytes');
    assert.equal(cache.use(D3DRTYPE_TEXTURE, ask, pieces, invalid), undefined);
});

test('a pending or failed device upload owns exactly one live cache loan', async()=>{
    const active = await openRunCache({ budget: 16 << 20 });
    try
    {
        const cache = createImageCache(cacheSpace(active.reader, 'd3dx-images'));
        const file = Uint8Array.of(10, 11);
        const plan = { info: information, w: 1, h: 1, depth: 0, count: 1,
            target: FMT.A8R8G8B8, cube: false, faces: [[Uint8Array.of(1, 2, 3, 4)]] };
        assert.ok(cache.keep(D3DRTYPE_TEXTURE, ask, file, plan));
        for (const fail of [false, true])
        {
            const answer = cache.use(D3DRTYPE_TEXTURE, ask, file, async decoded=>{
                await null;
                assert.deepEqual([...decoded.level(0, 0)], [1, 2, 3, 4]);
                if (fail)
                {
                    throw new Error('device lost');
                }
                return 0;
            });
            assert.ok(answer);
            assert.equal(active.reader.figures().holding, 1);
            if (fail)
            {
                await assert.rejects(answer, /device lost/);
            }
            else
            {
                assert.equal(await answer, 0);
            }
            assert.equal(active.reader.figures().holding, 0);
        }
    }
    finally
    {
        active.close();
    }
});

test('a mixed cache entry keeps native mip bytes only in the file and checks each word',
    async()=>{
        const file = new Uint8Array(4096).fill(0xa6);
        const first = file.subarray(8, 2056);
        const generated = new Uint8Array(512).fill(0x43);
        const request = { ...ask, mips: 2, colorKey: 0xff334455 };
        const plan = { info: information, w: 32, h: 16, depth: 0, count: 2,
            target: FMT.A8R8G8B8, cube: false, faces: [[first, generated]] };
        let held = new Uint8Array(0);
        const space = (await testCache({ budget: 0 })).space('d3dx-images');
        const cache = createImageCache({ ...space,
            fill: (name, count, write)=>{
                assert.match(name, /\/\d+$/);
                assert.ok(count <= file.length + generated.length + 128);
                held = new Uint8Array(count + 1).subarray(1);
                write(held);
                return true;
            },
            // Deliberately return the same entry for a mismatching request.
            with: (name, read)=>read(held),
        });
        assert.ok(cache.keep(D3DRTYPE_TEXTURE, request, file, plan));
        assert.equal(await cache.use(D3DRTYPE_TEXTURE, request, file, async decoded=>{
            const level = decoded.level(0, 0);
            assert.equal(level.buffer, held.buffer);
            assert.equal(level.byteOffset, held.byteOffset + held.length
                - generated.length - file.length + 8);
            assert.deepEqual(level, first);
            assert.deepEqual(decoded.level(0, 1), generated);
            return 5;
        }), 5);
        const invalid = ()=>assert.fail('used a mismatched or truncated entry');
        for (const field of ['width', 'height', 'depth', 'mips', 'format', 'colorKey'])
        {
            assert.equal(cache.use(D3DRTYPE_TEXTURE, { ...request, [field]: 99 },
                file, invalid), undefined);
        }
        assert.equal(cache.use(5, request, file, invalid), undefined);
        held = held.subarray(0, held.length - 1);
        assert.equal(cache.use(D3DRTYPE_TEXTURE, request, file, invalid), undefined);
    });
