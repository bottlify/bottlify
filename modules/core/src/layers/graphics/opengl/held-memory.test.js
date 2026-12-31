/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a context keeps of the program's data is memory held in the run's
 * cache, as the driver's memory is the machine's: a buffer object's store,
 * made by glBufferData and glBufferStorage and let go of when it is made again
 * or the buffer is deleted; a compressed level's blocks. Where the cache has
 * no room the call is GL_OUT_OF_MEMORY and nothing changes.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { TEX } from './formats.js';
import { createLevelSpill } from './level-spill.js';
import { Level } from './objects.js';
import { createTexelStore } from '../internal/texel-store.js';
import { createGpuRenderer } from './gpu.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { openRunCache } from '../../../process/run-cache.js';
import { channelSpace, ownedSpace } from '../../cache/module.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { NoRoom } from '../../cache/scratch.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { glRun } from './run.fixture.js';

/**
 * A context whose holds are counted, refused while `full` is set.
 *
 * @returns {{ gl: any, live: Map<number, { name: string, length: number }>, losses: string[],
 *     full: { on: boolean } }}
 */
function fixture(guest = portOver(new Uint8Array(0x10000))){
    /** The holds not let go of yet, by number. */
    const live = new Map();
    let next = 0;
    const full = { on: false };
    /** @type {string[]} */
    const losses = [];
    const gl = createGlContext({
        run: glRun,
        memory: { guest },
        divergence: (detail, severity)=>{
            if (severity === 'loss')
            {
                losses.push(detail);
            }
        },
        holds: (name, length)=>{
            if (full.on)
            {
                throw new NoRoom(name, length);
            }
            const held = roomy.api.hold(name, length);
            const number = ++next;
            live.set(number, { name, length });
            return { bytes: held.bytes, release: ()=>{
                assert.ok(live.delete(number), 'let go of once');
                held.release();
            }, until: (/** @type {object} */ owner)=>held.until(owner),
            /** @param {number} size @param {number} [previous] */
            again: (size, previous)=>held.again?.(size, previous) ?? null };
        },
    });
    gl.attach({ width: 8, height: 8, doubleBuffered: false, depthBits: 24 });
    return { gl, live, losses, full };
}

/** @param {any} gl @param {number} target */
const sizeOf = (gl, target)=>gl.glGetBufferParameterivARB(target, GL.BUFFER_SIZE)[0];

test('a buffer\'s store is held in the run\'s cache, made again by glBufferData and let go of '
    + 'when the buffer is deleted', ()=>{
    const { gl, live } = fixture();
    const [name, other] = gl.glGenBuffersARB(2);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, name);
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 0, null, GL.STATIC_DRAW);
    assert.equal(live.size, 0, 'an empty store needs no room');
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 64, Uint8Array.from({ length: 64 }, (_, i)=>i),
        GL.STATIC_DRAW);
    assert.deepEqual([...live.values()], [{ name: 'gl/buffer', length: 64 }]);
    assert.deepEqual([...gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 60, 4)], [60, 61, 62, 63]);
    gl.glBufferSubDataARB(GL.ARRAY_BUFFER, 0, 2, Uint8Array.of(9, 8));
    assert.deepEqual([...gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 0, 3)], [9, 8, 2]);
    // Made again: the old store goes, the new one is zeroes where nothing was given.
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 4096, null, GL.DYNAMIC_DRAW);
    assert.deepEqual([...live.values()], [{ name: 'gl/buffer', length: 4096 }]);
    assert.deepEqual([...gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 0, 4)], [0, 0, 0, 0]);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, other);
    gl.glBufferStorage(GL.ARRAY_BUFFER, 128, null, GL.DYNAMIC_STORAGE_BIT);
    assert.equal(live.size, 2, 'glBufferStorage holds its store as well');
    gl.glDeleteBuffersARB([name, other]);
    assert.equal(live.size, 0, 'deleted, nothing held');
    assert.equal(gl.glGetError(), GL.NO_ERROR);
});

