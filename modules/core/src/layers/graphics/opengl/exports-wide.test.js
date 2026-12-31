/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every OpenGL entry point that takes a pointer, called with ones past 4 GiB as a 64-bit
 * program may hold them: none is cut to its low dword on the way to memory or a context.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ARGUMENT_WORDS, declarationOf, createOpengl } from './exports.js';
import { GL } from './constants.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { roomy } from '../../cache/testing.fixture.js';
import { argBytesOf, shapeOf } from '../../../system/signature.js';
import { glRun } from './run.fixture.js';

/** The program's memory, and each pointer argument's own part of it. */
const BYTES = 1 << 20;
const PART = 0x8000;
/** Where it lies: its low dword is no address of the program's. */
const BASE = 2 ** 32 + 0x20000000;

/** Values of the arguments that are no address: a count, a name, none. */
const WORDS = [1, 0];
/** What a context may answer a call with: nothing, a value, values, bytes, a name, a record. */
const ANSWERS = [null, 1, [1, 1, 1, 1], new Uint8Array(4), 'name', { name: 'a', size: 1, type: 1 }];

const MAP1_VERTEX_3 = 0x0d97;
const MAP2_VERTEX_3 = 0x0db7;
const ONE = 0x3f800000;
/** Arguments of the calls that want more than one value of them; an address where P is. */
const P = null;
const GIVEN = /** @type {Record<string, (number | null)[]>} */ ({
    glBindBuffersBase: [GL.UNIFORM_BUFFER, 0, 1, P],
    glBindBuffersRange: [GL.UNIFORM_BUFFER, 0, 1, P, P, P],
    glCallLists: [1, GL.UNSIGNED_BYTE, P],
    glDrawPixels: [1, 1, GL.RGBA, GL.UNSIGNED_BYTE, P],
    glMap1f: [MAP1_VERTEX_3, 0, ONE, 3, 2, P],
    glMap1d: [MAP1_VERTEX_3, 0, 0, 0, 0x3ff00000, 3, 2, P],
    glMap2f: [MAP2_VERTEX_3, 0, ONE, 3, 2, 0, ONE, 6, 2, P],
    glMap2d: [MAP2_VERTEX_3, 0, 0, 0, 0x3ff00000, 3, 2, 0, 0, 0, 0x3ff00000, 6, 2, P],
    ...Object.fromEntries(['glGetActiveAttrib', 'glGetActiveUniform', 'glGetActiveAttribARB',
        'glGetActiveUniformARB', 'glGetTransformFeedbackVarying'].map(name=>
        [name, [1, 0, 16, P, P, P, P]])),
    wglGetPixelFormatAttribivARB: [1, 1, 0, 1, P, P],
    wglGetPixelFormatAttribfvARB: [1, 1, 0, 1, P, P],
});

/** The calls whose pointer no handler takes, by why. */
const TAKES_NONE = new Set([
    // Refused: the imaging subset, 1D compressed textures, program binaries of no format.
    'glGetnColorTable', 'glGetnColorTableARB', 'glGetnConvolutionFilter',
    'glGetnConvolutionFilterARB', 'glGetnSeparableFilter', 'glGetnSeparableFilterARB',
    'glGetnHistogram', 'glGetnHistogramARB', 'glGetnMinmax', 'glGetnMinmaxARB',
    'glCompressedTexImage1D', 'glCompressedTexImage1DARB', 'glCompressedTexSubImage1D',
    'glCompressedTexSubImage1DARB', 'glProgramBinary', 'glGetProgramBinary',
    // Not made: selection and feedback, a bitmap's bits, layer planes, font outlines.
    'glSelectBuffer', 'glFeedbackBuffer', 'glBitmap', 'wglDescribeLayerPlane',
    'wglGetLayerPaletteEntries', 'wglSetLayerPaletteEntries', 'wglSwapMultipleBuffers',
    'wglUseFontOutlinesA', 'wglUseFontOutlinesW',
    // The format is named by its number alone.
    'wglSetPixelFormat',
    // Of a pbuffer, which has no place here.
    'wglQueryPbufferARB',
]);

/**
 * A library whose guest and whose context say every number handed to them.
 *
 * @param {number} base  the address of the memory's first byte
 */
