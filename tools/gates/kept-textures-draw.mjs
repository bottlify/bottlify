/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The devices of `kept-textures-gate.mjs` on the page's GPU, the engine's own: each plays a case's
 * steps through one drawing API and gives the frames' pixels back. A page loads this file, so the
 * engine is imported from where the page is served it (`tools/jsconfig.json` maps `/src/`).
 */

import { deviceRooms } from '/src/layers/graphics/device-rooms.fixture.js';
import { D3DPT, D3DTSS } from '/src/layers/graphics/d3d8/constants.js';
import { createDirect3D8 } from '/src/layers/graphics/d3d8/device.js';
import {
    D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3D_OK,
} from '/src/layers/graphics/d3d9/constants.js';
import { D3DDECLTYPE, D3DDECLUSAGE } from '/src/layers/graphics/d3d9/declaration.js';
import { createDirect3D9 } from '/src/layers/graphics/d3d9/device.js';
import { D3DSAMP } from '/src/layers/graphics/d3d9/samplerstates.js';
import { GL } from '/src/layers/graphics/opengl/constants.js';
import { createGlContext } from '/src/layers/graphics/opengl/context.js';
import { createGpuRenderer } from '/src/layers/graphics/opengl/gpu.js';
import { glRun } from '/src/layers/graphics/opengl/run.fixture.js';
import { createBackend } from '/src/layers/graphics/webgpu/backend.js';
import { portOver } from '/src/layers/memory/pointers.fixture.js';

/** Where a Direct3D program's memory begins, and how much of it there is. */
const RAM_BASE = 0x40000000;
const RAM_BYTES = 8 << 20;
/** A vertex: position 4. */
const STRIDE = 16;

/**
 * What a program does to its textures; `rgb` is of 0 to 255.
 *
 * @typedef {object} Player
 * @property {(slot: number, rgb: number[]) => void} texel  written into the texture as it is
 * @property {(slot: number, rgb: number[]) => void} make  another texture in the slot
 * @property {(stage: number, slot: number) => void} bind
 * @property {(slot: number, colours: number[][]) => void} levelled  a texture of two levels, each
 *     of one colour
 * @property {(slot: number, level: number) => void} level  the most detailed one it is read at
 * @property {(slot: number, rgb: number[]) => void} cube  a cube of one colour, in its own slots
 * @property {(slot: number) => void} bindCube  at the first stage
 * @property {(slot: number, rgb: number[] | null) => void} into  the texture drawn into: cleared,
 *     or by a draw under what is bound. A slot met first here is made to be drawn into
 * @property {(which: number) => void} shader  0 reads a channel of each stage, 1 the first's all,
 *     2 the first's cube; 3 the fixed stage's under a vertex program, 4 all fixed
 * @property {(cell: number) => void} draw  the cell after the last is the whole target
 * @property {() => void} begin
 * @property {() => Promise<number[]>} end  the frame's pixels, rows from the top, RGBA
 */

/** @param {number} hr */
const ok = hr=>{
    if (hr !== D3D_OK)
    {
        throw new Error(`Direct3D answered 0x${(hr >>> 0).toString(16)}`);
    }
};

/**
 * Two triangles a cell, the cells in rows from the top, and one over them all.
 *
 * @param {number} cells  in a row
 */
const cellVertices = cells=>new Float32Array(Array.from({ length: cells * cells + 1 }, (_, cell)=>{
    const [column, row] = [cell % cells, Math.floor(cell / cells)];
    const side = cell === cells * cells ? 2 : 2 / cells;
    const x = (/** @type {number} */ k)=>(side === 2 ? k : column + k) * side - 1;
    const y = (/** @type {number} */ k)=>1 - (side === 2 ? k : row + k) * side;
    return [[0, 0], [1, 0], [0, 1], [1, 0], [1, 1], [0, 1]].flatMap(([right, down])=>
        [x(right), y(down), 0.5, 1]);
}).flat());

