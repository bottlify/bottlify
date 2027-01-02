/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A texture whose levels went up to the device and were let go of there
 * (`gpu.js` `textureFor`), made again on the device in another shape: its
 * base level given at another size and back, its chain cut and grown, its
 * base given in another format. Every level the program gave and did not
 * change keeps its texels through each copy, never black, RGBA, S3TC and a
 * sized format, 2D and cube alike; and a rectangle written into a level the
 * device holds alone reaches the copy that takes it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { GL } from './constants.js';
import { TEX } from './formats.js';
import { decodeS3tc } from './texture.js';
import { createGlContext } from './context.js';
import { createGpuRenderer } from './gpu.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { testHold, testScratch } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { deviceCopy } from './device-copy.fixture.js';
import { glRun } from './run.fixture.js';

/** @param {Uint8Array} bytes */
const digest = bytes=>createHash('sha1').update(bytes).digest('hex').slice(0, 12);

/** A level's bytes, different for every seed. @param {number} length @param {number} seed */
const pattern = (length, seed)=>Uint8Array.from({ length }, (_, at)=>(at * 31 + seed * 97
    + (at >> 7) * 13) & 0xff);

/**
 * A context drawing on a fake device that can hold S3TC, and what the device
 * holds of a texture's level, as the fake keeps every level and layer of a copy.
 */
function deviceRun(){
    const fake = createFakeDevice({ features: ['texture-compression-bc'] });
    const backend = createBackend({ scratches: testScratch,
        device: fake.device, queue: fake.queue, presentTo: ()=>{} });
    /** @type {string[]} */
    const said = [];
    /** @type {(detail: string, severity?: string) => void} */
    const divergence = detail=>{
        said.push(detail);
    };
    const renderer = createGpuRenderer({
        backend,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        divergence,
        compressedTextures: true,
        ...deviceRooms(),
    });
    const gl = /** @type {any} */ (createGlContext({ run: glRun, gpu: renderer, divergence,
        holds: testHold }));
    gl.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
    gl.glPixelStorei(GL.UNPACK_ALIGNMENT, 1);
    return {
        gl, said,
        /** A draw sampling the bound texture, and its frame. */
        draw: async()=>{
            gl.glBegin(GL.TRIANGLES);
            gl.glTexCoord3f(0, 0, 1);
            gl.glVertex2f(-1, -1);
            gl.glTexCoord3f(1, 0, 1);
            gl.glVertex2f(1, -1);
            gl.glTexCoord3f(0, 1, 1);
            gl.glVertex2f(-1, 1);
            gl.glEnd();
            renderer.present(gl);
            await renderer.settled();
            // What a real device would have refused: a frame it drops whole.
            assert.deepEqual(fake.errors, [], 'the device refused nothing');
        },
        /**
         * The device's copy of texture `name` now: its format and levels, and
         * what it holds of level `mip` of `face`.
         *
         * @param {number} name
         */
        copyOf: (/** @type {number} */ name)=>deviceCopy(fake, name),
    };
}

/** DXT5 blocks of a level of `side`. @param {number} side */
const blockBytes = side=>Math.max(1, Math.ceil(side / 4)) ** 2 * 16;

/**
 * A form a level is given in: RGBA texels, DXT5 blocks, or RGBA16F (a sized
 * level, its half floats kept as given).
 *
 * @typedef {'rgba' | 'dxt5' | 'half'} Form
 * @typedef {{ form: Form, bytes: Uint8Array }} Given
 */

/**
 * @param {any} gl @param {number} image  the target or cube face @param {number} level
 * @param {number} side @param {Given} given
 */
function give(gl, image, level, side, given){
    if (given.form === 'dxt5')
    {
        gl.glCompressedTexImage2DARB(image, level, GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, side, side,
            0, given.bytes.length, given.bytes);
        return;
    }
    const half = given.form === 'half';
    gl.glTexImage2D(image, level, half ? TEX.RGBA16F : GL.RGBA, side, side, 0, GL.RGBA,
        half ? GL.HALF_FLOAT : GL.UNSIGNED_BYTE, given.bytes);
}

