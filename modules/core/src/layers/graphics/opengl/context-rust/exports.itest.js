/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Use OPENGL32's real handlers for the conversions outside createGlContext. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { portOver } from '../../../memory/pointers.fixture.js';
import { roomy } from '../../../cache/testing.fixture.js';
import { GL } from '../constants.js';
import { createOpengl } from '../exports.js';
import { HOST_MATCHES, LIGHTING, MATRIX_INPUTS, numbers } from './context.fixture.js';
import { checked, openGlContexts } from './context.js';

/** @param {number} value */
function float(value){
    const bits = new DataView(new ArrayBuffer(4));
    bits.setFloat32(0, value, true);
    return bits.getUint32(0, true);
}

/** @param {number} value */
function double(value){
    const bits = new DataView(new ArrayBuffer(8));
    bits.setFloat64(0, value, true);
    return [bits.getUint32(0, true), bits.getUint32(4, true)];
}

/** @param {4 | 8} width */
async function library(width){
    const base = width === 8 ? 2 ** 32 : 0;
    const run = await createMemory({ memory: { hot: 32 << 20, reserve: base } });
    assert.equal(run.address, base ? 'i64' : 'i32');
    const memory = new Uint8Array(0x20000);
    const out = run.place(144);
    const expected = memory.subarray(32, 176);
    const actual = new Uint8Array(run.memory.buffer, out, 144);
    const gl = createOpengl({ run, guest: portOver(memory, {}, width, base),
        screen: ()=>({ width: 4, height: 4 }), holds: roomy.api.hold,
        exportAddress: ()=>0x70000000 });
    const table = /** @type {Record<string, { handler: (args: number[]) => number }>} */ (
        gl.table);
    assert.equal(table.wglSetPixelFormat.handler([1, 1, 0]), 1);
    const handle = table.wglCreateContext.handler([1]);
    assert.ok(handle);
    assert.equal(table.wglMakeCurrent.handler([1, handle]), 1);
    /** @type {number[][]} */
    const losses = [];
    const owner = openGlContexts(run, (op, status)=>losses.push([op, status]));
    const head = owner.create(4, 6, 2, 0, 0, 0);
    const { kernel } = owner;
    const state = new Uint8Array(run.memory.buffer, owner.word(head) * 4, owner.bytes);
    const covered = new Set();
    /** @param {string} name */
    function error(name){
        assert.equal(kernel.glGetError(head), table.glGetError.handler([]), name);
    }
    return {
        covered,
        /** @param {string} name @param {number[]} keys @param {number[]} values */
        vector(name, keys, values){
            covered.add(name);
            const wide = name.endsWith('d') || name === 'glClipPlane';
            const view = new DataView(memory.buffer, 35);
            const size = values.length * (wide ? 8 : 4);
            expected.fill(0x5a);
            values.forEach((v, i)=>{
                if (wide)
                {
                    view.setFloat64(i * 8, v, true);
                }
                else if (name.endsWith('iv'))
                {
                    view.setInt32(i * 4, v, true);
                }
                else
                {
                    view.setFloat32(i * 4, v, true);
                }
            });
            actual.set(expected);
            const before = state.slice();
            const call = kernel[name];
            for (const room of [0, size - 1])
            {
                assert.equal(call(head, ...keys, out + 3, 0, room), -size, name);
                assert.deepEqual(state, before);
                assert.deepEqual(actual, expected);
            }
            table[name].handler([...keys, base + 35]);
            assert.equal(call(head, ...keys, out + 3, 0, size), 0, name);
            assert.deepEqual(actual, expected);
            error(name);
        },
        /** @param {string} name @param {number[]} keys @param {number} count */
        answer(name, keys, count){
            covered.add(name);
            expected.fill(0xa5);
            actual.fill(0xa5);
            const size = count * (name === 'glGetClipPlane' ? 8 : 4);
            const call = kernel[name];
            if (size)
            {
                const before = state.slice();
                assert.equal(call(head, ...keys, out + 3, 0, size - 1), -2, name);
                assert.deepEqual(state, before);
                assert.deepEqual(actual, expected);
            }
            table[name].handler([...keys, base + 35]);
            assert.equal(call(head, ...keys, out + 3, 0, size), count, name);
            assert.deepEqual(actual, expected, `${name}(${keys})`);
            error(name);
        },
        /** @param {string} name @param {number[]} words @param {number[]} [args] */
        set(name, words, args = words){
            covered.add(name);
            if (!HOST_MATCHES && name.startsWith('glRotate'))
            {
                const before = state.slice();
                assert.throws(()=>kernel[name](head, ...args), /unsupported/);
                assert.deepEqual(losses.splice(0), [[0x524f5441, -3]]);
                assert.deepEqual(state, before);
                error(name);
                return;
            }
            table[name].handler(words);
            assert.equal(checked(kernel[name](head, ...args)), 0);
            assert.equal(kernel.glGetError(head), table.glGetError.handler([]), name);
        },
        /** @param {string} name @param {number} q @param {number} [count] */
        get(name, q, count = 1){
            expected.fill(0xa5);
            actual.fill(0xa5);
            table[name].handler([q, base + 35]);
            assert.equal(checked(kernel[name](head, q, out + 3, 0, 128)), count);
            assert.deepEqual(actual, expected, `${name} 0x${q.toString(16)}`);
            assert.equal(kernel.glGetError(head), table.glGetError.handler([]), name);
        },
        /** @param {number} q */
        nonfinite(q){
            expected.fill(0xa5);
            actual.fill(0xa5);
            const before = expected.slice();
            assert.throws(()=>table.glGetInteger64v.handler([q, base + 35]), RangeError);
            assert.deepEqual(expected, before);
            assert.throws(()=>checked(kernel.glGetInteger64v(head, q, out + 3, 0, 128)),
                /unsupported/);
            assert.deepEqual(actual, before);
            assert.deepEqual(losses.splice(0), [[q, -3]]);
            assert.equal(kernel.glGetError(head), table.glGetError.handler([]));
            table.glGetInteger64v.handler([q, 0]);
            assert.equal(kernel.glGetInteger64v(head, q, 0, 0, 0), 0);
        },
        close(){
            assert.deepEqual(losses, []);
            assert.equal(table.wglDeleteContext.handler([handle]), 1);
            run.give(out);
            owner.give(head);
            owner.close();
            run.close();
        },
    };
}

