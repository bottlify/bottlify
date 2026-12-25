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
async function rig(){
    const cache = await testCache({ budget: 32 << 20 });
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: name=>cache.api.scratch(name), device: gpu.device,
        queue: gpu.queue, presentTo: ()=>{} });
    const renderer = createGpuRenderer({ backend,
        createSampler: descriptor=>({ kind: 'sampler', descriptor }),
        texelCache: /** @type {any} */ (cache.api.owner('texels')), divergence: ()=>{} });
    const bytes = new Uint8Array(0x10000);
    const view = new DataView(bytes.buffer);
    /** @type {any} */
    const context = createGlContext({ run: glRun, holds: cache.api.hold,
        memory: { guest: portOver(bytes) }, gpu: renderer, divergence: ()=>{} });
    context.attach({ width: 64, height: 32, doubleBuffered: true, depthBits: 24,
        stencilBits: 8 });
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
    return { gpu, renderer, context };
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
                buffers = call.pipeline.descriptor.vertex.buffers;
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
 * @param {Step[]} steps
 * @returns {Promise<{ given: string[], drawnBy: number[], joined: Set<number>, stats: any }>}
 *     `drawnBy` the call each draw was made by, `joined` the calls whose draws one joined
 */
async function run(steps){
    const r = await rig();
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
    return { compared, reusedKeys: whole.stats.keysReused ?? 0 };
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
