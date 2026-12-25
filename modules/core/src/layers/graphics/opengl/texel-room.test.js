/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A level load three times the run's cache: textures given levels one after
 * another with no swap between them, given again or deleted before any draw,
 * as a program loads a map. A level gone from its texture lets go of its room
 * in the cache at once, not when the collector finds it, so the load never
 * finds the cache full of levels no one has; and every level kept reaches the
 * device as given, RGBA texels and S3TC blocks, 2D and cube alike.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { createGpuRenderer } from './gpu.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { openRunCache } from '../../../process/run-cache.js';
import { ownedSpace } from '../../cache/module.js';
import { createScratches } from '../../cache/scratch.js';
import { testScratch } from '../../cache/testing.fixture.js';
import { deviceCopy } from './device-copy.fixture.js';
import { glRun } from './run.fixture.js';

const MIB = 1 << 20;
/** @param {Uint8Array} bytes */
const digest = bytes=>createHash('sha1').update(bytes).digest('hex');

/**
 * A run of `budget` bytes of cache with a disk (a run's folder on a fake
 * OPFS), and a GL context drawing on a fake device whose texels and holds
 * are that cache's, as a graphics worker's are; or, with no device, on the
 * processor's rasteriser, holding in the same cache.
 *
 * @param {number} budget @param {{ device?: boolean }} [options]
 */
async function loadRun(budget, { device = true } = {}){
    const { fakeOpfs } = await import('../../filesystem/internal/opfs.fixture.js');
    const { openRunFolder } = await import('../../filesystem/internal/run-folder.js');
    const runFolder = await openRunFolder({ root: fakeOpfs().root });
    const runCache = await openRunCache({ budget, runFolder: runFolder ?? undefined });
    // The keeper's first pack opens behind a promise, as every file on OPFS.
    await new Promise(resolve=>setTimeout(resolve, 0));
    const texelCache = ownedSpace(runCache.reader,
        /** @type {NonNullable<ReturnType<typeof runCache.own>>} */ (runCache.own('texels')));
    const rooms = createScratches(texelCache.space.hold);
    /** @type {string[]} */
    const losses = [];
    /** @type {(detail: string, severity?: string) => void} */
    const divergence = (detail, severity)=>{
        if (severity === 'loss')
        {
            losses.push(detail);
        }
    };
    const fake = createFakeDevice({ features: ['texture-compression-bc'] });
    const backend = createBackend({ scratches: testScratch,
        device: fake.device, queue: fake.queue, presentTo: ()=>{} });
    const renderer = createGpuRenderer({
        backend,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        divergence,
        texelCache,
        holds: (name, length)=>rooms.hold(name, length),
        compressedTextures: true,
    });
    const gl = /** @type {any} */ (createGlContext({ run: glRun, gpu: device ? renderer : undefined,
        divergence,
        holds: (name, length)=>rooms.hold(name, length) }));
    gl.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
    const draw = ()=>{
        gl.glBegin(GL.TRIANGLES);
        gl.glTexCoord3f(0, 0, 1);
        gl.glVertex2f(-1, -1);
        gl.glTexCoord3f(1, 0, 1);
        gl.glVertex2f(1, -1);
        gl.glTexCoord3f(0, 1, 1);
        gl.glVertex2f(-1, 1);
        gl.glEnd();
    };
    /**
     * What the device holds of texture `name`'s top level, by face.
     *
     * @param {number} name @param {number} faces
     */
    const given = (name, faces)=>{
        const copy = deviceCopy(fake, name);
        return Array.from({ length: faces }, (_, face)=>copy.level(0, face))
            .filter(bytes=>bytes !== null).map(bytes=>digest(/** @type {Uint8Array} */ (bytes)));
    };
    return {
        gl, losses, draw, given, fake,
        /** The bytes the run's cache holds for the context and device now, by kind. */
        heldBytes: (/** @type {string} */ name)=>rooms.figures().byName[name]?.bytes ?? 0,
        frame: async()=>{
            if (!device)
            {
                return;
            }
            renderer.present(gl);
            await renderer.settled();
            // What a real device would have refused: a frame it drops whole.
            assert.deepEqual(fake.errors, [], 'the device refused nothing');
        },
        close: async()=>{
            await texelCache.close();
            runCache.close();
        },
    };
}