function watched(base){
    /** @type {Set<number>} */
    const seen = new Set();
    /** @param {any} value */
    const see = value=>{
        if (typeof value === 'number')
        {
            seen.add(value);
        }
        else if (Array.isArray(value))
        {
            value.forEach(see);
        }
        else if (typeof value?.address === 'number')
        {
            seen.add(value.address);
        }
    };
    /** @param {any} object @param {(name: string) => any} find */
    const listening = (object, find)=>new Proxy(object, {
        get: (_, name)=>{
            const found = find(String(name));
            return typeof found !== 'function' ? found : (/** @type {any[]} */ ...args)=>{
                args.forEach(see);
                return found(...args);
            };
        },
    });
    const bytes = new Uint8Array(BYTES);
    const port = /** @type {any} */ (portOver(bytes, {}, 8, base));
    // A read or a write outside the program's memory faults, as its pages do.
    const guest = listening(port, name=>(typeof port[name] !== 'function' ? port[name]
        : (/** @type {any} */ address, /** @type {any[]} */ ...rest)=>{
            if (typeof address === 'number' && !(address >= base && address < base + BYTES))
            {
                throw new RangeError('no memory there');
            }
            return port[name](address, ...rest);
        }));
    let next = base + BYTES / 2;
    /** What the context answers to every call, for a getter to have something to write. */
    const answers = { now: /** @type {any} */ (null) };
    const context = listening({}, ()=>()=>answers.now);
    const { table } = createOpengl(/** @type {any} */ ({
        run: glRun, guest, screen: ()=>({ width: 4, height: 4 }),
        scratch: { allocate: (/** @type {number} */ size)=>(next += size + 15 & ~15) - size },
        exportAddress: ()=>base,
        remote: ()=>({ CreateContext: ()=>context }),
    }));
    assert.equal(table.wglSetPixelFormat.handler([1, 1, 0]), 1);
    const hglrc = Number(table.wglCreateContext.handler([1]));

    /**
     * Calls `name` with addresses in this memory, every way the test knows.
     *
     * @param {string} name @param {number[]} addresses  the words that are ones
     * @returns {{ whole: Set<number>, cut: Set<number> }} the words whose address was handed
     *     on whole, and those whose low dword was
     */
    return (name, addresses)=>{
        /** @type {Set<number>} */
        const whole = new Set();
        /** @type {Set<number>} */
        const cut = new Set();
        const words = argBytesOf({ sig: declarationOf(name) }) / 4;
        const ways = GIVEN[name] ? [GIVEN[name]]
            : WORDS.map(word=>Array.from({ length: words }, ()=>word));
        for (const answer of ANSWERS)
        {
            for (const way of ways)
            {
                answers.now = null;
                assert.equal(table.wglMakeCurrent.handler([1, hglrc]), 1);
                // A pointer read from there names nothing: a string is not looked for. The
                // zeros after end a list.
                bytes.fill(0);
                addresses.forEach(at=>bytes.fill(0xff, (at + 1) * PART, (at + 1) * PART + 64));
                seen.clear();
                answers.now = answer;
                try
                {
                    table[name].handler(way.map((word, i)=>
                        (addresses.includes(i) ? base + (i + 1) * PART : word ?? 0)));
                }
                catch {
                    // An answer or an argument of the wrong kind for this one: another is its.
                }
                for (const at of addresses)
                {
                    const from = base + (at + 1) * PART;
                    for (const value of seen)
                    {
                        if (value >= from && value < from + PART)
                        {
                            whole.add(at);
                        }
                        else if (value >= from - 2 ** 32 && value < from - 2 ** 32 + PART)
                        {
                            cut.add(at);
                        }
                    }
                }
            }
        }
        return { whole, cut };
    };
}

test('no entry point cuts an address past 4 GiB to its low dword', ()=>{
    const call = watched(BASE);
    /** By the word: memory in which that argument's address has a low dword of zero. */
    const nullish = /** @type {ReturnType<typeof watched>[]} */ ([]);
    /** @type {string[]} */
    const wrong = [];
    for (const name of Object.values(ARGUMENT_WORDS).flat())
    {
        const { addresses = [] } = shapeOf({ sig: declarationOf(name) });
        if (addresses.length === 0)
        {
            continue;
        }
        const { whole, cut } = call(name, addresses);
        cut.forEach(at=>wrong.push(`${name}: argument ${at} is cut`));
        if ((whole.size === 0) !== TAKES_NONE.has(name))
        {
            wrong.push(`${name}: its address ${whole.size === 0 ? 'reached nothing'
                : 'is taken, and it is listed as one that takes none'}`);
        }
        for (const at of whole)
        {
            nullish[at] ??= watched(2 ** 33 - (at + 1) * PART);
            if (!nullish[at](name, addresses).whole.has(at))
            {
                wrong.push(`${name}: argument ${at} is taken for null at 2^33`);
            }
        }
    }
    assert.deepEqual(wrong, []);
});