/** ps_1_1: def c0 to c2, a channel each; tex t0 to t2; mul r0, t0, c0; mad with the others. */
const ONE = 0x3f800000;
const def = (/** @type {number} */ index)=>[0x00000051, 0xa00f0000 | index,
    ...[0, 1, 2].map(k=>(k === index ? ONE : 0)), index === 0 ? ONE : 0];
const CHANNELS = [0xffff0101, ...def(0), ...def(1), ...def(2),
    0x42, 0xb00f0000, 0x42, 0xb00f0001, 0x42, 0xb00f0002,
    0x05, 0x800f0000, 0xb0e40000, 0xa0e40000,
    0x04, 0x800f0000, 0xb0e40001, 0xa0e40001, 0x80e40000,
    0x04, 0x800f0000, 0xb0e40002, 0xa0e40002, 0x80e40000, 0xffff].map(word=>word >>> 0);
/** ps_1_1: tex t0; mov r0, t0. */
const FIRST = [0xffff0101, 0x42, 0xb00f0000, 0x01, 0x800f0000, 0xb0e40000, 0xffff];
/** vs_1_1: mov oPos, v0; Direct3D 9's with its dcl_position. */
const VERTEX_8 = [0xfffe0101, 0x01, 0xc00f0000, 0x90e40000, 0xffff];
const VERTEX_9 = [0xfffe0101, 0x1f, 0x80000000, 0x900f0000, 0x01, 0xc00f0000, 0x90e40000, 0xffff];
/** Direct3D 8's declaration: stream 0, v0 of four floats. */
const DECLARATION_8 = [0x20000000, 0x40030000, 0xffffffff];

/** D3DFVF_XYZ, whose vertices the identity leaves where the programs put them. */
const FVF_XYZ = 2;

/** Pixels of a surface the backend presents. @param {any} gpu @param {any} surface */
const pixelsOf = async(gpu, { texture, width, height, format })=>{
    const bytesPerRow = Math.ceil(width * 4 / 256) * 256;
    const buffer = gpu.createBuffer({ size: bytesPerRow * height, usage: 9 });
    const encoder = gpu.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [width, height]);
    gpu.queue.submit([encoder.finish()]);
    await buffer.mapAsync(1);
    const read = new Uint8Array(buffer.getMappedRange());
    const order = format.startsWith('bgra') ? [2, 1, 0, 3] : [0, 1, 2, 3];
    const pixels = Array.from({ length: width * height * 4 }, (_, k)=>
        read[Math.floor(k / 4 / width) * bytesPerRow + (k >> 2) % width * 4 + order[k & 3]]);
    buffer.destroy();
    return pixels;
};

/**
 * @param {any} gpu @param {number} size @param {number} cells @param {string[]} said
 * @param {8 | 9} version @returns {Player}
 */