/** A level's bytes, different for every texture, level and face. @param {number} length @param {number} seed */
const pattern = (length, seed)=>{
    const bytes = new Uint8Array(length);
    let value = seed * 2654435761 >>> 0;
    for (let at = 0; at < length; at += 4)
    {
        value = Math.imul(value ^ value >>> 15, 0x2c1b3c6d) + at >>> 0;
        bytes[at] = value;
        bytes[at + 1] = value >>> 8;
        bytes[at + 2] = value >>> 16;
        bytes[at + 3] = value >>> 24;
    }
    return bytes;
};

/**
 * The kinds of textures a load gives: a target, its faces, and whether a
 * level is given as S3TC blocks (DXT5, a byte a texel) or RGBA texels.
 */
const KINDS = {
    'RGBA 2D': { target: GL.TEXTURE_2D, faces: [GL.TEXTURE_2D], blocks: false },
    'RGBA cube': { target: GL.TEXTURE_CUBE_MAP,
        faces: [0, 1, 2, 3, 4, 5].map(face=>GL.TEXTURE_CUBE_MAP_POSITIVE_X + face), blocks: false },
    'DXT5 2D': { target: GL.TEXTURE_2D, faces: [GL.TEXTURE_2D], blocks: true },
    'DXT5 cube': { target: GL.TEXTURE_CUBE_MAP,
        faces: [0, 1, 2, 3, 4, 5].map(face=>GL.TEXTURE_CUBE_MAP_POSITIVE_X + face), blocks: true },
};

/**
 * How a load meets each texture before any draw: given once; given and
 * given again (a level re-specified, its first bytes no one's); or given and
 * deleted, every other one (a map's textures let go of before the next's load).
 */
const LOADS = ['given', 're-specified', 'deleted'];

for (const [kind, { target, faces, blocks }] of Object.entries(KINDS))
{
    for (const load of LOADS)
    {
        test(`a level load of ${kind} textures ${load} before a draw, three times the run's `
            + 'cache, loses nothing: a level gone lets its room go at once, and every level '
            + 'kept reaches the device as given', async()=>{
            // Two segments of 16 MiB.
            const run = await loadRun(32 * MIB);
            const { gl } = run;
            try
            {
                const side = 1024;
                const levelBytes = blocks ? side * side : side * side * 4;
                const count = Math.ceil(96 * MIB / (levelBytes * faces.length));
                const names = gl.glGenTextures(count);
                /** @param {number} image @param {Uint8Array} bytes */
                const give = (image, bytes)=>{
                    if (blocks)
                    {
                        gl.glCompressedTexImage2DARB(image, 0, GL.COMPRESSED_RGBA_S3TC_DXT5_EXT,
                            side, side, 0, levelBytes, bytes);
                        return;
                    }
                    gl.glTexImage2D(image, 0, GL.RGBA, side, side, 0, GL.RGBA, GL.UNSIGNED_BYTE,
                        bytes);
                };
                /** What each texture kept must hold, by face. @type {Map<number, string[]>} */
                const expected = new Map();
                for (const [at, name] of names.entries())
                {
                    gl.glBindTexture(target, name);
                    gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
                    /** @type {string[]} */
                    const levels = [];
                    for (const [face, image] of faces.entries())
                    {
                        if (load === 're-specified')
                        {
                            give(image, pattern(levelBytes, at * 8 + face + 4096));
                        }
                        const bytes = pattern(levelBytes, at * 8 + face);
                        levels.push(digest(bytes));
                        give(image, bytes);
                    }
                    assert.equal(gl.glGetError(), GL.NO_ERROR, `texture ${at}`);
                    if (load === 'deleted' && at % 2 === 0)
                    {
                        gl.glDeleteTextures([name]);
                        continue;
                    }
                    expected.set(name, levels);
                }
                assert.deepEqual(run.losses, [], 'nothing lost while loading');
                gl.glEnable(target === GL.TEXTURE_2D ? GL.TEXTURE_2D : GL.TEXTURE_CUBE_MAP);
                for (const name of expected.keys())
                {
                    gl.glBindTexture(target, name);
                    run.draw();
                    await run.frame();
                }
                assert.deepEqual(run.losses, [], 'nothing lost while drawing');
                for (const [name, levels] of expected)
                {
                    assert.deepEqual(run.given(name, faces.length), levels, `texture ${name}`);
                }
            }
            finally
            {
                await run.close();
            }
        });
    }
}

