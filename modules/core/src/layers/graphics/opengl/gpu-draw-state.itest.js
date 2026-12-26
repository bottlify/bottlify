/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A draw's state is read into records the renderer owns and fills again for the next draw:
 * the scene (`context-scene.js`), the draw state and the layout (`gpu.js`), the replay's
 * bindings. What a draw keeps past itself - a key's state, a layout, a blend, a stencil -
 * is a value never written again. The gate: seeded programs of GL state and draws, and each
 * draw's GPU inputs in the program as a whole against the same draw made alone, in a fresh
 * context, after the same state calls. A record something still held, written over by a
 * later draw, gives that draw another pipeline, other bindings or other bytes.
 */

import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { createGpuRenderer } from './gpu.js';
import { UNIFORM } from './wgsl.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { testCache } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { glRun } from './run.fixture.js';

/** A seeded generator of numbers in [0, 1) (mulberry32). @param {number} seed */
const seeded = seed=>()=>{
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const VERTEX_PROGRAM = `!!ARBvp1.0
TEMP clip;
PARAM mvp[4] = { state.matrix.mvp };
PARAM tint = program.env[2];
DP4 clip.x, vertex.position, mvp[0];
DP4 clip.y, vertex.position, mvp[1];
DP4 clip.z, vertex.position, mvp[2];
DP4 clip.w, vertex.position, mvp[3];
MOV result.position, clip;
MUL result.color, vertex.color, tint;
ADD result.texcoord[0], vertex.texcoord[0], vertex.attrib[6];
END
`;
/** A second vertex program, so that a draw changes the program a stage record is filled from. */
const PLAIN_VERTEX_PROGRAM = `!!ARBvp1.0
PARAM mvp[4] = { state.matrix.mvp };
DP4 result.position.x, vertex.position, mvp[0];
DP4 result.position.y, vertex.position, mvp[1];
DP4 result.position.z, vertex.position, mvp[2];
DP4 result.position.w, vertex.position, mvp[3];
MOV result.color, program.env[2];
MOV result.texcoord[0], vertex.attrib[6];
END
`;
/** One that takes the fixed block's product matrix, where the two above have it as parameters. */
const INVARIANT_VERTEX_PROGRAM = `!!ARBvp1.0
OPTION ARB_position_invariant;
MOV result.color, vertex.color;
MOV result.texcoord[0], vertex.texcoord[0];
END
`;
const FRAGMENT_PROGRAMS = [`!!ARBfp1.0
TEMP texel;
PARAM scale = program.local[1];
TEX texel, fragment.texcoord[0], texture[0], 2D;
MUL result.color, texel, scale;
END
`, `!!ARBfp1.0
TEMP texel;
TEX texel, fragment.texcoord[0], texture[1], 2D;
ADD result.color, texel, program.env[0];
END
`];

/**
 * A context on a renderer on a recording device, its buffers, textures and programs made,
 * over a cache of its own: a few hundred rigs would fill a shared one.
 */
/**
 * @param {any} [services]  the renderer's, beside its own
 * @param {(renderer: any) => any} [seen]  the renderer as the contexts are given it
 * @param {object} [device]  the device's options
 */
async function rig(services = {}, seen = renderer=>renderer, device = {}){
    const cache = await testCache({ budget: 32 << 20 });
    const gpu = createFakeDevice(device);
    const backend = createBackend({ scratches: name=>cache.api.scratch(name), device: gpu.device,
        queue: gpu.queue, presentTo: ()=>{} });
    const renderer = createGpuRenderer({ backend,
        createSampler: descriptor=>({ kind: 'sampler', descriptor }),
        texelCache: /** @type {any} */ (cache.api.owner('texels')), divergence: ()=>{},
        ...services });
    const bytes = new Uint8Array(0x10000);
    const view = new DataView(bytes.buffer);
    /** @returns {any} a context more, with a drawable of its own */
    const another = ()=>{
        /** @type {any} */
        const made = createGlContext({ run: glRun, holds: cache.api.hold,
            memory: { guest: portOver(bytes) }, gpu: seen(renderer), divergence: ()=>{} });
        made.attach({ width: 64, height: 32, doubleBuffered: true, depthBits: 24,
            stencilBits: 8 });
        return made;
    };
    const context = another();
    for (let i = 0; i < 6; i++)
    {
        [i * 9, (i % 3) * 7, i * 0.1, 1, 0.5, i / 6, 1, i * 0.5, 1 - i * 0.1, i, 0, 0]
            .forEach((value, k)=>view.setFloat32(0x1000 + i * 48 + k * 4, value, true));
        view.setUint16(0x2000 + i * 2, 5 - i, true);
    }
    context.glGenBuffersARB(2);
    context.glBindBufferARB(GL.ARRAY_BUFFER, 1);
    context.glBufferDataARB(GL.ARRAY_BUFFER, 6 * 48, 0x1000, GL.STATIC_DRAW);
    context.glBindBufferARB(GL.ELEMENT_ARRAY_BUFFER, 2);
    context.glBufferDataARB(GL.ELEMENT_ARRAY_BUFFER, 12, 0x2000, GL.STATIC_DRAW);
    context.glEnableClientState(GL.VERTEX_ARRAY);
    context.glVertexPointer(3, GL.FLOAT, 48, 0);
    context.glGenTextures(3);
    for (let name = 1; name <= 3; name++)
    {
        context.glBindTexture(GL.TEXTURE_2D, name);
        context.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
        context.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            new Uint8Array(64).fill(name * 60));
    }
    // A cube map, which a unit samples in place of its 2D texture where it is enabled.
    context.glGenTextures(1);
    context.glBindTexture(GL.TEXTURE_CUBE_MAP, 4);
    for (let face = 0; face < 6; face++)
    {
        context.glTexImage2D(GL.TEXTURE_CUBE_MAP_POSITIVE_X + face, 0, GL.RGBA, 4, 4, 0,
            GL.RGBA, GL.UNSIGNED_BYTE, new Uint8Array(64).fill(30 + face * 30));
    }
    context.glGenProgramsARB(5);
    [[GL.VERTEX_PROGRAM_ARB, 5, INVARIANT_VERTEX_PROGRAM],
        [GL.VERTEX_PROGRAM_ARB, 4, PLAIN_VERTEX_PROGRAM], [GL.VERTEX_PROGRAM_ARB, 1,
            VERTEX_PROGRAM], [GL.FRAGMENT_PROGRAM_ARB, 3, FRAGMENT_PROGRAMS[1]],
        [GL.FRAGMENT_PROGRAM_ARB, 2, FRAGMENT_PROGRAMS[0]]]
        .forEach(([target, name, text])=>{
            bytes.set(new TextEncoder().encode(/** @type {string} */ (text)), 0x3000);
            context.glBindProgramARB(target, name);
            context.glProgramStringARB(target, GL.PROGRAM_FORMAT_ASCII_ARB,
                /** @type {string} */ (text).length, 0x3000);
        });
    assert.equal(context.glGetError(), GL.NO_ERROR);
    return { gpu, renderer, context, another };
}

/** @typedef {[string, ...any[]]} Step  a call of the context, by name, and its arguments */

/**
 * `length` calls of state and draws, every value picked from a few, so that draws repeat
 * a state before and differ from it in one thing.
 *
 * @param {() => number} random @param {number} length
 * @returns {Step[]}
 */
