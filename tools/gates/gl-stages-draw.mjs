/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One OpenGL context of the engine's own on the page's GPU, which draws the triangles of
 * `gl-stages-gate.mjs` and reads them back. A page loads this file: what the engine takes is
 * imported from where the page is served it (`tools/jsconfig.json` maps `/src/`).
 */

import { createGlContext } from '/src/layers/graphics/opengl/context.js';
import { createGpuRenderer } from '/src/layers/graphics/opengl/gpu.js';
import { GL } from '/src/layers/graphics/opengl/constants.js';
import { glRun } from '/src/layers/graphics/opengl/run.fixture.js';
import { createBackend } from '/src/layers/graphics/webgpu/backend.js';
import { deviceRooms } from '/src/layers/graphics/device-rooms.fixture.js';
import { portOver } from '/src/layers/memory/pointers.fixture.js';

/** Where the vertices, a program's text and nothing else lie in the context's memory. */
const VERTICES = 0x1000;
const TEXT = 0x4000;
/** A vertex: position 4, colour 4, secondary 3, fog coordinate 1, back colour 4. */
const STRIDE = 64;

/** @param {any} gpu  a GPUDevice @param {number} size  the drawable's side */
export function openStages(gpu, size){
    /** @type {string[]} */
    const said = [];
    const { scratches, holds, texelCache } = deviceRooms();
    const backend = createBackend(/** @type {any} */ ({ scratches, device: gpu, queue: gpu.queue,
        presentTo: ()=>{} }));
    const renderer = createGpuRenderer(/** @type {any} */ ({ backend, texelCache,
        createSampler: (/** @type {any} */ descriptor)=>gpu.createSampler(descriptor),
        divergence: (/** @type {string} */ detail)=>said.push(detail) }));
    const bytes = new Uint8Array(0x10000);
    /** @type {any} */
    const gl = createGlContext(/** @type {any} */ ({ run: glRun, holds, gpu: renderer,
        memory: { guest: portOver(bytes) },
        divergence: (/** @type {string} */ detail)=>said.push(detail) }));
    gl.attach({ width: size, height: size, doubleBuffered: true, depthBits: 24 });
    /** @type {Map<string, number>} */
    const programs = new Map();
    const program = (/** @type {number} */ target, /** @type {string} */ text)=>{
        const known = programs.get(text);
        const name = known ?? gl.glGenProgramsARB(1)[0];
        gl.glBindProgramARB(target, name);
        if (known === undefined)
        {
            programs.set(text, name);
            bytes.set(new TextEncoder().encode(text), TEXT);
            gl.glProgramStringARB(target, GL.PROGRAM_FORMAT_ASCII_ARB, text.length, TEXT);
        }
    };
    const shaders = (/** @type {string | null} */ vertex, /** @type {string | null} */ fragment)=>{
        const key = `${vertex}|${fragment}`;
        let made = programs.get(key);
        if (made === undefined)
        {
            made = /** @type {number} */ (gl.glCreateProgram());
            for (const [type, text] of [[GL.VERTEX_SHADER, vertex], [GL.FRAGMENT_SHADER, fragment]])
            {
                if (text !== null)
                {
                    const shader = gl.glCreateShader(type);
                    gl.glShaderSource(shader, [text]);
                    gl.glCompileShader(shader);
                    gl.glAttachShader(made, shader);
                }
            }
            gl.glLinkProgram(made);
            if (gl.glGetProgramiv(made, GL.LINK_STATUS)[0] !== 1)
            {
                throw new Error(gl.glGetProgramInfoLog(made));
            }
            programs.set(key, made);
        }
        gl.glUseProgram(made);
    };
    const turn = (/** @type {number} */ cap, /** @type {boolean} */ on)=>
        gl[on ? 'glEnable' : 'glDisable'](cap);

    /**
     * Draws one triangle under the whole state of `c`, set anew, and reads the drawable back.
     *
     * @param {any} c  a case of the gate's
     * @returns {Promise<{ pixels: number[], error: number, said: string[] }>}  rows from the
     *     bottom, RGBA
     */
    const draw = async c=>{
        new Float32Array(bytes.buffer, VERTICES, c.vertices.length).set(c.vertices);
        gl.glUseProgram(0);
        turn(GL.VERTEX_PROGRAM_ARB, c.vertexProgram !== null);
        turn(GL.FRAGMENT_PROGRAM_ARB, c.fragmentProgram !== null);
        if (c.vertexProgram !== null)
        {
            program(GL.VERTEX_PROGRAM_ARB, c.vertexProgram);
        }
        if (c.fragmentProgram !== null)
        {
            program(GL.FRAGMENT_PROGRAM_ARB, c.fragmentProgram);
        }
        if (c.vertexShader !== null || c.fragmentShader !== null)
        {
            shaders(c.vertexShader, c.fragmentShader);
        }
        gl.glClearColor(...c.clear);
        gl.glClear(GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT);
        gl.glShadeModel(c.flat ? GL.FLAT : GL.SMOOTH);
        turn(GL.VERTEX_PROGRAM_TWO_SIDE_ARB, c.twoSide);
        turn(GL.COLOR_SUM, c.sum);
        turn(GL.FOG, c.fog);
        gl.glFogf(GL.FOG_MODE, c.linear ? GL.LINEAR : GL.EXP);
        gl.glFogf(GL.FOG_DENSITY, c.density);
        gl.glFogf(GL.FOG_START, c.start);
        gl.glFogf(GL.FOG_END, c.end);
        gl.glFogfv(GL.FOG_COLOR, c.fogColour);
        gl.glFogf(GL.FOG_COORDINATE_SOURCE, c.coordinate ? GL.FOG_COORDINATE : GL.FRAGMENT_DEPTH);
        turn(GL.ALPHA_TEST, c.alpha !== null);
        gl.glAlphaFunc(GL.GREATER, c.alpha ?? 0);
        for (let k = 0; k < 6; k++)
        {
            const plane = c.planes.find((/** @type {any} */ one)=>one.number === k);
            turn(GL.CLIP_PLANE0 + k, plane !== undefined);
            if (plane)
            {
                gl.glClipPlane(GL.CLIP_PLANE0 + k, plane.equation);
            }
        }
        gl.glVertexPointer(4, GL.FLOAT, STRIDE, VERTICES);
        gl.glColorPointer(4, GL.FLOAT, STRIDE, VERTICES + 16);
        gl.glSecondaryColorPointerEXT(3, GL.FLOAT, STRIDE, VERTICES + 32);
        gl.glFogCoordPointerEXT(GL.FLOAT, STRIDE, VERTICES + 44);
        gl.glTexCoordPointer(4, GL.FLOAT, STRIDE, VERTICES + 48);
        for (const array of [GL.VERTEX_ARRAY, GL.COLOR_ARRAY, GL.SECONDARY_COLOR_ARRAY,
            GL.FOG_COORDINATE_ARRAY, GL.TEXTURE_COORD_ARRAY])
        {
            gl.glEnableClientState(array);
        }
        gl.glDrawArrays(GL.TRIANGLES, 0, 3);
        const pixels = await gl.glReadPixels(0, 0, size, size, GL.RGBA, GL.UNSIGNED_BYTE);
        const { failures } = /** @type {any} */ (renderer.diagnostics());
        return { pixels: [...pixels], error: gl.glGetError(),
            said: [...said.splice(0), ...failures ?? []] };
    };
    return { draw };
}