test('a store the cache has no room for is GL_OUT_OF_MEMORY, said as a loss, the buffer as it '
    + 'was', ()=>{
    const { gl, live, losses, full } = fixture();
    const [name] = gl.glGenBuffersARB(1);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, name);
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 16, Uint8Array.from({ length: 16 }, (_, i)=>i + 1),
        GL.STATIC_DRAW);
    full.on = true;
    for (const call of [
        ()=>gl.glBufferDataARB(GL.ARRAY_BUFFER, 1 << 20, null, GL.STATIC_DRAW),
        ()=>gl.glBufferStorage(GL.ARRAY_BUFFER, 1 << 20, null, 0),
    ])
    {
        call();
        assert.equal(gl.glGetError(), GL.OUT_OF_MEMORY);
        assert.equal(sizeOf(gl, GL.ARRAY_BUFFER), 16);
        assert.deepEqual([...gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 14, 2)], [15, 16]);
    }
    assert.equal(losses.length, 2);
    assert.match(losses[0], /glBufferDataARB found no room/);
    assert.match(losses[1], /glBufferStorage found no room/);
    assert.equal(live.size, 1, 'the store it had is still held');
});

/** Eight bytes of one DXT1 block a 4x4 level is. */
const BLOCK = Uint8Array.of(0xff, 0xff, 0, 0, 0x55, 0x55, 0x55, 0x55);

test('a level\'s texels are unpacked into memory held in the run\'s cache, read a row at a '
    + 'time where the program\'s pixels lie', ()=>{
    const memory = new Uint8Array(0x10000);
    /** @type {number[]} */
    const reads = [];
    const guest = portOver(memory, {
        window: (at, length)=>{
            reads.push(length);
            return memory.subarray(at, at + length);
        },
    });
    /** @type {{ name: string, length: number }[]} */
    const held = [];
    const gl = /** @type {any} */ (createGlContext({
        run: glRun,
        memory: { guest },
        holds: (name, length)=>{
            held.push({ name, length });
            return roomy.api.hold(name, length);
        },
    }));
    gl.attach({ width: 8, height: 8, doubleBuffered: false, depthBits: 24 });
    // Two rows of two RGB texels, each row padded to four bytes (UNPACK_ALIGNMENT 4).
    memory.set([1, 2, 3, 4, 5, 6, 0, 0, 7, 8, 9, 10, 11, 12], 0x1000);
    const [texture] = gl.glGenTextures(1);
    gl.glBindTexture(GL.TEXTURE_2D, texture);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGB, 2, 2, 0, GL.RGB, GL.UNSIGNED_BYTE, 0x1000);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    assert.deepEqual(held, [{ name: 'gl/rgba', length: 16 }]);
    const level = gl.shareGroup.textures.objects.get(texture).levels.get(0);
    assert.deepEqual([...level.texels],
        [1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255]);
    assert.ok(level.texels.buffer.byteLength > 16, 'not an array of its own');
    // A row at a time: a window over the whole image straddles what the played
    // side was lent and what it was sent, and the mirror copies such a window.
    assert.ok(reads.length > 0 && reads.every(length=>length <= 6), `windows ${reads}`);
});

test('a model context reads a level\'s rows, which says what the played side is handed, and '
    + 'makes no texels', ()=>{
    const memory = new Uint8Array(0x10000);
    /** @type {[number, number][]} */
    const reads = [];
    const gl = /** @type {any} */ (createGlContext({
        run: glRun,
        keepTexels: false,
        memory: { guest: portOver(memory, {
            window: (at, length)=>{
                reads.push([at, length]);
                return memory.subarray(at, at + length);
            },
        }) },
        holds: ()=>assert.fail('a model holds no texels'),
    }));
    gl.attach({ width: 8, height: 8, doubleBuffered: false, depthBits: 24 });
    const [texture] = gl.glGenTextures(1);
    gl.glBindTexture(GL.TEXTURE_2D, texture);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGB, 2, 2, 0, GL.RGB, GL.UNSIGNED_BYTE, 0x1000);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    assert.deepEqual(reads, [[0x1000, 6], [0x1008, 6]], 'each row read once');
    assert.equal(gl.shareGroup.textures.objects.get(texture).levels.get(0).texels, null);
});