test('a block written into a level the device holds alone lets its room go once it went up, '
    + 'or when the level goes before it does', async()=>{
    const run = await loadRun(32 * MIB);
    const { gl } = run;
    try
    {
        const side = 64;
        const names = gl.glGenTextures(3);
        gl.glEnable(GL.TEXTURE_2D);
        for (const name of names)
        {
            gl.glBindTexture(GL.TEXTURE_2D, name);
            gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
            gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, GL.COMPRESSED_RGBA_S3TC_DXT5_EXT,
                side, side, 0, side * side, pattern(side * side, name));
            run.draw();
            await run.frame();
        }
        assert.equal(run.heldBytes('gl/blocks'), 0, 'the blocks are the device\'s');
        /** @param {number} name */
        const writeBlock = name=>{
            gl.glBindTexture(GL.TEXTURE_2D, name);
            gl.glCompressedTexSubImage2DARB(GL.TEXTURE_2D, 0, 8, 8, 4, 4,
                GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, 16, pattern(16, name + 9));
        };
        writeBlock(names[0]);
        assert.ok(run.heldBytes('gl/blocks') > 0, 'the block waits for its upload');
        run.draw();
        await run.frame();
        assert.equal(run.heldBytes('gl/blocks'), 0, 'sent, the block\'s room goes');
        writeBlock(names[1]);
        gl.glDeleteTextures([names[1]]);
        writeBlock(names[2]);
        gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, GL.COMPRESSED_RGBA_S3TC_DXT5_EXT,
            side, side, 0, side * side, null);
        assert.equal(run.heldBytes('gl/blocks'), side * side, 'only the level given again');
        assert.deepEqual(run.losses, []);
    }
    finally
    {
        await run.close();
    }
});

test('texels written into an S3TC level drawn by the processor are the level\'s own, in the '
    + 'run\'s cache, and their room goes with the level', async()=>{
    const run = await loadRun(32 * MIB, { device: false });
    const { gl } = run;
    try
    {
        const side = 64;
        const names = gl.glGenTextures(2);
        gl.glEnable(GL.TEXTURE_2D);
        for (const name of names)
        {
            gl.glBindTexture(GL.TEXTURE_2D, name);
            gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
            gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, GL.COMPRESSED_RGBA_S3TC_DXT5_EXT,
                side, side, 0, side * side, pattern(side * side, name));
            run.draw();
            gl.glTexSubImage2D(GL.TEXTURE_2D, 0, 8, 8, 4, 4, GL.RGBA, GL.UNSIGNED_BYTE,
                pattern(64, name + 9));
            run.draw();
        }
        assert.equal(run.heldBytes('gl/rgba'), 2 * side * side * 4, 'the written levels');
        gl.glDeleteTextures([names[0]]);
        assert.equal(run.heldBytes('gl/rgba'), side * side * 4, 'one level gone, its room too');
        gl.glBindTexture(GL.TEXTURE_2D, names[1]);
        gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, GL.COMPRESSED_RGBA_S3TC_DXT5_EXT,
            side, side, 0, side * side, pattern(side * side, 7));
        assert.equal(run.heldBytes('gl/rgba'), 0, 'the level given again, its texels\' room goes');
        assert.deepEqual(run.losses, []);
    }
    finally
    {
        await run.close();
    }
});

/**
 * The draws of a frame into texture `name`'s copy, and whether one samples a copy of blocks.
 *
 * @param {any} fake @param {number} name
 */
const drawsInto = (fake, name)=>({
    passes: fake.calls.filter((/** @type {any} */ call)=>call.op === 'beginRenderPass'
        && call.descriptor.colorAttachments?.[0]?.view?.texture?.descriptor?.label
            === `gl-texture:${name}`).length,
    fromBlocks: fake.calls.some((/** @type {any} */ call)=>call.op === 'createBindGroup'
        && call.descriptor.entries.some((/** @type {any} */ entry)=>
            entry.resource?.texture?.descriptor?.format === 'bc3-rgba-unorm')),
});