/** @param {number} side @param {Form} form @param {number} seed @returns {Given} */
const made = (side, form, seed)=>({ form, bytes: form === 'dxt5'
    ? pattern(blockBytes(side), seed)
    // Half floats of 0 to 1 and back, none a NaN a device would not keep as given.
    : form === 'half' ? new Uint8Array(new Uint16Array(side * side * 4)
        .map((_, at)=>(at * 7 + seed * 13) % 0x3c00).buffer)
        : pattern(side * side * 4, seed) });

const SIDE = 16;
const CHAIN = 5;

/**
 * The re-shapes: how the program changes the texture after its first chain
 * went up, each step a level given anew (`form` where its form is not the
 * texture's) and a draw after it. A level of a size the chain does not take
 * cuts the chain there: the levels past it are no copy's until it is mended.
 *
 * @type {Record<string, { level: number, side: number, form?: Form }[]>}
 */
const RESHAPES = {
    'its base given at another size and back': [{ level: 0, side: SIDE * 2 },
        { level: 0, side: SIDE }],
    'its chain cut in the middle and mended': [{ level: 2, side: SIDE }, { level: 2, side: 4 }],
    'its last level given at another size and back': [{ level: CHAIN - 1, side: 4 },
        { level: CHAIN - 1, side: 1 }],
};

/** The forms a texture is given in. @type {Record<string, Form>} */
const FORMS = { RGBA: 'rgba', DXT5: 'dxt5', RGBA16F: 'half' };
/** The forms a level the device holds alone is read back or written in part in. */
const UNSIZED = { RGBA: FORMS.RGBA, DXT5: FORMS.DXT5 };
const TARGETS = {
    '2D': { target: GL.TEXTURE_2D, faces: [GL.TEXTURE_2D] },
    cube: { target: GL.TEXTURE_CUBE_MAP,
        faces: [0, 1, 2, 3, 4, 5].map(face=>GL.TEXTURE_CUBE_MAP_POSITIVE_X + face) },
};

/**
 * Gives a texture its chain, draws it (its levels go up and are let go of),
 * then makes each step of `steps`, a draw after each; answers what the
 * program gave at every level and face last.
 *
 * @param {ReturnType<typeof deviceRun>} run @param {number} target @param {number[]} faces
 * @param {Form} form
 * @param {{ level: number, side: number, form?: Form }[]} steps
 */
async function reshaped(run, target, faces, form, steps){
    const { gl } = run;
    const [name] = gl.glGenTextures(1);
    gl.glEnable(target === GL.TEXTURE_2D ? GL.TEXTURE_2D : GL.TEXTURE_CUBE_MAP);
    gl.glBindTexture(target, name);
    // Complete in every shape: a draw takes each one to the device.
    gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    /** What each level and face holds as the program gave it: `level:face`. @type {Map<string, { side: number, given: Given }>} */
    const given = new Map();
    let seed = 0;
    /** @param {number} level @param {number} side @param {Form} as */
    const giveAll = (level, side, as)=>{
        for (const [face, image] of faces.entries())
        {
            const one = made(side, as, ++seed);
            give(gl, image, level, side, one);
            given.set(`${level}:${face}`, { side, given: one });
        }
    };
    for (let level = 0; level < CHAIN; level++)
    {
        giveAll(level, SIDE >> level, form);
    }
    await run.draw();
    for (const step of steps)
    {
        giveAll(step.level, step.side, step.form ?? form);
        await run.draw();
    }
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    return { name, given };
}

