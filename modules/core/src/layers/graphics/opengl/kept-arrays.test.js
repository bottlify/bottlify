/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a draw keeps of the arrays, held against the same made anew: seeded programs change the
 * arrays by every road there is to them, and at each draw the list of arrays, the layout and
 * the words a command ring's routines check are compared with what the context's own queries
 * say. A shape kept too long draws one array as if it were another.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { canonicalAttribName } from './arb-program.js';
import { createLayoutPlanner, planLayout } from './gpu-layout.js';
import { createModelRenderer } from './gpu-model.js';
import { GL_ARRAY_BIT, GL_BLOCK, GL_BOUND, GL_POINTERS } from '../seam/block.js';
import { roomy } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { glRun } from './run.fixture.js';

/** @typedef {(below: number) => number} Random */

const ATTRIBS = 16;
/** The attributes a named array is, whose bytes a draw normalises by its kind. */
const VERTEX = 0;

/** @param {number} seed @returns {Random} */
const seeded = seed=>below=>{
    seed = Math.imul(seed, 1664525) + 1013904223 >>> 0;
    return Math.floor(seed / 2 ** 32 * below);
};

/**
 * The arrays a draw reads by the queries alone, in the order a renderer takes them.
 *
 * @param {any} gl @param {readonly { name: string }[]} order @param {boolean} programmed
 */
const askedArrays = (gl, order, programmed)=>order.map(({ name })=>{
    const index = Array.from({ length: ATTRIBS }, (_, k)=>k)
        .find(k=>canonicalAttribName(k) === name) ?? -1;
    const ask = (/** @type {number} */ query)=>gl.glGetVertexAttribfvARB(index, query)[0];
    const generic = /^attrib/.test(name);
    const on = ask(GL.VERTEX_ATTRIB_ARRAY_ENABLED_ARB) !== 0 && (!generic || programmed);
    // The vertex array is read on or off: a draw without one is refused before.
    if (!on && index !== VERTEX)
    {
        return { name, pointer: null, normalised: false };
    }
    const point = ask(GL.VERTEX_ATTRIB_BINDING);
    return { name, normalised: index !== VERTEX && ask(GL.VERTEX_ATTRIB_ARRAY_NORMALIZED_ARB) !== 0,
        pointer: { size: ask(GL.VERTEX_ATTRIB_ARRAY_SIZE_ARB),
            type: ask(GL.VERTEX_ATTRIB_ARRAY_TYPE_ARB), stride: 0,
            literalStride: gl.glGetIntegeri_v(GL.VERTEX_BINDING_STRIDE, point)[0],
            pointer: gl.glGetVertexAttribPointervARB(index, GL.VERTEX_ATTRIB_ARRAY_POINTER_ARB)[0],
            buffer: ask(GL.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING),
            divisor: ask(GL.VERTEX_ATTRIB_ARRAY_DIVISOR) } };
});

/** The words of the arrays by the queries: those on, and those in the program's memory. @param {any} gl */
const askedWords = gl=>{
    let enabled = 0;
    let client = 0;
    for (let index = 0; index < ATTRIBS; index++)
    {
        const ask = (/** @type {number} */ query)=>gl.glGetVertexAttribfvARB(index, query)[0];
        enabled |= ask(GL.VERTEX_ATTRIB_ARRAY_ENABLED_ARB) !== 0 ? 1 << index : 0;
        client |= ask(GL.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING) === 0 ? 1 << index : 0;
    }
    enabled |= gl.glIsEnabled(GL.EDGE_FLAG_ARRAY) ? 1 << GL_ARRAY_BIT.EDGE_FLAG : 0;
    enabled |= gl.glIsEnabled(GL.INDEX_ARRAY) ? 1 << GL_ARRAY_BIT.INDEX : 0;
    return { enabled, client };
};

/** The vertex array as the flat queries have it after its pointer call. @param {any} gl */
const flatVertex = gl=>[GL.VERTEX_ARRAY_SIZE, GL.VERTEX_ARRAY_TYPE, GL.VERTEX_ARRAY_STRIDE,
    GL.VERTEX_ARRAY_BUFFER_BINDING].map(query=>gl.glGetIntegerv(query)[0]);
