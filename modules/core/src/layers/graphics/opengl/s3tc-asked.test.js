/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A texture asked for in an S3TC format and given as plain texels, as a program has its driver
 * compress its own pictures: on a device that takes blocks it lies there as the blocks a pass of
 * the GPU's makes, and the program is told of them as of any compressed level. One that cannot
 * be, or is written in part once it is there, lies as texels and stays so.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { glRun } from './run.fixture.js';
import { roomy } from '../../cache/testing.fixture.js';
import { decodeS3tc, encodeS3tc } from './texture.js';
import { noise, rig } from './s3tc-rig.fixture.js';

const RGB1 = GL.COMPRESSED_RGB_S3TC_DXT1_EXT;
const RGBA1 = GL.COMPRESSED_RGBA_S3TC_DXT1_EXT;
const RGBA3 = GL.COMPRESSED_RGBA_S3TC_DXT3_EXT;
const RGBA5 = GL.COMPRESSED_RGBA_S3TC_DXT5_EXT;
const [WIDTH, HEIGHT] = [64, 32];

/** The levels of a `width` x `height` chain. @param {number} width @param {number} height */
const sizes = (width, height)=>Array.from({ length: 32 - Math.clz32(Math.max(width, height)) },
    (_, level)=>[Math.max(1, width >> level), Math.max(1, height >> level)]);

/** RGBA texels a driver is given, opaque where the format has no alpha.
 * @param {number} width @param {number} height @param {number} seed @param {boolean} opaque */
const picture = (width, height, seed, opaque)=>noise(width * height * 4, seed)
    .map((value, at)=>(opaque && at % 4 === 3 ? 255 : value));

/**
 * A chain given as texels for `internal`.
 *
 * @param {any} gl @param {number} internal @param {number} width @param {number} height
 * @param {boolean} [opaque] @returns {Uint8Array[]} each level's texels, as they are kept
 */
const given = (gl, internal, width = WIDTH, height = HEIGHT, opaque = false)=>
    sizes(width, height).map(([w, h], level)=>{
        gl.glTexImage2D(GL.TEXTURE_2D, level, internal, w, h, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            noise(w * h * 4, 11 + level));
        return picture(w, h, 11 + level, opaque);
    });

/** @param {any} gl @param {number} level @param {number} parameter */
const asked = (gl, level, parameter)=>gl.glGetTexLevelParameteriv(GL.TEXTURE_2D, level,
    parameter)[0];

for (const [name, internal, format, device, opaque] of /** @type {const} */ ([
    ['RGB DXT1', RGB1, RGB1, 'bc1-rgba-unorm', true],
    ['RGBA DXT1', RGBA1, RGBA1, 'bc1-rgba-unorm', false],
    ['RGBA DXT3', RGBA3, RGBA3, 'bc2-rgba-unorm', false],
    ['RGBA DXT5', RGBA5, RGBA5, 'bc3-rgba-unorm', false],
    ['GL_COMPRESSED_RGB', GL.COMPRESSED_RGB, RGB1, 'bc1-rgba-unorm', true],
    ['GL_COMPRESSED_RGBA', GL.COMPRESSED_RGBA, RGBA5, 'bc3-rgba-unorm', false],
]))
{
    test(`texels given for ${name} lie on the device as blocks, and the program is told of them`,
        async()=>{
            const { gl, frame, surface } = rig();
            gl.glBindTexture(GL.TEXTURE_2D, 1);
            const levels = given(gl, internal, WIDTH, HEIGHT, opaque);
            const expected = levels.map((texels, level)=>encodeS3tc(texels, format,
                ...(/** @type {[number, number]} */ (sizes(WIDTH, HEIGHT)[level]))));
            /** What the program is answered. */
            const told = async()=>{
                for (const [level, blocks] of expected.entries())
                {
                    assert.equal(asked(gl, level, GL.TEXTURE_COMPRESSED), 1);
                    assert.equal(asked(gl, level, GL.TEXTURE_INTERNAL_FORMAT), format);
                    assert.equal(asked(gl, level, GL.TEXTURE_COMPRESSED_IMAGE_SIZE),
                        blocks.length);
                }
                assert.deepEqual(await gl.glGetCompressedTexImageARB(GL.TEXTURE_2D, 0),
                    expected[0]);
                assert.equal(gl.glGetError(), GL.NO_ERROR);
            };
            await told();
            await frame();
            assert.equal(surface().format, device);
            expected.forEach((blocks, level)=>assert.deepEqual(
                surface().blocks.get(`${level}:0`), blocks, `level ${level}`));
            await told();
            const read = await gl.glGetTexImage(GL.TEXTURE_2D, 0, GL.RGBA, GL.UNSIGNED_BYTE);
            assert.deepEqual(read.packed ?? read,
                decodeS3tc(expected[0], format, WIDTH, HEIGHT), 'what the blocks decode to');
        });
}

