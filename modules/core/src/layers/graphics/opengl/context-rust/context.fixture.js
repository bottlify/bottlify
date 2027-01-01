/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Call the existing context and the shipped module on the same thread, in the same run. */

import assert from 'node:assert/strict';
import { GL } from '../constants.js';
import { createGlContext } from '../context.js';
import { checked } from './context.js';

// The oracle is independent of the status returned by the module.
export const PROBE_ANGLES = [55.43773247860372, -420.7405660673976, 11311962.003819644];
export const MATCH = [0.5673015405732474, 0.4887648941196278, 0.66918014689982];
export const OTHER = [0.5673015405732476, 0.48876489411962787, 0.6691801468998201];
export const HOST_MATCHES = [MATCH, OTHER].some(profile=>PROBE_ANGLES.every((angle, i)=>{
    const x = angle * Math.PI / 180;
    return (i === 2 ? Math.sin(x) : Math.cos(x)) === profile[i];
}));

export const TYPES = [
    'glGetBooleanv', 'glGetIntegerv', 'glGetFloatv', 'glGetDoublev', 'glGetInteger64v',
];

/** @param {number} seed */
export function numbers(seed){
    return (/** @type {number} */ n)=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / 2 ** 32 * n);
    };
}

/** Encode the reference answers as exports.js and exports-later.js do at the guest ABI.
 * @param {Uint8Array} bytes @param {string} type @param {number[]} values */
function encode(bytes, type, values){
    const view = new DataView(bytes.buffer);
    values.forEach((value, i)=>{
        switch (type)
        {
            case 'glGetBooleanv': view.setUint8(3 + i, value); break;
            case 'glGetIntegerv': view.setInt32(3 + i * 4, value, true); break;
            case 'glGetFloatv': view.setFloat32(3 + i * 4, value, true); break;
            case 'glGetDoublev': view.setFloat64(3 + i * 8, value, true); break;
            case 'glGetInteger64v': view.setBigInt64(3 + i * 8, BigInt(value), true); break;
            default: assert.fail(type);
        }
    });
}

/** @typedef {Awaited<ReturnType<typeof import('@bottlify/cellar').createMemory>>} Run */
/** @typedef {ReturnType<typeof import('./context.js').openGlContexts>} Owner */

/**
 * @param {Run} run @param {Owner} owner @param {Set<string>} covered
 * @param {number[]} version
 */
export function pair(run, owner, covered, [major, minor, profile, flags]){
    const extensions = ['GL_ARB_one', 'GL_ARB_compatibility', 'GL_ARB_two'];
    const ref = createGlContext({ version: { major, minor, profile, flags },
        extensions, run, raster: false });
    // The installers add further calls after the base context has been constructed.
    const calls = /** @type {Record<string, (...args: number[]) => number | void>} */ (
        /** @type {unknown} */ (ref));
    const queries = /** @type {Record<string, (q: number) => number[] | null>} */ (
        /** @type {unknown} */ (ref));
    const head = owner.create(major, minor, profile, flags, extensions.length, 1);
    const { kernel } = owner;
    const out = run.place(136);
    const actual = new Uint8Array(run.memory.buffer, out, 136);
    const expected = new Uint8Array(actual.length);
    const core = (profile & 1) !== 0 || (flags & 1) !== 0;
    let inside = false;
    let where = `${major}.${minor} profile ${profile}, flags ${flags}`;
    /** @param {string} name @param {...number} args */
    function call(name, ...args){
        covered.add(name);
        if (name === 'glBegin' && args[0] >= 0 && args[0] <= GL.POLYGON && !core)
        {
            inside = true;
        }
        else if (name === 'glEnd')
        {
            inside = false;
        }
        const js = calls[name](...args);
        const rust = checked(kernel[name](head, ...args));
        assert.equal(rust, js ?? 0, `${where} ${name}(${args})`);
    }
    /** @param {string} type @param {number} q */
    function get(type, q){
        covered.add(type);
        const values = queries[type === 'glGetDoublev' ? 'glGetFloatv' : type](q);
        actual.fill(0xa5);
        expected.fill(0xa5);
        encode(expected, type, values ?? []);
        const count = checked(kernel[type](head, q, out + 3, 0, 128));
        const label = `${where} ${type}(0x${q.toString(16)})`;
        assert.equal(count, values?.length ?? 0, label);
        assert.deepEqual(actual, expected, label);
    }
    /** @param {string} name @param {...number} args */
    function matrix(name, ...args){
        covered.add(name);
        const label = `${where} ${name}(${args})`;
        const refused = !HOST_MATCHES && !core && !inside && name.startsWith('glRotate');
        const method = name.replace(/d$/, 'f');
        const float = /fv?$/.test(name);
        const values = float ? args.map(Math.fround) : args;
        if (/Matrix[fd]$|v$/.test(name))
        {
            const vector = /** @type {Record<string, (m: number[]) => void>} */ (
                /** @type {unknown} */ (ref));
            const input = new DataView(actual.buffer, out + 3);
            const size = values.length * (float ? 4 : 8);
            actual.fill(0x5a);
            values.forEach((v, i)=>float ? input.setFloat32(i * 4, v, true)
                : input.setFloat64(i * 8, v, true));
            const before = actual.slice();
            if (refused)
            {
                assert.throws(()=>kernel[name](head, out + 3, 0, size), /unsupported/, label);
            }
            else
            {
                vector[method](values);
                assert.equal(kernel[name](head, out + 3, 0, size), 0, label);
            }
            assert.deepEqual(actual, before, label);
        }
        else if (refused)
        {
            assert.throws(()=>kernel[name](head, ...args), /unsupported/, label);
        }
        else
        {
            calls[method](...values);
            assert.equal(kernel[name](head, ...args), 0, label);
        }
        assert.equal(kernel.matrixVersion(head), ref.matrices.version, label);
    }
    return {
        call, get, matrix,
        /** @param {string} label */
        label(label){
            where = label;
        },
        /** @param {number} width @param {number} height @param {boolean} doubleBuffered */
        attach(width, height, doubleBuffered){
            const depthBits = doubleBuffered ? 24 : 0;
            ref.attach({ width, height, doubleBuffered, depthBits });
            assert.equal(kernel.attach(head, width, height, +doubleBuffered, depthBits), 0);
        },
        close(){
            ref.destroy();
            run.give(out);
            owner.give(head);
        },
    };
}

