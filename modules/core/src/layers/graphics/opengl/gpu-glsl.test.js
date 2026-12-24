/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GLSL 1.30 to 3.30 programs drawn on a recording device: what a draw binds
 * for a program's uniform blocks (the buffer objects at the ranges bound to
 * the blocks' binding points, OpenGL 3.1 section 2.11.4), the number
 * gl_VertexID counts from (section 2.11.7 of 3.0), and an integer
 * attribute's current value.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { TEX } from './formats.js';
import { createGlContext } from './context.js';
import { createGpuRenderer } from './gpu.js';
import { GLSL_BLOCK_BINDING } from './glsl-wgsl.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { glRun } from './run.fixture.js';

function rig(fake = {}){
    const gpu = createFakeDevice(fake);
    const backend = createBackend({ scratches: testScratch,
        device: gpu.device, queue: gpu.queue, presentTo: ()=>{} });
    /** @type {string[]} */
    const divergences = [];
    const renderer = createGpuRenderer({
        backend,
        createSampler: descriptor=>({ kind: 'sampler', descriptor }),
        texelCache: roomy.api.owner('texels'),
        divergence: detail=>divergences.push(detail),
    });
    const bytes = new Uint8Array(0x10000);
    const memory = {
        guest: portOver(bytes),
    };
    /** @type {any} */
    const gl = createGlContext({ run: glRun, holds: roomy.api.hold,
        memory, gpu: renderer, divergence: d=>divergences.push(d) });
    gl.attach({ width: 64, height: 32, doubleBuffered: true, depthBits: 24 });
    /** @param {number} at @param {number[]} values */
    const floats = (at, values)=>{
        const view = new DataView(bytes.buffer);
        values.forEach((value, i)=>view.setFloat32(at + i * 4, value, true));
    };
    const swap = async()=>{
        renderer.present(gl);
        await renderer.settled();
    };
    return { gpu, renderer, gl, divergences, floats, swap };
}

/**
 * @param {any} gl @param {string | null} vs @param {string | null} fs
 * @returns {number} the program, linked and in use
 */
function use(gl, vs, fs){
    const program = gl.glCreateProgram();
    for (const [type, text] of [[GL.VERTEX_SHADER, vs], [GL.FRAGMENT_SHADER, fs]])
    {
        if (text === null)
        {
            continue;
        }
        const shader = gl.glCreateShader(type);
        gl.glShaderSource(shader, [text]);
        gl.glCompileShader(shader);
        assert.deepEqual(gl.glGetShaderiv(shader, GL.COMPILE_STATUS), [1],
            gl.glGetShaderInfoLog(shader));
        gl.glAttachShader(program, shader);
    }
    gl.glLinkProgram(program);
    assert.deepEqual(gl.glGetProgramiv(program, GL.LINK_STATUS), [1],
        gl.glGetProgramInfoLog(program));
    gl.glUseProgram(program);
    return program;
}

/** The entries of the bind groups the draws were bound with, by binding. @param {any} gpu */
const boundEntries = gpu=>gpu.of('createBindGroup').flatMap((/** @type {any} */ call)=>
    call.descriptor.entries);

/** The vertex positions of a triangle, three floats each, at 0x1000. */
const TRIANGLE = [0, 0, 0, 1, 0, 0, 0, 1, 0];