for (const [kind, { target, faces }] of Object.entries(KINDS).filter(([, one])=>one.blocks))
{
    /** The face written: a cube's last, a 2D texture's one. */
    const face = faces[faces.length - 1];
    const layer = faces.length - 1;
    test(`texels written into a ${kind} level the device holds alone wait in the run's cache, `
        + 'then go up after the level drawn from its blocks into the copy made in RGBA',
    async()=>{
        const run = await loadRun(32 * MIB);
        const { gl, fake } = run;
        try
        {
            const side = 64;
            const [name] = gl.glGenTextures(1);
            gl.glEnable(target);
            gl.glBindTexture(target, name);
            gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
            for (const [at, image] of faces.entries())
            {
                gl.glCompressedTexImage2DARB(image, 0, GL.COMPRESSED_RGBA_S3TC_DXT5_EXT,
                    side, side, 0, side * side, pattern(side * side, name * 8 + at));
            }
            run.draw();
            await run.frame();
            assert.equal(deviceCopy(fake, name).format, 'bc3-rgba-unorm');
            const rect = pattern(64, name + 9);
            gl.glTexSubImage2D(face, 0, 8, 8, 4, 4, GL.RGBA, GL.UNSIGNED_BYTE, rect);
            assert.equal(run.heldBytes('gl/rgba'), side * side * 4, 'the write waits in the cache');
            fake.calls.length = 0;
            run.draw();
            await run.frame();
            assert.equal(run.heldBytes('gl/rgba'), 0, 'sent, its room goes');
            const texels = deviceCopy(fake, name);
            assert.equal(texels.format, 'rgba8unorm');
            assert.deepEqual(drawsInto(fake, name), { passes: faces.length, fromBlocks: true },
                'every face drawn from the blocks\' copy into the new one');
            const level = /** @type {Uint8Array} */ (texels.level(0, layer));
            for (let y = 0; y < 4; y++)
            {
                assert.deepEqual(level.subarray(((8 + y) * side + 8) * 4,
                    ((8 + y) * side + 12) * 4), rect.subarray(y * 16, (y + 1) * 16),
                `row ${y} of the rectangle`);
            }
            assert.deepEqual(run.losses, []);
        }
        finally
        {
            await run.close();
        }
    });

    test(`a ${kind} chain one level of which is written as texels is drawn whole into the `
        + 'copy made in RGBA, and its levels of blocks go back exact when it is blocks again',
    async()=>{
        const run = await loadRun(32 * MIB);
        const { gl, fake } = run;
        try
        {
            const side = 64;
            const [name] = gl.glGenTextures(1);
            gl.glEnable(target);
            gl.glBindTexture(target, name);
            gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER, GL.NEAREST_MIPMAP_NEAREST);
            gl.glTexParameteri(target, GL.TEXTURE_MAX_LEVEL, 1);
            /** @type {string[]} */
            const tops = [];
            for (const [at, image] of faces.entries())
            {
                const top = pattern(side * side, name * 8 + at);
                tops.push(digest(top));
                gl.glCompressedTexImage2DARB(image, 0, GL.COMPRESSED_RGBA_S3TC_DXT5_EXT,
                    side, side, 0, side * side, top);
                gl.glCompressedTexImage2DARB(image, 1, GL.COMPRESSED_RGBA_S3TC_DXT5_EXT,
                    side / 2, side / 2, 0, side * side / 4, pattern(side * side / 4, at + 99));
            }
            run.draw();
            await run.frame();
            gl.glTexSubImage2D(face, 1, 8, 8, 4, 4, GL.RGBA, GL.UNSIGNED_BYTE,
                pattern(64, name + 9));
            fake.calls.length = 0;
            run.draw();
            await run.frame();
            assert.equal(deviceCopy(fake, name).format, 'rgba8unorm');
            assert.deepEqual(drawsInto(fake, name), { passes: 2 * faces.length,
                fromBlocks: true }, 'every level of every face drawn into the new copy');
            gl.glCompressedTexImage2DARB(face, 1, GL.COMPRESSED_RGBA_S3TC_DXT5_EXT,
                side / 2, side / 2, 0, side * side / 4, pattern(side * side / 4, 7));
            run.draw();
            await run.frame();
            const blocks = deviceCopy(fake, name);
            assert.equal(blocks.format, 'bc3-rgba-unorm');
            assert.deepEqual(faces.map((_, at)=>digest(
                /** @type {Uint8Array} */ (blocks.level(0, at)))), tops,
            'the top levels\' blocks, as given');
            assert.deepEqual(run.losses, []);
        }
        finally
        {
            await run.close();
        }
    });
}
