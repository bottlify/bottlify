/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A level's texels going up to the device - read back from where they wait
 * in the store, a rectangle inside a level, or a level given no texels - in a
 * run's cache with no room left: the device is given what the level holds,
 * and no upload needs a room of the level's size to do it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { GL } from './constants.js';
import { TEX } from './formats.js';
import { createGlContext } from './context.js';
import { createGpuRenderer } from './gpu.js';
import { createLevelSpill } from './level-spill.js';
import { compressedBytes, decodeS3tc } from './texture.js';
import { Level } from './objects.js';
import { createTexelStore } from '../internal/texel-store.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { openRunCache } from '../../../process/run-cache.js';
import { channelSpace, ownedSpace } from '../../cache/module.js';
import { NoRoom } from '../../cache/scratch.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { glRun } from './run.fixture.js';

const SIDE = 512;
/** Where the rectangles written inside the given level lie. */
const RECTANGLES = [[16, 32], [SIDE - 64, SIDE - 48]];
const givenTexels = ()=>new Uint8Array(SIDE * SIDE * 4).map((_, at)=>at * 7);
const written = ()=>new Uint8Array(64 * 48 * 4).map((_, at)=>at * 13);
/** @param {Uint8Array} bytes */
const digest = bytes=>createHash('sha1').update(bytes).digest('hex');

/** What the device must hold: the given level with the rectangles in it, and the level of no texels. */
const EXPECTED = (()=>{
    const level = givenTexels();
    for (const [x, y] of RECTANGLES)
    {
        const rows = written();
        for (let row = 0; row < 48; row++)
        {
            level.set(rows.subarray(row * 256, row * 256 + 256), ((y + row) * SIDE + x) * 4);
        }
    }
    const opaque = new Uint8Array(SIDE * SIDE * 4).map((_, at)=>(at % 4 === 3 ? 255 : 0));
    return [digest(level), digest(opaque)];
})();

/**
 * A program that gives a level, lets it wait in the store, writes a
 * rectangle inside it and makes a level of no texels, each drawn; the
 * uploads' rooms held from `uploads`.
 *
 * @param {(name: string, length: number) => any} uploads
 */
async function run(uploads){
    const fake = createFakeDevice();
    const backend = createBackend({ scratches: testScratch,
        device: fake.device, queue: fake.queue, presentTo: ()=>{} });
    const runCache = await openRunCache({ budget: 64 << 20 });
    const texels = ownedSpace(runCache.reader,
        /** @type {NonNullable<ReturnType<typeof runCache.own>>} */ (runCache.own('texels')));
    /** @type {string[]} */
    const losses = [];
    /** @type {(name: string, length: number) => any} */
    const holds = (name, length)=>(name === 'gl/upload' ? uploads : roomy.api.hold)(name, length);
    const renderer = createGpuRenderer({
        backend,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        divergence: (detail, severity)=>{
            if (severity === 'loss')
            {
                losses.push(detail);
            }
        },
        texelCache: texels,
        holds,
    });
    const gl = /** @type {any} */ (createGlContext({ run: glRun, holds: roomy.api.hold,
        gpu: renderer }));
    gl.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
    const draw = ()=>{
        gl.glBegin(GL.TRIANGLES);
        gl.glTexCoord2f(0, 0);
        gl.glVertex2f(-1, -1);
        gl.glTexCoord2f(1, 0);
        gl.glVertex2f(1, -1);
        gl.glTexCoord2f(0, 1);
        gl.glVertex2f(-1, 1);
        gl.glEnd();
    };
    const frame = async()=>{
        renderer.present(gl);
        await renderer.settled();
    };
    const [given, blank] = gl.glGenTextures(2);
    gl.glEnable(GL.TEXTURE_2D);
    gl.glBindTexture(GL.TEXTURE_2D, given);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, SIDE, SIDE, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        givenTexels());
    // The level waits in the store until a draw needs it, and goes up from there.
    renderer.spill(new Set(gl.shareGroup.textures.objects.values()));
    draw();
    await frame();
    // Rectangles inside the level, rows narrower than the level's: one in its
    // corner, where the level's bytes end with its last row.
    for (const [x, y] of RECTANGLES)
    {
        gl.glTexSubImage2D(GL.TEXTURE_2D, 0, x, y, 64, 48, GL.RGBA, GL.UNSIGNED_BYTE, written());
        draw();
        await frame();
    }
    // A level of no texels: what goes up is zero.
    gl.glBindTexture(GL.TEXTURE_2D, blank);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGB, SIDE, SIDE, 0, GL.RGB, GL.UNSIGNED_BYTE, null);
    draw();
    await frame();
    /** What the device holds of every texture's levels, as text. */
    const held = fake.calls.filter(call=>call.op === 'createTexture'
        && call.texture.descriptor.label.startsWith('gl-texture'))
        .map(call=>(call.texture.bytes ? digest(call.texture.bytes) : 'none'));
    await texels.close();
    runCache.close();
    return { losses, held };
}