test('a uniform block reads the buffer object at the range its binding point holds', async()=>{
    const r = rig();
    const { gl } = r;
    const program = use(gl, `#version 140
in vec3 position;
uniform Placement { vec4 offset; } placement;
uniform Tint { vec4 colour; };
void main() { gl_Position = vec4(position, 1.0) + placement.offset; }`, `#version 140
out vec4 c;
uniform Tint { vec4 colour; };
void main() { c = colour; }`);
    const placement = gl.glGetUniformBlockIndex(program, 'Placement');
    const tint = gl.glGetUniformBlockIndex(program, 'Tint');
    gl.glUniformBlockBinding(program, placement, 3);
    gl.glUniformBlockBinding(program, tint, 5);
    const [buffer] = gl.glGenBuffersARB(1);
    gl.glBindBufferARB(GL.UNIFORM_BUFFER, buffer);
    r.floats(0x2000, new Array(128).fill(0.25));
    gl.glBufferDataARB(GL.UNIFORM_BUFFER, 512, 0x2000, GL.STATIC_DRAW);
    gl.glBindBufferRange(GL.UNIFORM_BUFFER, 3, buffer, 256, 16);
    gl.glBindBufferBase(GL.UNIFORM_BUFFER, 5, buffer);

    r.floats(0x1000, TRIANGLE);
    const [vertices] = gl.glGenBuffersARB(1);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, vertices);
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 36, 0x1000, GL.STATIC_DRAW);
    gl.glVertexAttribPointerARB(gl.glGetAttribLocation(program, 'position'), 3, GL.FLOAT, 0, 12, 0);
    gl.glEnableVertexAttribArrayARB(gl.glGetAttribLocation(program, 'position'));
    gl.glDrawArrays(GL.TRIANGLES, 0, 3);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    await r.swap();
    assert.deepEqual(r.renderer.diagnostics().failures, []);
    assert.deepEqual(r.divergences, []);

    const entries = boundEntries(r.gpu);
    /** @param {number} block */
    const of = block=>entries.find((/** @type {any} */ e)=>e.binding
        === GLSL_BLOCK_BINDING + block);
    assert.ok(of(placement) && of(tint), 'both blocks bound');
    assert.match(of(placement).resource.buffer.descriptor.label, /gl-buffer:1/);
    assert.equal(of(placement).resource.offset, 256, 'glBindBufferRange\'s offset');
    assert.equal(of(tint).resource.offset, 0, 'glBindBufferBase from the start');
    assert.equal(of(tint).resource.size, 16, 'the block\'s own size');
    const layout = r.gpu.of('createBindGroupLayout').flatMap((/** @type {any} */ call)=>
        call.descriptor.entries).find((/** @type {any} */ e)=>e.binding
            === GLSL_BLOCK_BINDING + tint);
    assert.equal(layout.buffer.type, 'uniform');
    assert.equal(layout.buffer.hasDynamicOffset, undefined, 'bound where the range is');
    gl.glDeleteBuffersARB([buffer]);
    gl.glDrawArrays(GL.TRIANGLES, 0, 3);
    await r.swap();
    assert.equal(r.divergences.length, 2, 'a deleted buffer leaves both points');
    assert.ok(r.divergences.every(d=>/with no buffer bound to its binding point [35]/.test(d)));
});

test('a 3D or array sampler with nothing complete bound reads an incomplete texture of its own'
    + ' shape: a 2D one fails the bind group, and WebGPU drops the frame with it', async()=>{
    const r = rig();
    const { gl } = r;
    use(gl, `#version 130
in vec3 position; out vec2 uv;
void main() { uv = position.xy; gl_Position = vec4(position, 1.0); }`, `#version 130
in vec2 uv; out vec4 c;
uniform sampler3D volume; uniform sampler2DArray layers;
void main() { c = texture(volume, vec3(uv, 0.5)) + texture(layers, vec3(uv, 0.0)); }`);
    r.floats(0x1000, TRIANGLE);
    gl.glVertexAttribPointerARB(0, 3, GL.FLOAT, 0, 12, 0x1000);
    gl.glEnableVertexAttribArrayARB(0);
    gl.glDrawArrays(GL.TRIANGLES, 0, 3);
    await r.swap();
    assert.deepEqual(r.renderer.diagnostics().failures, []);
    const layout = r.gpu.of('createBindGroupLayout')
        .filter((/** @type {any} */ call)=>/^gl:g/.test(call.descriptor.label))
        .flatMap((/** @type {any} */ call)=>call.descriptor.entries)
        .filter((/** @type {any} */ e)=>e.texture);
    const bound = boundEntries(r.gpu);
    assert.deepEqual(layout.map((/** @type {any} */ e)=>{
        const view = bound.find((/** @type {any} */ b)=>b.binding === e.binding).resource;
        return [e.texture.viewDimension, view.viewDescriptor?.dimension,
            view.texture.descriptor.dimension ?? '2d',
            view.texture.descriptor.size.depthOrArrayLayers];
    }), [['3d', '3d', '3d', 1], ['2d-array', '2d-array', '2d', 1]]);
});

