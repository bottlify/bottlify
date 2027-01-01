/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Call the existing context and the shipped module on the same thread, in the same run. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { CLIENT_BITS } from '../attributes.js';
import { GL } from '../constants.js';
import { createGlContext } from '../context.js';
import { DEBUG } from '../context-debug.js';
import { SAMPLER_BINDING } from '../context-samplers.js';
import { SYNC } from '../context-sync.js';
import {
    DEFAULT_CLIENT_ENABLES, DEFAULT_ENABLES, DEFAULT_STATE, TEXTURE_COORDS, TEXTURE_UNITS,
} from '../state.js';
import { checked, openGlContexts } from './context.js';

const TYPES = ['glGetBooleanv', 'glGetIntegerv', 'glGetFloatv', 'glGetDoublev', 'glGetInteger64v'];
const QUERIES = DEFAULT_STATE.map(entry=>entry.query);
const BOOLEANS = DEFAULT_STATE.filter(entry=>entry.kind === 'bool').map(entry=>entry.query);
const PIXELS = [...CLIENT_BITS].filter(([, bit])=>bit === GL.CLIENT_PIXEL_STORE_BIT)
    .map(([q])=>q);
const PROFILES = [
    [4, 6, 2, 0], [3, 2, 1, 2], [3, 0, 0, 1], [2, 1, 0, 0], [3, 1, 0, 2],
];
const SEEDS = 24;
const TURNS = 320;
const INVALID = 0xdeadbeef;