for (const width of /** @type {const} */ ([4, 8]))
{
    test(`GLboolean reads only the low byte, ${width * 8}-bit`, async()=>{
        const { set, get, close } = await library(width);
        for (const word of [0x100, 0x101, 0xffffff00, 0xffffffff])
        {
            set('glDepthMask', [word]);
            get('glGetBooleanv', GL.DEPTH_WRITEMASK);
            set('glColorMask', [word, word ^ 1, word, word ^ 1]);
            get('glGetBooleanv', GL.COLOR_WRITEMASK, 4);
            set('glSampleCoverage', [float(0.5), word], [0.5, word]);
            get('glGetBooleanv', GL.SAMPLE_COVERAGE_INVERT);
        }
        close();
    });

    test(`the sign of zero follows each setter, ${width * 8}-bit`, async()=>{
        const { set, get, close } = await library(width);
        for (const z of [-0, 0])
        {
            const rgba = [z, -z, z, -z];
            set('glClearColor', rgba.map(float), rgba);
            set('glClearAccum', rgba.map(float), rgba);
            set('glBlendColor', rgba.map(float), rgba);
            set('glClearDepth', double(z), [z]);
            set('glDepthRange', [...double(z), ...double(-z)], [z, -z]);
            set('glAlphaFunc', [GL.LESS, float(z)], [GL.LESS, z]);
            set('glPolygonOffsetClamp', [float(z), float(-z), float(z)], [z, -z, z]);
            set('glSampleCoverage', [float(z), 1], [z, 1]);
            set('glMinSampleShading', [float(z)], [z]);
            for (const type of ['glGetFloatv', 'glGetDoublev'])
            {
                for (const q of [GL.COLOR_CLEAR_VALUE, GL.ACCUM_CLEAR_VALUE, GL.BLEND_COLOR])
                {
                    get(type, q, 4);
                }
                get(type, GL.DEPTH_RANGE, 2);
                for (const q of [GL.DEPTH_CLEAR_VALUE, GL.ALPHA_TEST_REF, GL.POLYGON_OFFSET_FACTOR,
                    GL.POLYGON_OFFSET_UNITS, GL.POLYGON_OFFSET_CLAMP, GL.SAMPLE_COVERAGE_VALUE,
                    GL.MIN_SAMPLE_SHADING_VALUE])
                {
                    get(type, q);
                }
            }
        }
        close();
    });

    test(`nonfinite integer answers are checked before any write, ${width * 8}-bit`, async()=>{
        const { set, get, nonfinite, close } = await library(width);
        for (const value of [Infinity, -Infinity, NaN])
        {
            set('glPolygonOffset', [float(value), 0], [value, 0]);
            get('glGetIntegerv', GL.POLYGON_OFFSET_FACTOR);
            nonfinite(GL.POLYGON_OFFSET_FACTOR);
        }
        const rgba = [1, 0.5, 0.25, NaN];
        set('glClearColor', rgba.map(float), rgba);
        get('glGetIntegerv', GL.COLOR_CLEAR_VALUE, 4);
        nonfinite(GL.COLOR_CLEAR_VALUE);
        close();
    });
}