function program(random, length){
    const pick = (/** @type {readonly any[]} */ list)=>list[Math.floor(random() * list.length)];
    const small = ()=>Math.round(random() * 4) / 4;
    const caps = [GL.BLEND, GL.DEPTH_TEST, GL.STENCIL_TEST, GL.CULL_FACE, GL.ALPHA_TEST,
        GL.POLYGON_OFFSET_FILL, GL.SCISSOR_TEST, GL.FOG, GL.CLIP_PLANE0, GL.TEXTURE_2D,
        GL.VERTEX_PROGRAM_ARB, GL.FRAGMENT_PROGRAM_ARB, GL.STENCIL_TEST_TWO_SIDE_EXT,
        GL.TEXTURE_CUBE_MAP, GL.TEXTURE_GEN_S, GL.TEXTURE_GEN_T, GL.LIGHTING, GL.LIGHT0,
        GL.LIGHT1, GL.COLOR_MATERIAL, GL.CLIP_PLANE1];
    const factors = [GL.ONE, GL.ZERO, GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.DST_COLOR,
        GL.CONSTANT_COLOR];
    const funcs = [GL.LESS, GL.LEQUAL, GL.EQUAL, GL.ALWAYS, GL.GREATER, GL.NOTEQUAL];
    const ops = [GL.KEEP, GL.REPLACE, GL.INCR, GL.DECR, GL.INVERT, GL.ZERO];
    /** @type {Record<string, () => Step>} */
    const makers = {
        cap: ()=>[pick(['glEnable', 'glDisable']), pick(caps)],
        blend: ()=>['glBlendFunc', pick(factors), pick(factors)],
        blendSeparate: ()=>['glBlendFuncSeparate', pick(factors), pick(factors), pick(factors),
            pick(factors)],
        equation: ()=>['glBlendEquationSeparate', pick([GL.FUNC_ADD, GL.FUNC_SUBTRACT]),
            pick([GL.FUNC_ADD, GL.FUNC_SUBTRACT])],
        blendColour: ()=>['glBlendColor', small(), small(), small(), small()],
        depth: ()=>['glDepthFunc', pick(funcs)],
        depthMask: ()=>['glDepthMask', pick([0, 1])],
        depthRange: ()=>['glDepthRange', pick([0, 0.25]), pick([1, 0.75])],
        // Two functions only, so that a reference changes under the same one.
        stencil: ()=>['glStencilFunc', pick([GL.EQUAL, GL.NOTEQUAL]), pick([0, 1, 3]),
            pick([0xff, 0x0f])],
        stencilOp: ()=>['glStencilOp', pick(ops), pick(ops), pick(ops)],
        stencilBack: ()=>['glStencilFuncSeparate', GL.BACK, pick(funcs), pick([0, 2]), 0xff],
        stencilBackOp: ()=>['glStencilOpSeparate', GL.BACK, pick(ops), pick(ops), pick(ops)],
        stencilFace: ()=>['glActiveStencilFaceEXT', pick([GL.FRONT, GL.BACK])],
        cull: ()=>['glCullFace', pick([GL.FRONT, GL.BACK])],
        front: ()=>['glFrontFace', pick([GL.CW, GL.CCW])],
        mask: ()=>['glColorMask', pick([0, 1]), 1, pick([0, 1]), pick([0, 1])],
        offset: ()=>['glPolygonOffset', pick([0, 1, 2]), pick([0, 1, 4])],
        alpha: ()=>['glAlphaFunc', pick(funcs), small()],
        scissor: ()=>['glScissor', pick([0, 4]), pick([0, 2]), pick([32, 64]), pick([16, 32])],
        viewport: ()=>['glViewport', pick([0, 8]), 0, pick([48, 64]), 32],
        fog: ()=>['glFogf', GL.FOG_MODE, pick([GL.LINEAR, GL.EXP])],
        fogColour: ()=>['glFogfv', GL.FOG_COLOR, [small(), small(), small(), 1]],
        clip: ()=>['glClipPlane', pick([GL.CLIP_PLANE0, GL.CLIP_PLANE1]),
            [small(), 1, 0, small()]],
        light: ()=>['glLightfv', pick([GL.LIGHT0, GL.LIGHT1]), pick([GL.DIFFUSE, GL.AMBIENT]),
            [small(), small(), small(), 1]],
        colourMaterial: ()=>['glColorMaterial', GL.FRONT_AND_BACK,
            pick([GL.AMBIENT, GL.DIFFUSE, GL.AMBIENT_AND_DIFFUSE])],
        colour: ()=>['glColor4f', small(), small(), small(), small()],
        coords: ()=>['glTexCoord4f', small(), small(), 0, 1],
        unit: ()=>['glActiveTextureARB', GL.TEXTURE0 + pick([0, 1, 2, 3])],
        texture: ()=>pick([['glBindTexture', GL.TEXTURE_2D, pick([1, 2, 3])],
            ['glBindTexture', GL.TEXTURE_CUBE_MAP, 4]]),
        texGen: ()=>['glTexGeni', pick([GL.S, GL.T]), GL.TEXTURE_GEN_MODE,
            pick([GL.OBJECT_LINEAR, GL.EYE_LINEAR, GL.SPHERE_MAP])],
        texGenPlane: ()=>['glTexGenfv', pick([GL.S, GL.T]),
            pick([GL.OBJECT_PLANE, GL.EYE_PLANE]), [small(), 1, 0, small()]],
        env: ()=>['glTexEnvi', GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE,
            pick([GL.MODULATE, GL.REPLACE, GL.ADD, GL.BLEND])],
        envColour: ()=>['glTexEnvfv', GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR,
            [small(), small(), small(), 1]],
        matrixMode: ()=>['glMatrixMode', pick([GL.MODELVIEW, GL.MODELVIEW, GL.TEXTURE])],
        move: ()=>pick([['glLoadIdentity'], ['glTranslatef', small(), small(), 0],
            ['glRotatef', 90 * small(), 0, 0, 1]]),
        fragment: ()=>['glBindProgramARB', GL.FRAGMENT_PROGRAM_ARB, pick([2, 3])],
        vertex: ()=>['glBindProgramARB', GL.VERTEX_PROGRAM_ARB, pick([1, 4, 5])],
        envParameter: ()=>['glProgramEnvParameter4fARB',
            pick([GL.VERTEX_PROGRAM_ARB, GL.FRAGMENT_PROGRAM_ARB]), pick([0, 2]),
            [small(), small(), small(), 1]],
        local: ()=>['glProgramLocalParameter4fARB', GL.FRAGMENT_PROGRAM_ARB, 1,
            [small(), small(), small(), 1]],
        attribute: ()=>['glVertexAttrib4fARB', 6, small(), small(), 0, 0],
        arrays: ()=>[pick(['glEnableClientState', 'glDisableClientState']),
            pick([GL.COLOR_ARRAY, GL.TEXTURE_COORD_ARRAY])],
        colours: ()=>['glColorPointer', 4, GL.FLOAT, 48, pick([12, 16])],
        texCoords: ()=>['glTexCoordPointer', 2, GL.FLOAT, 48, pick([28, 32])],
        vertices: ()=>['glVertexPointer', 3, GL.FLOAT, 48, pick([0, 4])],
        attributes: ()=>[pick(['glEnableVertexAttribArrayARB',
            'glDisableVertexAttribArrayARB']), 6],
        attributePointer: ()=>['glVertexAttribPointerARB', 6, 2, GL.FLOAT, 0, 48,
            pick([28, 36])],
        // The arrays saved and given back: a pointer the context fills in place is copied.
        clientAttributes: ()=>pick([['glPushClientAttrib', GL.CLIENT_VERTEX_ARRAY_BIT],
            ['glPopClientAttrib']]),
        drawArrays: ()=>['glDrawArrays', pick([GL.TRIANGLES, GL.LINES, GL.POINTS]), 0,
            pick([3, 6])],
        drawElements: ()=>['glDrawElements', pick([GL.TRIANGLES, GL.LINES, GL.POINTS]),
            pick([3, 6]), GL.UNSIGNED_SHORT, 0],
    };
    // A cap is the switch most of the rest waits on: picked as often as three kinds.
    const kinds = [...Object.keys(makers), 'cap', 'cap'];
    /** @type {Step[]} */
    const steps = caps.filter(()=>random() < 0.5).map(cap=>['glEnable', cap]);
    for (let i = 0; i < length; i++)
    {
        // A third of the calls draw, so that most draws follow a change of one or two things.
        steps.push(random() < 0.33 ? makers[pick(['drawArrays', 'drawElements'])]()
            : makers[pick(kinds)]());
    }
    return steps;
}

/** @param {Step} step */
const draws = step=>step[0] === 'glDrawArrays' || step[0] === 'glDrawElements';

/**
 * Everything a device object is made from, never which one it is: two runs make their own.
 * A buffer and a texture are named by the GL object they hold; anything else made once for
 * many draws (a shader module by its code, a layout by its entries) carries the name of the
 * draw that made it first, which is no part of what a draw is given.
 *
 * @param {any} value
 */
const describe = value=>JSON.stringify(value, (key, field)=>{
    if (field && typeof field === 'object' && typeof field.kind === 'string'
        && (typeof field.id === 'string' || field.kind === 'sampler'))
    {
        if (field.kind === 'view')
        {
            return { view: field.texture.descriptor?.label, ...field.viewDescriptor };
        }
        if (field.kind === 'shaderModule')
        {
            return { code: field.descriptor.code };
        }
        return { [field.kind]: field.kind === 'createBuffer' || field.kind === 'texture'
            ? field.descriptor : { ...field.descriptor, label: undefined } };
    }
    return ArrayBuffer.isView(field) ? Array.from(/** @type {any} */ (field)) : field;
});

/** Where the fixed block's fields lie, the end of the whole behind the last. */
const FIELDS = Object.entries(UNIFORM).sort(([, a], [, b])=>a - b);

/**
 * The fields of the fixed uniform block a shader's text names, each by its bytes: of the
 * others a draw is given what an earlier one left, or nothing.
 *
 * @param {Uint8Array} bytes @param {string} code
 */
const fieldsRead = (bytes, code)=>Object.fromEntries(FIELDS.slice(0, -1).flatMap(
    ([name, at], k)=>{
        if (!new RegExp(`\\buniforms\\.${name}\\b`).test(code))
        {
            return [];
        }
        const end = FIELDS[k + 1][1] * 4;
        assert.ok(bytes.length >= end, `${name} is read past the ${bytes.length} bytes given`);
        return [[name, bytes.slice(at * 4, end)]];
    }));

/**
 * What each draw of a frame was given, as the device holds it once the frame is submitted:
 * its pipeline, its groups (a uniform block by its bytes), buffers, rectangles, reference,
 * constant and arguments. The pass's state is what was set since the pass began.
 *
 * @param {any[]} calls
 * @returns {string[]}
 */