// A pointer is a place in the buffer bound, zero included, and an address with none bound.
for (const [width, base] of /** @type {[4 | 8, number][]} */ ([[4, 0x90000000], [8, BASE]]))
{
    test(`an array and indices in a bound buffer are taken by their offset, and by address with`
        + ` none bound, at ${width * 8} bits`, ()=>{
        const bytes = new Uint8Array(BYTES);
        const view = new DataView(bytes.buffer);
        let next = base + BYTES / 2;
        const { table } = createOpengl(/** @type {any} */ ({
            run: glRun, guest: portOver(bytes, {}, width, base),
            screen: ()=>({ width: 4, height: 4 }), holds: roomy.api.hold,
            scratch: { allocate: (/** @type {number} */ size)=>(next += size + 15 & ~15) - size },
        }));
        // A 32-bit program's address comes as the signed dword it pushed.
        const at = (/** @type {number} */ offset)=>(width === 4 ? base + offset | 0 : base + offset);
        /** @param {string} name @param {number[]} args */
        const gl = (name, ...args)=>table[name].handler(args);
        gl('wglSetPixelFormat', 1, 1, 0);
        assert.equal(gl('wglMakeCurrent', 1, Number(gl('wglCreateContext', 1))), 1);

        const [FULL, NONE, PIXEL, POINTER, NAMES] = [0x1000, 0x1100, 0x2000, 0x2100, 0x2200];
        /** Three corners over the whole target, or none of it. */
        const corners = (/** @type {number} */ offset, /** @type {boolean} */ full)=>
            [-1, -1, 3, -1, -1, 3].forEach((value, i)=>
                view.setFloat32(offset + i * 4, full ? value : 5, true));
        corners(FULL, true);
        corners(NONE, false);
        /** Whether a draw covers the target. @param {() => void} draw */
        const covers = draw=>{
            gl('glClear', GL.COLOR_BUFFER_BIT);
            draw();
            gl('glReadPixels', 1, 1, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, at(PIXEL));
            return bytes[PIXEL] === 255;
        };
        const arrays = ()=>gl('glDrawArrays', GL.TRIANGLES, 0, 3);
        const pointer = ()=>{
            gl('glGetPointerv', GL.VERTEX_ARRAY_POINTER, at(POINTER));
            return width === 8 ? Number(view.getBigUint64(POINTER, true))
                : view.getUint32(POINTER, true);
        };
        gl('glEnableClientState', GL.VERTEX_ARRAY);
        gl('glGenBuffersARB', 2, at(NAMES));
        const [vertices, elements] = [0, 4].map(i=>view.getUint32(NAMES + i, true));

        // No buffer: an address.
        for (const [offset, full] of /** @type {[number, boolean][]} */ ([[FULL, true],
            [NONE, false]]))
        {
            gl('glVertexPointer', 2, GL.FLOAT, 0, at(offset));
            assert.equal(pointer(), base + offset);
            assert.equal(covers(arrays), full, `the array at 0x${offset.toString(16)}`);
        }
        // Bound: the triangle at 0 of the buffer, none of it at 24.
        corners(FULL + 24, false);
        gl('glBindBufferARB', GL.ARRAY_BUFFER, vertices);
        gl('glBufferDataARB', GL.ARRAY_BUFFER, 48, at(FULL), GL.STATIC_DRAW);
        for (const [offset, full] of /** @type {[number, boolean][]} */ ([[0, true], [24, false]]))
        {
            gl('glVertexPointer', 2, GL.FLOAT, 0, offset);
            assert.equal(pointer(), offset);
            assert.equal(covers(arrays), full, `the array at ${offset} of the buffer`);
        }
        // Indices of the triangle, then of none of it: by address, then in a buffer.
        gl('glVertexPointer', 2, GL.FLOAT, 0, 0);
        [0, 1, 2, 3, 4, 5].forEach((index, i)=>view.setUint16(NONE + i * 2, index, true));
        /** @param {number} indices */
        const indexed = indices=>()=>gl('glDrawElements', GL.TRIANGLES, 3, GL.UNSIGNED_SHORT,
            indices);
        assert.deepEqual([covers(indexed(at(NONE))), covers(indexed(at(NONE + 6)))],
            [true, false], 'by address');
        gl('glBindBufferARB', GL.ELEMENT_ARRAY_BUFFER, elements);
        gl('glBufferDataARB', GL.ELEMENT_ARRAY_BUFFER, 12, at(NONE), GL.STATIC_DRAW);
        assert.deepEqual([covers(indexed(0)), covers(indexed(6))], [true, false], 'by offset');
        assert.equal(gl('glGetError'), GL.NO_ERROR);
    });
}

test('what an export takes is told to the bridge from its one signature', ()=>{
    /** @param {string} name */
    const told = name=>{
        const shape = Object.entries(shapeOf({ sig: declarationOf(name) }))
            .filter(([key, value])=>key !== 'argBytes' && (typeof value === 'string'
                || Object.keys(value ?? {}).length > 0));
        return Object.fromEntries(shape);
    };
    assert.deepEqual(told('glVertex3i'), {});
    assert.deepEqual(told('glUniform3f'), { floats: { 1: 'f32', 2: 'f32', 3: 'f32' } });
    assert.deepEqual(told('glVertexPointer'), { addresses: [3] });
    assert.deepEqual(told('glBufferSubData'), { sizes: [1, 2], addresses: [3] });
    assert.deepEqual(told('glClientWaitSync'), { addresses: [0], quadwords: [2] });
    assert.deepEqual(told('glMapBufferRange'), { returns: 'pointer', sizes: [1, 2] });
    assert.deepEqual(told('glMap2d'),
        { floats: { 1: 'f64', 3: 'f64', 7: 'f64', 9: 'f64' }, addresses: [13] });
    assert.deepEqual(told('wglGetProcAddress'), { returns: 'pointer', addresses: [0] });
});