test('a block whose binding point holds nothing reads zeros, and says so', async()=>{
    const r = rig();
    const { gl } = r;
    use(gl, `#version 140
in vec3 position;
uniform Placement { vec4 offset; };
void main() { gl_Position = vec4(position, 1.0) + offset; }`, `#version 140
out vec4 c; void main() { c = vec4(1.0); }`);
    r.floats(0x1000, TRIANGLE);
    gl.glVertexAttribPointerARB(0, 3, GL.FLOAT, 0, 12, 0x1000);
    gl.glEnableVertexAttribArrayARB(0);
    gl.glDrawArrays(GL.TRIANGLES, 0, 3);
    await r.swap();
    assert.equal(r.divergences.length, 1);
    assert.match(r.divergences[0], /'Placement' was read with no buffer bound to its binding/);
    const entry = boundEntries(r.gpu).find((/** @type {any} */ e)=>e.binding
        === GLSL_BLOCK_BINDING);
    assert.match(entry.resource.buffer.descriptor.label, /gl-zero-block/);
});

test('gl_VertexID counts from the program\'s first vertex, wherever the arrays were put',
    async()=>{
        const r = rig();
        const { gl } = r;
        use(gl, `#version 130
in vec3 position; flat out int id;
void main() { id = gl_VertexID; gl_Position = vec4(position, 1.0); }`, `#version 130
flat in int id; out vec4 c; void main() { c = vec4(float(id)); }`);
        r.floats(0x1000, [...new Array(15).fill(0), ...TRIANGLE]);
        gl.glVertexAttribPointerARB(0, 3, GL.FLOAT, 0, 12, 0x1000);
        gl.glEnableVertexAttribArrayARB(0);
        // Client arrays from vertex 5: the device draws them from its own 0.
        gl.glDrawArrays(GL.TRIANGLES, 5, 3);
        await r.swap();
        assert.deepEqual(r.renderer.diagnostics().failures, []);
        const draw = r.gpu.of('draw')[0];
        const module = r.gpu.of('createShaderModule').map((/** @type {any} */ m)=>
            m.descriptor.code).find((/** @type {string} */ code)=>code.includes('vertexIndex'));
        assert.match(module, /vgl_VertexID = i32\(vertexIndex\) \+ vu\.id_bias\.x;/);
        const block = r.gpu.of('setBindGroup').flatMap((/** @type {any} */ call)=>call.resolved)
            .find((/** @type {any} */ b)=>b.size === 16 && /uniforms/
                .test(b.buffer.descriptor.label) && b !== undefined);
        assert.ok(block, 'the vertex block');
        const bias = new Int32Array(block.range.buffer, block.range.byteOffset, 4)[0];
        assert.equal(bias + (draw.args[2] ?? 0), 5,
            'the device\'s first vertex plus the bias is 5');
    });

