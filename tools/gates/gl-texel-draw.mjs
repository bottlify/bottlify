/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One OpenGL context of the engine's own on the page's GPU, which fills the textures of
 * `gl-texel-gate.mjs`, reads each through every kind of fragment stage and hands the pixels
 * back. A page loads this file: what the engine takes is imported from where the page is
 * served it (`tools/jsconfig.json` maps `/src/`).
 */

import { createGlContext } from '/src/layers/graphics/opengl/context.js';
import { createGpuRenderer } from '/src/layers/graphics/opengl/gpu.js';
import { GL } from '/src/layers/graphics/opengl/constants.js';
import { glRun } from '/src/layers/graphics/opengl/run.fixture.js';
import { createBackend } from '/src/layers/graphics/webgpu/backend.js';
import { deviceRooms } from '/src/layers/graphics/device-rooms.fixture.js';
import { portOver } from '/src/layers/memory/pointers.fixture.js';

const TEXT = 0x4000;
/** The side of the base level, a texel to a pixel. */
const SIDE = 8;
/** By whether it reads a cube. @param {boolean} cube */
const program = cube=>'!!ARBfp1.0\nTEX result.color, fragment.texcoord[0], texture[0],'
    + ` ${cube ? 'CUBE' : '2D'};\nEND\n`;
/** @param {boolean} cube */
const shader = cube=>`#version 120
uniform sampler${cube ? 'Cube' : '2D'} map;
void main() { gl_FragColor = texture${cube ? 'Cube' : '2D'}(map, gl_TexCoord[0].xy${
    cube ? 'z' : ''}); }`;
/** Where a face's texel at (s, t) of 0 to 1 is looked for (2.1, table 3.19), by its face. */
/** @type {((s: number, t: number) => number[])[]} */
const FACES = [(s, t)=>[1, -t, -s], (s, t)=>[-1, -t, s], (s, t)=>[s, 1, t], (s, t)=>[s, -1, -t],
    (s, t)=>[s, -t, 1], (s, t)=>[-s, -t, -1]];

/**
 * @param {any} gpu  a GPUDevice
 * @param {{ compressedTextures?: boolean, astcTextures?: boolean }} road  what S3TC goes up as
 */