test('a level going up to a device asks the run\'s cache for no room of more than a piece: '
    + 'its rows go from where they lie, a level of no texels in pieces', async()=>{
    /** @type {number[]} */
    const asked = [];
    const { held, losses } = await run((name, length)=>{
        asked.push(length);
        return roomy.api.hold(name, length);
    });
    assert.deepEqual(held, EXPECTED);
    assert.deepEqual(losses, []);
    assert.ok(asked.length > 0 && asked.every(length=>length <= 256 << 10),
        `rooms asked: ${asked}`);
});

test('a level going up in a run\'s cache with no room left is a loss, said once, and the '
    + 'program goes on; what needs no room still goes up', async()=>{
    const { held, losses } = await run((name, length)=>{
        throw new NoRoom(name, length);
    });
    assert.equal(losses.length, 1, `losses: ${losses}`);
    assert.match(losses[0], /no room/);
    assert.equal(held[0], EXPECTED[0], 'the given level and its rectangles');
});

/** Seeded bytes. @param {number} length @param {number} seed */
const noise = (length, seed)=>{
    let state = seed;
    return Uint8Array.from({ length }, ()=>{
        state = Math.imul(state, 1103515245) + 12345 | 0;
        return state >>> 16 & 0xff;
    });
};

for (const kept of [false, true])
{
    test('an S3TC level goes up as texels, and any level into a frame begun, by pieces: no room, '
        + `held or kept for the frame, is of the level's size${kept ? ', its blocks kept' : ''}`,
    ()=>uploadsInPieces(kept));
}

/**
 * Levels given as blocks and as texels, each again in the frame that drew it, and a rectangle of
 * blocks within; `kept`: the program's side keeps the blocks once they are up, as it does while
 * frames are dumped. The device holds the levels, and no piece on the way up is of their size.
 *
 * @param {boolean} kept
 */