test('a cube map asked for in blocks has every face so', async()=>{
    const { gl, frame, surface } = rig();
    gl.glDisable(GL.TEXTURE_2D);
    gl.glEnable(GL.TEXTURE_CUBE_MAP);
    gl.glBindTexture(GL.TEXTURE_CUBE_MAP, 1);
    gl.glTexParameteri(GL.TEXTURE_CUBE_MAP, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    for (let face = 0; face < 6; face++)
    {
        gl.glTexImage2D(0x8515 + face, 0, RGB1, 32, 32, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            noise(32 * 32 * 4, 40 + face));
    }
    await frame();
    assert.equal(surface().format, 'bc1-rgba-unorm');
    for (let face = 0; face < 6; face++)
    {
        assert.deepEqual(surface().blocks.get(`0:${face}`),
            encodeS3tc(picture(32, 32, 40 + face, true), RGB1, 32, 32), `face ${face}`);
    }
});

test('a level given again in the frame that drew it, and one longer than a piece, go up whole',
    async()=>{
        const { gl, frame, surface, fake } = rig();
        gl.glBindTexture(GL.TEXTURE_2D, 1);
        gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
        const texels = noise(500 * 516 * 4, 3);
        for (const each of [noise(texels.length, 2), texels])
        {
            gl.glTexImage2D(GL.TEXTURE_2D, 0, RGBA5, 500, 516, 0, GL.RGBA, GL.UNSIGNED_BYTE,
                each);
            gl.glBegin(GL.TRIANGLES);
            [[-1, -1], [1, -1], [-1, 1]].forEach(([x, y])=>gl.glVertex2f(x, y));
            gl.glEnd();
        }
        await frame();
        assert.deepEqual(surface().blocks.get('0:0'), encodeS3tc(texels, RGBA5, 500, 516));
        assert.deepEqual(fake.errors, []);
    });

/** What keeps a texture asked for in blocks as texels. @type {Record<string, { blocks?: boolean,
 *     width?: number, make?: (gl: any) => void }>} */
const PLAIN = {
    'the device takes no blocks': { blocks: false },
    'its base is no whole number of blocks': { width: 62 },
    'it makes its own levels': { make: gl=>gl.glTexParameteri(GL.TEXTURE_2D, GL.GENERATE_MIPMAP,
        1) },
    'it is written in part before it is there': { make: gl=>gl.glTexSubImage2D(GL.TEXTURE_2D, 0,
        4, 4, 8, 8, GL.RGBA, GL.UNSIGNED_BYTE, noise(256, 5)) },
};
for (const [why, { blocks = true, width = WIDTH, make = ()=>{} }] of Object.entries(PLAIN))
{
    test(`texels given for DXT5 stay texels where ${why}`, async()=>{
        const { gl, frame, surface } = rig({ blocks });
        gl.glBindTexture(GL.TEXTURE_2D, 1);
        const [base] = given(gl, RGBA5, width);
        make(gl);
        await frame();
        assert.equal(surface().format, 'rgba8unorm');
        assert.deepEqual(surface().bytes.subarray(0, 16), base.subarray(0, 16));
        assert.equal(asked(gl, 0, GL.TEXTURE_COMPRESSED), 1, 'compressed, as it was asked');
        assert.equal(asked(gl, 0, GL.TEXTURE_INTERNAL_FORMAT), RGBA5);
        assert.equal(gl.glGetError(), GL.NO_ERROR);
    });
}

test('a texture of made blocks written in part goes back to texels, and stays so', async()=>{
    const { gl, frame, surface } = rig();
    gl.glBindTexture(GL.TEXTURE_2D, 1);
    given(gl, RGBA5);
    await frame();
    assert.equal(surface().format, 'bc3-rgba-unorm');
    const rect = noise(256, 5);
    gl.glTexSubImage2D(GL.TEXTURE_2D, 0, 4, 4, 8, 8, GL.RGBA, GL.UNSIGNED_BYTE, rect);
    await frame();
    const texture = surface();
    assert.equal(texture.format, 'rgba8unorm');
    assert.deepEqual(texture.bytes.subarray((4 * WIDTH + 4) * 4, (4 * WIDTH + 12) * 4),
        rect.subarray(0, 32), 'the rectangle');
    // Given whole again, it could be blocks once more.
    given(gl, RGBA5);
    await frame();
    assert.equal(surface(), texture, 'no third copy');
    assert.equal(gl.glGetError(), GL.NO_ERROR);
});

for (const [how, give] of /** @type {[string, (gl: any) => void][]} */ ([
    ['given as texels', gl=>given(gl, RGBA5)],
    ['given as blocks', gl=>sizes(WIDTH, HEIGHT).forEach(([w, h], level)=>{
        const blocks = encodeS3tc(noise(w * h * 4, level + 1), RGBA5, w, h);
        gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, level, RGBA5, w, h, 0, blocks.length, blocks);
    })],
]))
{
    for (const there of [false, true])
    {
        test(`a texture of blocks ${how}, ${there ? 'on the device' : 'not yet sent'}, takes a`
            + ' copy of the framebuffer as texels', async()=>{
            const { gl, frame, surface, fake } = rig();
            gl.glBindTexture(GL.TEXTURE_2D, 1);
            give(gl);
            if (there)
            {
                await frame();
                assert.equal(surface().format, 'bc3-rgba-unorm');
            }
            gl.glCopyTexSubImage2D(GL.TEXTURE_2D, 0, 4, 4, 0, 0, 4, 4);
            await frame();
            assert.equal(surface().format, 'rgba8unorm');
            const into = fake.calls.filter(call=>call.op === 'beginRenderPass')
                .flatMap(call=>call.descriptor.colorAttachments)
                .map(one=>one.view.texture ?? one.view.descriptor?.texture)
                .filter(texture=>/^gl-texture:/.test(texture?.descriptor.label ?? ''));
            assert.ok(into.length > 0, 'the copy is drawn');
            assert.ok(into.every(texture=>texture.format === 'rgba8unorm'), 'into texels');
            assert.equal(gl.glGetError(), GL.NO_ERROR);
        });
    }
}