export function openTexels(gpu, road){
    /** @type {string[]} */
    const said = [];
    const { scratches, holds, texelCache } = deviceRooms();
    const backend = createBackend(/** @type {any} */ ({ scratches, device: gpu, queue: gpu.queue,
        presentTo: ()=>{} }));
    const divergence = (/** @type {string} */ detail)=>said.push(detail);
    const renderer = createGpuRenderer(/** @type {any} */ ({ backend, texelCache, ...road,
        createSampler: (/** @type {any} */ descriptor)=>gpu.createSampler(descriptor),
        divergence }));
    const bytes = new Uint8Array(0x10000);
    /** @type {any} */
    const gl = createGlContext(/** @type {any} */ ({ run: glRun, holds, gpu: renderer,
        memory: { guest: portOver(bytes) }, divergence }));
    gl.attach({ width: SIDE, height: SIDE, doubleBuffered: true, depthBits: 0 });
    // One of each for a flat texture and one for a cube.
    const assembly = gl.glGenProgramsARB(2);
    const linked = [false, true].map((cube, k)=>{
        const text = program(cube);
        gl.glBindProgramARB(GL.FRAGMENT_PROGRAM_ARB, assembly[k]);
        bytes.set(new TextEncoder().encode(text), TEXT);
        gl.glProgramStringARB(GL.FRAGMENT_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB, text.length,
            TEXT);
        const made = gl.glCreateProgram();
        const stage = gl.glCreateShader(GL.FRAGMENT_SHADER);
        gl.glShaderSource(stage, [shader(cube)]);
        gl.glCompileShader(stage);
        gl.glAttachShader(made, stage);
        gl.glLinkProgram(made);
        return made;
    });

    /**
     * The bound texture's level `at`, or a cube's face, a texel to a pixel through one stage,
     * RGBA from the bottom row.
     *
     * @param {string} stage @param {number} at @param {boolean} cube @returns {Promise<number[]>}
     */
    const seen = async(stage, at, cube)=>{
        const side = cube ? SIDE : SIDE >> at;
        gl.glUseProgram(stage === 'shader' ? linked[Number(cube)] : 0);
        gl.glBindProgramARB(GL.FRAGMENT_PROGRAM_ARB, assembly[Number(cube)]);
        gl[stage === 'program' ? 'glEnable' : 'glDisable'](GL.FRAGMENT_PROGRAM_ARB);
        gl[cube ? 'glDisable' : 'glEnable'](GL.TEXTURE_2D);
        gl[cube ? 'glEnable' : 'glDisable'](GL.TEXTURE_CUBE_MAP);
        gl.glTexEnvi(GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, stage === 'combined' ? GL.COMBINE
            : GL.REPLACE);
        gl.glTexEnvi(GL.TEXTURE_ENV, GL.COMBINE_RGB, GL.REPLACE);
        gl.glTexEnvi(GL.TEXTURE_ENV, GL.COMBINE_ALPHA, GL.REPLACE);
        gl.glTexEnvi(GL.TEXTURE_ENV, GL.SOURCE0_RGB, GL.TEXTURE);
        gl.glTexEnvi(GL.TEXTURE_ENV, GL.SOURCE0_ALPHA, GL.TEXTURE);
        gl.glClearColor(0.5, 0.25, 0.75, 0.5);
        gl.glClear(GL.COLOR_BUFFER_BIT);
        gl.glViewport(0, 0, side, side);
        gl.glColor4f(1, 1, 1, 1);
        gl.glBegin(GL.QUADS);
        for (const [x, y] of [[0, 0], [1, 0], [1, 1], [0, 1]])
        {
            gl.glTexCoord3f(...cube ? FACES[at](x * 2 - 1, y * 2 - 1) : [x, y, 0]);
            gl.glVertex2f(x * 2 - 1, y * 2 - 1);
        }
        gl.glEnd();
        gl.glViewport(0, 0, SIDE, SIDE);
        return [...await gl.glReadPixels(0, 0, side, side, GL.RGBA, GL.UNSIGNED_BYTE)];
    };
    /** A texture filled by a case's steps, up to the one that asks for a look between them. */
    /** @param {any} c @param {(stages: string[]) => Promise<void>} look */
    const fill = async(c, look)=>{
        const names = gl.glGenTextures(2);
        const target = c.cube ? GL.TEXTURE_CUBE_MAP : GL.TEXTURE_2D;
        const bind = (/** @type {number} */ which)=>gl.glBindTexture(target, names[which]);
        for (const which of [1, 0])
        {
            bind(which);
            gl.glTexParameteri(target, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
            gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER,
                c.levels > 1 ? GL.NEAREST_MIPMAP_NEAREST : GL.NEAREST);
        }
        for (const step of c.steps)
        {
            const data = step.bytes ? Uint8Array.from(step.bytes) : null;
            bind(step.into ?? 0);
            switch (step.kind)
            {
                case 'blocks':
                    gl.glCompressedTexImage2DARB(c.cube ? GL.TEXTURE_CUBE_MAP_POSITIVE_X
                        + step.face : GL.TEXTURE_2D, step.level, step.format,
                    SIDE >> step.level, SIDE >> step.level, 0, data?.length, data);
                    break;
                case 'some blocks':
                    gl.glCompressedTexSubImage2DARB(GL.TEXTURE_2D, step.level, step.x, step.y,
                        step.width, step.height, step.format, data?.length, data);
                    break;
                case 'copied':
                    gl.glCopyImageSubData(names[1], GL.TEXTURE_2D, 0, step.from, step.from, 0,
                        names[0], GL.TEXTURE_2D, 0, step.into, step.into, 0, step.side,
                        step.side, 1);
                    break;
                case 'texels':
                    gl.glTexImage2D(GL.TEXTURE_2D, 0, step.format, SIDE, SIDE, 0, step.given,
                        step.type, data);
                    break;
                case 'target': {
                    gl.glTexImage2D(GL.TEXTURE_2D, 0, step.format, SIDE, SIDE, 0, step.given,
                        step.type, null);
                    const [buffer] = gl.glGenFramebuffers(1);
                    gl.bindFramebuffer(GL.FRAMEBUFFER, buffer, false);
                    gl.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0,
                        GL.TEXTURE_2D, names[0], 0);
                    gl.glClearColor(...step.clear);
                    gl.glClear(GL.COLOR_BUFFER_BIT);
                    gl.bindFramebuffer(GL.FRAMEBUFFER, 0, false);
                    break;
                }
                default:
                    // Drawn, a texture's bytes are the device's.
                    for (const which of step.both ? [1, 0] : [0])
                    {
                        bind(which);
                        await look(['program']);
                    }
            }
        }
        bind(0);
        return names;
    };

    /**
     * @param {any} c  a case of the gate's
     * @param {string[]} stages
     * @returns {Promise<{ seen: Record<string, number[][]>, error: number, said: string[] }>}
     *     by stage, each level's or face's pixels
     */
    const run = async(c, stages)=>{
        const names = await fill(c, async between=>{
            for (const stage of between)
            {
                await seen(stage, 0, false);
            }
        });
        /** @type {Record<string, number[][]>} */
        const all = {};
        for (const stage of stages)
        {
            all[stage] = [];
            for (let at = 0; at < (c.cube ? 6 : c.levels); at++)
            {
                all[stage].push(await seen(stage, at, c.cube === true));
            }
        }
        const error = gl.glGetError();
        gl.glDeleteTextures(names);
        const { failures } = /** @type {any} */ (renderer.diagnostics());
        return { seen: all, error, said: [...said.splice(0), ...failures ?? []] };
    };
    return { run, uploaded: ()=>/** @type {any} */ (renderer.diagnostics()),
        // Its matrices lie in memory every context here shares, and its buffers, 5.6 MB a case,
        // are the device's till the backend ends: the collector may never come for them.
        close(){
            gl.destroy();
            backend.dispose();
        } };
}