async function uploadsInPieces(kept){
    const [WIDTH, HEIGHT] = [516, 510];
    const fake = createFakeDevice();
    const backend = createBackend({ scratches: testScratch,
        device: fake.device, queue: fake.queue, presentTo: ()=>{} });
    const runCache = await openRunCache({ budget: 64 << 20 });
    const texels = ownedSpace(runCache.reader,
        /** @type {NonNullable<ReturnType<typeof runCache.own>>} */ (runCache.own('texels')));
    /** @type {[string, number][]} */
    const asked = [];
    /** The bodies kept for a frame, and the longest of those and of the rooms on the way up. */
    let [frames, longest] = [0, 0];
    /** @type {(name: string, length: number) => any} */
    const holds = (name, length)=>{
        asked.push([name, length]);
        longest = name === 'gl/upload' ? Math.max(longest, length) : longest;
        return roomy.api.hold(name, length);
    };
    const renderer = createGpuRenderer({ backend, holds, divergence: ()=>{},
        dumpDraws: kept,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        texelCache: { ...texels, fill: (key, length, write)=>{
            frames++;
            longest = Math.max(longest, length);
            return texels.fill(key, length, write);
        } } });
    const gl = /** @type {any} */ (createGlContext({ run: glRun, holds, gpu: renderer }));
    gl.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
    gl.glEnable(GL.TEXTURE_2D);
    const draw = ()=>{
        gl.glBegin(GL.TRIANGLES);
        for (const [x, y] of [[-1, -1], [1, -1], [-1, 1]])
        {
            gl.glTexCoord2f(x, y);
            gl.glVertex2f(x, y);
        }
        gl.glEnd();
    };
    /** @type {string[]} */
    const expected = [];
    /** @type {[string, number][]} */
    const decodedWhole = [];
    const names = gl.glGenTextures(4);
    [GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, GL.COMPRESSED_RGB_S3TC_DXT1_EXT].forEach((format, k)=>{
        gl.glBindTexture(GL.TEXTURE_2D, names[k]);
        gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
        const size = compressedBytes(format, WIDTH, HEIGHT);
        // Drawn, then given again in the frame, and a rectangle within its bands in the next.
        for (const seed of [1, 2])
        {
            gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, format, WIDTH, HEIGHT, 0, size,
                noise(size, seed));
            draw();
        }
        const level = /** @type {Uint8Array} */ (decodeS3tc(noise(size, 2), format, WIDTH, HEIGHT));
        renderer.present(gl);
        decodedWhole.push(...asked.splice(0).filter(([name])=>name === 'gl/rgba'));
        const part = noise(compressedBytes(format, 64, 300), 3);
        gl.glCompressedTexSubImage2DARB(GL.TEXTURE_2D, 0, 32, 100, 64, 300, format, part.length,
            part);
        draw();
        const rows = /** @type {Uint8Array} */ (decodeS3tc(part, format, 64, 300));
        for (let row = 0; row < 300; row++)
        {
            level.set(rows.subarray(row * 256, row * 256 + 256), ((100 + row) * WIDTH + 32) * 4);
        }
        kept && decodedWhole.push(...asked.filter(([name])=>name === 'gl/rgba'));
        renderer.present(gl);
        asked.length = 0;
        expected.push(digest(level));
    });
    // Texels given again in the frame that drew them.
    gl.glBindTexture(GL.TEXTURE_2D, names[2]);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    for (const seed of [4, 5])
    {
        gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, WIDTH, HEIGHT, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            noise(WIDTH * HEIGHT * 4, seed));
        draw();
    }
    renderer.present(gl);
    expected.push(digest(noise(WIDTH * HEIGHT * 4, 5)));
    // A volume written over in the frame that drew it: its slices go apart.
    const VOLUME = 300 * 260 * 3 * 4;
    const shader = gl.glCreateShader(GL.FRAGMENT_SHADER);
    gl.glShaderSource(shader, 'uniform sampler3D volume;'
        + 'void main(){ gl_FragColor = texture3D(volume, vec3(0.5)); }');
    gl.glCompileShader(shader);
    const program = gl.glCreateProgram();
    gl.glAttachShader(program, shader);
    gl.glLinkProgram(program);
    gl.glUseProgram(program);
    gl.glBindTexture(GL.TEXTURE_3D, names[3]);
    gl.glTexParameteri(GL.TEXTURE_3D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    gl.glTexImage3D(GL.TEXTURE_3D, 0, GL.RGBA8, 300, 260, 3, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        noise(VOLUME, 6));
    // Its pipeline is new: drawn before, so that the frame below is made at once.
    draw();
    renderer.present(gl);
    await renderer.settled();
    draw();
    gl.glTexSubImage3D(GL.TEXTURE_3D, 0, 0, 0, 0, 300, 260, 3, GL.RGBA, GL.UNSIGNED_BYTE,
        noise(VOLUME, 7));
    draw();
    renderer.present(gl);
    expected.push(digest(noise(VOLUME, 7)));
    await renderer.settled();
    const held = fake.calls.filter(call=>call.op === 'createTexture'
        && call.texture.descriptor.label.startsWith('gl-texture'))
        .map(call=>(call.texture.bytes ? digest(Buffer.concat([...call.texture.levels]
            .filter(([key])=>key.startsWith('0:')).sort(([one], [two])=>(one < two ? -1 : 1))
            .map(([, bytes])=>bytes))) : 'none'));
    await texels.close();
    runCache.close();
    assert.deepEqual(expected.filter(one=>!held.includes(one)), [], `the device holds ${held}`);
    assert.ok(frames > 0, 'some went into a frame begun');
    assert.ok(longest > 0 && longest <= 256 << 10, `the longest is of ${longest} bytes`);
    assert.deepEqual(decodedWhole, [], 'a level given as blocks is decoded whole nowhere');
}