/** And as the attribute it is. @param {any} gl */
const vertexAsked = gl=>[GL.VERTEX_ATTRIB_ARRAY_SIZE_ARB, GL.VERTEX_ATTRIB_ARRAY_TYPE_ARB,
    GL.VERTEX_ATTRIB_ARRAY_STRIDE_ARB, GL.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING].map(query=>
    gl.glGetVertexAttribfvARB(VERTEX, query)[0]);

/** @param {any} layout  its fields alone, as plain values */
const plain = layout=>(layout === null ? null : JSON.parse(JSON.stringify({
    slots: layout.slots.map((/** @type {any} */ slot)=>({ ...slot, constant: !!slot.constant })),
    attributes: layout.attributes })));

const PROGRAM = '!!ARBvp1.0\nMOV result.position, vertex.position;\nEND';
const PROGRAM_AT = 0x8000;

/** Two contexts of one renderer, whose planner sees the draws of both in turns. */
function rig(){
    const counts = { kept: 0, made: 0 };
    const plan = createLayoutPlanner(counts);
    const state = { draws: 0, programmed: [false, false], refused: 0 };
    const contexts = [0, 1].map(which=>{
        const memory = new Uint8Array(0x10000);
        memory.set(new TextEncoder().encode(PROGRAM), PROGRAM_AT);
        /** @type {any} */
        const gl = createGlContext({ run: glRun, holds: roomy.api.hold,
            memory: { guest: portOver(memory) },
            gpu: /** @type {any} */ ({ ...createModelRenderer(), drawArrays: (/** @type {any} */ _, /** @type {any} */ request)=>{
                state.draws++;
                const asked = askedArrays(gl, request.arrays, state.programmed[which]);
                const fresh = plain(planLayout(asked));
                assert.deepEqual(plain(plan(request.arrays, request.shape)), fresh);
                state.refused += fresh === null ? 1 : 0;
                return true;
            } }) });
        gl.attach({ width: 8, height: 8, doubleBuffered: false, depthBits: 24 });
        return gl;
    });
    return { contexts, counts, state };
}

const TYPES = [GL.FLOAT, GL.UNSIGNED_BYTE, GL.SHORT, GL.FLOAT, GL.FLOAT];
const POINTERS = ['glVertexPointer', 'glColorPointer', 'glTexCoordPointer'];
const CLIENT = [GL.VERTEX_ARRAY, GL.COLOR_ARRAY, GL.NORMAL_ARRAY, GL.TEXTURE_COORD_ARRAY,
    GL.SECONDARY_COLOR_ARRAY, GL.FOG_COORDINATE_ARRAY, GL.EDGE_FLAG_ARRAY, GL.INDEX_ARRAY];
const FROM = GL_BLOCK.ARRAY_BUFFER;
const POINTER_WORDS = (GL_POINTERS.AT - FROM) / 4;

/**
 * Every array of a new array object pointed once: before, the queries give its binding point
 * the stride table 23.5 does, which is not that of an array of another size.
 *
 * @param {any} gl
 */
const pointAll = gl=>{
    for (let index = 0; index < ATTRIBS; index++)
    {
        gl.glVertexAttribPointerARB(index, 4, GL.FLOAT, 0, 0, 0);
    }
};

/**
 * The roads to a context's arrays, each a call or a few.
 *
 * @type {Record<string, (gl: any, r: Random, held: { buffers: number[], vaos: number[],
 *     taken: Int32Array, pushes: number }) => void>}
 */