/** @param {number} seed */
function numbers(seed){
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

/** @typedef {Awaited<ReturnType<typeof createMemory>>} Run */
/** @typedef {ReturnType<typeof openGlContexts>} Owner */

/**
 * @param {Run} run @param {Owner} owner @param {Set<string>} covered
 * @param {number[]} version
 */
function pair(run, owner, covered, [major, minor, profile, flags]){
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
    let where = `${major}.${minor} profile ${profile}, flags ${flags}`;
    /** @param {string} name @param {...number} args */
    function call(name, ...args){
        covered.add(name);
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
    return {
        call, get,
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

/** @typedef {ReturnType<typeof pair>} Pair */

/** @param {Pair} side */
function defaults(side){
    const { get, call } = side;
    const queries = new Set([...QUERIES, ...Object.values(GL), ...Object.values(DEBUG),
        SYNC.MAX_SERVER_WAIT_TIMEOUT, SAMPLER_BINDING, INVALID, 0xffffffff]);
    for (const q of queries)
    {
        for (const type of TYPES)
        {
            get(type, q);
            call('glGetError');
        }
    }
    for (const q of BOOLEANS)
    {
        call('glIsEnabled', q);
        call('glGetError');
    }
}

/** @param {Pair} side */
function capabilities({ call, get }){
    for (const q of [...BOOLEANS, GL.MAX_LIGHTS, GL.COLOR_CLEAR_VALUE, INVALID])
    {
        for (const name of ['glEnable', 'glDisable', 'glEnableClientState', 'glDisableClientState'])
        {
            call(name, q);
            call('glGetError');
            call('glIsEnabled', q);
            call('glGetError');
            get('glGetBooleanv', q);
            call('glGetError');
        }
    }
    for (let k = 0; k < TEXTURE_UNITS; k++)
    {
        call('glActiveTextureARB', GL.TEXTURE0 + k);
        call('glEnable', k % 2 ? GL.TEXTURE_2D : GL.TEXTURE_GEN_T);
    }
    call('glPushAttrib', GL.ENABLE_BIT);
    for (let k = 0; k < TEXTURE_UNITS; k++)
    {
        call('glActiveTextureARB', GL.TEXTURE0 + k);
        call('glDisable', GL.TEXTURE_2D);
        call('glDisable', GL.TEXTURE_GEN_T);
    }
    call('glActiveTextureARB', GL.TEXTURE0);
    call('glPopAttrib');
    get('glGetIntegerv', GL.ACTIVE_TEXTURE);
    for (let k = 0; k < TEXTURE_UNITS; k++)
    {
        call('glActiveTextureARB', GL.TEXTURE0 + k);
        call('glIsEnabled', GL.TEXTURE_2D);
        call('glIsEnabled', GL.TEXTURE_GEN_T);
    }
    call('glGetError');
}

/** A change and the queries it can affect. @typedef {[string, number[], number[]]} Change */
/** @type {Change[]} */
const CHANGES = [
    ['glViewport', [-4, 3, 55, 75], [GL.VIEWPORT]],
    ['glScissor', [10, -23, 45, 98], [GL.SCISSOR_BOX]],
    ['glDepthRange', [-0.5, 0.5], [GL.DEPTH_RANGE]],
    ['glClearColor', [0.2, 0.5, 1.5, -0.5], [GL.COLOR_CLEAR_VALUE]],
    ['glClearAccum', [1.5, 0.1, -2, 0.25], [GL.ACCUM_CLEAR_VALUE]],
    ['glClearStencil', [-16777217], [GL.STENCIL_CLEAR_VALUE]],
    ['glClearDepth', [0.33], [GL.DEPTH_CLEAR_VALUE]],
    ['glDepthFunc', [GL.GEQUAL], [GL.DEPTH_FUNC]],
    ['glDepthMask', [0], [GL.DEPTH_WRITEMASK]],
    ['glColorMask', [1, 0, 0, 1], [GL.COLOR_WRITEMASK]],
    ['glBlendColor', [0.8, 0.25, 1, 0], [GL.BLEND_COLOR]],
    ['glBlendFunc', [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA], [GL.BLEND_SRC, GL.BLEND_DST,
        GL.BLEND_SRC_RGB, GL.BLEND_DST_RGB, GL.BLEND_SRC_ALPHA, GL.BLEND_DST_ALPHA]],
    ['glBlendFuncSeparate', [1, 0, GL.DST_COLOR, GL.DST_ALPHA], [GL.BLEND_SRC, GL.BLEND_DST,
        GL.BLEND_SRC_RGB, GL.BLEND_DST_RGB, GL.BLEND_SRC_ALPHA, GL.BLEND_DST_ALPHA]],
    ['glBlendEquation', [GL.MAX], [GL.BLEND_EQUATION_RGB, GL.BLEND_EQUATION_ALPHA]],
    ['glBlendEquationSeparate', [GL.MIN, GL.FUNC_SUBTRACT],
        [GL.BLEND_EQUATION_RGB, GL.BLEND_EQUATION_ALPHA]],
    ['glAlphaFunc', [GL.EQUAL, 0.5], [GL.ALPHA_TEST_FUNC, GL.ALPHA_TEST_REF]],
    ['glLogicOp', [GL.XOR], [GL.LOGIC_OP_MODE]],
    ['glLineWidth', [2.5], [GL.LINE_WIDTH]],
    ['glPointSize', [3.75], [GL.POINT_SIZE]],
    ['glLineStipple', [999, 0x23456], [GL.LINE_STIPPLE_PATTERN, GL.LINE_STIPPLE_REPEAT]],
    ['glCullFace', [GL.FRONT], [GL.CULL_FACE_MODE]],
    ['glFrontFace', [GL.CW], [GL.FRONT_FACE]],
    ['glShadeModel', [GL.FLAT], [GL.SHADE_MODEL]],
    ['glPolygonMode', [GL.BACK, GL.LINE], [GL.POLYGON_MODE]],
    ['glPolygonOffset', [-2.5, -1.75], [GL.POLYGON_OFFSET_FACTOR, GL.POLYGON_OFFSET_UNITS]],
    ['glPolygonOffsetClamp', [0.5, -0.5, 2.25], [GL.POLYGON_OFFSET_FACTOR,
        GL.POLYGON_OFFSET_UNITS, GL.POLYGON_OFFSET_CLAMP]],
    ['glClipControl', [GL.UPPER_LEFT, GL.ZERO_TO_ONE], [GL.CLIP_ORIGIN, GL.CLIP_DEPTH_MODE]],
    ['glSampleCoverage', [0.7, 1], [GL.SAMPLE_COVERAGE_VALUE, GL.SAMPLE_COVERAGE_INVERT]],
    ['glSampleMaski', [0, -2147483648], [GL.SAMPLE_MASK_VALUE]],
    ['glMinSampleShading', [0.4], [GL.MIN_SAMPLE_SHADING_VALUE]],
    ['glActiveTextureARB', [GL.TEXTURE0 + 1], [GL.ACTIVE_TEXTURE]],
    ['glClientActiveTextureARB', [GL.TEXTURE0 + 2], [GL.CLIENT_ACTIVE_TEXTURE]],
];
for (const q of PIXELS)
{
    CHANGES.push(['glPixelStorei', [q, 8], [q]]);
}

/** @param {Pair} side */
function changed({ call, get }){
    for (const [name, args, queries] of CHANGES)
    {
        call(name, ...args);
        call('glGetError');
        for (const q of queries)
        {
            for (const type of TYPES)
            {
                get(type, q);
                call('glGetError');
            }
        }
    }
}

/** @param {Pair} side */
function stacks(side){
    const { call, get } = side;
    for (const client of [false, true])
    {
        const push = client ? 'glPushClientAttrib' : 'glPushAttrib';
        const pop = client ? 'glPopClientAttrib' : 'glPopAttrib';
        const depth = client ? GL.CLIENT_ATTRIB_STACK_DEPTH : GL.ATTRIB_STACK_DEPTH;
        for (let k = 0; k < 17; k++)
        {
            call(push, 0xffffffff);
            call('glGetError');
            get('glGetIntegerv', depth);
            if (client)
            {
                call('glPixelStorei', GL.UNPACK_ROW_LENGTH, k);
            }
            else
            {
                call('glClearStencil', k);
            }
        }
        for (let k = 0; k < 17; k++)
        {
            call(pop);
            call('glGetError');
            get('glGetIntegerv', depth);
            get('glGetIntegerv', client ? GL.UNPACK_ROW_LENGTH : GL.STENCIL_CLEAR_VALUE);
        }
    }
    for (const mask of [0, ...Array.from({ length: 20 }, (_, i)=>1 << i),
        GL.MULTISAMPLE_BIT, GL.ALL_ATTRIB_BITS, 0xffffffff])
    {
        side.label(`mask 0x${mask.toString(16)}`);
        call('glPushAttrib', 0xffffffff);
        call('glPushAttrib', mask);
        for (const { query } of DEFAULT_ENABLES)
        {
            call(query === GL.DITHER || query === GL.MULTISAMPLE ? 'glDisable' : 'glEnable',
                query);
        }
        changed(side);
        call('glPopAttrib');
        for (const q of QUERIES)
        {
            get('glGetDoublev', q);
        }
        call('glPopAttrib');
        call('glGetError');
    }
    for (const mask of [0, 1, 2, 3, 0xffffffff])
    {
        call('glPushClientAttrib', mask);
        call('glClientActiveTextureARB', GL.TEXTURE0 + 1);
        call('glEnableClientState', GL.TEXTURE_COORD_ARRAY);
        call('glPixelStorei', GL.PACK_ALIGNMENT, 1);
        call('glPopClientAttrib');
        get('glGetIntegerv', GL.CLIENT_ACTIVE_TEXTURE);
        get('glGetIntegerv', GL.PACK_ALIGNMENT);
        call('glClientActiveTextureARB', GL.TEXTURE0 + 1);
        call('glIsEnabled', GL.TEXTURE_COORD_ARRAY);
        call('glDisableClientState', GL.TEXTURE_COORD_ARRAY);
        call('glClientActiveTextureARB', GL.TEXTURE0);
        call('glPixelStorei', GL.PACK_ALIGNMENT, 4);
        call('glGetError');
    }
}

/** @param {Pair} side */
function errors(side){
    const { call, get } = side;
    call('glEnable', INVALID);
    call('glPopAttrib');
    call('glGetError');
    call('glGetError');
    call('glBegin', INVALID);
    call('glGetError');
    call('glBegin', GL.POINTS);
    call('glGetError');
    call('glBegin', GL.TRIANGLES);
    call('glGetError');
    call('glEnable', INVALID);
    call('glGetError');
    call('glPushAttrib', GL.ENABLE_BIT);
    call('glGetError');
    call('glIsEnabled', GL.DITHER);
    call('glGetError');
    for (const type of TYPES)
    {
        get(type, GL.VIEWPORT);
        call('glGetError');
    }
    changed(side);
    call('glEnd');
    call('glGetError');
    call('glEnd');
    call('glGetError');
    call('glPopClientAttrib');
    call('glGetError');
    call('glPushClientAttrib', GL.CLIENT_ALL_ATTRIB_BITS);
    call('glGetError');
    call('glPopClientAttrib');
    call('glGetError');
    call('glPopAttrib');
    call('glGetError');
    call('glPixelStorei', GL.PACK_ALIGNMENT, 3);
    call('glGetError');
    call('glBlendFuncSeparate', GL.DST_COLOR, GL.ONE, GL.ZERO, GL.SRC_ALPHA_SATURATE);
    call('glGetError');
    call('glViewport', 1, 2, 3, -1);
    call('glGetError');
    call('glLineWidth', 0);
    call('glGetError');
    for (const value of [-0.5, 0.5 - 2 ** -54, -2.5, 2 ** 63 + 4096, -(2 ** 65) - 8192])
    {
        call('glPolygonOffset', value, -value);
        for (const type of TYPES)
        {
            get(type, GL.POLYGON_OFFSET_FACTOR);
            get(type, GL.POLYGON_OFFSET_UNITS);
        }
    }
    call('glColorMask', 1, 0, 1, 0);
    call('glDisable', GL.COLOR_WRITEMASK);
    get('glGetBooleanv', GL.COLOR_WRITEMASK);
    call('glGetError');
    call('glActiveTextureARB', GL.TEXTURE0 + TEXTURE_UNITS);
    call('glGetError');
    call('glClientActiveTextureARB', GL.TEXTURE0 + TEXTURE_COORDS);
    call('glGetError');
    for (const q of QUERIES)
    {
        get('glGetDoublev', q);
    }
}

/** @param {Pair[]} sides @param {number} seed */
function program(sides, seed){
    const pick = numbers(seed * 7919);
    for (let turn = 0; turn < TURNS; turn++)
    {
        const index = pick(sides.length);
        const side = sides[index];
        const { call, get } = side;
        side.label(`seed ${seed}, turn ${turn}, context ${index}`);
        const q = pick(8) ? BOOLEANS[pick(BOOLEANS.length)] : INVALID;
        const client = DEFAULT_CLIENT_ENABLES[pick(DEFAULT_CLIENT_ENABLES.length)].query;
        const type = TYPES[pick(TYPES.length)];
        switch (pick(20))
        {
            case 0: call('glPushAttrib', pick(2 ** 32)); break;
            case 1: call('glPopAttrib'); break;
            case 2: call('glPushClientAttrib', pick(4)); break;
            case 3: call('glPopClientAttrib'); break;
            case 4: call('glActiveTextureARB', GL.TEXTURE0 + pick(TEXTURE_UNITS + 1)); break;
            case 5: call('glClientActiveTextureARB', GL.TEXTURE0 + pick(TEXTURE_COORDS)); break;
            case 6: call(pick(2) ? 'glEnableClientState' : 'glDisableClientState', client); break;
            case 7: call('glBegin', pick(12)); break;
            case 8: call('glEnd'); break;
            case 9: call('glIsEnabled', q); break;
            case 10: call('glPixelStorei', PIXELS[pick(PIXELS.length)], pick(10) - 1); break;
            case 11: call('glClearColor', pick(3), pick(99) / 99, pick(5) / 4, -1); break;
            case 12: case 13: case 14: case 15: {
                const [name, args, queries] = CHANGES[pick(CHANGES.length)];
                const values = args.slice();
                if (pick(2))
                {
                    values[pick(args.length)] = pick(8) - 2;
                }
                call(name, ...values);
                for (const query of queries)
                {
                    get(type, query);
                }
                break;
            }
            default: call(pick(2) ? 'glEnable' : 'glDisable', q);
        }
        get(type, q);
        get(type, QUERIES[pick(QUERIES.length)]);
        if (pick(3))
        {
            call('glGetError');
        }
    }
    for (const side of sides)
    {
        side.call('glGetError');
        side.call('glEnd');
        side.call('glGetError');
        for (const q of QUERIES)
        {
            side.get('glGetDoublev', q);
        }
        side.call('glGetError');
    }
}

for (const reserve of [0, 2 ** 32])
{
    const width = reserve ? 'i64' : 'i32';
    test(`${width} initial state, capabilities, profiles, typed stores and attribute groups`,
        async()=>{
            const run = await createMemory({ memory: { hot: 32 << 20, reserve } });
            assert.equal(run.address, width);
            const owner = openGlContexts(run);
            const covered = new Set();
            for (const version of PROFILES)
            {
                const side = pair(run, owner, covered, version);
                defaults(side);
                side.attach(19, 25, version[0] === 4);
                side.attach(2, 3, false);
                defaults(side);
                if (version === PROFILES[0])
                {
                    stacks(side);
                }
                capabilities(side);
                errors(side);
                changed(side);
                side.close();
            }
            const names = Object.keys(owner.kernel).filter(name=>name.startsWith('gl'));
            assert.deepEqual([...covered].sort(), names.sort());
            owner.close();
            run.close();
        });
    test(`${width} interleaved contexts, ${SEEDS} seeds x ${TURNS} turns`, async()=>{
        const run = await createMemory({ memory: { hot: 32 << 20, reserve } });
        const owner = openGlContexts(run);
        for (let seed = 1; seed <= SEEDS; seed++)
        {
            const sides = [PROFILES[0], PROFILES[3], PROFILES[seed % PROFILES.length]]
                .map(version=>pair(run, owner, new Set(), version));
            sides.forEach((side, i)=>side.attach(11 + i, 7 + i, i === 1));
            program(sides, seed);
            sides.forEach(side=>side.close());
        }
        owner.close();
        run.close();
    });
}