function drawsGiven(calls){
    /** @type {string[]} */
    const given = [];
    /** @type {any} */
    let state = {};
    /** @type {any[]} */
    let vertex = [];
    /** @type {any[]} */
    let buffers = [];
    let groupCount = 0;
    /** The bound pipeline's shader text. */
    let code = '';
    /**
     * The pass's state a draw reads, in one order whatever order it was set in: what a draw
     * before set that this one does not read (a group past its pipeline's, a blend constant
     * it does not blend by) is not.
     */
    const passGiven = ()=>({ pipeline: state.pipeline,
        groups: Object.fromEntries(Object.entries(state.groups)
            .filter(([index])=>Number(index) < groupCount)
            .map(([index, group])=>[index, describe(group(code))])),
        viewport: state.setViewport, scissor: state.setScissorRect,
        reference: state.reference,
        // The blend constant, where the pipeline blends by it.
        constant: /"(one-minus-)?constant"/.test(state.pipeline) ? state.constant : undefined });
    /**
     * The vertex buffers by what the draw reads of them: a GL buffer object as it is bound,
     * a ring's bytes as far as the draw's vertices reach.
     *
     * @param {number} vertices @param {number} instances
     */
    const vertexGiven = (vertices, instances)=>buffers.map((/** @type {any} */ layout,
        /** @type {number} */ slot)=>
    {
        const bound = vertex[slot];
        if (/^gl-buffer:/.test(bound.buffer.descriptor.label))
        {
            return describe({ buffer: bound.buffer, offset: bound.offset });
        }
        const span = layout.arrayStride * (layout.stepMode === 'instance' ? instances : vertices);
        return describe(bound.buffer.bytes.slice(bound.offset, bound.offset + span));
    });
    for (const call of calls)
    {
        switch (call.op)
        {
            case 'beginRenderPass':
                state = { groups: {} };
                vertex = [];
                break;
            case 'setPipeline':
                state.pipeline = describe(call.pipeline);
                buffers = call.pipeline.descriptor.vertex.buffers ?? [];
                groupCount = call.pipeline.descriptor.layout.descriptor.bindGroupLayouts.length;
                code = call.pipeline.descriptor.vertex.module.descriptor.code;
                break;
            case 'setBindGroup':
                // By the pipeline the draw is made with, which may be set after it.
                state.groups[call.index] = (/** @type {string} */ text)=>({
                    layout: call.group.descriptor.layout,
                    entries: call.group.descriptor.entries.map((/** @type {any} */ entry)=>{
                        const dynamic = call.resolved.find((/** @type {any} */ one)=>
                            one.binding === entry.binding);
                        if (!dynamic)
                        {
                            return entry;
                        }
                        return { binding: entry.binding, bytes: call.index === 0
                            && entry.binding === 0 && /struct Uniforms \{/.test(text)
                            ? fieldsRead(dynamic.range, text) : dynamic.range };
                    }),
                });
                break;
            case 'setVertexBuffer':
                vertex[call.slot] = call;
                break;
            case 'setIndexBuffer':
                state.index = call;
                break;
            case 'setViewport':
            case 'setScissorRect':
                state[call.op] = call.rect;
                break;
            case 'setStencilReference':
                state.reference = call.reference;
                break;
            case 'setBlendConstant':
                state.constant = call.color;
                break;
            case 'draw':
            {
                const [count, instances = 1, first = 0] = call.args;
                given.push(describe({ ...passGiven(), draw: call.args,
                    vertex: vertexGiven(first + count, instances) }));
                break;
            }
            case 'drawIndexed':
            {
                // The indices by what they are: a ring's lie wherever it had room.
                const [count, instances = 1, first = 0, base = 0] = call.args;
                const size = state.index.format === 'uint32' ? 4 : 2;
                const at = state.index.offset + first * size;
                const bytes = state.index.buffer.bytes.slice(at, at + count * size);
                const indices = size === 4 ? new Uint32Array(bytes.buffer)
                    : new Uint16Array(bytes.buffer);
                given.push(describe({ ...passGiven(),
                    index: { format: state.index.format, indices },
                    drawIndexed: [count, instances, base],
                    vertex: vertexGiven(Math.max(0, ...indices) + base + 1, instances) }));
                break;
            }
            default:
                break;
        }
    }
    return given;
}

/**
 * The steps made on a fresh rig, and what each draw was given; the last draw, which shows
 * the frame, left out.
 *
 * @param {Step[]} steps @param {any} [services]
 * @returns {Promise<{ given: string[], drawnBy: number[], joined: Set<number>, stats: any }>}
 *     `drawnBy` the call each draw was made by, `joined` the calls whose draws one joined
 */
async function run(steps, services){
    const r = await rig(services);
    /** @type {number[]} */
    const drawnBy = [];
    /** @type {Set<number>} */
    const joined = new Set();
    steps.forEach((step, k)=>{
        const { draws: before, merged } = r.renderer.diagnostics();
        r.context[step[0]](...step.slice(1));
        const after = r.renderer.diagnostics();
        if (after.merged > merged)
        {
            joined.add(k).add(/** @type {number} */ (drawnBy.at(-1)));
        }
        for (let drawn = after.draws - before; drawn > 0; drawn--)
        {
            drawnBy.push(k);
        }
    });
    r.renderer.present(r.context);
    await r.renderer.settled();
    // Its matrices lie in the run's memory every rig shares: given back.
    r.context.destroy();
    const given = drawsGiven(r.gpu.calls);
    assert.equal(given.pop()?.includes('"draw":[3,1,0]'), true, 'the frame is shown');
    return { given, drawnBy, joined, stats: r.renderer.diagnostics() };
}

/** Where two descriptions part, with a little of each around it. @param {string} a @param {string} b */
function difference(a, b){
    let at = 0;
    while (at < a.length && a[at] === b[at])
    {
        at++;
    }
    return at === a.length && at === b.length ? 'the same'
        : `at ${at}: ...${a.slice(Math.max(0, at - 160), at + 80)} / ...${b.slice(Math.max(0,
            at - 160), at + 80)}`;
}

/**
 * Each draw of `steps`, made in the program as a whole, against the same draw made alone after
 * the same state calls.
 *
 * @param {Step[]} steps @param {string} label
 * @returns {Promise<{ compared: number, reusedKeys: number }>}
 */
async function compareAlone(steps, label){
    let compared = 0;
    const whole = await run(steps);
    assert.equal(whole.given.length, whole.drawnBy.length, `${label}: one draw a call`);
    // The renderer that finds what a draw is made of at every draw.
    const anew = await run(steps, { keepDraws: false });
    assert.equal(difference(whole.given.join('|'), anew.given.join('|')), 'the same',
        `${label}, kept and not`);
    assert.equal(anew.stats.pipelinePart.kept, 0);
    for (const [k, step] of steps.entries())
    {
        // A draw joined to the one before is one draw of both: neither is made alone.
        if (!draws(step) || whole.joined.has(k))
        {
            continue;
        }
        // The same state calls, and this draw alone.
        const alone = await run(steps.filter((other, at)=>at === k
            || (at < k && !draws(other))));
        const made = whole.drawnBy.flatMap((by, at)=>(by === k ? [whole.given[at]] : []));
        assert.deepEqual(made, alone.given, `${label}, call ${k} (${step[0]}): `
            + difference(made.join('|'), alone.given.join('|')));
        compared += made.length;
    }
    const { kept, found, made } = whole.stats.pipelinePart;
    return { compared, reusedKeys: kept + found - made };
}

test('a draw is given what it would be given alone, whatever the draws before it left in the '
    + 'records they share', { timeout: 600000 }, async()=>{
    let compared = 0;
    let reusedKeys = 0;
    for (let seed = 1; seed <= 12; seed++)
    {
        const one = await compareAlone(program(seeded(seed), 120), `seed ${seed}`);
        compared += one.compared;
        reusedKeys += one.reusedKeys;
    }
    // Enough draws drawn, and enough of them on a state a draw before had keyed.
    assert.ok(compared > 120, `${compared} draws compared`);
    assert.ok(reusedKeys > 40, `${reusedKeys} keys reused`);
});

/** @type {Step} */
const DRAW = ['glDrawArrays', GL.TRIANGLES, 0, 3];

/**
 * What the seeded programs reach too seldom to be sure of, each in the order that shows a
 * record kept past its draw: a change of one thing between two draws that are otherwise alike.
 *
 * @type {Record<string, Step[]>}
 */
const DIRECTED = {
    // A unit's generation, filled in place, under a key a draw before made.
    'a texture coordinate generated otherwise': [['glEnable', GL.TEXTURE_2D],
        ['glEnable', GL.TEXTURE_GEN_S], ['glTexGeni', GL.S, GL.TEXTURE_GEN_MODE,
            GL.OBJECT_LINEAR], DRAW, ['glTexGeni', GL.S, GL.TEXTURE_GEN_MODE, GL.EYE_LINEAR],
        DRAW, ['glTexGeni', GL.S, GL.TEXTURE_GEN_MODE, GL.OBJECT_LINEAR], DRAW],
    // A unit's combiner, the context's record changed in place, under a key a draw before made.
    'a combiner changed in place': [['glEnable', GL.TEXTURE_2D],
        ['glTexEnvi', GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, GL.COMBINE],
        ['glTexEnvi', GL.TEXTURE_ENV, GL.COMBINE_RGB, GL.REPLACE], DRAW,
        ['glTexEnvi', GL.TEXTURE_ENV, GL.COMBINE_RGB, GL.MODULATE], DRAW,
        ['glTexEnvi', GL.TEXTURE_ENV, GL.SOURCE1_RGB, GL.PRIMARY_COLOR], DRAW,
        ['glTexEnvi', GL.TEXTURE_ENV, GL.COMBINE_RGB, GL.REPLACE], DRAW],
    // The planes and the fog, lists and records the scene fills again, under a uniform
    // block a draw before kept.
    'a clip plane moved': [['glEnable', GL.CLIP_PLANE0],
        ['glClipPlane', GL.CLIP_PLANE0, [1, 0, 0, 0.25]], DRAW,
        ['glClipPlane', GL.CLIP_PLANE0, [0, 1, 0, 0.5]], DRAW],
    'a fog coloured otherwise': [['glEnable', GL.FOG],
        ['glFogfv', GL.FOG_COLOR, [1, 0, 0, 1]], DRAW, ['glFogfv', GL.FOG_COLOR, [0, 0, 1, 1]],
        DRAW],
};

/** A second buffer of vertices, left bound. @type {Step[]} */
const ANOTHER_BUFFER = [['glGenBuffersARB', 1], ['glBindBufferARB', GL.ARRAY_BUFFER, 3],
    ['glBufferDataARB', GL.ARRAY_BUFFER, 6 * 48, 0x1000, GL.STATIC_DRAW]];
/** A framebuffer of two draw buffers, bound. @type {Step[]} */
const TWO_BUFFERS = [['glGenFramebuffers', 1], ['bindFramebuffer', GL.FRAMEBUFFER, 1, false],
    ...[0, 1].map(k=>/** @type {Step} */ (['framebufferTexture', GL.FRAMEBUFFER,
        GL.COLOR_ATTACHMENT0 + k, GL.TEXTURE_2D, 1 + k, 0])),
    ['glDrawBuffers', [GL.COLOR_ATTACHMENT0, GL.COLOR_ATTACHMENT0 + 1]]];

/** @param {number} name @param {number} value @returns {Step} */
const env = (name, value)=>['glTexEnvi', GL.TEXTURE_ENV, name, value];
/** A unit that combines. @type {Step[]} */
const COMBINING = [['glEnable', GL.TEXTURE_2D], env(GL.TEXTURE_ENV_MODE, GL.COMBINE)];

/**
 * What a pipeline is made of, each changed alone between two draws and put back: calls before,
 * the change, and what undoes it, a call or several. A kind the pipeline part does not look at
 * gives the second draw the first one's.
 *
 * @type {Record<string, [Step[], Step | Step[], Step | Step[]]>}
 */
const ALONE = {
    blending: [[], ['glEnable', GL.BLEND], ['glDisable', GL.BLEND]],
    'the blend\'s source': [[['glEnable', GL.BLEND]], ['glBlendFuncSeparate', GL.ZERO, GL.ZERO,
        GL.ONE, GL.ZERO], ['glBlendFuncSeparate', GL.ONE, GL.ZERO, GL.ONE, GL.ZERO]],
    'the blend\'s destination': [[['glEnable', GL.BLEND]], ['glBlendFuncSeparate', GL.ONE, GL.ONE,
        GL.ONE, GL.ZERO], ['glBlendFuncSeparate', GL.ONE, GL.ZERO, GL.ONE, GL.ZERO]],
    'the alpha\'s source': [[['glEnable', GL.BLEND]], ['glBlendFuncSeparate', GL.ONE, GL.ZERO,
        GL.ZERO, GL.ZERO], ['glBlendFuncSeparate', GL.ONE, GL.ZERO, GL.ONE, GL.ZERO]],
    'the alpha\'s destination': [[['glEnable', GL.BLEND]], ['glBlendFuncSeparate', GL.ONE, GL.ZERO,
        GL.ONE, GL.ONE], ['glBlendFuncSeparate', GL.ONE, GL.ZERO, GL.ONE, GL.ZERO]],
    'the blend\'s equation': [[['glEnable', GL.BLEND]],
        ['glBlendEquationSeparate', GL.FUNC_SUBTRACT, GL.FUNC_ADD],
        ['glBlendEquationSeparate', GL.FUNC_ADD, GL.FUNC_ADD]],
    'the alpha\'s equation': [[['glEnable', GL.BLEND]],
        ['glBlendEquationSeparate', GL.FUNC_ADD, GL.FUNC_SUBTRACT],
        ['glBlendEquationSeparate', GL.FUNC_ADD, GL.FUNC_ADD]],
    'the colour mask': [[], ['glColorMask', 1, 0, 1, 1], ['glColorMask', 1, 1, 1, 1]],
    'the depth test': [[], ['glEnable', GL.DEPTH_TEST], ['glDisable', GL.DEPTH_TEST]],
    'the depth function': [[['glEnable', GL.DEPTH_TEST]], ['glDepthFunc', GL.EQUAL],
        ['glDepthFunc', GL.LESS]],
    'the depth mask': [[['glEnable', GL.DEPTH_TEST]], ['glDepthMask', 0], ['glDepthMask', 1]],
    'the stencil test': [[], ['glEnable', GL.STENCIL_TEST], ['glDisable', GL.STENCIL_TEST]],
    'the stencil function': [[['glEnable', GL.STENCIL_TEST]],
        ['glStencilFunc', GL.EQUAL, 0, 0xff], ['glStencilFunc', GL.ALWAYS, 0, 0xff]],
    'the stencil\'s read mask': [[['glEnable', GL.STENCIL_TEST]],
        ['glStencilFunc', GL.ALWAYS, 0, 0x0f], ['glStencilFunc', GL.ALWAYS, 0, 0xff]],
    'the stencil\'s write mask': [[['glEnable', GL.STENCIL_TEST]], ['glStencilMask', 0x0f],
        ['glStencilMask', 0xff]],
    'the stencil where it fails': [[['glEnable', GL.STENCIL_TEST]],
        ['glStencilOp', GL.INCR, GL.KEEP, GL.KEEP], ['glStencilOp', GL.KEEP, GL.KEEP, GL.KEEP]],
    'the stencil where depth fails': [[['glEnable', GL.STENCIL_TEST]],
        ['glStencilOp', GL.KEEP, GL.INCR, GL.KEEP], ['glStencilOp', GL.KEEP, GL.KEEP, GL.KEEP]],
    'the stencil where both pass': [[['glEnable', GL.STENCIL_TEST]],
        ['glStencilOp', GL.KEEP, GL.KEEP, GL.INCR], ['glStencilOp', GL.KEEP, GL.KEEP, GL.KEEP]],
    'the back face\'s stencil': [[['glEnable', GL.STENCIL_TEST]],
        ['glStencilOpSeparate', GL.BACK, GL.KEEP, GL.KEEP, GL.DECR],
        ['glStencilOpSeparate', GL.BACK, GL.KEEP, GL.KEEP, GL.KEEP]],
    culling: [[], ['glEnable', GL.CULL_FACE], ['glDisable', GL.CULL_FACE]],
    'the face culled': [[['glEnable', GL.CULL_FACE]], ['glCullFace', GL.FRONT],
        ['glCullFace', GL.BACK]],
    'which face is the front': [[['glEnable', GL.CULL_FACE]], ['glFrontFace', GL.CW],
        ['glFrontFace', GL.CCW]],
    'the polygon offset': [[['glPolygonOffset', 1, 1]], ['glEnable', GL.POLYGON_OFFSET_FILL],
        ['glDisable', GL.POLYGON_OFFSET_FILL]],
    'the offset\'s slope': [[['glEnable', GL.POLYGON_OFFSET_FILL]], ['glPolygonOffset', 0.5, 0],
        ['glPolygonOffset', 0, 0]],
    'the offset\'s units': [[['glEnable', GL.POLYGON_OFFSET_FILL]], ['glPolygonOffset', 0, 4],
        ['glPolygonOffset', 0, 0]],
    'the offset\'s clamp': [[['glEnable', GL.POLYGON_OFFSET_FILL],
        ['glPolygonOffsetClamp', 1, 1, 0.25]],
    ['glPolygonOffsetClamp', 1, 1, 0.5], ['glPolygonOffsetClamp', 1, 1, 0.25]],
    'the alpha test': [[], ['glEnable', GL.ALPHA_TEST], ['glDisable', GL.ALPHA_TEST]],
    'the alpha function': [[['glEnable', GL.ALPHA_TEST]], ['glAlphaFunc', GL.LESS, 0],
        ['glAlphaFunc', GL.ALWAYS, 0]],
    shading: [[], ['glShadeModel', GL.FLAT], ['glShadeModel', GL.SMOOTH]],
    fog: [[], ['glEnable', GL.FOG], ['glDisable', GL.FOG]],
    'the fog\'s mode': [[['glEnable', GL.FOG]], ['glFogf', GL.FOG_MODE, GL.LINEAR],
        ['glFogf', GL.FOG_MODE, GL.EXP]],
    'where fog reads from': [[['glEnable', GL.FOG]],
        ['glFogf', GL.FOG_COORDINATE_SOURCE, GL.FOG_COORDINATE],
        ['glFogf', GL.FOG_COORDINATE_SOURCE, GL.FRAGMENT_DEPTH]],
    'the colour sum': [[], ['glEnable', GL.COLOR_SUM], ['glDisable', GL.COLOR_SUM]],
    'a clip plane': [[], ['glEnable', GL.CLIP_PLANE0], ['glDisable', GL.CLIP_PLANE0]],
    lighting: [[], ['glEnable', GL.LIGHTING], ['glDisable', GL.LIGHTING]],
    'one light more': [[['glEnable', GL.LIGHTING], ['glEnable', GL.LIGHT0]],
        ['glEnable', GL.LIGHT1], ['glDisable', GL.LIGHT1]],
    'normals made of length one': [[['glEnable', GL.LIGHTING]], ['glEnable', GL.NORMALIZE],
        ['glDisable', GL.NORMALIZE]],
    'where a light is seen from': [[['glEnable', GL.LIGHTING], ['glEnable', GL.LIGHT0]],
        ['glLightModelf', GL.LIGHT_MODEL_LOCAL_VIEWER, 1],
        ['glLightModelf', GL.LIGHT_MODEL_LOCAL_VIEWER, 0]],
    'the material a colour stands for': [[['glEnable', GL.LIGHTING],
        ['glEnable', GL.COLOR_MATERIAL], ['glColorMaterial', GL.FRONT_AND_BACK, GL.DIFFUSE]],
    ['glColorMaterial', GL.FRONT_AND_BACK, GL.AMBIENT],
    ['glColorMaterial', GL.FRONT_AND_BACK, GL.DIFFUSE]],
    'the stipple\'s pattern': [[['glPolygonStipple', new Uint32Array(32).fill(0xaaaaaaaa)],
        ['glEnable', GL.POLYGON_STIPPLE]],
    ['glPolygonStipple', new Uint32Array(32).fill(0x55555555)],
    ['glPolygonStipple', new Uint32Array(32).fill(0xaaaaaaaa)]],
    'a texture unit': [[], ['glEnable', GL.TEXTURE_2D], ['glDisable', GL.TEXTURE_2D]],
    'a unit\'s target': [[['glEnable', GL.TEXTURE_2D],
        ['glTexParameteri', GL.TEXTURE_CUBE_MAP, GL.TEXTURE_MIN_FILTER, GL.LINEAR]],
    ['glEnable', GL.TEXTURE_CUBE_MAP], ['glDisable', GL.TEXTURE_CUBE_MAP]],
    'which unit is on': [[['glActiveTextureARB', GL.TEXTURE1], ['glBindTexture', GL.TEXTURE_2D, 1],
        ['glActiveTextureARB', GL.TEXTURE0], ['glEnable', GL.TEXTURE_2D]],
    [['glDisable', GL.TEXTURE_2D], ['glActiveTextureARB', GL.TEXTURE1],
        ['glEnable', GL.TEXTURE_2D]],
    [['glDisable', GL.TEXTURE_2D], ['glActiveTextureARB', GL.TEXTURE0],
        ['glEnable', GL.TEXTURE_2D]]],
    'what a texture has of a colour': [[['glBindTexture', GL.TEXTURE_2D, 9],
        ['glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR],
        ['glTexImage2D', GL.TEXTURE_2D, 0, GL.ALPHA, 4, 4, 0, GL.ALPHA, GL.UNSIGNED_BYTE,
            new Uint8Array(16).fill(90)], ['glBindTexture', GL.TEXTURE_2D, 1],
        ['glEnable', GL.TEXTURE_2D]],
    ['glBindTexture', GL.TEXTURE_2D, 9], ['glBindTexture', GL.TEXTURE_2D, 1]],
    'a unit\'s swizzle': [[['glEnable', GL.TEXTURE_2D]],
        ['glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_SWIZZLE_R, GL.BLUE],
        ['glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_SWIZZLE_R, GL.RED]],
    'the swizzle a program samples by': [[['glEnable', GL.FRAGMENT_PROGRAM_ARB],
        ['glBindProgramARB', GL.FRAGMENT_PROGRAM_ARB, 2]],
    ['glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_SWIZZLE_R, GL.BLUE],
    ['glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_SWIZZLE_R, GL.RED]],
    'a unit\'s mode': [[['glEnable', GL.TEXTURE_2D]],
        env(GL.TEXTURE_ENV_MODE, GL.REPLACE),
        env(GL.TEXTURE_ENV_MODE, GL.MODULATE)],
    'a combiner\'s operand': [COMBINING,
        env(GL.OPERAND0_RGB, GL.ONE_MINUS_SRC_COLOR),
        env(GL.OPERAND0_RGB, GL.SRC_COLOR)],
    'a combiner\'s source': [COMBINING,
        env(GL.SOURCE0_ALPHA, GL.PRIMARY_COLOR),
        env(GL.SOURCE0_ALPHA, GL.TEXTURE)],
    'a combiner\'s scale': [COMBINING, env(GL.RGB_SCALE, 2), env(GL.RGB_SCALE, 1)],
    'a combiner\'s alpha': [COMBINING,
        env(GL.COMBINE_ALPHA, GL.REPLACE),
        env(GL.COMBINE_ALPHA, GL.MODULATE)],
    'a combiner\'s scale of alpha': [COMBINING, env(GL.ALPHA_SCALE, 2), env(GL.ALPHA_SCALE, 1)],
    'a combiner\'s operand of alpha': [COMBINING,
        env(GL.OPERAND0_ALPHA, GL.ONE_MINUS_SRC_ALPHA),
        env(GL.OPERAND0_ALPHA, GL.SRC_ALPHA)],
    'a coordinate\'s generation': [[['glEnable', GL.TEXTURE_2D]], ['glEnable', GL.TEXTURE_GEN_S],
        ['glDisable', GL.TEXTURE_GEN_S]],
    'the vertex program': [[['glEnable', GL.VERTEX_PROGRAM_ARB],
        ['glBindProgramARB', GL.VERTEX_PROGRAM_ARB, 1]],
    ['glBindProgramARB', GL.VERTEX_PROGRAM_ARB, 4], ['glBindProgramARB', GL.VERTEX_PROGRAM_ARB, 1]],
    'the fragment program': [[['glEnable', GL.FRAGMENT_PROGRAM_ARB],
        ['glBindProgramARB', GL.FRAGMENT_PROGRAM_ARB, 2]],
    ['glBindProgramARB', GL.FRAGMENT_PROGRAM_ARB, 3],
    ['glBindProgramARB', GL.FRAGMENT_PROGRAM_ARB, 2]],
    'an array more': [[['glColorPointer', 4, GL.FLOAT, 48, 12]],
        ['glEnableClientState', GL.COLOR_ARRAY], ['glDisableClientState', GL.COLOR_ARRAY]],
    'an array\'s type': [[['glEnableClientState', GL.COLOR_ARRAY],
        ['glColorPointer', 4, GL.FLOAT, 48, 12]], ['glColorPointer', 4, GL.UNSIGNED_BYTE, 48, 12],
    ['glColorPointer', 4, GL.FLOAT, 48, 12]],
    'an array\'s place in a vertex': [[['glEnableClientState', GL.COLOR_ARRAY],
        ['glColorPointer', 4, GL.FLOAT, 48, 12]], ['glColorPointer', 4, GL.FLOAT, 48, 16],
    ['glColorPointer', 4, GL.FLOAT, 48, 12]],
    'which array it is': [[['glColorPointer', 4, GL.FLOAT, 48, 12],
        ['glTexCoordPointer', 4, GL.FLOAT, 48, 12], ['glEnableClientState', GL.COLOR_ARRAY]],
    [['glDisableClientState', GL.COLOR_ARRAY], ['glEnableClientState', GL.TEXTURE_COORD_ARRAY]],
    [['glDisableClientState', GL.TEXTURE_COORD_ARRAY],
        ['glEnableClientState', GL.COLOR_ARRAY]]],
    'the buffer an array lies in': [[...ANOTHER_BUFFER, ['glEnableClientState', GL.COLOR_ARRAY],
        ['glEnableClientState', GL.TEXTURE_COORD_ARRAY],
        ['glTexCoordPointer', 4, GL.FLOAT, 48, 0], ['glBindBufferARB', GL.ARRAY_BUFFER, 1],
        ['glColorPointer', 4, GL.FLOAT, 48, 0]],
    [['glBindBufferARB', GL.ARRAY_BUFFER, 3], ['glColorPointer', 4, GL.FLOAT, 48, 0]],
    [['glBindBufferARB', GL.ARRAY_BUFFER, 1], ['glColorPointer', 4, GL.FLOAT, 48, 0]]],
    'an array stepped by the instance': [[['glEnable', GL.VERTEX_PROGRAM_ARB],
        ['glBindProgramARB', GL.VERTEX_PROGRAM_ARB, 1], ...ANOTHER_BUFFER,
        ['glVertexAttribPointerARB', 6, 4, GL.FLOAT, 0, 48, 0],
        ['glEnableVertexAttribArrayARB', 6]],
    ['glVertexAttribDivisor', 6, 1], ['glVertexAttribDivisor', 6, 0]],
    'where it is drawn into': [TWO_BUFFERS, ['bindFramebuffer', GL.FRAMEBUFFER, 0, false],
        ['bindFramebuffer', GL.FRAMEBUFFER, 1, false]],
    'a draw buffer\'s own mask': [TWO_BUFFERS, ['glColorMaski', 1, 1, 0, 1, 1],
        ['glColorMaski', 1, 1, 1, 1, 1]],
    'one own mask for another': [[...TWO_BUFFERS, ['glColorMaski', 1, 1, 0, 1, 1]],
        ['glColorMaski', 1, 1, 1, 0, 1], ['glColorMaski', 1, 1, 0, 1, 1]],
    'which draw buffer has the mask of its own': [[...TWO_BUFFERS,
        ['glColorMaski', 0, 1, 0, 1, 1]],
    [['glColorMaski', 0, 1, 1, 1, 1], ['glColorMaski', 1, 1, 0, 1, 1]],
    [['glColorMaski', 1, 1, 1, 1, 1], ['glColorMaski', 0, 1, 0, 1, 1]]],
    'which draw buffer is blended': [[...TWO_BUFFERS, ['glEnablei', GL.BLEND, 0],
        ['glBlendFunc', GL.ONE, GL.ONE]],
    [['glDisablei', GL.BLEND, 0], ['glEnablei', GL.BLEND, 1]],
    [['glDisablei', GL.BLEND, 1], ['glEnablei', GL.BLEND, 0]]],
    'a draw buffer\'s own blending': [[...TWO_BUFFERS, ['glEnable', GL.BLEND],
        ['glBlendFuncSeparatei', 1, GL.ONE, GL.ONE, GL.ONE, GL.ONE]],
    ['glBlendFuncSeparatei', 1, GL.ZERO, GL.ONE, GL.ONE, GL.ONE],
    ['glBlendFuncSeparatei', 1, GL.ONE, GL.ONE, GL.ONE, GL.ONE]],
    'the arrays\' stride': [[], ['glVertexPointer', 3, GL.FLOAT, 24, 0],
        ['glVertexPointer', 3, GL.FLOAT, 48, 0]],
};

for (const [name, [before, change, back]] of Object.entries(ALONE))
{
    test(`a draw's pipeline follows ${name} there and back`, async()=>{
        const calls = (/** @type {Step | Step[]} */ some)=>/** @type {Step[]} */ (
            Array.isArray(some[0]) ? some : [some]);
        const steps = [...before, DRAW, ...calls(change), DRAW, ...calls(back), DRAW];
        await compareAlone([...steps, DRAW], name);
        const { given, stats } = await run(steps);
        const pipeline = (/** @type {string} */ one)=>describe(JSON.parse(one).pipeline);
        assert.equal(given.length, 3);
        assert.notEqual(pipeline(given[1]), pipeline(given[0]), 'the change reaches the device');
        assert.equal(pipeline(given[2]), pipeline(given[0]));
        assert.equal(stats.pipelinePart.made, 2, 'and the first is found again');
    });
}

for (const [name, steps] of Object.entries(DIRECTED))
{
    test(`a draw is given what it would be given alone: ${name}`, async()=>{
        const { compared } = await compareAlone(steps, name);
        assert.ok(compared >= 2, `${compared} draws compared`);
    });
}

/**
 * The fixed pipeline's texture units set every way, none of it a program pair's business: the
 * textures bound, which a fragment program samples whether or not a unit is enabled, stay.
 *
 * @param {() => number} random @returns {Step}
 */
function unitCall(random){
    const pick = (/** @type {readonly any[]} */ list)=>list[Math.floor(random() * list.length)];
    const small = ()=>Math.round(random() * 4) / 4;
    return pick([
        [pick(['glEnable', 'glDisable']), pick([GL.TEXTURE_2D, GL.TEXTURE_CUBE_MAP,
            GL.TEXTURE_GEN_S, GL.TEXTURE_GEN_T])],
        [pick(['glEnable', 'glDisable']), GL.TEXTURE_2D],
        ['glTexEnvi', GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE,
            pick([GL.MODULATE, GL.REPLACE, GL.ADD, GL.BLEND, GL.COMBINE])],
        ['glTexEnvfv', GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, [small(), small(), small(), 1]],
        ['glTexGeni', pick([GL.S, GL.T]), GL.TEXTURE_GEN_MODE,
            pick([GL.OBJECT_LINEAR, GL.EYE_LINEAR, GL.SPHERE_MAP])],
        ['glTexGenfv', pick([GL.S, GL.T]), pick([GL.OBJECT_PLANE, GL.EYE_PLANE]),
            [small(), 1, 0, small()]],
    ]);
}

/**
 * Which stages a draw has a program for, of the two the caps switch: 1 one, 0 none, 2 a name
 * never loaded, whose stage stays fixed.
 */
const PAIRS = /** @type {const} */ ([[1, 1], [1, 0], [0, 1], [0, 0], [2, 1], [1, 2]]);

test('the fixed pipeline\'s texture units are nothing to a draw under two programs, neither what '
    + 'it is given nor its pipeline, and all to one with a fixed stage', async()=>{
    for (const [vertex, fragment] of PAIRS)
    {
        let parted = 0;
        for (let seed = 1; seed <= 6; seed++)
        {
            const random = seeded(seed);
            /** @type {Step[]} */
            const plain = [[vertex ? 'glEnable' : 'glDisable', GL.VERTEX_PROGRAM_ARB],
                [fragment ? 'glEnable' : 'glDisable', GL.FRAGMENT_PROGRAM_ARB],
                ['glBindProgramARB', GL.VERTEX_PROGRAM_ARB, vertex === 2 ? 9 : 1],
                ['glBindProgramARB', GL.FRAGMENT_PROGRAM_ARB, fragment === 2 ? 9 : 2],
                ['glEnableClientState', GL.TEXTURE_COORD_ARRAY],
                ['glTexCoordPointer', 2, GL.FLOAT, 48, 28], ['glBindTexture', GL.TEXTURE_2D, 1]];
            const units = [...plain];
            for (let k = 0; k < 24; k++)
            {
                const others = /** @type {Step[]} */ ([['glColor4f', random(), 0, 0, 1],
                    ['glBindTexture', GL.TEXTURE_2D, 1 + k % 3],
                    ['glDrawElements', GL.TRIANGLES, 3 + k % 2 * 3, GL.UNSIGNED_SHORT, 0]]);
                units.push(unitCall(random), unitCall(random), ...others);
                plain.push(...others);
            }
            const [set, unset] = [await run(units), await run(plain)];
            assert.equal(set.given.length, unset.given.length);
            const same = difference(set.given.join('|'), unset.given.join('|'));
            parted += same === 'the same' ? 0 : 1;
            if (vertex === 1 && fragment === 1)
            {
                assert.equal(same, 'the same', `seed ${seed}`);
                assert.equal(set.stats.pipelines, unset.stats.pipelines,
                    `seed ${seed}: pipelines made`);
            }
        }
        // The calls do say something: a stage left fixed goes by them.
        assert.ok(vertex === 1 && fragment === 1 || parted >= 5,
            `${vertex}${fragment}: ${parted} parted`);
    }
});

/** A shader pair that reads every built-in uniform a texture unit fills. */
const UNIT_VERTEX = `#version 120
void main() {
    vec4 eye = gl_ModelViewMatrix * gl_Vertex;
    gl_TexCoord[0] = vec4(dot(gl_Vertex, gl_ObjectPlaneS[1]), dot(eye, gl_EyePlaneT[1]), 0.0, 1.0);
    gl_TexCoord[1] = gl_TextureMatrix[1] * gl_MultiTexCoord0;
    gl_TexCoord[2] = gl_TextureMatrixInverse[1] * gl_MultiTexCoord0;
    gl_Position = ftransform();
}`;
const UNIT_FRAGMENT = `#version 120
void main() {
    gl_FragColor = gl_TextureEnvColor[1] + gl_TexCoord[0] + gl_TexCoord[1] + gl_TexCoord[2];
}`;

test('a shader pair reads a texture unit\'s state by its built-ins as it stands at each draw, and '
    + 'one pipeline draws it', async()=>{
    const r = await rig();
    const { context } = r;
    const name = context.glCreateProgram();
    for (const [type, text] of [[GL.VERTEX_SHADER, UNIT_VERTEX],
        [GL.FRAGMENT_SHADER, UNIT_FRAGMENT]])
    {
        const shader = context.glCreateShader(type);
        context.glShaderSource(shader, [text]);
        context.glCompileShader(shader);
        assert.deepEqual(context.glGetShaderiv(shader, GL.COMPILE_STATUS), [1],
            context.glGetShaderInfoLog(shader));
        context.glAttachShader(name, shader);
    }
    context.glLinkProgram(name);
    assert.deepEqual(context.glGetProgramiv(name, GL.LINK_STATUS), [1],
        context.glGetProgramInfoLog(name));
    context.glUseProgram(name);
    context.glActiveTextureARB(GL.TEXTURE1);
    context.glBindTexture(GL.TEXTURE_2D, 1);
    context.glEnable(GL.TEXTURE_2D);
    context.glMatrixMode(GL.TEXTURE);
    /** Values of each draw's own, by the built-in that reads them. @type {[number, number][]} */
    const values = [0, 1, 2, 3].map(k=>[0.15625 + k / 8, 5.25 + k]);
    values.forEach(([part, whole], k)=>{
        context.glTexEnvfv(GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, [part, 0, 0, 1]);
        context.glTexEnvi(GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE,
            [GL.MODULATE, GL.REPLACE, GL.ADD, GL.BLEND][k]);
        context.glTexGenfv(GL.S, GL.OBJECT_PLANE, [whole, 0, 0, 1]);
        context.glTexGenfv(GL.T, GL.EYE_PLANE, [0, whole + 0.5, 0, 1]);
        context.glLoadIdentity();
        context.glTranslatef(whole + 0.25, 0, 0);
        context.glDrawArrays(GL.TRIANGLES, 0, 3);
    });
    assert.equal(context.glGetError(), GL.NO_ERROR);
    r.renderer.present(context);
    await r.renderer.settled();
    context.destroy();
    /** Every float the uniform blocks bound at each draw hold. @type {Set<number>[]} */
    const read = [];
    /** @type {Map<number, number[]>} */
    const bound = new Map();
    for (const call of r.gpu.calls)
    {
        if (call.op === 'setBindGroup')
        {
            bound.set(call.index, call.resolved.flatMap((/** @type {any} */ { range })=>
                Array.from(new Float32Array(range.slice().buffer))));
        }
        else if (call.op === 'draw')
        {
            read.push(new Set([...bound.values()].flat()));
        }
    }
    values.forEach(([part, whole], k)=>{
        for (const value of [part, whole, whole + 0.5, whole + 0.25, -whole - 0.25])
        {
            assert.ok(read[k].has(value), `draw ${k} is given ${value}`);
        }
    });
    // The frame's own is the other.
    assert.equal(r.renderer.diagnostics().pipelines, 2);
});

test('what is found for a draw keeps no program alive that was deleted', async()=>{
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc');
    /** The parsed text of each program drawn with. @type {WeakRef<object>[]} */
    const drawnWith = [];
    const r = await rig({}, renderer=>({ ...renderer,
        drawArrays: (/** @type {any} */ gl, /** @type {any} */ request, /** @type {any} */ scene)=>
            renderer.drawArrays(gl, request, ()=>{
                const made = scene();
                drawnWith.push(new WeakRef(made.programs.vertex.ir),
                    new WeakRef(made.programs.fragment.ir));
                return made;
            }) }));
    const { context } = r;
    context.glEnable(GL.VERTEX_PROGRAM_ARB);
    context.glEnable(GL.FRAGMENT_PROGRAM_ARB);
    for (const [vertex, fragment] of [[1, 2], [4, 3]])
    {
        context.glBindProgramARB(GL.VERTEX_PROGRAM_ARB, vertex);
        context.glBindProgramARB(GL.FRAGMENT_PROGRAM_ARB, fragment);
        context.glDrawElements(GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 0);
        r.renderer.present(context);
        await r.renderer.settled();
    }
    context.glDeleteProgramsARB([1, 2]);
    for (let turn = 0; turn < 4; turn++)
    {
        await new Promise(resolve=>setTimeout(resolve));
        collect();
    }
    // The pair bound still is there, so the first pair's going says something.
    assert.deepEqual(drawnWith.map(one=>one.deref() !== undefined), [false, false, true, true]);
    context.destroy();
});

/**
 * What fills the textures, and the passes opened, in their order among the draws: a draw given
 * the right view of a texture whose texels came too late, or too early, is given another picture.
 *
 * @param {any[]} calls @returns {string[]}
 */
const orderOf = calls=>calls.flatMap(call=>{
    switch (call.op)
    {
        case 'writeTexture':
        case 'copyBufferToTexture':
        case 'copyTextureToTexture':
            return [describe({ ...call, source: undefined })];
        case 'beginRenderPass':
            return [describe({ pass: call.descriptor?.depthStencilAttachment ?? null })];
        case 'draw':
        case 'submit':
            return [call.op];
        default:
            return [];
    }
});

/** What a step of a scene in two contexts of one share group is done with. */
/** @typedef {{ first: any, second: any, frame: (gl: any) => Promise<void> }} Pair */

/**
 * A scene in two contexts of one share group, by a renderer that keeps what a draw is made of
 * and by one that does not: every draw given the same, and the same said of it.
 *
 * @param {(pair: Pair) => Promise<void>} scene @param {object} [device]  the device's options
 * @returns {Promise<{ given: string[], said: string[], stats: any }>} the first's
 */
async function bothWays(scene, device){
    const ways = [];
    for (const keepDraws of [true, false])
    {
        /** @type {string[]} */
        const said = [];
        const r = await rig({ keepDraws,
            divergence: (/** @type {string} */ detail)=>said.push(detail) }, undefined, device);
        const second = r.another();
        second.shareLists(r.context);
        await scene({ first: r.context, second, frame: async gl=>{
            r.renderer.present(gl);
            await r.renderer.settled();
        } });
        const stats = r.renderer.diagnostics();
        second.destroy();
        r.context.destroy();
        ways.push({ given: drawsGiven(r.gpu.calls), order: orderOf(r.gpu.calls), said, stats });
    }
    const [kept, anew] = ways;
    assert.equal(difference(kept.given.join('|'), anew.given.join('|')), 'the same');
    assert.equal(difference(kept.order.join('|'), anew.order.join('|')), 'the same');
    assert.deepEqual(kept.said, anew.said);
    assert.equal(anew.stats.pipelinePart.kept, 0);
    assert.ok(kept.stats.pipelinePart.kept > 0, 'a draw kept its pipeline');
    return kept;
}

/** @param {any} gl @param {number} name @param {string} vertex @param {string} fragment */
function linked(gl, name, vertex, fragment){
    const shaders = [[GL.VERTEX_SHADER, vertex], [GL.FRAGMENT_SHADER, fragment]]
        .map(([type, text])=>{
            const shader = gl.glCreateShader(type);
            gl.glShaderSource(shader, [text]);
            gl.glCompileShader(shader);
            assert.deepEqual(gl.glGetShaderiv(shader, GL.COMPILE_STATUS), [1],
                gl.glGetShaderInfoLog(shader));
            gl.glAttachShader(name, shader);
            return shader;
        });
    gl.glLinkProgram(name);
    assert.deepEqual(gl.glGetProgramiv(name, GL.LINK_STATUS), [1], gl.glGetProgramInfoLog(name));
    shaders.forEach(shader=>gl.glDetachShader(name, shader));
}
/** @param {any} gl @param {number} name @param {string} colour */
const linkedAs = (gl, name, colour)=>linked(gl, name, 'void main() { gl_Position = gl_Vertex; }',
    `void main() { gl_FragColor = vec4(${colour}); }`);

test('a program linked again in one context of a group is drawn as each context has it, the two '
    + 'by turns', async()=>{
    const { given } = await bothWays(async({ first, second, frame })=>{
        const name = first.glCreateProgram();
        linkedAs(first, name, '1.0, 0.0, 0.0, 1.0');
        for (const gl of [first, second])
        {
            gl.glEnableClientState(GL.VERTEX_ARRAY);
            gl.glBindBufferARB(GL.ARRAY_BUFFER, 1);
            gl.glVertexPointer(3, GL.FLOAT, 48, 0);
            gl.glUseProgram(name);
        }
        const turns = async()=>{
            for (const gl of [first, second, first, second])
            {
                gl.glDrawArrays(GL.TRIANGLES, 0, 3);
                gl.glDrawArrays(GL.TRIANGLES, 3, 3);
                await frame(gl);
            }
        };
        await turns();
        linkedAs(second, name, '0.0, 1.0, 0.0, 1.0');
        await turns();
        first.glUseProgram(name);
        await turns();
    });
    const colours = given.map(one=>/vec4f\(1\.0f, 0\.0f/.test(one) ? 'red'
        : /vec4f\(0\.0f, 1\.0f/.test(one) ? 'green' : '').filter(Boolean);
    assert.ok(colours.includes('red') && colours.at(-1) === 'green', colours.join());
});

test('a pipeline refused once it is ready costs every draw that kept it, and is said', async()=>{
    const { given, said } = await bothWays(async({ first, frame })=>{
        first.glEnable(GL.BLEND);
        for (let turn = 0; turn < 3; turn++)
        {
            for (const factor of [GL.ONE, GL.SRC_ALPHA, GL.SRC_ALPHA, GL.ONE])
            {
                first.glBlendFunc(factor, GL.ONE);
                first.glDrawArrays(GL.TRIANGLES, 0, 3);
                first.glDrawArrays(GL.TRIANGLES, 3, 3);
            }
            await frame(first);
        }
    }, { refusePipeline: (/** @type {any} */ descriptor)=>(descriptor.fragment.targets[0].blend
        ?.color.srcFactor === 'src-alpha' ? 'no such blend here' : null) });
    assert.ok(said.some(text=>text.includes('no such blend here')), said.join());
    assert.ok(given.length > 3, 'the others are drawn, and the frames shown');
    assert.ok(!given.some(one=>JSON.stringify(JSON.parse(one).pipeline).includes('src-alpha')));
});

/** Shaders whose subroutine, texture and clip planes the state outside them says. */
const STATED_VERTEX = `#version 400 compatibility
void main() {
    gl_ClipDistance[0] = gl_Vertex.x;
    gl_ClipDistance[1] = gl_Vertex.y;
    gl_Position = gl_Vertex;
}`;
const STATED_FRAGMENT = `#version 400 compatibility
subroutine vec4 Shade();
subroutine(Shade) vec4 red() { return vec4(1.0, 0.0, 0.0, 1.0); }
subroutine(Shade) vec4 green() { return vec4(0.0, 1.0, 0.0, 1.0); }
subroutine uniform Shade shade;
uniform sampler2D image;
void main() { gl_FragColor = shade() * texture(image, vec2(0.5)); }`;
/** Each alone, there and back. @type {Record<string, [Step[], Step[]]>} */
const STATED = {
    'its subroutine': [[['glUniformSubroutinesuiv', GL.FRAGMENT_SHADER, [1]]],
        [['glUniformSubroutinesuiv', GL.FRAGMENT_SHADER, [0]]]],
    'the swizzle of what it samples': [
        [['glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_SWIZZLE_R, GL.BLUE]],
        [['glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_SWIZZLE_R, GL.RED]]],
    'which distances clip': [[['glDisable', GL.CLIP_PLANE0], ['glEnable', GL.CLIP_PLANE1]],
        [['glDisable', GL.CLIP_PLANE1], ['glEnable', GL.CLIP_PLANE0]]],
};

for (const [what, [change, back]] of Object.entries(STATED))
{
    test(`a shader pair's pipeline follows ${what} there and back`, async()=>{
        const { given, stats } = await bothWays(async({ first, frame })=>{
            const name = first.glCreateProgram();
            linked(first, name, STATED_VERTEX, STATED_FRAGMENT);
            first.glUseProgram(name);
            first.glBindTexture(GL.TEXTURE_2D, 1);
            first.glUniformSubroutinesuiv(GL.FRAGMENT_SHADER, [0]);
            first.glEnable(GL.CLIP_PLANE0);
            for (const calls of [[], change, back])
            {
                calls.forEach(([call, ...rest])=>first[call](...rest));
                first.glDrawArrays(GL.TRIANGLES, 0, 3);
                first.glDrawArrays(GL.TRIANGLES, 3, 3);
            }
            assert.equal(first.glGetError(), GL.NO_ERROR);
            await frame(first);
        });
        const drawn = given.slice(0, 6).map(one=>JSON.parse(one).pipeline);
        assert.notEqual(drawn[2], drawn[0], 'the change reaches the device');
        assert.deepEqual(drawn, [0, 0, 2, 2, 0, 0].map(k=>drawn[k]));
        assert.equal(stats.pipelinePart.made, 2);
    });
}

/** Two textures of one colour each, made in `gl` as 11 and 12.
 * @param {any} gl @param {number[][]} colours */
function coloured(gl, colours){
    colours.forEach((colour, k)=>{
        gl.glBindTexture(GL.TEXTURE_2D, 11 + k);
        gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
        gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            Uint8Array.from(colour));
    });
}
const SAMPLED = `uniform sampler2D map; varying vec2 at;
void main() { gl_FragColor = texture2D(map, at); }`;
const SAMPLING = `varying vec2 at;
void main() { at = gl_Vertex.xy; gl_Position = gl_Vertex; }`;

test('a sampler set to another unit samples that one\'s texture, and back', async()=>{
    const { given, stats } = await bothWays(async({ first, frame })=>{
        const name = first.glCreateProgram();
        linked(first, name, SAMPLING, SAMPLED);
        coloured(first, [[1, 2, 3, 4], [5, 6, 7, 8]]);
        first.glActiveTextureARB(GL.TEXTURE0 + 1);
        first.glBindTexture(GL.TEXTURE_2D, 12);
        first.glActiveTextureARB(GL.TEXTURE0);
        first.glBindTexture(GL.TEXTURE_2D, 11);
        first.glEnableClientState(GL.VERTEX_ARRAY);
        first.glBindBufferARB(GL.ARRAY_BUFFER, 1);
        first.glVertexPointer(3, GL.FLOAT, 48, 0);
        first.glUseProgram(name);
        const map = first.glGetUniformLocation(name, 'map');
        for (const unit of [0, 0, 1, 1, 0])
        {
            first.uniform(map, 1, [unit], 'i', 1);
            first.glDrawArrays(GL.TRIANGLES, 0, 3);
        }
        await frame(first);
    });
    assert.ok(stats.texturesPart.kept > 0, 'a draw kept its textures');
    const [a, b, c, d, e] = given;
    assert.deepEqual([a === b, c === d, a === e, a === c], [true, true, true, false]);
});

test('a texture bound here, deleted and made again in the other context of its group, is the one'
    + ' its name is now', async()=>{
    await bothWays(async({ first, second, frame })=>{
        const name = first.glCreateProgram();
        linked(first, name, SAMPLING, SAMPLED);
        coloured(first, [[1, 2, 3, 4]]);
        first.glEnableClientState(GL.VERTEX_ARRAY);
        first.glBindBufferARB(GL.ARRAY_BUFFER, 1);
        first.glVertexPointer(3, GL.FLOAT, 48, 0);
        first.glUseProgram(name);
        const draw = async()=>{
            first.glDrawArrays(GL.TRIANGLES, 0, 3);
            first.glDrawArrays(GL.TRIANGLES, 3, 3);
            await frame(first);
        };
        await draw();
        second.glDeleteTextures([11]);
        await draw();
        coloured(second, [[5, 6, 7, 8]]);
        await draw();
    });
});

/** A context ready to draw, scissored and with a viewport of its own. @param {any} gl
 * @param {number[]} viewport @param {number[]} scissor */
function boxedAs(gl, viewport, scissor){
    gl.glEnableClientState(GL.VERTEX_ARRAY);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, 1);
    gl.glVertexPointer(3, GL.FLOAT, 48, 0);
    gl.glViewport(...viewport);
    gl.glScissor(...scissor);
}

test('a draw is cut to the target it goes to, a window or a framebuffer object of another size '
    + 'or of the same', async()=>{
    await bothWays(async({ first, frame })=>{
        boxedAs(first, [2, 3, 40, 20], [4, 5, 30, 9]);
        [[64, 32], [16, 16], [16, 8], [8, 16]].forEach(([width, height], k)=>{
            first.glBindTexture(GL.TEXTURE_2D, 21 + k);
            first.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
            first.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, width, height, 0, GL.RGBA,
                GL.UNSIGNED_BYTE, 0);
            first.bindFramebuffer(GL.FRAMEBUFFER, 31 + k, true);
            first.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D,
                21 + k, 0);
        });
        first.glBindTexture(GL.TEXTURE_2D, 0);
        for (const scissored of [true, false])
        {
            first[scissored ? 'glEnable' : 'glDisable'](GL.SCISSOR_TEST);
            for (const target of [0, 0, 31, 31, 0, 32, 33, 32, 34, 0])
            {
                first.bindFramebuffer(GL.FRAMEBUFFER, target, true);
                first.glDrawArrays(GL.TRIANGLES, 0, 3);
            }
        }
        await frame(first);
        assert.equal(first.glGetError(), 0);
    });
});

test('each context of a group draws within its own boxes, the two by turns', async()=>{
    await bothWays(async({ first, second, frame })=>{
        boxedAs(first, [0, 0, 64, 32], [0, 0, 20, 10]);
        boxedAs(second, [8, 4, 32, 16], [9, 5, 11, 7]);
        for (const gl of [first, second, second, first, first, second])
        {
            gl.glEnable(GL.SCISSOR_TEST);
            gl.glDrawArrays(GL.TRIANGLES, 0, 3);
            gl.glDrawArrays(GL.TRIANGLES, 3, 3);
            await frame(gl);
        }
    });
});

const TWO_SAMPLED = `uniform sampler2D map; uniform sampler2D over; varying vec2 at;
void main() { gl_FragColor = texture2D(map, at) * texture2D(over, at); }`;

/** A program that samples units 0 and 1, and an array to draw. @param {any} gl */
function samplingTwo(gl){
    const name = gl.glCreateProgram();
    linked(gl, name, SAMPLING, TWO_SAMPLED);
    gl.glEnableClientState(GL.VERTEX_ARRAY);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, 1);
    gl.glVertexPointer(3, GL.FLOAT, 48, 0);
    gl.glUseProgram(name);
    gl.uniform(gl.glGetUniformLocation(name, 'over'), 1, [1], 'i', 1);
}

test('a draw binds the textures as they are after one of them is bound, given texels, sampled'
    + ' otherwise, made of another size or drawn into', async()=>{
    const { stats } = await bothWays(async({ first, frame })=>{
        coloured(first, [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12]]);
        samplingTwo(first);
        const draw = ()=>{
            first.glDrawArrays(GL.TRIANGLES, 0, 3);
            first.glDrawArrays(GL.TRIANGLES, 3, 3);
        };
        /** @param {number} unit @param {number} name */
        const bind = (unit, name)=>{
            first.glActiveTextureARB(GL.TEXTURE0 + unit);
            first.glBindTexture(GL.TEXTURE_2D, name);
        };
        bind(1, 12);
        bind(0, 11);
        for (let turn = 0; turn < 3; turn++)
        {
            draw();
            bind(1, 13);
            draw();
            bind(1, 12);
            draw();
            first.glTexSubImage2D(GL.TEXTURE_2D, 0, 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE,
                Uint8Array.of(turn, 20, 30, 40));
            draw();
            first.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_WRAP_S,
                turn % 2 ? GL.REPEAT : GL.CLAMP_TO_EDGE);
            draw();
            first.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 2 + turn, 2, 0, GL.RGBA,
                GL.UNSIGNED_BYTE, new Uint8Array(16 + turn * 8).fill(turn));
            draw();
            bind(0, 0);
            draw();
            bind(0, 11);
            draw();
            first.bindFramebuffer(GL.FRAMEBUFFER, 41, true);
            first.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, 13, 0);
            draw();
            bind(1, 13);
            draw();
            bind(1, 12);
            draw();
            first.bindFramebuffer(GL.FRAMEBUFFER, 0, true);
            draw();
            await frame(first);
        }
        assert.equal(first.glGetError(), 0);
    });
    assert.ok(stats.setPart.kept > 0, 'a draw kept its set');
});

test('textures met before are bound as they were found, and found again once one was edited',
    async()=>{
        const r = await rig();
        const gl = r.context;
        coloured(gl, [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12]]);
        samplingTwo(gl);
        gl.glActiveTextureARB(GL.TEXTURE0 + 1);
        /** What two draws, one with each texture, looked up. */
        const lookedUp = ()=>{
            const before = r.renderer.diagnostics().setPart.textures;
            for (const name of [12, 13])
            {
                gl.glBindTexture(GL.TEXTURE_2D, name);
                gl.glDrawArrays(GL.TRIANGLES, 0, 3);
            }
            return r.renderer.diagnostics().setPart.textures - before;
        };
        lookedUp();
        // Each uploaded by now, which counts as an edit of the other.
        lookedUp();
        assert.equal(lookedUp(), 0);
        gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_WRAP_S, GL.CLAMP_TO_EDGE);
        assert.equal(lookedUp(), 4, 'two draws of two textures');
        assert.equal(lookedUp(), 0);
        r.renderer.present(gl);
        await r.renderer.settled();
        // The texels the frame put on the device are let go of, an edit too.
        lookedUp();
        assert.equal(lookedUp(), 0, 'nor in the next frame');
        gl.destroy();
    });

test('a unit\'s sampler object, set otherwise or taken away between draws of one texture, is what'
    + ' each samples through', async()=>{
    const { given } = await bothWays(async({ first, frame })=>{
        coloured(first, [[1, 2, 3, 4], [5, 6, 7, 8]]);
        samplingTwo(first);
        first.glActiveTextureARB(GL.TEXTURE0);
        first.glBindTexture(GL.TEXTURE_2D, 11);
        const draw = ()=>first.glDrawArrays(GL.TRIANGLES, 0, 3);
        const [sampler] = first.glGenSamplers(1);
        draw();
        for (const wrap of [GL.CLAMP_TO_EDGE, GL.REPEAT])
        {
            first.glBindSampler(0, sampler);
            first.samplerParameter(sampler, GL.TEXTURE_WRAP_S, [wrap]);
            draw();
            first.glBindSampler(0, 0);
            draw();
        }
        await frame(first);
        assert.equal(first.glGetError(), 0);
    });
    const [alone, clamped, , , last] = given;
    assert.ok(clamped !== alone && last === alone, 'the object\'s, then the texture\'s own');
});

test('texels given between two draws of a frame that keeps the textures of the last come between'
    + ' them', async()=>{
    await bothWays(async({ first, frame })=>{
        coloured(first, [[1, 2, 3, 4], [5, 6, 7, 8], [0, 0, 0, 0]]);
        first.bindFramebuffer(GL.FRAMEBUFFER, 41, true);
        first.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, 13, 0);
        samplingTwo(first);
        first.glActiveTextureARB(GL.TEXTURE0 + 1);
        first.glBindTexture(GL.TEXTURE_2D, 12);
        first.glActiveTextureARB(GL.TEXTURE0);
        first.glBindTexture(GL.TEXTURE_2D, 11);
        for (let k = 0; k < 8; k++)
        {
            // The window's target is another at each frame, an object's is not.
            first.bindFramebuffer(GL.FRAMEBUFFER, k < 4 ? 0 : 41, true);
            first.glDrawArrays(GL.TRIANGLES, 0, 3);
            first.glTexSubImage2D(GL.TEXTURE_2D, 0, 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE,
                Uint8Array.of(k, 1, 1, 1));
            first.glDrawArrays(GL.TRIANGLES, 3, 3);
            await frame(first);
            // A frame that only draws leaves its textures to the first draw of the next.
            first.glDrawArrays(GL.TRIANGLES, 0, 3);
            first.glDrawArrays(GL.TRIANGLES, 3, 3);
            await frame(first);
        }
    });
});

test('a texture drawn into and sampled by turns is what the target of each draw makes of it',
    async()=>{
        await bothWays(async({ first, frame })=>{
            coloured(first, [[1, 2, 3, 4], [5, 6, 7, 8], [0, 0, 0, 0], [9, 9, 9, 9]]);
            first.glBindTexture(GL.TEXTURE_2D, 13);
            first.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
            first.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
            first.glTexImage2D(GL.TEXTURE_2D, 0, GL.DEPTH_COMPONENT, 1, 1, 0,
                GL.DEPTH_COMPONENT, GL.FLOAT, 0);
            first.bindFramebuffer(GL.FRAMEBUFFER, 41, true);
            first.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, 11, 0);
            first.framebufferTexture(GL.FRAMEBUFFER, GL.DEPTH_ATTACHMENT, GL.TEXTURE_2D, 13, 0);
            // Another of the same formats, which one pipeline draws into too.
            first.bindFramebuffer(GL.FRAMEBUFFER, 42, true);
            first.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, 14, 0);
            first.framebufferTexture(GL.FRAMEBUFFER, GL.DEPTH_ATTACHMENT, GL.TEXTURE_2D, 13, 0);
            samplingTwo(first);
            first.glEnable(GL.DEPTH_TEST);
            for (const [low, high] of [[11, 12], [12, 13]])
            {
                first.glActiveTextureARB(GL.TEXTURE0 + 1);
                first.glBindTexture(GL.TEXTURE_2D, high);
                first.glActiveTextureARB(GL.TEXTURE0);
                first.glBindTexture(GL.TEXTURE_2D, low);
                for (const [target, writes] of [[0, 1], [41, 1], [0, 1], [41, 1], [41, 0],
                    [41, 1], [41, 0], [42, 0], [41, 0], [42, 1], [41, 1], [0, 0]])
                {
                    first.bindFramebuffer(GL.FRAMEBUFFER, target, true);
                    first.glDepthMask(writes);
                    first.glDrawArrays(GL.TRIANGLES, 0, 3);
                    first.glDrawArrays(GL.TRIANGLES, 3, 3);
                }
            }
            first.bindFramebuffer(GL.FRAMEBUFFER, 0, true);
            await frame(first);
            assert.equal(first.glGetError(), 0);
        });
    });

test('a draw of no program samples what is bound, after a program\'s kept its textures', async()=>{
    await bothWays(async({ first, frame })=>{
        coloured(first, [[1, 2, 3, 4], [5, 6, 7, 8]]);
        samplingTwo(first);
        first.glDrawArrays(GL.TRIANGLES, 0, 3);
        first.glDrawArrays(GL.TRIANGLES, 3, 3);
        first.glUseProgram(0);
        first.glEnable(GL.TEXTURE_2D);
        for (const name of [11, 11, 12, 12, 11, 0, 11])
        {
            first.glBindTexture(GL.TEXTURE_2D, name);
            first.glDrawArrays(GL.TRIANGLES, 0, 3);
        }
        await frame(first);
    });
});