test('an integer output writes an integer attachment, unblended; a draw without a program'
    + ' there draws nothing and says so', async()=>{
    const r = rig();
    const { gl } = r;
    const [colour] = gl.glGenTextures(1);
    gl.glBindTexture(GL.TEXTURE_2D, colour);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, TEX.RGBA8UI, 4, 4, 0, TEX.RGBA_INTEGER, GL.UNSIGNED_BYTE,
        null);
    const [fbo] = gl.glGenFramebuffers(1);
    gl.bindFramebuffer(GL.FRAMEBUFFER, fbo, false);
    gl.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, colour, 0);
    assert.equal(gl.glCheckFramebufferStatus(GL.FRAMEBUFFER), GL.FRAMEBUFFER_COMPLETE);
    gl.glEnable(GL.BLEND);
    r.floats(0x1000, TRIANGLE);
    gl.glVertexAttribPointerARB(0, 3, GL.FLOAT, 0, 12, 0x1000);
    gl.glEnableVertexAttribArrayARB(0);
    gl.glEnableClientState(GL.VERTEX_ARRAY);
    gl.glVertexPointer(3, GL.FLOAT, 12, 0x1000);
    gl.glDrawArrays(GL.TRIANGLES, 0, 3);
    assert.equal(r.divergences.length, 1);
    assert.match(r.divergences[0], /without a GLSL program wrote an integer colour buffer/);

    use(gl, `#version 130
in vec3 position; void main() { gl_Position = vec4(position, 1.0); }`, `#version 130
out uvec4 id; void main() { id = uvec4(7u, 8u, 9u, 10u); }`);
    gl.glDrawArrays(GL.TRIANGLES, 0, 3);
    await r.swap();
    assert.deepEqual(r.renderer.diagnostics().failures, []);
    const pipelines = r.gpu.of('createRenderPipeline').map((/** @type {any} */ p)=>p.descriptor)
        .filter((/** @type {any} */ d)=>d.fragment.targets[0]?.format === 'rgba8uint');
    assert.equal(pipelines.length, 1, 'the program\'s draw only');
    assert.equal(pipelines[0].fragment.targets[0].blend, undefined, 'never blended');
    assert.match(pipelines[0].fragment.module.descriptor.code,
        /@location\(0\) c0: vec4u,[^]*out\.c0 = fg_id;/);
});

test('a sampler binds what its type declares: an unsigned texture, a depth texture compared by'
    + ' its function, an array texture\'s layers', async()=>{
    const r = rig();
    const { gl } = r;
    const program = use(gl, `#version 130
in vec3 position; out vec2 uv;
void main() { uv = position.xy; gl_Position = vec4(position, 1.0); }`, `#version 130
in vec2 uv; out vec4 c;
uniform usampler2D ids; uniform sampler2DShadow depth; uniform sampler2DArray layers;
void main() { c = vec4(texture(ids, uv)) + vec4(texture(depth, vec3(uv, 0.5)))
    + texture(layers, vec3(uv, 1.0)); }`);
    /** @param {number} unit @param {number} target @returns {number} */
    const bind = (unit, target)=>{
        const [name] = gl.glGenTextures(1);
        gl.glActiveTextureARB(GL.TEXTURE0 + unit);
        gl.glBindTexture(target, name);
        gl.glTexParameteri(target, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
        return name;
    };
    bind(0, GL.TEXTURE_2D);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, TEX.RGBA8UI, 1, 1, 0, TEX.RGBA_INTEGER, GL.UNSIGNED_BYTE,
        Uint8Array.from([1, 2, 3, 4]));
    bind(1, GL.TEXTURE_2D);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, TEX.DEPTH_COMPONENT32F, 1, 1, 0, GL.DEPTH_COMPONENT,
        GL.FLOAT, null);
    gl.glTexParameteri(GL.TEXTURE_2D, TEX.TEXTURE_COMPARE_MODE, TEX.COMPARE_REF_TO_TEXTURE);
    gl.glTexParameteri(GL.TEXTURE_2D, TEX.TEXTURE_COMPARE_FUNC, GL.GREATER);
    const array = bind(2, TEX.TEXTURE_2D_ARRAY);
    gl.glTexImage3D(TEX.TEXTURE_2D_ARRAY, 0, GL.RGBA8, 1, 1, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        null);
    gl.uniform(gl.glGetUniformLocation(program, 'ids'), 1, [0], 'i', 1);
    gl.uniform(gl.glGetUniformLocation(program, 'depth'), 1, [1], 'i', 1);
    gl.uniform(gl.glGetUniformLocation(program, 'layers'), 1, [2], 'i', 1);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    r.floats(0x1000, TRIANGLE);
    gl.glVertexAttribPointerARB(0, 3, GL.FLOAT, 0, 12, 0x1000);
    gl.glEnableVertexAttribArrayARB(0);
    gl.glDrawArrays(GL.TRIANGLES, 0, 3);
    await r.swap();
    assert.deepEqual(r.renderer.diagnostics().failures, []);
    assert.deepEqual(r.divergences, [], 'each texture is what its sampler reads');

    const layout = r.gpu.of('createBindGroupLayout').flatMap((/** @type {any} */ call)=>
        call.descriptor.entries);
    /** @param {number} binding */
    const at = binding=>layout.find((/** @type {any} */ e)=>e.binding === binding);
    // Samplers are bound in the program's order: ids 0, depth 1, layers 2.
    assert.equal(at(1).texture.sampleType, 'uint');
    assert.equal(at(3).texture.sampleType, 'depth');
    assert.equal(at(4).sampler.type, 'comparison');
    assert.equal(at(5).texture.viewDimension, '2d-array');
    const samplers = boundEntries(r.gpu).filter((/** @type {any} */ e)=>e.binding === 4);
    assert.equal(samplers[0].resource.descriptor.compare, 'greater',
        'TEXTURE_COMPARE_FUNC is the sampler\'s');
    const views = boundEntries(r.gpu).filter((/** @type {any} */ e)=>e.binding === 3);
    assert.equal(views[0].resource.viewDescriptor?.aspect, 'depth-only');
    const layered = boundEntries(r.gpu).find((/** @type {any} */ e)=>e.binding === 5);
    assert.equal(layered.resource.texture.descriptor.label, `gl-texture:${array}`,
        'the unit\'s 2D array binding, not the incomplete texture');
});