test('a level asked for in blocks is no colour attachment', ()=>{
    const { gl } = rig();
    gl.glBindTexture(GL.TEXTURE_2D, 1);
    given(gl, RGBA5);
    gl.bindFramebuffer(GL.FRAMEBUFFER, 7, true);
    gl.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, 1, 0);
    assert.equal(gl.glCheckFramebufferStatus(GL.FRAMEBUFFER), GL.FRAMEBUFFER_UNSUPPORTED);
});

for (const [where, make] of /** @type {[string, () => any][]} */ ([
    ['on a device', ()=>rig().gl],
    ['on the processor', ()=>{
        const gl = createGlContext({ run: glRun, holds: roomy.api.hold });
        gl.attach({ width: 8, height: 8, doubleBuffered: true });
        return gl;
    }],
]))
{
    test(`blocks copied into a level given as texels leave its others as they are made, ${where}`,
        async()=>{
            const gl = make();
            gl.glBindTexture(GL.TEXTURE_2D, 1);
            const texels = noise(16 * 16 * 4, 4);
            gl.glTexImage2D(GL.TEXTURE_2D, 0, RGBA5, 16, 16, 0, GL.RGBA, GL.UNSIGNED_BYTE,
                texels);
            gl.glBindTexture(GL.TEXTURE_2D, 2);
            const source = encodeS3tc(noise(16 * 16 * 4, 9), RGBA5, 16, 16);
            gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, RGBA5, 16, 16, 0, source.length,
                source);
            gl.glCopyImageSubData(2, GL.TEXTURE_2D, 0, 0, 0, 0, 1, GL.TEXTURE_2D, 0, 4, 0, 0, 4,
                4, 1);
            const expected = encodeS3tc(texels, RGBA5, 16, 16);
            expected.set(source.subarray(0, 16), 16);
            gl.glBindTexture(GL.TEXTURE_2D, 1);
            assert.deepEqual(await gl.glGetCompressedTexImageARB(GL.TEXTURE_2D, 0), expected);
            assert.equal(gl.glGetError(), GL.NO_ERROR);
        });
}
