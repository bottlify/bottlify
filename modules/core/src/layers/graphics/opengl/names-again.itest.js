/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A name is not what it names: of two objects drawn with by one program, of one given anew and of
 * one deleted and made again under its name, a draw has the one bound at it, and nothing the device
 * was told to let go of. What a renderer keeps of a draw - its bind groups, its buffers, its
 * targets - is kept by the object, for each kind whose names come again.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { GL } from './constants.js';

process.env.BOTTLIFY_GL_MODELS = 'both';
const { HDC, VERTICES, begin, side } = await import('./two-sides.fixture.js');
const [NAMES, BYTES] = [0x3000, 0xc000];
const [RECTANGLE, ARRAY, VOLUME, TEXEL_BUFFER] = [0x84f5, 0x8c1a, 0x806f, 0x8c2a];
const [STORAGE, FRAMEBUFFER, RENDERBUFFER] = [0x90d2, 0x8d40, 0x8d41];
const PLAIN = 'void main(){ gl_FragColor = vec4(1.); }';
const GIVEN = [0, GL.RGBA, GL.UNSIGNED_BYTE, BYTES];

/** @typedef {(name: string, ...args: any[]) => Promise<any>} Call */
/** @typedef {{ text: string, give: (gl: Call, name: number, size: number) => Promise<any>,
 *     bind: (gl: Call, name: number) => Promise<any>, gone: string,
 *     had: (calls: any[]) => any[], size?: (had: any) => number }} Kind
 *     `give`: to the one bound, of a size; `had`: what a draw had of it */

/** What the draws' groups hold, by binding.
 * @param {any[]} calls @returns {any[]} */
const resources = calls=>calls.filter(call=>call.op === 'setBindGroup')
    .flatMap(({ group })=>group.descriptor.entries).map(({ resource })=>resource);

/** A texture read by a shader. @param {number} target @param {string} text
 * @param {(gl: Call, size: number) => Promise<any>} give @returns {Kind} */
const texture = (target, text, give)=>({ text, gone: 'glDeleteTextures',
    bind: (gl, name)=>gl('glBindTexture', target, name),
    give: async(gl, name, size)=>{
        target === TEXEL_BUFFER
            || await gl('glTexParameteri', target, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
        await give(gl, size);
    },
    had: calls=>resources(calls).map(one=>one.texture).filter(Boolean) });
/** @param {string} type @param {string} read @param {string} [head] */
const reads = (type, read, head = '')=>`${head}uniform ${type} t;
    void main(){ gl_FragColor = ${read}; }`;
/** A texture's first side. @param {any} one */
const extent = ({ descriptor })=>descriptor.size[0] ?? descriptor.size.width;

/** @type {Record<string, Kind>} */
const KINDS = {
    'a texture': texture(GL.TEXTURE_2D, reads('sampler2D', 'texture2D(t, vec2(.5))'),
        (gl, size)=>gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, size, size, ...GIVEN)),
    'a texture of one dimension': texture(GL.TEXTURE_1D, reads('sampler1D', 'texture1D(t, .5)'),
        (gl, size)=>gl('glTexImage1D', GL.TEXTURE_1D, 0, GL.RGBA, size, ...GIVEN)),
    'a cube': texture(GL.TEXTURE_CUBE_MAP, reads('samplerCube', 'textureCube(t, vec3(.5))'),
        async(gl, size)=>{
            for (let face = 0; face < 6; face++)
            {
                await gl('glTexImage2D', 0x8515 + face, 0, GL.RGBA, size, size, ...GIVEN);
            }
        }),
    'a rectangle': texture(RECTANGLE, reads('sampler2DRect', 'texture2DRect(t, vec2(.5))',
        '#extension GL_ARB_texture_rectangle : enable\n'),
    (gl, size)=>gl('glTexImage2D', RECTANGLE, 0, GL.RGBA, size, size, ...GIVEN)),
    'a volume': texture(VOLUME, reads('sampler3D', 'texture3D(t, vec3(.5))'),
        (gl, size)=>gl('glTexImage3D', VOLUME, 0, GL.RGBA, size, size, size, ...GIVEN)),
    'an array': texture(ARRAY, reads('sampler2DArray', 'texture(t, vec3(.5))', '#version 130\n'),
        (gl, size)=>gl('glTexImage3D', ARRAY, 0, GL.RGBA, size, size, 3, ...GIVEN)),
    'texels of a buffer': texture(TEXEL_BUFFER, reads('samplerBuffer', 'texelFetch(t, 0)',
        '#version 140\n#extension GL_ARB_compatibility : enable\n'), async(gl, size)=>{
        await gl('glBindBuffer', TEXEL_BUFFER, size);
        await gl('glBufferData', TEXEL_BUFFER, size * 4, BYTES, GL.STATIC_DRAW);
        await gl('glTexBuffer', TEXEL_BUFFER, 0x8058, size);
    }),
    'an image a shader stores into': { ...texture(GL.TEXTURE_2D, '', async()=>{}),
        text: '#version 420 compatibility\nlayout(rgba8, binding = 0) uniform image2D t;'
            + ' void main(){ imageStore(t, ivec2(0), vec4(1.)); gl_FragColor = vec4(1.); }',
        bind: async(gl, name)=>{
            await gl('glBindTexture', GL.TEXTURE_2D, name);
            await gl('glBindImageTexture', 0, name, 0, 0, 0, 0x88b9, 0x8058);
        },
        give: (gl, name, size)=>
            gl('glTexImage2D', GL.TEXTURE_2D, 0, 0x8058, size, size, ...GIVEN) },
    'a buffer of vertices': { text: PLAIN, gone: 'glDeleteBuffers',
        bind: async(gl, name)=>{
            await gl('glBindBuffer', GL.ARRAY_BUFFER, name);
            await gl('glVertexPointer', 3, GL.FLOAT, 0, 0);
        },
        give: (gl, name, size)=>gl('glBufferData', GL.ARRAY_BUFFER, size * 256, BYTES,
            GL.STATIC_DRAW),
        had: calls=>calls.filter(call=>call.op === 'setVertexBuffer').map(call=>call.buffer)
            .slice(0, 1),
        size: ({ descriptor })=>descriptor.size / 256 },
    'a buffer a shader stores into': { gone: 'glDeleteBuffers',
        text: '#version 430 compatibility\nlayout(std430, binding = 0) buffer B { uint a[]; };'
            + ' void main(){ a[0] = 1u; gl_FragColor = vec4(1.); }',
        bind: (gl, name)=>gl('glBindBufferBase', STORAGE, 0, name),
        give: (gl, name, size)=>gl('glBufferData', STORAGE, size * 256, BYTES, GL.STATIC_DRAW),
        had: calls=>resources(calls).map(one=>one.buffer)
            .filter(one=>one && one.descriptor.usage & 128),
        size: ({ descriptor })=>descriptor.size / 256 },
    'a renderbuffer': { text: PLAIN, gone: 'glDeleteRenderbuffers',
        bind: async(gl, name)=>{
            await gl('glBindRenderbuffer', RENDERBUFFER, name);
            await gl('glBindFramebuffer', FRAMEBUFFER, 1);
        },
        give: async(gl, name, size)=>{
            await gl('glRenderbufferStorage', RENDERBUFFER, 0x8058, size, size);
        },
        had: calls=>calls.filter(call=>call.op === 'beginRenderPass')
            .map(call=>call.descriptor.colorAttachments[0].view.texture) },
};

