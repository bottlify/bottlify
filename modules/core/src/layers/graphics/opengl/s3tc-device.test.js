/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * S3TC textures on a device that samples BC blocks: a texture whose levels
 * all hold blocks reaches the device as those blocks, a level made empty
 * (glTexStorage2D, glCompressedTexImage2D with no data) and filled by
 * glCompressedTexSubImage2D included; where WebGPU forces a decode (a base
 * level that is no whole number of blocks, levels a draw makes, texels
 * written into a level), the blocks are decoded into memory the context
 * keeps for it, not into an array made for each level, and the device gets
 * the texels the blocks decode to.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { createGpuRenderer } from './gpu.js';
import { decodeS3tc } from './texture.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { glRun } from './run.fixture.js';

const Bytes = Uint8Array;

/**
 * The texel arrays the S3TC decoder makes while `work` runs, counted by their
 * bytes: the decoder makes one only where its caller lends none. Its palette
 * and alpha scratch (sixteen bytes and less) are left out.
 *
 * @param {() => Promise<void>} work
 */
async function decodedArrays(work){
    const made = { arrays: 0, bytes: 0 };
    /** @type {Uint8ArrayConstructor} */
    const counting = new Proxy(Bytes, {
        /** @returns {object} */
        construct(target, args, newTarget){
            if (typeof args[0] === 'number' && args[0] > 16
                && /createS3tcDecoder/.test(new Error().stack ?? ''))
            {
                made.arrays++;
                made.bytes += args[0];
            }
            return Reflect.construct(target, args, newTarget === counting ? target : newTarget);
        },
    });
    globalThis.Uint8Array = counting;
    try
    {
        await work();
    }
    finally
    {
        globalThis.Uint8Array = Bytes;
    }
    return made;
}

/** A device with `texture-compression-bc`, a renderer that samples BC, and a context. */
function rig(){
    const fake = createFakeDevice({ features: ['texture-compression-bc'] });
    const backend = createBackend({ scratches: testScratch, device: fake.device,
        queue: fake.queue, presentTo: ()=>{} });
    const renderer = createGpuRenderer({
        backend,
        compressedTextures: true,
        createSampler: descriptor=>({ kind: 'sampler', descriptor }),
        texelCache: roomy.api.owner('texels'),
        holds: roomy.api.hold,
    });
    const gl = /** @type {any} */ (createGlContext({ run: glRun, holds: roomy.api.hold,
        gpu: renderer }));
    gl.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
    gl.glEnable(GL.TEXTURE_2D);
    const frame = async()=>{
        gl.glBegin(GL.TRIANGLES);
        gl.glTexCoord2f(0, 0);
        gl.glVertex2f(-1, -1);
        gl.glTexCoord2f(1, 0);
        gl.glVertex2f(1, -1);
        gl.glTexCoord2f(0, 1);
        gl.glVertex2f(-1, 1);
        gl.glEnd();
        renderer.present(gl);
        await renderer.settled();
    };
    /** The program's texture as the device holds it. */
    const surface = ()=>fake.calls.filter(call=>call.op === 'createTexture'
        && /^gl-texture:/.test(call.texture.descriptor.label)).map(call=>call.texture).at(-1);
    /** @param {number} level  the texel bytes each upload into that level of the texture took */
    const writes = level=>fake.calls.filter(call=>call.op === 'writeTexture'
        && call.destination.texture === surface() && call.destination.mipLevel === level);
    return { gl, frame, surface, writes };
}

/** @param {number} n @param {number} seed */
const noise = (n, seed)=>{
    let state = seed;
    return new Bytes(n).map(()=>{
        state = (state * 1103515245 + 12345) >>> 0;
        return state >>> 24;
    });
};

const DXT1 = GL.COMPRESSED_RGB_S3TC_DXT1_EXT;
const DXT5 = GL.COMPRESSED_RGBA_S3TC_DXT5_EXT;
/** @param {number} format @param {number} width @param {number} height */
const sizeOf = (format, width, height)=>Math.ceil(width / 4) * Math.ceil(height / 4)
    * (format === DXT5 ? 16 : 8);