function direct3d(gpu, size, cells, said, version){
    /** @type {Promise<number[]> | null} */
    let shown = null;
    const { scratches, holds, texelCache } = deviceRooms();
    const backend = createBackend(/** @type {any} */ ({ scratches, device: gpu, queue: gpu.queue,
        presentTo: (/** @type {any} */ frame)=>{
            shown = pixelsOf(gpu, frame.surface);
        } }));
    const ram = new Uint8Array(RAM_BYTES);
    let next = RAM_BASE;
    const services = /** @type {any} */ ({ scratches, holds, texelCache, backend,
        guest: portOver(ram, {}, 4, RAM_BASE),
        vertexShaderVersion: { major: version === 8 ? 1 : 2, minor: version === 8 ? 1 : 0 },
        pixelShaderVersion: { major: version === 8 ? 1 : 2, minor: version === 8 ? 1 : 0 },
        createSampler: (/** @type {any} */ descriptor)=>gpu.createSampler(descriptor),
        allocate: (/** @type {number} */ bytes)=>{
            const address = next;
            next += bytes + 0x100;
            return address;
        },
        divergence: (/** @type {string} */ _api, /** @type {string} */ detail)=>said.push(detail),
    });
    /** @type {any} */
    const made = {};
    ok((version === 8 ? createDirect3D8 : createDirect3D9)(services).CreateDevice({
        swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1, backBufferWidth: size,
        backBufferHeight: size, backBufferFormat: D3DFMT.X8R8G8B8,
        enableAutoDepthStencil: false }, made));
    const { device } = made;
    const vertices = cellVertices(cells);
    ok(device.CreateVertexBuffer(vertices.byteLength, 0, 0, D3DPOOL.MANAGED, made));
    const { buffer } = made;
    /** @type {any} */
    const lock = {};
    ok(buffer.Lock(0, 0, lock, 0));
    ram.set(new Uint8Array(vertices.buffer), lock.pBits - RAM_BASE);
    ok(buffer.Unlock());
    /** @type {any[]} */
    const pixel = [CHANNELS, FIRST].map(tokens=>{
        ok(device.CreatePixelShader(tokens, made));
        return version === 8 ? made.handle : made.shader;
    });
    /** @type {any} */
    let declaration = null;
    if (version === 8)
    {
        ok(device.SetStreamSource(0, buffer, STRIDE));
        ok(device.CreateVertexShader(DECLARATION_8, VERTEX_8, made));
        ok(device.SetVertexShader(made.handle));
    }
    else
    {
        ok(device.SetStreamSource(0, buffer, 0, STRIDE));
        ok(device.CreateVertexDeclaration([{ Stream: 0, Offset: 0, Type: D3DDECLTYPE.FLOAT4,
            Method: 0, Usage: D3DDECLUSAGE.POSITION, UsageIndex: 0 }], made));
        ({ declaration } = made);
        ok(device.SetVertexDeclaration(declaration));
        ok(device.CreateVertexShader(VERTEX_9, made));
        ok(device.SetVertexShader(made.shader));
    }
    for (const stage of [0, 1, 2])
    {
        ok(version === 8 ? device.SetTextureStageState(stage, D3DTSS.MINFILTER, 1)
            : device.SetSamplerState(stage, D3DSAMP.MINFILTER, 1));
    }
    // Counter-clockwise and clockwise alike, and no light.
    ok(device.SetRenderState(22, 1));
    ok(device.SetRenderState(137, 0));
    // D3DTSS_COLOROP and COLORARG1: the texture alone, for the fixed stage.
    ok(device.SetTextureStageState(0, 1, 2));
    ok(device.SetTextureStageState(0, 2, 2));
    const vertex = version === 8 ? made.handle : made.shader;
    ok(version === 8 ? device.GetRenderTarget(made) : device.GetRenderTarget(0, made));
    const back = made.surface;
    /** @type {any[]} */
    const slots = [];
    /** @type {any[]} */
    const cubes = [];
    const colour = (/** @type {number[]} */ [red, green, blue])=>
        (0xff000000 | red << 16 | green << 8 | blue) >>> 0;
    const fill = (/** @type {number} */ side, /** @type {number[]} */ [red, green, blue])=>{
        for (let y = 0; y < side; y++)
        {
            for (let x = 0; x < side; x++)
            {
                ram.set([blue, green, red, 255], lock.pBits - RAM_BASE + y * lock.Pitch + x * 4);
            }
        }
    };
    const target = (/** @type {any} */ surface)=>ok(version === 8
        ? device.SetRenderTarget(surface, null) : device.SetRenderTarget(0, surface));
    /** @type {Player['texel']} */
    const texel = (slot, [red, green, blue])=>{
        ok(slots[slot].LockRect(0, lock));
        ram.set([blue, green, red, 255], lock.pBits - RAM_BASE);
        ok(slots[slot].UnlockRect(0));
    };
    return {
        texel,
        make(slot, rgb){
            slots[slot]?.release();
            ok(device.CreateTexture(1, 1, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, made));
            slots[slot] = made.texture;
            texel(slot, rgb);
        },
        levelled(slot, colours){
            ok(device.CreateTexture(2, 2, 2, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, made));
            slots[slot] = made.texture;
            colours.forEach((rgb, level)=>{
                ok(slots[slot].LockRect(level, lock));
                fill(2 >> level, rgb);
                ok(slots[slot].UnlockRect(level));
            });
        },
        level: (slot, level)=>void slots[slot].SetLOD(level),
        cube(slot, rgb){
            made.cube = null;
            ok(device.CreateCubeTexture(1, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, made));
            cubes[slot] = made.cube ?? made.texture;
            for (let face = 0; face < 6; face++)
            {
                ok(cubes[slot].GetCubeMapSurface(face, 0, made));
                ok(made.surface.LockRect(lock));
                fill(1, rgb);
                ok(made.surface.UnlockRect());
                made.surface.release();
            }
        },
        bindCube: slot=>ok(device.SetTexture(0, cubes[slot])),
        into(slot, rgb){
            if (!slots[slot])
            {
                ok(device.CreateTexture(4, 4, 1, 1, D3DFMT.A8R8G8B8, D3DPOOL.DEFAULT, made));
                slots[slot] = made.texture;
            }
            ok(slots[slot].GetSurfaceLevel(0, made));
            const { surface } = made;
            target(surface);
            ok(rgb ? device.Clear(0, null, 1, colour(rgb), 1, 0)
                : device.DrawPrimitive(D3DPT.TRIANGLELIST, cells * cells * 6, 2));
            target(back);
            surface.release();
        },
        bind: (stage, slot)=>ok(device.SetTexture(stage, slots[slot])),
        shader(which){
            // A cube is read by the program that reads a texture: its stage says which it is.
            ok(device.SetPixelShader(which < 3 ? pixel[Math.min(which, 1)]
                : version === 8 ? 0 : null));
            const own = which < 4;
            if (version === 8)
            {
                ok(device.SetVertexShader(own ? vertex : FVF_XYZ));
                return;
            }
            ok(device.SetVertexShader(own ? vertex : null));
            ok(own ? device.SetVertexDeclaration(declaration) : device.SetFVF(FVF_XYZ));
        },
        draw: cell=>ok(device.DrawPrimitive(D3DPT.TRIANGLELIST, cell * 6, 2)),
        begin: ()=>ok(device.BeginScene()),
        async end(){
            shown = null;
            ok(device.EndScene());
            ok(device.Present());
            await device.idle();
            if (shown === null)
            {
                throw new Error('no frame was presented');
            }
            return shown;
        },
    };
}