test('seeded integer uniforms keep their bits at each recorded GLSL offset', async()=>{
    const r = rig();
    const { gl } = r;
    const program = use(gl, `#version 130
in vec3 position;
void main() { gl_Position = vec4(position, 1.0); }`, `#version 130
uniform ivec4 tint;
out vec4 c;
void main() { c = vec4(tint); }`);
    const location = gl.glGetUniformLocation(program, 'tint');
    r.floats(0x1000, TRIANGLE);
    gl.glVertexAttribPointerARB(0, 3, GL.FLOAT, 0, 12, 0x1000);
    gl.glEnableVertexAttribArrayARB(0);
    let seed = 43;
    const next = ()=>seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    const expected = [];
    for (let i = 0; i < 128; i++)
    {
        const values = [next(), next(), next(), next()];
        gl.uniform(location, 1, values, 'i', 4);
        gl.glDrawArrays(GL.TRIANGLES, 0, 3);
        expected.push(new Uint8Array(new Int32Array(values).buffer));
    }
    await r.swap();
    assert.deepEqual(r.divergences, []);
    const blocks = r.gpu.of('setBindGroup').flatMap((/** @type {any} */ call)=>call.resolved)
        .filter((/** @type {any} */ b)=>b.size === 16 && /uniforms/.test(b.buffer.descriptor.label));
    assert.equal(blocks.length, expected.length);
    expected.forEach((bytes, index)=>assert.deepEqual(blocks[index].range, bytes));
});

/** The shader the last draw of `gl` ran, once it is on the queue. @param {ReturnType<typeof rig>} r */
async function shaderOf(r){
    const before = r.gpu.calls.length;
    r.gl.glDrawArrays(GL.TRIANGLES, 0, 3);
    assert.equal(r.gl.glGetError(), GL.NO_ERROR);
    await r.swap();
    assert.deepEqual(r.renderer.diagnostics().failures, []);
    return /** @type {string} */ (r.gpu.calls.slice(before).find((/** @type {any} */ call)=>
        call.op === 'setPipeline').pipeline.descriptor.vertex.module.descriptor.code);
}
const VS = (/** @type {string} */ body)=>`#version 120
void main() { gl_Position = gl_Vertex; gl_FrontColor = gl_Color; ${body} }`;
const FS = '#version 120\nvoid main() { gl_FragColor = gl_Color; }';