for (const [name, form] of Object.entries(FORMS))
{
    for (const [shape, { target, faces }] of Object.entries(TARGETS))
    {
        for (const [reshape, steps] of Object.entries(RESHAPES))
        {
            test(`an ${name} ${shape} texture let go of on the device and made again there with `
                + `${reshape} keeps every level it was given, none black`, async()=>{
                const run = deviceRun();
                const texture = await reshaped(run, target, faces, form, steps);
                const { given } = texture;
                const copy = run.copyOf(texture.name);
                assert.equal(copy.levels, CHAIN, 'the whole chain on the device');
                for (const [key, { given: one }] of given)
                {
                    const [level, face] = key.split(':').map(Number);
                    const held = copy.level(level, face);
                    if (!held)
                    {
                        assert.fail(`level ${key} on the device`);
                    }
                    assert.equal(digest(held), digest(one.bytes), `level ${key}`);
                }
                assert.deepEqual(run.said.filter(detail=>/black/.test(detail)), []);
            });
        }
    }
}

test('an S3TC texture let go of on the device whose base is given as RGBA and then as S3TC '
    + 'again keeps its other levels where they lie meanwhile, and its copy takes them back',
async()=>{
    for (const [shape, { target, faces }] of Object.entries(TARGETS))
    {
        const run = deviceRun();
        const { name, given } = await reshaped(run, target, faces, 'dxt5',
            [{ level: 0, side: SIDE, form: 'rgba' }, { level: 0, side: SIDE, form: 'dxt5' }]);
        const copy = run.copyOf(name);
        assert.match(String(copy.format), /^bc3/, `${shape}: one form again`);
        assert.equal(copy.levels, CHAIN, `${shape}: the whole chain on the device`);
        for (const [key, { given: one }] of given)
        {
            const [level, face] = key.split(':').map(Number);
            const held = copy.level(level, face);
            if (!held)
            {
                assert.fail(`${shape}: level ${key} on the device`);
            }
            assert.equal(digest(held), digest(one.bytes),
                `${shape}: level ${key}`);
        }
        assert.deepEqual(run.said.filter(detail=>/black/.test(detail)), [], shape);
    }
});

test('a level the device holds alone, past its texture\'s chain, is read back from where it '
    + 'lies, RGBA and S3TC', async()=>{
    for (const [form, given0] of Object.entries(UNSIZED))
    {
        const blocks = given0 === 'dxt5';
        const run = deviceRun();
        const { gl } = run;
        const { name, given } = await reshaped(run, GL.TEXTURE_2D, [GL.TEXTURE_2D], given0,
            [{ level: 0, side: SIDE * 2 }]);
        gl.glBindTexture(GL.TEXTURE_2D, name);
        const { side, given: one } = /** @type {{ side: number, given: Given }} */ (
            given.get('1:0'));
        const read = await (blocks ? gl.glGetCompressedTexImageARB(GL.TEXTURE_2D, 1)
            : gl.glGetTexImage(GL.TEXTURE_2D, 1, GL.RGBA, GL.UNSIGNED_BYTE));
        assert.equal(digest(read), digest(one.bytes), `${form}: level 1 of ${side}`);
        assert.deepEqual(run.said.filter(detail=>/zeros/.test(detail)), [], form);
    }
});

test('a rectangle written into a level the device holds alone, past its texture\'s chain, '
    + 'is in it when a copy takes the level again, RGBA and S3TC', async()=>{
    for (const [form, given0] of Object.entries(UNSIZED))
    {
        const blocks = given0 === 'dxt5';
        const run = deviceRun();
        const { gl } = run;
        const { name, given } = await reshaped(run, GL.TEXTURE_2D, [GL.TEXTURE_2D], given0,
            [{ level: 0, side: SIDE * 2 }]);
        // Level 1 lies in the first copy alone; a 4x4 corner of it written now.
        const corner = pattern(blocks ? 16 : 4 * 4 * 4, 77);
        if (blocks)
        {
            gl.glCompressedTexSubImage2DARB(GL.TEXTURE_2D, 1, 4, 4, 4, 4,
                GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, corner.length, corner);
        }
        else
        {
            gl.glTexSubImage2D(GL.TEXTURE_2D, 1, 4, 4, 4, 4, GL.RGBA, GL.UNSIGNED_BYTE, corner);
        }
        await run.draw();
        const back = made(SIDE, given0, 99);
        give(gl, GL.TEXTURE_2D, 0, SIDE, back);
        await run.draw();
        assert.equal(gl.glGetError(), GL.NO_ERROR, form);
        const side = SIDE >> 1;
        const expected = new Uint8Array(/** @type {{ given: Given }} */ (given.get('1:0'))
            .given.bytes);
        if (blocks)
        {
            // The block at 4,4 of a level two blocks wide.
            expected.set(corner, (1 * (side / 4) + 1) * 16);
        }
        else
        {
            for (let row = 0; row < 4; row++)
            {
                expected.set(corner.subarray(row * 16, row * 16 + 16), ((4 + row) * side + 4) * 4);
            }
        }
        const held = run.copyOf(name).level(1, 0);
        assert.equal(held && digest(held), digest(expected), `${form}: level 1 with its corner`);
    }
});