const ROADS = {
    pointer: (gl, r)=>gl[POINTERS[r(3)]](3 + r(2), TYPES[r(2) * 3], [0, 16, 24, 32][r(4)],
        r(6) * 4),
    'pointers of one vertex': (gl, r)=>{
        const at = r(8) * 32;
        gl.glVertexPointer(3, GL.FLOAT, 32, at);
        gl.glColorPointer(4, GL.UNSIGNED_BYTE, 32, at + 12);
        gl.glTexCoordPointer(2, GL.FLOAT, 32, at + 16);
    },
    'the vertex moved alone': (gl, r)=>gl.glVertexPointer(3, GL.FLOAT, 32, r(8) * 32 + r(2) * 2),
    normal: (gl, r)=>gl.glNormalPointer(GL.FLOAT, r(2) * 32, r(5) * 4),
    'secondary and fog': (gl, r)=>{
        gl.glSecondaryColorPointerEXT(3, TYPES[r(2)], r(2) * 32, r(5) * 4);
        gl.glFogCoordPointerEXT(GL.FLOAT, r(2) * 32, r(5) * 4);
    },
    'client state': (gl, r)=>gl[r(3) ? 'glEnableClientState' : 'glDisableClientState'](
        CLIENT[r(CLIENT.length)]),
    'client unit': (gl, r)=>gl.glClientActiveTextureARB(GL.TEXTURE0 + r(3)),
    'generic pointer': (gl, r)=>gl.glVertexAttribPointerARB(r(ATTRIBS), 2 + r(3), TYPES[r(5)],
        r(2), r(2) * 32, r(7) * 4),
    'an array read another way': (gl, r)=>{
        gl.glEnableClientState(GL.COLOR_ARRAY);
        gl.glVertexAttribPointerARB(3, 4, r(2) ? GL.UNSIGNED_BYTE : GL.BYTE, r(2), 32, 0);
    },
    'generic enable': (gl, r)=>gl[r(3) ? 'glEnableVertexAttribArrayARB'
        : 'glDisableVertexAttribArrayARB'](r(ATTRIBS)),
    divisor: (gl, r)=>gl.glVertexAttribDivisor(r(ATTRIBS), r(3)),
    'buffer bound': (gl, r, { buffers })=>gl.glBindBufferARB(GL.ARRAY_BUFFER,
        r(4) ? buffers[r(buffers.length)] : 0),
    'buffer deleted': (gl, r, held)=>{
        const k = r(held.buffers.length);
        gl.glDeleteBuffersARB([held.buffers[k]]);
        [held.buffers[k]] = gl.glGenBuffersARB(1);
        gl.glBindBufferARB(GL.ARRAY_BUFFER, held.buffers[k]);
        gl.glBufferDataARB(GL.ARRAY_BUFFER, 1024, null, GL.STATIC_DRAW);
    },
    interleaved: (gl, r)=>gl.glInterleavedArrays([GL.V3F, GL.C4UB_V3F, GL.T2F_V3F,
        GL.T2F_C4UB_V3F, GL.T2F_N3F_V3F][r(5)], r(2) * 48, r(4) * 4),
    'array object': (gl, r, { vaos })=>{
        const name = r(3) ? vaos[r(vaos.length)] : 0;
        const made = name === 0 || gl.glIsVertexArray(name);
        gl.glBindVertexArray(name);
        if (!made)
        {
            pointAll(gl);
        }
    },
    'array object deleted': (gl, r, held)=>{
        const k = r(held.vaos.length);
        gl.glDeleteVertexArrays([held.vaos[k]]);
        [held.vaos[k]] = gl.glGenVertexArrays(1);
    },
    'client push or pop': (gl, r, held)=>{
        if (held.pushes > 0 && r(2))
        {
            held.pushes--;
            gl.glPopClientAttrib();
            return;
        }
        if (held.pushes < 8)
        {
            held.pushes++;
            gl.glPushClientAttrib(GL.CLIENT_VERTEX_ARRAY_BIT);
        }
    },
    'binding point': (gl, r, { buffers })=>gl.glBindVertexBuffer(r(ATTRIBS),
        r(4) ? buffers[r(buffers.length)] : 0, r(8) * 4, [0, 16, 32][r(3)]),
    'attribute format': (gl, r)=>gl.vertexAttribFormat(r(ATTRIBS), 1 + r(4), TYPES[r(5)], r(2),
        r(4) * 4, 'float'),
    'attribute binding': (gl, r)=>gl.glVertexAttribBinding(r(ATTRIBS), r(ATTRIBS)),
    'point divisor': (gl, r)=>gl.glVertexBindingDivisor(r(ATTRIBS), r(3)),
    'taken from a ring\'s block': (gl, r, { buffers, taken })=>{
        // The words the routines keep: pointers and enables no call of the context brought.
        // They lie somewhere in a ring, not at its start.
        const first = r(4) * 8;
        const ring = new Int32Array(first + POINTER_WORDS + GL_POINTERS.COUNT * GL_POINTERS.WORDS);
        const words = ring.subarray(first);
        words.set(gl.drawSources);
        words.set(gl.boundWords, (GL_BOUND.ACTIVE_UNIT - FROM) / 4);
        words[3] ^= 1 << [0, 3, 8, 1, 6][r(5)];
        words.set(taken, POINTER_WORDS);
        const { KIND, ARGUMENTS, BUFFER, WORDS } = GL_POINTERS;
        const [bit, kind] = [[0, KIND.VERTEX], [3, KIND.COLOR], [8, KIND.TEXTURE],
            [6, KIND.GENERIC]][r(4)];
        const at = POINTER_WORDS + bit * WORDS;
        words[at] = kind;
        words.set(kind === KIND.GENERIC ? [bit, 4, GL.FLOAT, 0, 32, r(8) * 4]
            : [4, GL.FLOAT, 32, r(8) * 4], at + ARGUMENTS);
        words[at + BUFFER] = r(3) ? buffers[r(buffers.length)] : 0;
        gl.takeBound(ring, first, taken);
    },
};