/** What the OpenGL programs make a colour of, by `Player.shader`. */
const ARB = [`!!ARBfp1.0
TEMP a, b, c;
TEX a, fragment.texcoord[0], texture[0], 2D;
TEX b, fragment.texcoord[0], texture[1], 2D;
TEX c, fragment.texcoord[0], texture[2], 2D;
MOV result.color.x, a.x;
MOV result.color.y, b.y;
MOV result.color.z, c.z;
MOV result.color.w, a.w;
END
`, `!!ARBfp1.0
TEX result.color, fragment.texcoord[0], texture[0], 2D;
END
`, `!!ARBfp1.0
PARAM x = { 1, 0, 0, 0 };
TEX result.color, x, texture[0], CUBE;
END
`];
const GLSL = [`#version 120
uniform sampler2D a, b, c;
void main() {
    gl_FragColor = vec4(texture2D(a, vec2(0.5)).r, texture2D(b, vec2(0.5)).g,
        texture2D(c, vec2(0.5)).b, 1.0);
}`, `#version 120
uniform sampler2D a;
void main() { gl_FragColor = texture2D(a, vec2(0.5)); }`, `#version 120
uniform samplerCube a;
void main() { gl_FragColor = textureCube(a, vec3(1.0, 0.0, 0.0)); }`];
const VERTICES = 0x1000;
const TEXT = 0x20000;

/**
 * @param {any} gpu @param {number} size @param {number} cells @param {string[]} said
 * @param {boolean} glsl @returns {Player}
 */