export const MATRIX_INPUTS = ['glLoadMatrixf', 'glLoadMatrixd', 'glMultMatrixf', 'glMultMatrixd',
    'glLoadTransposeMatrixf', 'glLoadTransposeMatrixd',
    'glMultTransposeMatrixf', 'glMultTransposeMatrixd'];

/** @param {ReturnType<typeof pair>} side */
export function matrixCases({ matrix, get, call }){
    const data = Array.from({ length: 16 }, (_, i)=>(i - 7) / 9);
    const cases = /** @type {[string, number[]][]} */ ([
        ['glMatrixMode', [GL.PROJECTION]], ['glLoadIdentity', []], ['glPushMatrix', []],
        ['glTranslatef', [1.01, 2.02, 3.03]], ['glTranslated', [-0.1, 0.2, 0.3]],
        ['glScalef', [2.4, 3.5, 4.6]], ['glScaled', [0.2, -1.7, 0.3]],
        ['glRotatef', [45.1, 1, 2.1, 3]], ['glRotated', [-90.7, 2, 3, -4]],
        ['glOrtho', [-2, 3, 0, 4, -2, 7]], ['glFrustum', [-1, 2, 3, 4, 5, 6]],
        ['glTranslatefv', [1.01, 2.02, 3.03]], ['glScalefv', [1.1, 0.3, 0.4]],
        ['glRotatefv', [31.33, 2.03, -1.2, 0.7]], ['glOrthov', [-1, 2, 3, 4, 5, 6]],
        ['glFrustumv', [-2, 3, -4, 5, 6, 8]], ['glPopMatrix', []],
    ]);
    for (const name of MATRIX_INPUTS)
    {
        cases.push([name, data]);
    }
    for (const inside of [false, true])
    {
        if (inside)
        {
            call('glBegin', GL.POINTS);
            call('glGetError');
        }
        for (const [name, args] of cases)
        {
            matrix(name, ...args);
            call('glGetError');
            for (const q of [GL.MATRIX_MODE, GL.PROJECTION_MATRIX, GL.PROJECTION_STACK_DEPTH])
            {
                get('glGetDoublev', q);
                call('glGetError');
            }
        }
        if (inside)
        {
            call('glEnd');
            call('glGetError');
        }
    }
}

// The DLL gate exercises these calls with raw words, including integer colour mappings.
export const LIGHTING = [
    ...['glLight', 'glMaterial', 'glLightModel', 'glFog'].flatMap(stem=>
        ['f', 'i', 'fv', 'iv'].map(suffix=>stem + suffix)),
    'glColorMaterial', 'glClipPlane', 'glGetClipPlane', 'glGetLightfv', 'glGetLightiv',
    'glGetMaterialfv', 'glGetMaterialiv',
];
