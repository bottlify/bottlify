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
    const out = run.place(48);
    const expected = memory.subarray(32, 80);
    const actual = new Uint8Array(run.memory.buffer, out, 48);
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
    return {
        /** @param {string} name @param {number[]} words @param {number[]} [args] */
        set(name, words, args = words){
            table[name].handler(words);
            assert.equal(checked(kernel[name](head, ...args)), 0);
            assert.equal(kernel.glGetError(head), table.glGetError.handler([]), name);
        },
        /** @param {string} name @param {number} q @param {number} [count] */
        get(name, q, count = 1){
            expected.fill(0xa5);
            actual.fill(0xa5);
            table[name].handler([q, base + 35]);
            assert.equal(checked(kernel[name](head, q, out + 3, 0, 32)), count);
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
            assert.throws(()=>checked(kernel.glGetInteger64v(head, q, out + 3, 0, 32)),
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