function opengl(gpu, size, cells, said, glsl){
    const { scratches, holds, texelCache } = deviceRooms();
    const backend = createBackend(/** @type {any} */ ({ scratches, device: gpu, queue: gpu.queue,
        presentTo: ()=>{} }));
    const divergence = (/** @type {string} */ detail)=>said.push(detail);
    const renderer = createGpuRenderer(/** @type {any} */ ({ backend, texelCache, divergence,
        createSampler: (/** @type {any} */ descriptor)=>gpu.createSampler(descriptor) }));
    const bytes = new Uint8Array(0x40000);
    /** @type {any} */
    const gl = createGlContext(/** @type {any} */ ({ run: glRun, holds, gpu: renderer,
        memory: { guest: portOver(bytes) }, divergence }));
    gl.attach({ width: size, height: size, doubleBuffered: true, depthBits: 24 });
    const vertices = cellVertices(cells);
    bytes.set(new Uint8Array(vertices.buffer), VERTICES);
    gl.glVertexPointer(4, GL.FLOAT, STRIDE, VERTICES);
    gl.glEnableClientState(GL.VERTEX_ARRAY);
    /** @type {number[]} */
    const programs = (glsl ? GLSL : ARB).map(text=>{
        if (!glsl)
        {
            const [name] = gl.glGenProgramsARB(1);
            gl.glBindProgramARB(GL.FRAGMENT_PROGRAM_ARB, name);
            bytes.set(new TextEncoder().encode(text), TEXT);
            gl.glProgramStringARB(GL.FRAGMENT_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB,
                text.length, TEXT);
            return name;
        }
        const program = gl.glCreateProgram();
        const shader = gl.glCreateShader(GL.FRAGMENT_SHADER);
        gl.glShaderSource(shader, [text]);
        gl.glCompileShader(shader);
        gl.glAttachShader(program, shader);
        gl.glLinkProgram(program);
        if (gl.glGetProgramiv(program, GL.LINK_STATUS)[0] !== 1)
        {
            throw new Error(gl.glGetProgramInfoLog(program));
        }
        gl.glUseProgram(program);
        ['a', 'b', 'c'].forEach((name, unit)=>{
            const at = gl.glGetUniformLocation(program, name);
            at >= 0 && gl.uniform(at, 1, [unit], 'i', 1);
        });
        return program;
    });
    // The fixed stage's: the first unit's texture alone.
    gl.glEnable(GL.TEXTURE_2D);
    gl.glTexEnvi(GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, GL.REPLACE);
    const [framebuffer] = gl.glGenFramebuffers(1);
    /** @type {number[]} */
    const slots = [];
    /** @type {number[]} */
    const cubes = [];
    const image = (/** @type {number} */ target, /** @type {number} */ level,
        /** @type {number} */ side, /** @type {number[]} */ rgb)=>
        gl.glTexImage2D(target, level, GL.RGBA8, side, side, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            Uint8Array.from({ length: side * side * 4 }, (_, k)=>[...rgb, 255][k & 3]));
    /** A new texture bound at the unit no program reads. @param {number} target */
    const made = target=>{
        const [name] = gl.glGenTextures(1);
        gl.glActiveTextureARB(GL.TEXTURE0 + 3);
        gl.glBindTexture(target, name);
        gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
        return name;
    };
    const draw = (/** @type {number} */ cell)=>gl.glDrawArrays(GL.TRIANGLES, cell * 6, 6);
    // Texels go through a unit no program reads, so that no write is a bind of what is drawn.
    /** @param {number} slot @param {number[]} rgb @param {boolean} whole */
    const fill = (slot, rgb, whole)=>{
        gl.glActiveTextureARB(GL.TEXTURE0 + 3);
        gl.glBindTexture(GL.TEXTURE_2D, slots[slot]);
        const data = Uint8Array.of(...rgb, 255);
        if (whole)
        {
            gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
            gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA8, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE, data);
            return;
        }
        gl.glTexSubImage2D(GL.TEXTURE_2D, 0, 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, data);
    };
    return {
        texel: (slot, rgb)=>fill(slot, rgb, false),
        make(slot, rgb){
            if (slots[slot] !== undefined)
            {
                gl.glDeleteTextures([slots[slot]]);
            }
            [slots[slot]] = gl.glGenTextures(1);
            fill(slot, rgb, true);
        },
        bind(stage, slot){
            gl.glActiveTextureARB(GL.TEXTURE0 + stage);
            gl.glBindTexture(GL.TEXTURE_2D, slots[slot]);
        },
        levelled(slot, colours){
            slots[slot] = made(GL.TEXTURE_2D);
            colours.forEach((rgb, level)=>image(GL.TEXTURE_2D, level, 2 >> level, rgb));
        },
        level(slot, level){
            gl.glActiveTextureARB(GL.TEXTURE0 + 3);
            gl.glBindTexture(GL.TEXTURE_2D, slots[slot]);
            gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_BASE_LEVEL, level);
        },
        cube(slot, rgb){
            cubes[slot] = made(GL.TEXTURE_CUBE_MAP);
            for (let face = 0; face < 6; face++)
            {
                image(GL.TEXTURE_CUBE_MAP_POSITIVE_X + face, 0, 1, rgb);
            }
        },
        bindCube(slot){
            gl.glActiveTextureARB(GL.TEXTURE0);
            gl.glBindTexture(GL.TEXTURE_CUBE_MAP, cubes[slot]);
        },
        into(slot, rgb){
            if (slots[slot] === undefined)
            {
                slots[slot] = made(GL.TEXTURE_2D);
                image(GL.TEXTURE_2D, 0, 4, [0, 0, 0]);
            }
            gl.bindFramebuffer(GL.FRAMEBUFFER, framebuffer, false);
            gl.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D,
                slots[slot], 0);
            gl.glViewport(0, 0, 4, 4);
            if (rgb)
            {
                gl.glClearColor(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, 1);
                gl.glClear(GL.COLOR_BUFFER_BIT);
            }
            else
            {
                draw(cells * cells);
            }
            gl.bindFramebuffer(GL.FRAMEBUFFER, 0, false);
            gl.glViewport(0, 0, size, size);
        },
        shader(which){
            const program = which < 3 ? programs[which] : 0;
            if (glsl)
            {
                gl.glUseProgram(program);
                return;
            }
            gl[program ? 'glEnable' : 'glDisable'](GL.FRAGMENT_PROGRAM_ARB);
            program && gl.glBindProgramARB(GL.FRAGMENT_PROGRAM_ARB, program);
        },
        draw,
        begin(){},
        async end(){
            const read = await gl.glReadPixels(0, 0, size, size, GL.RGBA, GL.UNSIGNED_BYTE);
            const { failures } = /** @type {any} */ (renderer.diagnostics());
            said.push(...failures ?? []);
            if (gl.glGetError() !== 0)
            {
                throw new Error('OpenGL has an error');
            }
            const row = size * 4;
            return Array.from({ length: size }, (_, y)=>
                [...read.slice((size - 1 - y) * row, (size - y) * row)]).flat();
        },
    };
}

/** @type {Record<string, (gpu: any, size: number, cells: number, said: string[]) => Player>} */
export const ROADS = {
    'Direct3D 8': (gpu, size, cells, said)=>direct3d(gpu, size, cells, said, 8),
    'Direct3D 9': (gpu, size, cells, said)=>direct3d(gpu, size, cells, said, 9),
    'OpenGL, ARB programs': (gpu, size, cells, said)=>opengl(gpu, size, cells, said, false),
    'OpenGL, GLSL': (gpu, size, cells, said)=>opengl(gpu, size, cells, said, true),
};

/**
 * A case played through one road: its frames' pixels, and what the engine said was lost.
 *
 * @param {string} road @param {any} gpu
 * @param {{ size: number, cells: number, frames: any[][][] }} plan
 */
export async function play(road, gpu, { size, cells, frames }){
    /** @type {string[]} */
    const said = [];
    const player = ROADS[road](gpu, size, cells, said);
    const pixels = [];
    for (const steps of frames)
    {
        player.begin();
        for (const [name, ...args] of steps)
        {
            /** @type {any} */ (player)[name](...args);
        }
        pixels.push(await player.end());
    }
    return { pixels, said };
}