/**
 * Every level of a `width` x `height` chain, given as blocks of `format`.
 *
 * @param {any} gl @param {number} format @param {number} width @param {number} height
 * @returns {Uint8Array[]} the blocks of each level
 */
function chain(gl, format, width, height){
    const levels = [];
    for (let level = 0; width >> level || height >> level; level++)
    {
        const w = Math.max(1, width >> level);
        const h = Math.max(1, height >> level);
        const blocks = noise(sizeOf(format, w, h), 7 + level);
        gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, level, format, w, h, 0, blocks.length,
            blocks);
        levels.push(blocks);
    }
    return levels;
}

test('where WebGPU makes an S3TC texture go up decoded, its levels decode into memory the'
    + ' context keeps, and the device gets what the blocks decode to', async()=>{
    /**
     * Each makes its texture and answers how to work out its base level's
     * texels, done after the count.
     *
     * @type {Record<string, (gl: any) => () => Uint8Array>}
     */
    const cases = {
        // WebGPU takes a BC texture only in whole blocks (its base level's size).
        'a base level of 6x6': gl=>{
            const [base] = chain(gl, DXT5, 6, 6);
            return ()=>/** @type {Uint8Array} */ (decodeS3tc(base, DXT5, 6, 6));
        },
        // A draw makes the levels below the base, and no draw writes blocks.
        'GL_GENERATE_MIPMAP': gl=>{
            gl.glTexParameteri(GL.TEXTURE_2D, GL.GENERATE_MIPMAP, 1);
            const blocks = noise(sizeOf(DXT1, 64, 64), 3);
            gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, DXT1, 64, 64, 0, blocks.length,
                blocks);
            return ()=>/** @type {Uint8Array} */ (decodeS3tc(blocks, DXT1, 64, 64));
        },
        // Texels written into a level: it holds them, and no longer its blocks.
        'glTexSubImage2D into the base level': gl=>{
            const [base] = chain(gl, DXT1, 32, 32);
            const rect = noise(4 * 4 * 4, 5);
            gl.glTexSubImage2D(GL.TEXTURE_2D, 0, 4, 8, 4, 4, GL.RGBA, GL.UNSIGNED_BYTE, rect);
            return ()=>{
                // The format has no alpha: what is written is opaque.
                rect.forEach((unused, at)=>{
                    rect[at | 3] = 255;
                });
                const texels = /** @type {Uint8Array} */ (decodeS3tc(base, DXT1, 32, 32));
                for (let y = 0; y < 4; y++)
                {
                    texels.set(rect.subarray(y * 16, y * 16 + 16), ((8 + y) * 32 + 4) * 4);
                }
                return texels;
            };
        },
    };
    /** @type {string[]} */
    const made = [];
    for (const [name, make] of Object.entries(cases))
    {
        const { gl, frame, surface, writes } = rig();
        gl.glBindTexture(GL.TEXTURE_2D, gl.glGenTextures(1)[0]);
        /** @type {() => Uint8Array} */
        let expected = ()=>new Bytes(0);
        const decoded = await decodedArrays(async()=>{
            expected = make(gl);
            await frame();
            await frame();
        });
        assert.equal(surface().format, 'rgba8unorm', `${name}: the texture goes up decoded`);
        const uploaded = writes(0);
        assert.equal(uploaded.length, 1, `${name}: its base level goes up once`);
        assert.deepEqual(uploaded[0].bytes, expected(), `${name}: the texels the blocks decode to`);
        if (decoded.arrays > 0)
        {
            made.push(`${name}: ${decoded.arrays} arrays, ${decoded.bytes} bytes`);
        }
    }
    assert.deepEqual(made, [], 'arrays made for decoded texels');
});