test('a model context reads a compressed level\'s blocks for its recording and keeps none', ()=>{
    const memory = new Uint8Array(0x10000);
    /** @type {[number, number][]} */
    const reads = [];
    const gl = /** @type {any} */ (createGlContext({
        run: glRun,
        keepTexels: false,
        memory: { guest: portOver(memory, {
            window: (at, length)=>{
                reads.push([at, length]);
                return memory.subarray(at, at + length);
            },
        }) },
        holds: ()=>assert.fail('a model holds no texels'),
    }));
    gl.attach({ width: 8, height: 8, doubleBuffered: false, depthBits: 24 });
    const [texture] = gl.glGenTextures(1);
    gl.glBindTexture(GL.TEXTURE_2D, texture);
    const DXT1 = 0x83f0;
    gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, DXT1, 8, 8, 0, 32, 0x2000);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    assert.deepEqual(reads, [[0x2000, 32]], 'the blocks once');
});

test('a compressed level\'s blocks are copied from the program into their hold a page at a '
    + 'time', ()=>{
    const memory = new Uint8Array(0x10000);
    /** @type {number[]} */
    const reads = [];
    const gl = /** @type {any} */ (createGlContext({
        run: glRun,
        memory: { guest: portOver(memory, {
            window: (at, length)=>{
                reads.push(length);
                return memory.subarray(at, at + length);
            },
        }) },
        holds: roomy.api.hold,
    }));
    gl.attach({ width: 8, height: 8, doubleBuffered: false, depthBits: 24 });
    // 64 by 64 in DXT1: 2 KiB of blocks, from an address 3 KiB into a page.
    const blocks = Uint8Array.from({ length: 2048 }, (_, i)=>i * 7);
    memory.set(blocks, 0x1c00);
    const [texture] = gl.glGenTextures(1);
    gl.glBindTexture(GL.TEXTURE_2D, texture);
    gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, GL.COMPRESSED_RGB_S3TC_DXT1_EXT, 64, 64, 0,
        2048, 0x1c00);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    const level = gl.shareGroup.textures.objects.get(texture).levels.get(0);
    assert.deepEqual([...level.compressed.bytes], [...blocks]);
    assert.ok(level.compressed.bytes.buffer.byteLength > 2048, 'not an array of its own');
    assert.deepEqual(reads, [1024, 1024], 'a page at a time, never a window over both');
});

test('texels the cache has no room for are GL_OUT_OF_MEMORY, said as a loss, the level as it '
    + 'was', ()=>{
    const { gl, losses, full } = fixture();
    const [texture] = gl.glGenTextures(1);
    gl.glBindTexture(GL.TEXTURE_2D, texture);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        Uint8Array.of(1, 2, 3, 4));
    full.on = true;
    gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        Uint8Array.of(9, 9, 9, 9));
    assert.equal(gl.glGetError(), GL.OUT_OF_MEMORY);
    assert.match(losses[0] ?? '', /no room in the run's cache for 4 bytes of texels/);
    const level = gl.shareGroup.textures.objects.get(texture).levels.get(0);
    assert.deepEqual([...level.texels], [1, 2, 3, 4]);
});

test('a compressed level\'s blocks are kept in memory held in the run\'s cache', ()=>{
    const { gl, live } = fixture();
    const [texture] = gl.glGenTextures(1);
    gl.glBindTexture(GL.TEXTURE_2D, texture);
    gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, GL.COMPRESSED_RGB_S3TC_DXT1_EXT, 4, 4, 0, 8,
        BLOCK);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    assert.deepEqual([...live.values()], [{ name: 'gl/blocks', length: 8 }]);
    const level = gl.shareGroup.textures.objects.get(texture).levels.get(0);
    assert.deepEqual([...level.compressed.bytes], [...BLOCK]);
    assert.ok(!(level.compressed.bytes.buffer instanceof ArrayBuffer)
        || level.compressed.bytes.buffer.byteLength > 8, 'not an array of its own');
});