const LIGHT = [
    [GL.AMBIENT, 4], [GL.DIFFUSE, 4], [GL.SPECULAR, 4], [GL.POSITION, 4],
    [GL.SPOT_DIRECTION, 3], [GL.SPOT_EXPONENT, 1], [GL.SPOT_CUTOFF, 1],
    [GL.CONSTANT_ATTENUATION, 1], [GL.LINEAR_ATTENUATION, 1], [GL.QUADRATIC_ATTENUATION, 1],
];
const MATERIAL = [
    [GL.AMBIENT, 4], [GL.DIFFUSE, 4], [GL.SPECULAR, 4], [GL.EMISSION, 4],
    [GL.SHININESS, 1], [GL.COLOR_INDEXES, 3],
];

/** @param {Awaited<ReturnType<typeof library>>} gl */
function lightingState({ answer, get }){
    for (const suffix of ['fv', 'iv'])
    {
        for (let light = GL.LIGHT0; light <= GL.LIGHT7; light++)
        {
            for (const [q, count] of LIGHT)
            {
                answer('glGetLight' + suffix, [light, q], count);
            }
        }
        for (const face of [GL.FRONT, GL.BACK])
        {
            for (const [q, count] of MATERIAL)
            {
                answer('glGetMaterial' + suffix, [face, q], count);
            }
        }
    }
    for (let plane = GL.CLIP_PLANE0; plane <= GL.CLIP_PLANE5; plane++)
    {
        answer('glGetClipPlane', [plane], 4);
    }
    for (const type of ['glGetIntegerv', 'glGetDoublev'])
    {
        for (const q of [GL.LIGHT_MODEL_COLOR_CONTROL, GL.LIGHT_MODEL_LOCAL_VIEWER,
            GL.LIGHT_MODEL_TWO_SIDE, GL.COLOR_MATERIAL_FACE, GL.COLOR_MATERIAL_PARAMETER,
            GL.FOG_DENSITY, GL.FOG_MODE, GL.FOG_START, GL.FOG_END, GL.FOG_COORDINATE_SOURCE,
            GL.FOG_INDEX])
        {
            get(type, q);
        }
        get(type, GL.LIGHT_MODEL_AMBIENT, 4);
        get(type, GL.FOG_COLOR, 4);
    }
}

