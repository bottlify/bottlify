/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a load leaves for the collector a level: a game gives thousands of them at once. Whole
 * chains are given out of the program's memory and drawn, as blocks, as texels, and as texels
 * for the driver to compress.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { createGpuRenderer } from './gpu.js';
import { bytesMadeIn } from './allocation-by-file.fixture.js';
import { glRun } from './run.fixture.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';

const DXT5 = GL.COMPRESSED_RGBA_S3TC_DXT5_EXT;
/** The levels of a chain from 128 x 128. */
const LEVELS = 8;
const TEXTURES = 40;
const AT = 0x100;

/** Loads `TEXTURES` chains by `give` and draws each, five to a frame.
 * @param {(gl: any, level: number, width: number) => void} give */
function loader(give){
    const fake = createFakeDevice({ features: ['texture-compression-bc'], quiet: true });
    const backend = createBackend({ scratches: testScratch, device: fake.device,
        queue: fake.queue, presentTo: ()=>{} });
    const renderer = createGpuRenderer({ backend, compressedTextures: true,
        createSampler: descriptor=>({ kind: 'sampler', descriptor }),
        texelCache: roomy.api.owner('texels'), holds: roomy.api.hold });
    /** @type {any} */
    const gl = createGlContext({ run: glRun, holds: roomy.api.hold, gpu: renderer,
        memory: { guest: portOver(new Uint8Array(1 << 17)) } });
    gl.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
    gl.glEnable(GL.TEXTURE_2D);
    return async()=>{
        for (let texture = 1; texture <= TEXTURES; texture++)
        {
            gl.glBindTexture(GL.TEXTURE_2D, texture);
            for (let level = 0; level < LEVELS; level++)
            {
                give(gl, level, 128 >> level);
            }
            gl.glBegin(GL.TRIANGLES);
            gl.glVertex2f(-1, -1);
            gl.glVertex2f(1, -1);
            gl.glVertex2f(-1, 1);
            gl.glEnd();
            if (texture % 5 === 0)
            {
                renderer.present(gl);
                await renderer.settled();
            }
        }
        assert.equal(gl.glGetError(), GL.NO_ERROR);
    };
}

/** @param {number} internal @returns {(gl: any, level: number, width: number) => void} */
const texels = internal=>(gl, level, width)=>gl.glTexImage2D(GL.TEXTURE_2D, level, internal,
    width, width, 0, GL.RGBA, GL.UNSIGNED_BYTE, AT);

/** The files a level passes through, and the most they make for one, its own record among it. */
const FILES = ['opengl/gpu.js', 'opengl/objects.js', 'opengl/context-textures.js',
    'internal/held-bytes.js', 'cache/scratch.js'];
const MOST = 920;

for (const [name, give] of /** @type {[string, Parameters<typeof loader>[0]][]} */ ([
    ['blocks', (gl, level, width)=>gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, level, DXT5,
        width, width, 0, Math.ceil(width / 4) ** 2 * 16, AT)],
    ['texels', texels(GL.RGBA)],
    ['texels to compress', texels(DXT5)],
]))
{
    test(`a load of ${name} makes little for each level`, async()=>{
        const load = loader(give);
        await load();
        const bytes = await bytesMadeIn(FILES, load, { windows: 4, interval: 256 })
            / (TEXTURES * LEVELS);
        assert.ok(bytes < MOST, `${Math.round(bytes)} bytes a level`);
    });
}