test('blocks the cache has no room for are GL_OUT_OF_MEMORY, said as a loss, the level as it '
    + 'was', ()=>{
    const { gl, losses, full } = fixture();
    const [texture] = gl.glGenTextures(1);
    gl.glBindTexture(GL.TEXTURE_2D, texture);
    gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, GL.COMPRESSED_RGB_S3TC_DXT1_EXT, 4, 4, 0, 8,
        BLOCK);
    full.on = true;
    gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, GL.COMPRESSED_RGB_S3TC_DXT1_EXT, 4, 4, 0, 8,
        Uint8Array.of(9, 9, 9, 9, 9, 9, 9, 9));
    assert.equal(gl.glGetError(), GL.OUT_OF_MEMORY);
    assert.match(losses[0] ?? '', /no room in the run's cache for 8 bytes of blocks/);
    const level = gl.shareGroup.textures.objects.get(texture).levels.get(0);
    assert.deepEqual([...level.compressed.bytes], [...BLOCK]);
});

test('a sized compressed level\'s blocks are kept in memory held in the run\'s cache', ()=>{
    const { gl, live } = fixture();
    const [texture] = gl.glGenTextures(1);
    gl.glBindTexture(GL.TEXTURE_2D, texture);
    const block = Uint8Array.of(255, 255, 0, 0, 0, 0, 0, 0);
    gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, TEX.COMPRESSED_RED_RGTC1, 4, 4, 0, 8, block);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    assert.deepEqual([...live.values()], [{ name: 'gl/blocks', length: 8 }]);
    const level = gl.shareGroup.textures.objects.get(texture).levels.get(0);
    assert.deepEqual([...level.data], [...block]);
});

test('a level\'s bytes taken back from the texel store are memory held in the run\'s cache',
    async()=>{
        const run = await openRunCache({ budget: 16 << 20 });
        const names = channelSpace(run.join(), run.serve('texels'));
        try
        {
            /** @type {{ name: string, length: number }[]} */
            const asked = [];
            const spill = createLevelSpill({ store: createTexelStore({ cache: names }),
                kinds: ['texels'], holds: (name, length)=>{
                    asked.push({ name, length });
                    return roomy.api.hold(name, length);
                } });
            const texels = Uint8Array.from({ length: 4096 }, (_, at)=>at & 0xff);
            const level = new Level({ width: 32, height: 32, internalFormat: GL.RGBA,
                baseFormat: GL.RGBA, texels });
            assert.equal(spill.spill({}, level), 4096);
            const back = level.texels;
            assert.deepEqual(asked, [{ name: 'gl/level', length: 4096 }]);
            assert.notEqual(back, texels, 'the cache\'s memory, not the array it was given');
            assert.deepEqual([...back.subarray(4090)], [...texels.subarray(4090)]);
        }
        finally
        {
            await names.close();
            run.close();
        }
    });

test('a fault late in a compressed upload releases its hold and preserves the level', ()=>{
    const memory = new Uint8Array(0x4000);
    const guest = portOver(memory, {
        window: (address, length)=>{
            if (address >= 4096)
            {
                throw new Error('unreadable second page');
            }
            return memory.subarray(address, address + length);
        },
    });
    const { gl, live } = fixture(guest);
    const [texture] = gl.glGenTextures(1);
    gl.glBindTexture(GL.TEXTURE_2D, texture);
    const format = GL.COMPRESSED_RGB_S3TC_DXT1_EXT;
    const blocks = Uint8Array.of(0, 248, 0, 0, 0, 0, 0, 0);
    gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, format, 4, 4, 0, 8, blocks);
    const levels = gl.shareGroup.textures.objects.get(texture).levels;
    const original = levels.get(0);
    assert.throws(()=>gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, format, 4, 4, 0, 8, 4092),
        /unreadable second page/);
    assert.equal(levels.get(0), original);
    assert.deepEqual([...original.compressed.bytes], [...blocks]);
    assert.deepEqual([...live.values()], [{ name: 'gl/blocks', length: 8 }]);
});

