/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A context over a fake device that takes S3TC blocks, for the tests of what reaches it. */

import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { createGpuRenderer } from './gpu.js';
import { createBackend } from '../webgpu/backend.js';
import { encodesBlocks } from '../webgpu/internal/block-encoder.fixture.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { glRun } from './run.fixture.js';

/**
 * A device with `texture-compression-bc`, a renderer that samples BC, and a context.
 *
 * @param {{ blocks?: boolean }} [device]  `blocks` false: a device that takes none
 */
export function rig({ blocks = true } = {}){
    const fake = createFakeDevice({ features: blocks ? ['texture-compression-bc'] : [],
        programs: encodesBlocks });
    const backend = createBackend({ scratches: testScratch, device: fake.device,
        queue: fake.queue, presentTo: ()=>{} });
    const renderer = createGpuRenderer({
        backend,
        compressedTextures: blocks,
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
    return { gl, frame, surface, writes, renderer, fake };
}

/** @param {number} n @param {number} seed */
export const noise = (n, seed)=>{
    let state = seed;
    return new Uint8Array(n).map(()=>{
        state = (state * 1103515245 + 12345) >>> 0;
        return state >>> 24;
    });
};