for (const width of /** @type {const} */ ([4, 8]))
{
    test(`OPENGL32 matrix scalars and unaligned matrix inputs, ${width * 8}-bit`, async()=>{
        const { vector, get, set, close } = await library(width);
        for (const name of MATRIX_INPUTS)
        {
            vector(name, [], Array.from({ length: 16 }, (_, i)=>(i - 8) / 7));
            get('glGetDoublev', GL.MODELVIEW_MATRIX, 16);
        }
        for (const name of ['glTranslate', 'glScale', 'glRotate'])
        {
            const args = [1.01, 2.001, -0.5];
            if (name === 'glRotate')
            {
                args.unshift(90.001);
            }
            set(name + 'f', args.map(float), args);
            get('glGetDoublev', GL.MODELVIEW_MATRIX, 16);
            set(name + 'd', args.flatMap(double), args);
            get('glGetDoublev', GL.MODELVIEW_MATRIX, 16);
        }
        for (const name of ['glOrtho', 'glFrustum'])
        {
            const args = [-4.3, 5, -2, 1.5, 0.1, 200];
            set(name, args.flatMap(double), args);
            get('glGetDoublev', GL.MODELVIEW_MATRIX, 16);
        }
        close();
    });

    test(`OPENGL32 lights, materials, fog and eye planes, ${width * 8}-bit`, async()=>{
        const gl = await library(width);
        const { set, vector, answer } = gl;
        const pick = numbers(71993);
        lightingState(gl);
        set('glTranslated', [3, 2, 1].flatMap(double), [3, 2, 1]);
        set('glRotated', [45, 0, 0, 1].flatMap(double), [45, 0, 0, 1]);
        set('glMatrixMode', [GL.PROJECTION]);
        set('glScaled', [2, 3, 4].flatMap(double), [2, 3, 4]);
        for (const mask of [GL.ENABLE_BIT, GL.LIGHTING_BIT, GL.FOG_BIT, GL.TRANSFORM_BIT,
            GL.ALL_ATTRIB_BITS])
        {
            set('glPushAttrib', [mask]);
            for (let step = 0; step < 80; step++)
            {
                const light = pick(2);
                const object = light ? GL.LIGHT0 + pick(8)
                    : [GL.FRONT, GL.BACK, GL.FRONT_AND_BACK][pick(3)];
                const stem = light ? 'glLight' : 'glMaterial';
                const list = light ? LIGHT : MATERIAL;
                const [q, n] = list[pick(list.length)];
                const ints = pick(2);
                const values = Array.from({ length: n }, ()=>ints ? pick(2 ** 32) - 2 ** 31
                    : (pick(400) - 150) / 79);
                vector(stem + (ints ? 'iv' : 'fv'), [object, q], values);
                const face = object === GL.FRONT_AND_BACK ? GL.FRONT : object;
                answer(light ? 'glGetLightfv' : 'glGetMaterialfv', [face, q], n);
                answer(light ? 'glGetLightiv' : 'glGetMaterialiv', [face, q], n);
            }
            const rgba = [pick(256) / 255, -0.5, 2.5, 1];
            const words = [pick(2 ** 31), -1, 0, -2147483648];
            set('glColorMaterial', [GL.BACK, GL.EMISSION]);
            set('glLightModeli', [GL.LIGHT_MODEL_TWO_SIDE, 1]);
            set('glLightModelf', [GL.LIGHT_MODEL_LOCAL_VIEWER, float(-1)],
                [GL.LIGHT_MODEL_LOCAL_VIEWER, -1]);
            vector('glLightModeliv', [GL.LIGHT_MODEL_COLOR_CONTROL], [GL.SEPARATE_SPECULAR_COLOR]);
            vector('glLightModelfv', [GL.LIGHT_MODEL_AMBIENT], rgba);
            set('glFogi', [GL.FOG_MODE, GL.EXP2]);
            set('glFogf', [GL.FOG_DENSITY, float(0.33)], [GL.FOG_DENSITY, 0.33]);
            vector('glFogiv', [GL.FOG_COLOR], words);
            gl.get('glGetDoublev', GL.FOG_COLOR, 4);
            vector('glFogfv', [GL.FOG_COLOR], rgba);
            vector('glClipPlane', [GL.CLIP_PLANE0 + pick(6)], rgba);
            lightingState(gl);
            set('glPopAttrib', []);
            lightingState(gl);
        }
        set('glLightf', [GL.LIGHT1, GL.SPOT_CUTOFF, float(91)], [GL.LIGHT1, GL.SPOT_CUTOFF, 91]);
        set('glLighti', [GL.LIGHT0, GL.SPOT_CUTOFF, 180]);
        set('glMateriali', [GL.FRONT_AND_BACK, GL.SHININESS, 129]);
        set('glMateriali', [GL.FRONT, GL.DIFFUSE, 0]);
        set('glColorMaterial', [0, GL.DIFFUSE]);
        set('glLightModeli', [GL.LIGHT_MODEL_COLOR_CONTROL, -1]);
        set('glFogi', [GL.FOG_DENSITY, -1]);
        set('glBegin', [GL.POINTS]);
        set('glMaterialf', [GL.BACK, GL.SHININESS, float(32.75)], [GL.BACK, GL.SHININESS, 32.75]);
        set('glLighti', [GL.LIGHT0, GL.SPOT_CUTOFF, 45]);
        set('glEnd', []);
        vector('glMaterialfv', [GL.FRONT_AND_BACK, GL.AMBIENT_AND_DIFFUSE], [0, 1, 2, 3]);
        vector('glLightModeliv', [GL.LIGHT_MODEL_AMBIENT], [-1, 0, 1, 2147483647]);
        vector('glLightfv', [GL.LIGHT7, GL.POSITION], [2, 3, 4, 1]);
        vector('glLightfv', [GL.LIGHT7, GL.SPOT_DIRECTION], [4, 5, 6]);
        answer('glGetLightiv', [GL.LIGHT7 + 1, GL.POSITION], 0);
        answer('glGetMaterialfv', [GL.FRONT_AND_BACK, GL.AMBIENT], 0);
        answer('glGetClipPlane', [GL.CLIP_PLANE5 + 1], 0);
        set('glMatrixMode', [GL.MODELVIEW]);
        set('glScaled', [0, 0, 0].flatMap(double), [0, 0, 0]);
        vector('glClipPlane', [GL.CLIP_PLANE5], [2, -3, 4, 1]);
        set('glLoadIdentity', []);
        lightingState(gl);
        assert.deepEqual(LIGHTING.filter(name=>!gl.covered.has(name)), []);
        gl.close();
    });
}