test('a display list owns the selected unpack buffer bytes in the run cache', ()=>{
    const { gl, live } = fixture();
    const [texture] = gl.glGenTextures(1);
    gl.glBindTexture(GL.TEXTURE_2D, texture);
    const [pbo] = gl.glGenBuffersARB(1);
    gl.glBindBufferARB(GL.PIXEL_UNPACK_BUFFER, pbo);
    const source = Uint8Array.of(12, 34, 0, 248, 0, 0, 0, 0, 0, 0, 56);
    gl.glBufferDataARB(GL.PIXEL_UNPACK_BUFFER, source.length, source, GL.STATIC_DRAW);
    const list = gl.glGenLists(1);
    gl.glNewList(list, GL.COMPILE);
    gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, GL.COMPRESSED_RGB_S3TC_DXT1_EXT,
        4, 4, 0, 8, 2);
    gl.glEndList();
    const saved = gl.shareGroup.lists.objects.get(list).commands[0].args.at(-1);
    assert.deepEqual([...live.values()], [
        { name: 'gl/buffer', length: source.length }, { name: 'gl/lists', length: 8 },
    ]);
    assert.ok(saved.buffer.byteLength > saved.length);
    gl.glBufferSubDataARB(GL.PIXEL_UNPACK_BUFFER, 2, 8, new Uint8Array(8));
    gl.glDeleteBuffersARB([pbo]);
    gl.glCallList(list);
    gl.glDeleteLists(list, 1);
    const level = gl.shareGroup.textures.objects.get(texture).levels.get(0);
    assert.deepEqual([...level.compressed.bytes], [...source.subarray(2, 10)]);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
});

test('a refused list hold neither records nor executes a byte upload', ()=>{
    const { gl, live, losses, full } = fixture();
    const [texture] = gl.glGenTextures(1);
    gl.glBindTexture(GL.TEXTURE_2D, texture);
    const list = gl.glGenLists(1);
    gl.glNewList(list, GL.COMPILE_AND_EXECUTE);
    full.on = true;
    gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, GL.COMPRESSED_RGB_S3TC_DXT1_EXT,
        4, 4, 0, 8, new Uint8Array(8));
    gl.glEndList();
    assert.equal(gl.glGetError(), GL.OUT_OF_MEMORY);
    assert.equal(losses.length, 1);
    assert.match(losses[0], /display list/);
    assert.equal(live.size, 0);
    assert.equal(gl.shareGroup.lists.objects.get(list).commands.length, 0);
    full.on = false;
    gl.glCallList(list);
    assert.equal(gl.shareGroup.textures.objects.get(texture).levels.size, 0);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
});

/** @param {() => boolean} done */
async function until(done){
    for (let turns = 0; turns < 1000 && !done(); turns++)
    {
        await new Promise(resolve=>setTimeout(resolve, 0));
    }
}

test('texels only passed on are given back at once: a rectangle\'s, and those a display list'
    + ' has its copy of', ()=>{
    const { live, holds } = counted();
    const gl = /** @type {any} */ (createGlContext({ run: glRun, holds }));
    gl.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
    const texels = new Uint8Array(16 * 16 * 4).fill(9);
    const rooms = ()=>[...live.values()].filter(({ name })=>name === 'gl/rgba').length;
    gl.glBindTexture(GL.TEXTURE_2D, 1);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 16, 16, 0, GL.RGBA, GL.UNSIGNED_BYTE, texels);
    assert.equal(rooms(), 1, 'the level\'s own');
    for (let k = 0; k < 4; k++)
    {
        gl.glTexSubImage2D(GL.TEXTURE_2D, 0, 4, 4, 8, 8, GL.RGBA, GL.UNSIGNED_BYTE, texels);
        assert.equal(rooms(), 1, 'a rectangle\'s is written and let go of');
    }
    gl.glNewList(1, GL.COMPILE);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 16, 16, 0, GL.RGBA, GL.UNSIGNED_BYTE, texels);
    gl.glTexSubImage2D(GL.TEXTURE_2D, 0, 4, 4, 8, 8, GL.RGBA, GL.UNSIGNED_BYTE, texels);
    gl.glEndList();
    assert.equal(rooms(), 1);
    gl.glCallList(1);
    assert.equal(rooms(), 1);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
});