test('a level the run\'s cache has no room to take back from the store is a loss and reads as '
    + 'nothing; its bytes keep waiting and come back once there is room', async()=>{
    const runCache = await openRunCache({ budget: 16 << 20 });
    const names = channelSpace(runCache.join(), runCache.serve('texels'));
    try
    {
        let room = false;
        /** @type {string[]} */
        const losses = [];
        const spill = createLevelSpill({ store: createTexelStore({ cache: names }),
            kinds: ['texels'], lose: detail=>losses.push(detail),
            holds: (name, length)=>{
                if (!room)
                {
                    throw new NoRoom(name, length);
                }
                return roomy.api.hold(name, length);
            } });
        const texels = Uint8Array.from({ length: 4096 }, (_, at)=>at & 0xff);
        const level = new Level({ width: 32, height: 32, internalFormat: GL.RGBA,
            baseFormat: GL.RGBA, texels });
        assert.equal(spill.spill({}, level), 4096);
        assert.equal(level.texels, null);
        assert.equal(losses.length, 1, `losses: ${losses}`);
        room = true;
        // Read again, not the null the assertion above narrowed it to.
        const texelsNow = ()=>level.texels;
        assert.deepEqual([...texelsNow()], [...texels]);
    }
    finally
    {
        await names.close();
        runCache.close();
    }
});

test('a level whose RGBA a processor\'s rasteriser finds no room for in the run\'s cache is a '
    + 'loss and reads as nothing, sized and S3TC alike', ()=>{
    /** @type {string[]} */
    const losses = [];
    const gl = /** @type {any} */ (createGlContext({ run: glRun,
        holds: (name, length)=>{
            if (name === 'gl/rgba')
            {
                throw new NoRoom(name, length);
            }
            return roomy.api.hold(name, length);
        },
        divergence: (detail, severity)=>{
            if (severity === 'loss')
            {
                losses.push(detail);
            }
        } }));
    gl.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
    const [sized, blocks] = gl.glGenTextures(2);
    gl.glBindTexture(GL.TEXTURE_2D, sized);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, TEX.RG8, 8, 8, 0, TEX.RG, GL.UNSIGNED_BYTE,
        new Uint8Array(8 * 8 * 2).fill(9));
    gl.glBindTexture(GL.TEXTURE_2D, blocks);
    gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, GL.COMPRESSED_RGB_S3TC_DXT1_EXT, 8, 8, 0,
        32, new Uint8Array(32).fill(5));
    for (const name of [sized, blocks])
    {
        assert.equal(gl.shareGroup.textures.objects.get(name).levels.get(0).texels, null);
    }
    assert.equal(losses.length, 2, `losses: ${losses}`);
});

test('a level of blocks goes into a frame begun by pieces of whole rows of blocks', async()=>{
    const [WIDTH, HEIGHT] = [1000, 1020];
    const fake = createFakeDevice();
    const runCache = await openRunCache({ budget: 64 << 20 });
    const texels = ownedSpace(runCache.reader,
        /** @type {NonNullable<ReturnType<typeof runCache.own>>} */ (runCache.own('texels')));
    /** @type {string[]} */
    const said = [];
    const renderer = createGpuRenderer({ compressedTextures: true, holds: roomy.api.hold,
        texelCache: texels,
        backend: createBackend({ scratches: testScratch, device: fake.device, queue: fake.queue,
            presentTo: ()=>{} }), divergence: detail=>said.push(detail),
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    const gl = /** @type {any} */ (createGlContext({ run: glRun, holds: roomy.api.hold,
        gpu: renderer }));
    gl.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
    gl.glEnable(GL.TEXTURE_2D);
    gl.glBindTexture(GL.TEXTURE_2D, 1);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    const size = compressedBytes(GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, WIDTH, HEIGHT);
    for (const seed of [1, 2])
    {
        gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, WIDTH,
            HEIGHT, 0, size, noise(size, seed));
        gl.glBegin(GL.TRIANGLES);
        gl.glVertex2f(-1, -1);
        gl.glVertex2f(1, -1);
        gl.glVertex2f(-1, 1);
        gl.glEnd();
    }
    const first = fake.calls.length;
    renderer.present(gl);
    await renderer.settled();
    const { texture } = fake.calls.find(call=>call.op === 'createTexture'
        && call.texture.descriptor.label === 'gl-texture:1');
    assert.equal(digest(texture.blocks.get('0:0')), digest(noise(size, 2)));
    const copies = fake.calls.slice(first).filter(call=>call.op === 'copyBufferToTexture');
    assert.ok(copies.length >= 4, `${copies.length} pieces`);
    assert.deepEqual(said, []);
    await texels.close();
    runCache.close();
});
