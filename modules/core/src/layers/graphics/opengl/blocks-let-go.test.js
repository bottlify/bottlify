/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate for letting an S3TC texture's blocks go once a device that takes
 * them as BC holds them: seeded programs of DXT1, DXT3 and DXT5 textures with
 * whole mip chains - drawn, written in part, given again, copied between,
 * read back as blocks and as texels - run with the blocks kept (the reference) and let go. Every
 * answer, every loss and what the device holds of every level at the end must
 * be the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { createGpuRenderer } from './gpu.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { openRunCache } from '../../../process/run-cache.js';
import { ownedSpace } from '../../cache/module.js';
import { glRun } from './run.fixture.js';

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

/** The S3TC formats and the bytes of one block of each. */
const FORMATS = [
    { format: GL.COMPRESSED_RGB_S3TC_DXT1_EXT, block: 8 },
    { format: GL.COMPRESSED_RGBA_S3TC_DXT3_EXT, block: 16 },
    { format: GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, block: 16 },
];

/** @param {number} side @param {number} block */
const levelBytes = (side, block)=>Math.ceil(side / 4) * Math.ceil(side / 4) * block;

/** @param {Uint8Array | null} bytes */
const digest = bytes=>(bytes ? `${bytes.length}:${createHash('sha1').update(bytes)
    .digest('hex')}` : 'none');

/**
 * One run of a seeded program: its answers, its losses, and the blocks the
 * device holds of every level at the end.
 *
 * @param {number} seed @param {boolean} keepBlocks
 */
async function run(seed, keepBlocks){
    const next = random(seed);
    const fake = createFakeDevice({ features: ['texture-compression-bc'] });
    const backend = createBackend({ scratches: testScratch,
        device: fake.device, queue: fake.queue, presentTo: ()=>{} });
    // The root's names in the run's cache, where a frame's uploads wait for its replay.
    const runCache = await openRunCache({ budget: 64 << 20 });
    const texels = ownedSpace(runCache.reader,
        /** @type {NonNullable<ReturnType<typeof runCache.own>>} */ (runCache.own('texels')));
    /** @type {string[]} */
    const losses = [];
    const renderer = createGpuRenderer({
        backend,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        divergence: (detail, severity)=>{
            if (severity === 'loss')
            {
                losses.push(detail);
            }
        },
        compressedTextures: true,
        keepBlocks,
        holds: roomy.api.hold,
        texelCache: texels,
    });
    const gl = /** @type {any} */ (createGlContext({
        run: glRun, holds: roomy.api.hold, gpu: renderer }));
    gl.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
    /** @param {number} n */
    const bytes = n=>new Uint8Array(n).map(()=>next() & 0xff);
    /** @param {number} format @param {number} block @param {number} side @param {number} level */
    const give = (format, block, side, level)=>{
        const size = levelBytes(side, block);
        gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, level, format, side, side, 0, size,
            bytes(size));
    };
    const names = gl.glGenTextures(3 + next() % 3);
    const made = names.map((/** @type {number} */ name)=>{
        const { format, block } = FORMATS[next() % FORMATS.length];
        const side = 16 << next() % 3;
        gl.glBindTexture(GL.TEXTURE_2D, name);
        for (let level = 0; side >> level >= 1; level++)
        {
            give(format, block, side >> level, level);
        }
        return { name, format, block, side, levels: Math.log2(side) + 1 };
    });
    gl.glEnable(GL.TEXTURE_2D);
    /** @type {string[]} */
    const answers = [];
    for (let frame = 0; frame < 4; frame++)
    {
        for (let draw = 0; draw < 4 + next() % 4; draw++)
        {
            const one = made[next() % made.length];
            gl.glBindTexture(GL.TEXTURE_2D, one.name);
            const act = next() % 6;
            const level = next() % one.levels;
            const side = one.side >> level;
            if (act === 0 && side >= 8)
            {
                // A rectangle of blocks inside a level.
                const width = 4 * (1 + next() % (side / 4 - 1));
                const height = 4 * (1 + next() % (side / 4 - 1));
                const x = 4 * (next() % ((side - width) / 4 + 1));
                const y = 4 * (next() % ((side - height) / 4 + 1));
                const size = levelBytes(width, one.block) / Math.ceil(width / 4)
                    * Math.ceil(width / 4) * Math.ceil(height / 4) / Math.ceil(width / 4);
                gl.glCompressedTexSubImage2DARB(GL.TEXTURE_2D, level, x, y, width, height,
                    one.format, size, bytes(size));
            }
            else if (act === 1)
            {
                give(one.format, one.block, side, level);
            }
            else if (act === 2)
            {
                answers.push(`blocks ${one.name}/${level} `
                    + digest(await gl.glGetCompressedTexImageARB(GL.TEXTURE_2D, level)));
            }
            else if (act === 3)
            {
                answers.push(`texels ${one.name}/${level} `
                    + digest(await gl.glGetTexImage(GL.TEXTURE_2D, level, GL.RGBA,
                        GL.UNSIGNED_BYTE)));
            }
            else if (act === 4)
            {
                // A copy of a level into another texture of the same format.
                const other = made.find((/** @type {any} */ two)=>two !== one && two.format === one.format
                    && two.side >> level >= 4);
                if (other && side >= 4)
                {
                    const span = Math.min(side, other.side >> level);
                    gl.glCopyImageSubData(one.name, GL.TEXTURE_2D, level, 0, 0, 0, other.name,
                        GL.TEXTURE_2D, level, 0, 0, 0, span, span, 1);
                }
            }
            answers.push(`error ${gl.glGetError()}`);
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
    }
    // What the device holds of every level of every texture that is still the program's.
    /** @type {string[]} */
    const held = [];
    for (const texture of fake.calls.filter(call=>call.op === 'createTexture')
        .map(call=>call.texture))
    {
        if (texture.blocks && !texture.destroyed)
        {
            for (const [key, blocks] of [...texture.blocks].sort())
            {
                held.push(`${texture.descriptor.label} ${key} ${digest(blocks)}`);
            }
        }
    }
    const stats = /** @type {any} */ (renderer.diagnostics());
    await texels.close();
    runCache.close();
    return { answers, losses, held, blocksLetGo: stats.blocksLetGo,
        readBacks: fake.calls.filter(call=>call.op === 'copyTextureToBuffer').length };
}

test('gate: S3TC textures answer and reach the device the same with their blocks let go once '
    + 'the device holds them as BC as with the blocks kept', { timeout: 240_000 }, async()=>{
    let letGo = 0;
    let readBacks = 0;
    for (let seed = 1; seed <= 12; seed++)
    {
        const kept = await run(seed, true);
        const gone = await run(seed, false);
        assert.deepEqual(gone.answers, kept.answers, `seed ${seed}: the answers`);
        assert.deepEqual(gone.losses, kept.losses, `seed ${seed}: the losses`);
        assert.deepEqual(gone.held, kept.held, `seed ${seed}: what the device holds`);
        assert.equal(kept.blocksLetGo, 0, 'the reference keeps its blocks');
        letGo += gone.blocksLetGo;
        readBacks += gone.readBacks;
    }
    assert.ok(letGo > 0, `${letGo} bytes of blocks let go`);
    assert.ok(readBacks > 0, `${readBacks} levels read back from the device`);
});