for (const device of [true, false])
{
    test(`user clip planes cut the draws of a shader, ${device ? 'by the device' : 'by discarding'}`
        + ' (2.1 section 2.12)', async()=>{
        const r = rig(device ? { features: ['clip-distances'] } : {});
        const { gl } = r;
        gl.glEnableClientState(GL.VERTEX_ARRAY);
        r.floats(0x1000, TRIANGLE);
        gl.glVertexPointer(3, GL.FLOAT, 12, 0x1000);
        gl.glEnable(GL.CLIP_PLANE0 + 1);
        gl.glEnable(GL.CLIP_PLANE0 + 3);
        /** Two distances, each as `from` says. @param {string} code @param {RegExp[]} from */
        const cutBy = (code, from)=>{
            const line = device ? [/out\.clipDistances\[0\] = (.*);/, /out\.clipDistances\[1\] = (.*);/]
                .map(each=>each.exec(code)?.[1])
                : /out\.clipLow = vec4f\((.*), 1\.0, 1\.0\);/.exec(code)?.[1].split(/, (?=\w+\(|v)/);
            assert.equal(line?.length, 2);
            line?.forEach((text, k)=>assert.match(/** @type {string} */ (text), from[k]));
            assert.equal(/enable clip_distances;/.test(code), device);
            assert.equal(/any\(input\.clipLow < vec4f\(0\.0\)\)/.test(code), !device);
        };
        for (const fragment of [FS, null])
        {
            use(gl, VS('gl_ClipVertex = gl_ModelViewMatrix * gl_Vertex;'), fragment);
            cutBy(await shaderOf(r), [0, 1].map(plane=>new RegExp(
                `^dot\\(\\w*gl_ClipVertex, uniforms\\.clipPlanes\\[${plane}\\]\\)$`)));
            use(gl, VS(''), fragment);
            assert.doesNotMatch(await shaderOf(r), /clipDistances|clipLow/,
                'undefined where the shader writes no clip vertex');
        }
        use(gl, null, FS);
        cutBy(await shaderOf(r), [0, 1].map(plane=>new RegExp(
            `^dot\\(eyePosition, uniforms\\.clipPlanes\\[${plane}\\]\\)$`)));
        use(gl, `#version 130
in vec4 position;
out float gl_ClipDistance[4];
void main() {
    gl_Position = position;
    for (int i = 0; i < 4; i++) { gl_ClipDistance[i] = position[i]; }
}`,
        '#version 130\nout vec4 c;\nvoid main() { c = vec4(1.0); }');
        // The enabled ones, by their own numbers.
        cutBy(await shaderOf(r), [/gl_ClipDistance\[1\]$/, /gl_ClipDistance\[3\]$/]);
        gl.glDisable(GL.CLIP_PLANE0 + 1);
        assert.match(await shaderOf(r), device ? /clipDistances\[0\] = \w*gl_ClipDistance\[3\];/
            : /clipLow = vec4f\(\w*gl_ClipDistance\[3\], 1\.0/, 'another pipeline of the program');
        assert.deepEqual(r.divergences, []);
    });
}

test('a shader\'s built-in colours are clamped, and a polygon\'s back takes the back ones'
    + ' (2.1 sections 2.14.1 and 2.14.6)', async()=>{
    const r = rig();
    const { gl } = r;
    gl.glEnableClientState(GL.VERTEX_ARRAY);
    r.floats(0x1000, TRIANGLE);
    gl.glVertexPointer(3, GL.FLOAT, 12, 0x1000);
    for (const fragment of [FS, null])
    {
        use(gl, VS('gl_BackColor = vec4(2.0);'), fragment);
        gl.glDisable(GL.VERTEX_PROGRAM_TWO_SIDE_ARB);
        const front = await shaderOf(r);
        assert.match(front, fragment ? /clamp\(\w*gl_FrontColor, vec4f\(0\.0f\), vec4f\(1\.0f\)\)/
            : /out\.color = clamp\(out\.color/);
        assert.doesNotMatch(front, /backColor|= clamp\(\w*gl_BackColor/);
        gl.glEnable(GL.VERTEX_PROGRAM_TWO_SIDE_ARB);
        assert.match(await shaderOf(r), fragment ? /clamp\(\w*gl_BackColor, /
            : /if \(!facing\)\n {4}\{\n {8}input\.color = given\.backColor;/);
    }
});