test('an S3TC level the device holds alone in a copy of its own form, its texture\'s copy '
    + 'now RGBA, is read back as its blocks and as its texels', async()=>{
    const run = deviceRun();
    const { gl } = run;
    const { name, given } = await reshaped(run, GL.TEXTURE_2D, [GL.TEXTURE_2D], 'dxt5',
        [{ level: 0, side: SIDE, form: 'rgba' }]);
    gl.glBindTexture(GL.TEXTURE_2D, name);
    const { side, given: one } = /** @type {{ side: number, given: Given }} */ (
        given.get('1:0'));
    const blocks = await gl.glGetCompressedTexImageARB(GL.TEXTURE_2D, 1);
    const texels = await gl.glGetTexImage(GL.TEXTURE_2D, 1, GL.RGBA, GL.UNSIGNED_BYTE);
    assert.equal(blocks && digest(blocks), digest(one.bytes), 'its blocks');
    assert.equal(texels && digest(texels), digest(/** @type {Uint8Array} */ (decodeS3tc(
        one.bytes, GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, side, side))), 'its texels');
    assert.deepEqual(run.said.filter(detail=>/zeros|this side/.test(detail)), []);
});

test('a block written into an S3TC level while its texture\'s copy is RGBA is in the level '
    + 'when the copy is S3TC again', async()=>{
    const run = deviceRun();
    const { gl } = run;
    const { name, given } = await reshaped(run, GL.TEXTURE_2D, [GL.TEXTURE_2D], 'dxt5',
        [{ level: 0, side: SIDE, form: 'rgba' }]);
    const block = pattern(16, 55);
    gl.glCompressedTexSubImage2DARB(GL.TEXTURE_2D, 1, 4, 4, 4, 4,
        GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, block.length, block);
    await run.draw();
    give(gl, GL.TEXTURE_2D, 0, SIDE, made(SIDE, 'dxt5', 98));
    await run.draw();
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    const side = SIDE >> 1;
    const expected = new Uint8Array(/** @type {{ given: Given }} */ (given.get('1:0')).given.bytes);
    expected.set(block, (1 * (side / 4) + 1) * 16);
    const held = run.copyOf(name).level(1, 0);
    assert.equal(held && digest(held), digest(expected), 'level 1 with its block');
});

test('a level below the base level that no copy takes keeps its texels: only the levels '
    + 'that went up are let go of', async()=>{
    const run = deviceRun();
    const { gl } = run;
    const [name] = gl.glGenTextures(1);
    gl.glEnable(GL.TEXTURE_2D);
    gl.glBindTexture(GL.TEXTURE_2D, name);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_BASE_LEVEL, 1);
    // Level 0 of a size level 1 is no mipmap of: no copy holds it.
    const zero = made(12, 'rgba', 1);
    give(gl, GL.TEXTURE_2D, 0, 12, zero);
    give(gl, GL.TEXTURE_2D, 1, SIDE, made(SIDE, 'rgba', 2));
    await run.draw();
    const read = await gl.glGetTexImage(GL.TEXTURE_2D, 0, GL.RGBA, GL.UNSIGNED_BYTE);
    assert.equal(read && digest(read), digest(zero.bytes), 'level 0 as given');
});