for (const [name, kind] of Object.entries(KINDS))
{
    test(`${name}: a draw has the one bound, whatever had its name`, async t=>{
        const on = await side(true, { told: true });
        t.after(()=>on.end());
        const { gl } = on;
        await begin(on);
        await gl('glVertexPointer', 3, GL.FLOAT, 0, VERTICES);
        await gl('glEnableClientState', GL.VERTEX_ARRAY);
        const program = await gl('glCreateProgram');
        for (const [stage, text] of /** @type {const} */ ([
            [GL.VERTEX_SHADER, 'void main(){ gl_Position = gl_Vertex; }'],
            [GL.FRAGMENT_SHADER, kind.text]]))
        {
            const shader = await gl('glCreateShader', stage);
            on.write(BYTES, new TextEncoder().encode(`${text}\0`));
            on.write(NAMES, new Uint8Array(Uint32Array.of(BYTES).buffer));
            await gl('glShaderSource', shader, 1, NAMES, 0);
            await gl('glCompileShader', shader);
            await gl('glAttachShader', program, shader);
        }
        await gl('glLinkProgram', program);
        await gl('glUseProgram', program);
        const attached = name === 'a renderbuffer';
        // A framebuffer and what it has are of names that were given out, the lowest free first.
        attached && await gl('glGenRenderbuffers', 2, NAMES);
        attached && await gl('glGenFramebuffers', 1, NAMES);
        /** Of the size the one bound has. @param {number} id @param {number} size
         * @param {string} when @param {boolean} [anew] */
        const drawn = async(id, size, when, anew = true)=>{
            await kind.bind(gl, id);
            anew && await kind.give(gl, id, size);
            attached && await gl('glFramebufferRenderbuffer', FRAMEBUFFER, 0x8ce0, RENDERBUFFER,
                id);
            const from = on.gpu.calls.length;
            await gl('glDrawArrays', GL.TRIANGLES, 0, 3);
            await gl('wglSwapBuffers', HDC);
            await on.settled();
            const had = kind.had(on.gpu.calls.slice(from));
            assert.equal(had.length, 1, `${when}: a draw has one`);
            assert.ok(!had[0].destroyed, `${when}: not one the device let go of`);
            assert.equal((kind.size ?? extent)(had[0]), size, when);
        };
        await drawn(1, 2, 'the first');
        await drawn(2, 4, 'another');
        await drawn(1, 2, 'the first again', false);
        await drawn(1, 4, 'given anew');
        for (const size of [2, 4, 2])
        {
            on.write(NAMES, Uint8Array.of(1, 0, 0, 0));
            await gl(kind.gone, 1, NAMES);
            attached && await gl('glGenRenderbuffers', 1, NAMES);
            await drawn(1, size, 'deleted and made again');
        }
        assert.equal(await gl('glGetError'), 0);
        assert.deepEqual(on.said, []);
    });
}