test('a level brought back from the texel store and spilled again holds nothing in the run\'s '
    + 'cache once the store has its bytes', async()=>{
    const run = await openRunCache({ budget: 16 << 20 });
    const names = channelSpace(run.join(), run.serve('texels'));
    try
    {
        const { live, holds } = counted();
        const store = createTexelStore({ cache: names });
        const spill = createLevelSpill({ store, kinds: ['texels'], holds });
        const texels = Uint8Array.from({ length: 4096 }, (_, at)=>at & 0xff);
        const level = new Level({ width: 32, height: 32, internalFormat: GL.RGBA,
            baseFormat: GL.RGBA, texels });
        spill.spill({}, level);
        assert.equal(level.texels.length, 4096, 'brought back');
        assert.deepEqual([...live.values()], [{ name: 'gl/level', length: 4096 }]);
        assert.equal(spill.spill({}, level), 4096);
        // The first went back before its room came; the second moves into the cache.
        await until(()=>store.figures().moved === 1);
        assert.equal(store.figures().moved, 1);
        assert.deepEqual([...live.values()], [], 'the level\'s hold let go of with its bytes');
        assert.deepEqual([...level.texels.subarray(4090)], [...texels.subarray(4090)]);
    }
    finally
    {
        await names.close();
        run.close();
    }
});

/**
 * Holds counted while live, let go of only by their own release (`Held.until`
 * hands the collector the counting release, so a hold the collector would let
 * go of still counts until it does).
 */
function counted(){
    /** @type {Map<number, { name: string, length: number }>} */
    const live = new Map();
    let next = 0;
    /** @param {string} name @param {number} length */
    const holds = (name, length)=>{
        const held = roomy.api.hold(name, length);
        const number = ++next;
        live.set(number, { name, length });
        const release = ()=>{
            if (live.delete(number))
            {
                held.release();
            }
        };
        return { bytes: held.bytes, release, until: (/** @type {object} */ owner)=>
            held.until(owner) };
    };
    return { live, holds };
}

test('a texture\'s levels given to a device and uploaded hold nothing in the run\'s cache once '
    + 'their bytes are let go', async()=>{
    const fake = createFakeDevice({ features: ['texture-compression-bc'] });
    const backend = createBackend({ scratches: testScratch, device: fake.device,
        queue: fake.queue, presentTo: ()=>{} });
    const runCache = await openRunCache({ budget: 64 << 20 });
    const texels = ownedSpace(runCache.reader,
        /** @type {NonNullable<ReturnType<typeof runCache.own>>} */ (runCache.own('texels')));
    const { live, holds } = counted();
    const renderer = createGpuRenderer({ backend,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        compressedTextures: true, texelCache: texels, holds });
    const gl = /** @type {any} */ (createGlContext({ run: glRun, holds, gpu: renderer }));
    gl.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
    try
    {
        gl.glEnable(GL.TEXTURE_2D);
        const [rgba, blocks, compressing] = gl.glGenTextures(3);
        for (let level = 0, side = 64; side >= 1; level++, side >>= 1)
        {
            gl.glBindTexture(GL.TEXTURE_2D, rgba);
            gl.glTexImage2D(GL.TEXTURE_2D, level, GL.RGBA, side, side, 0, GL.RGBA,
                GL.UNSIGNED_BYTE, new Uint8Array(side * side * 4).fill(level + 1));
            gl.glBindTexture(GL.TEXTURE_2D, blocks);
            const length = Math.ceil(side / 4) ** 2 * 16;
            gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, level,
                GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, side, side, 0, length,
                new Uint8Array(length).fill(level + 1));
            gl.glBindTexture(GL.TEXTURE_2D, compressing);
            gl.glTexImage2D(GL.TEXTURE_2D, level, GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, side, side,
                0, GL.RGBA, GL.UNSIGNED_BYTE, new Uint8Array(side * side * 4).fill(level + 1));
        }
        for (const name of [rgba, blocks, compressing])
        {
            gl.glBindTexture(GL.TEXTURE_2D, name);
            gl.glBegin(GL.TRIANGLES);
            gl.glTexCoord2f(0, 0);
            gl.glVertex2f(-1, -1);
            gl.glTexCoord2f(1, 0);
            gl.glVertex2f(1, -1);
            gl.glTexCoord2f(0, 1);
            gl.glVertex2f(-1, 1);
            gl.glEnd();
        }
        renderer.present(gl);
        await renderer.settled();
        assert.equal(gl.glGetError(), GL.NO_ERROR);
        const stats = /** @type {any} */ (renderer.diagnostics());
        assert.ok(stats.letGo > 0 && stats.blocksLetGo > 0, 'the device holds them alone');
        // The frame's own room for small uploads stays for the next frame's.
        assert.deepEqual([...live.values()].filter(({ name })=>name !== 'gl/upload'
            && name !== 'gl/immediate' && name !== 'gl/frame-texels'), [],
        'no level\'s bytes held past their upload');
    }
    finally
    {
        await texels.close();
        runCache.close();
    }
});