test('an S3TC level made empty and filled by glCompressedTexSubImage2D reaches a BC device as'
    + ' the blocks it was given', async()=>{
    for (const [name, empty] of /** @type {[string, (gl: any) => void][]} */ ([
        ['glTexStorage2D', gl=>gl.glTexStorage2D(GL.TEXTURE_2D, 7, DXT5, 64, 64)],
        ['glCompressedTexImage2D with no data', gl=>{
            for (let level = 0; level < 7; level++)
            {
                const side = 64 >> level;
                gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, level, DXT5, side, side, 0,
                    sizeOf(DXT5, side, side), null);
            }
        }],
    ]))
    {
        const { gl, frame, surface } = rig();
        gl.glBindTexture(GL.TEXTURE_2D, gl.glGenTextures(1)[0]);
        /** @type {Uint8Array[]} */
        const given = [];
        const made = await decodedArrays(async()=>{
            empty(gl);
            for (let level = 0; level < 7; level++)
            {
                const side = 64 >> level;
                const blocks = noise(sizeOf(DXT5, side, side), 11 + level);
                gl.glCompressedTexSubImage2DARB(GL.TEXTURE_2D, level, 0, 0, side, side, DXT5,
                    blocks.length, blocks);
                given.push(blocks);
            }
            await frame();
        });
        assert.equal(gl.glGetError(), GL.NO_ERROR);
        const held = surface();
        assert.equal(held.format, 'bc3-rgba-unorm', `${name}: the texture is BC on the device`);
        given.forEach((blocks, level)=>{
            assert.deepEqual(held.blocks.get(`${level}:0`), blocks,
                `${name}: level ${level} holds the very blocks given`);
        });
        assert.equal(made.arrays, 0, `${name}: ${made.arrays} arrays made for decoded texels,`
            + ` ${made.bytes} bytes`);
        // A byte a texel as BC3, where decoded it was four.
        assert.equal(held.blocks.get('0:0').length, 64 * 64, `${name}: the base level's bytes`);
    }
});

test('glTexStorage2D of S3TC on a BC device answers the blocks written into it', async()=>{
    const { gl, frame } = rig();
    gl.glBindTexture(GL.TEXTURE_2D, gl.glGenTextures(1)[0]);
    gl.glTexStorage2D(GL.TEXTURE_2D, 1, DXT1, 8, 8);
    const blocks = noise(sizeOf(DXT1, 4, 4), 9);
    gl.glCompressedTexSubImage2DARB(GL.TEXTURE_2D, 0, 4, 0, 4, 4, DXT1, blocks.length, blocks);
    const whole = new Bytes(sizeOf(DXT1, 8, 8));
    whole.set(blocks, 8);
    assert.deepEqual(await gl.glGetCompressedTexImageARB(GL.TEXTURE_2D, 0), whole,
        'before the device holds it');
    await frame();
    assert.deepEqual(await gl.glGetCompressedTexImageARB(GL.TEXTURE_2D, 0), whole,
        'read back from the device, which holds it alone');
    assert.equal(gl.glGetError(), GL.NO_ERROR);
});

test('a texture given levels but no base level goes to the device as nothing, and the next'
    + ' texture still does', async()=>{
    // A level a program gives first may be any of the chain, and a base level the cache
    // had no room for keeps nothing: the texture is incomplete until it has one.
    /** @type {Record<string, (gl: any) => void>} */
    const levelOne = {
        blocks: gl=>{
            const small = noise(sizeOf(DXT1, 4, 4), 1);
            gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 1, DXT1, 4, 4, 0, small.length, small);
        },
        texels: gl=>gl.glTexImage2D(GL.TEXTURE_2D, 1, GL.RGBA, 4, 4, 0, GL.RGBA,
            GL.UNSIGNED_BYTE, noise(4 * 4 * 4, 2)),
    };
    for (const [name, give] of Object.entries(levelOne))
    {
        const { gl, frame, surface } = rig();
        const [first, second] = gl.glGenTextures(2);
        gl.glBindTexture(GL.TEXTURE_2D, first);
        give(gl);
        gl.glBindTexture(GL.TEXTURE_2D, second);
        const [base] = chain(gl, DXT1, 8, 8);
        await frame();
        assert.equal(gl.glGetError(), GL.NO_ERROR, name);
        assert.deepEqual(surface().blocks.get('0:0'), base, `${name}: the complete texture`);
    }
});