/** @param {ReturnType<typeof rig>} it @param {number} which @param {Random} r */
const begun = (it, which, r)=>{
    const gl = it.contexts[which];
    const buffers = gl.glGenBuffersARB(4);
    for (const name of buffers)
    {
        gl.glBindBufferARB(GL.ARRAY_BUFFER, name);
        gl.glBufferDataARB(GL.ARRAY_BUFFER, 1024, null, GL.STATIC_DRAW);
    }
    pointAll(gl);
    const [program] = gl.glGenProgramsARB(1);
    gl.glBindProgramARB(GL.VERTEX_PROGRAM_ARB, program);
    gl.glProgramStringARB(GL.VERTEX_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB,
        PROGRAM.length, PROGRAM_AT);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    return { buffers, vaos: gl.glGenVertexArrays(3), pushes: 0,
        taken: new Int32Array(GL_POINTERS.COUNT * GL_POINTERS.WORDS), first: r };
};

/** The bit of a draw that is the host's: an array read by the instance. */
const HOST_BIT = 1 << GL_ARRAY_BIT.HOST;

for (const road of [null, ...Object.keys(ROADS)])
{
    test(road ? `a shape kept over ${road} is the one made anew`
        : 'arrays changed by every road there is: what is kept is what is made anew', ()=>{
        let seen = 0;
        for (let seed = 1; seed <= (road ? 6 : 40); seed++)
        {
            const r = seeded(seed);
            const it = rig();
            const held = [0, 1].map(which=>begun(it, which, r));
            const names = Object.keys(ROADS);
            for (let step = 0; step < 150; step++)
            {
                const which = r(8) ? 0 : 1;
                const gl = it.contexts[which];
                if (r(12) === 0)
                {
                    it.state.programmed[which] = !it.state.programmed[which];
                    gl[it.state.programmed[which] ? 'glEnable' : 'glDisable'](
                        GL.VERTEX_PROGRAM_ARB);
                }
                // One road alone comes between draws of the others' making, so its own miss
                // is not covered by theirs.
                const name = road && r(3) ? road : names[r(names.length)];
                ROADS[name](gl, r, held[which]);
                if (name === 'the vertex moved alone' || name === 'pointers of one vertex')
                {
                    assert.deepEqual(flatVertex(gl), vertexAsked(gl), `seed ${seed}, step ${step}`);
                }
                gl.glEnableClientState(GL.VERTEX_ARRAY);
                const { enabled, client } = askedWords(gl);
                const words = gl.drawSources;
                // The two arrays no attribute aliases are not asked where they lie.
                const attributes = (1 << ATTRIBS) - 1;
                // And beside them that one is read by the instance (`GL_ARRAY_BIT.HOST`).
                assert.deepEqual([words[3] & ~HOST_BIT, words[4] & attributes], [enabled, client],
                    `seed ${seed}, step ${step}: the words after ${name}`);
                try
                {
                    gl.glDrawArrays(GL.TRIANGLES, 0, 3);
                }
                catch (e){
                    throw new Error(`seed ${seed}, step ${step}, after ${name}`, { cause: e });
                }
                gl.glGetError();
            }
            seen += it.counts.kept;
            assert.ok(it.state.draws > 20, `seed ${seed} drew`);
            assert.equal(it.counts.kept + it.counts.made, it.state.draws);
        }
        assert.ok(seen > 0, 'a shape was kept');
    });
}
