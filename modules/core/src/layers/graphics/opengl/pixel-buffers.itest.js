/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Pixels read into a buffer object of the program's (GL_PIXEL_PACK_BUFFER, OpenGL 2.1 section
 * 4.3.2): what would be an address is a place in it, and the program's memory stays as it was.
 * And what an image's texels are read as, cleared (glClearTexImage) or given, by its format.
 * The core in Rust on both sides, as a program has it: the one in JavaScript never did this.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';

process.env.BOTTLIFY_GL_MODELS = 'both';
const { begin, side } = await import('./two-sides.fixture.js');

const [NAMES, TEXELS, FILLED, OUT] = [0x9000, 0x8000, 0x8100, 0xa000];
/** Where in the buffer, an address the program has memory at too; how much is looked at. */
const [PLACE, BYTES, AROUND] = [0x100, 16, 20];
/** Each reads four pixels of RGBA. The window's are zeros on the made-up device. */
const READS = Object.freeze({
    glReadPixels: [0, 0, 2, 2, GL.RGBA, GL.UNSIGNED_BYTE, PLACE],
    glReadnPixels: [0, 0, 2, 2, GL.RGBA, GL.UNSIGNED_BYTE, 64, PLACE],
    glGetTexImage: [GL.TEXTURE_2D, 0, GL.RGBA, GL.UNSIGNED_BYTE, PLACE],
    glGetnTexImage: [GL.TEXTURE_2D, 0, GL.RGBA, GL.UNSIGNED_BYTE, 64, PLACE],
    glGetTextureImage: [1, 0, GL.RGBA, GL.UNSIGNED_BYTE, 64, PLACE],
    glGetTextureSubImage: [1, 0, 0, 0, 0, 2, 2, 1, GL.RGBA, GL.UNSIGNED_BYTE, 64, PLACE],
});

test('pixels are read into the buffer bound for them, where the program said', async t=>{
    const on = await side(true);
    t.after(()=>on.end());
    await begin(on);
    on.write(TEXELS, new Uint8Array(BYTES).fill(0x55));
    on.write(FILLED, new Uint8Array(1024).fill(0x33));
    on.write(PLACE, new Uint8Array(BYTES).fill(0x77));
    await on.gl('glGenTextures', 1, NAMES);
    await on.gl('glBindTexture', GL.TEXTURE_2D, 1);
    await on.gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA8, 2, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        TEXELS);
    await on.gl('glGenBuffersARB', 1, NAMES);
    await on.gl('glBindBufferARB', GL.PIXEL_PACK_BUFFER, 1);
    for (const [name, words] of Object.entries(READS))
    {
        await on.gl('glBufferDataARB', GL.PIXEL_PACK_BUFFER, 1024, FILLED, GL.DYNAMIC_DRAW);
        // Read once, so that this side keeps the bytes the device is about to write over.
        await on.gl('glGetBufferSubDataARB', GL.PIXEL_PACK_BUFFER, PLACE, AROUND, OUT);
        await on.gl(name, ...words);
        assert.equal(await on.gl('glGetError'), 0, name);
        await on.gl('glGetBufferSubDataARB', GL.PIXEL_PACK_BUFFER, PLACE - 4, AROUND + 4, OUT);
        const texel = name.startsWith('glRead') ? 0 : 0x55;
        assert.deepEqual([...on.read(OUT, AROUND + 4)], [0x33, 0x33, 0x33, 0x33,
            ...new Array(BYTES).fill(texel), 0x33, 0x33, 0x33, 0x33], name);
        assert.ok(on.read(PLACE, BYTES).every(byte=>byte === 0x77), `${name}: the program's`);
    }
    await on.gl('glGetTexImage', GL.TEXTURE_2D, 0, GL.RGBA, GL.UNSIGNED_BYTE, 1020);
    assert.equal(await on.gl('glGetError'), GL.INVALID_OPERATION, 'past the buffer\'s end');
});

/** Each format's channels: what it holds of a colour, and what reading it back gives (4.6
 * compatibility, table 8.23). `null` is the colour's own. */
const FORMATS = Object.freeze({
    RGBA8: [0x8058, null, null, null, null], RGB8: [0x8051, null, null, null, 1],
    R8: [0x8229, null, 0, 0, 1], RG8: [0x822b, null, null, 0, 1],
    R16F: [0x822d, null, 0, 0, 1], RG16F: [0x822f, null, null, 0, 1],
    RGBA16F: [0x881a, null, null, null, null], R32F: [0x822e, null, 0, 0, 1],
    RGBA32F: [0x8814, null, null, null, null], RGBA16: [0x805b, null, null, null, null],
    RGB10_A2: [0x8059, null, null, null, null], R11F_G11F_B10F: [0x8c3a, null, null, null, 1],
    LUMINANCE: [0x1909, null, 0, 0, 1], LUMINANCE8: [0x8040, null, 0, 0, 1],
    LUMINANCE8_ALPHA8: [0x8045, null, 0, 0, null], INTENSITY8: [0x804b, null, 0, 0, 1],
    ALPHA8: [0x803c, 0, 0, 0, null],
});
/** Halves and ones are near enough in every one of them. */
const COLOUR = [0.5, 1, 0.5, 1];

test('an image cleared or given is read back as its format has it', async t=>{
    const on = await side(true);
    t.after(()=>on.end());
    await begin(on);
    on.write(TEXELS, new Uint8Array(new Float32Array(new Array(8).fill(COLOUR).flat()).buffer));
    await on.gl('glGenTextures', 1, NAMES);
    await on.gl('glBindTexture', GL.TEXTURE_2D, 1);
    /** @param {string} what @param {(k: number) => (number | null)[]} wanted */
    const read = async(what, wanted)=>{
        await on.gl('glGetTexImage', GL.TEXTURE_2D, 0, GL.RGBA, GL.FLOAT, OUT);
        assert.equal(await on.gl('glGetError'), 0, what);
        const values = new Float32Array(Uint8Array.from(on.read(OUT, 128)).buffer);
        for (let k = 0; k < 8; k++)
        {
            wanted(k).forEach((value, c)=>assert.ok(
                Math.abs(values[k * 4 + c] - (value ?? COLOUR[c])) < 0.01,
                `${what}, texel ${k}: ${values.slice(k * 4, k * 4 + 4)}`));
        }
    };
    const image = (/** @type {number} */ format, /** @type {number} */ from)=>on.gl('glTexImage2D',
        GL.TEXTURE_2D, 0, format, 4, 2, 0, GL.RGBA, GL.FLOAT, from);
    for (const [name, [format, ...channels]] of Object.entries(FORMATS))
    {
        const held = ()=>channels;
        await image(/** @type {number} */ (format), TEXELS);
        await read(`${name} given`, held);
        await image(/** @type {number} */ (format), 0);
        await on.gl('glClearTexImage', 1, 0, GL.RGBA, GL.FLOAT, TEXELS);
        await read(`${name} cleared`, held);
        await on.gl('glClearTexImage', 1, 0, GL.RGBA, GL.FLOAT, 0);
        const nothing = channels.map((one, c)=>(c === 3 && one === 1 ? 1 : 0));
        await read(`${name} cleared of all`, ()=>nothing);
        await on.gl('glClearTexSubImage', 1, 0, 1, 1, 0, 2, 1, 1, GL.RGBA, GL.FLOAT, TEXELS);
        await read(`${name}, a box cleared`, k=>(k === 5 || k === 6 ? channels : nothing));
    }
});