/** @param {any} gl @param {[number, string][]} stages @param {boolean} [separable] */
const programOf = (gl, stages, separable = false)=>{
    const program = gl.glCreateProgram();
    for (const [type, source] of stages)
    {
        const shader = gl.glCreateShader(type);
        gl.glShaderSource(shader, [source]);
        gl.glCompileShader(shader);
        gl.glAttachShader(program, shader);
        gl.glDeleteShader(shader);
    }
    if (separable)
    {
        gl.glProgramParameteri(program, GL.PROGRAM_SEPARABLE, 1);
    }
    gl.glLinkProgram(program);
    assert.deepEqual(gl.glGetProgramiv(program, GL.LINK_STATUS), [1],
        gl.glGetProgramInfoLog(program));
    return program;
};
const TINTED = 'uniform vec4 tint; void main() { gl_FragColor = tint; }';

test('a program\'s uniforms are held until it is deleted and nothing runs it, or it links again',
    ()=>{
        const { gl, live } = fixture();
        const stores = ()=>[...live.values()].filter(({ name })=>name === 'gl/uniforms').length;
        const tint = ()=>[...gl.side.glslExecutable().floats];
        const tinted = (/** @type {number} */ program, /** @type {number} */ value)=>{
            gl.glUseProgram(program);
            gl.uniform(gl.glGetUniformLocation(program, 'tint'), 1, [value, 0, 0, 1], 'f', 4);
        };
        const first = programOf(gl, [[GL.FRAGMENT_SHADER, TINTED]]);
        assert.equal(stores(), 1);
        gl.glLinkProgram(first);
        assert.equal(stores(), 1, 'what the link before made went with it');
        tinted(first, 0.5);
        gl.glDeleteProgram(first);
        assert.deepEqual([stores(), ...tint()], [1, 0.5, 0, 0, 1], 'in use, it is drawn with');
        gl.glUseProgram(0);
        assert.equal(stores(), 0);

        const [pipeline] = gl.genProgramPipelines(1);
        const staged = programOf(gl, [[GL.FRAGMENT_SHADER, TINTED]], true);
        tinted(staged, 0.25);
        gl.glUseProgram(0);
        gl.glUseProgramStages(pipeline, 2, staged);
        gl.glActiveShaderProgram(pipeline, staged);
        gl.glBindProgramPipeline(pipeline);
        gl.glDeleteProgram(staged);
        assert.deepEqual(tint(), [0.25, 0, 0, 1], 'a pipeline runs it still');
        assert.equal(stores(), 2, 'its own and the pipeline\'s');
        gl.glUseProgramStages(pipeline, 2, 0);
        assert.equal(stores(), 2, 'glUniform writes it through the pipeline');
        gl.glDeleteProgramPipelines([pipeline]);
        assert.equal(stores(), 0);

        tinted(programOf(gl, [[GL.FRAGMENT_SHADER, TINTED]]), 1);
        assert.equal(gl.glGetError(), GL.NO_ERROR);
        gl.destroy();
        assert.equal(stores(), 0, 'the group went with its last context');
    });
