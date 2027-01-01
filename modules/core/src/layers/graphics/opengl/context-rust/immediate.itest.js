/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** OPENGL32 does the decoding. Capture the pieces the real context sends to drawImmediate. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { portOver } from '../../../memory/pointers.fixture.js';
import { testHold } from '../../../cache/testing.fixture.js';
import { GL } from '../constants.js';
import { createGlContext } from '../context.js';
import { createOpengl } from '../exports.js';
import { CANONICAL_STRIDE, expandMode, topologyOf } from '../gpu-layout.js';
import { numbers, TYPES } from './context.fixture.js';
import { openGlContexts } from './context.js';

const HIGH = 2 ** 32;
const HEADER = 32;
const PLACE = 65536;
const START = 1027;
const CAPACITY = 48 * 1024;
const DATA = 131;
const SENTINEL = 0xa5;
const CURRENT = [GL.CURRENT_COLOR, GL.CURRENT_NORMAL, GL.CURRENT_SECONDARY_COLOR,
    GL.CURRENT_TEXTURE_COORDS, GL.CURRENT_INDEX, GL.CURRENT_FOG_COORDINATE];
const GENERIC = GL.CURRENT_VERTEX_ATTRIB_ARB;

/** @typedef {ReturnType<typeof import('../gpu.js').createGpuRenderer>} Renderer */

/** @param {4 | 8} width */
async function setup(width){
    const high = width === 8 ? 1 : 0;
    const run = await createMemory({ memory: { hot: 32 << 20, reserve: high * HIGH } });
    assert.equal(run.address, high ? 'i64' : 'i32');
    const owner = openGlContexts(run);
    const id = owner.create(4, 6, 2, 0, 0, 0);
    const { kernel, immediate } = owner;
    assert.equal(owner.immediateLayout, 0x474c4901);
    assert.equal(owner.immediateHeader, HEADER);
    assert.equal(owner.immediateStride, CANONICAL_STRIDE);
    assert.equal(kernel.attach(id, 4, 4, 1, 24), 0);
    const low = run.place(PLACE);
    const base = low + high * HIGH;
    const area = high ? run.place(HIGH, { reaching: true }) : 0;
    const guard = new Uint8Array(run.memory.buffer, low, PLACE).fill(0xce);
    if (high)
    {
        assert.ok(area <= base && base + PLACE <= area + HIGH);
        run.reach(area, base - area, base - area + PLACE);
    }
    const state = new Uint8Array(run.memory.buffer, owner.word(id) * 4, owner.bytes);
    const actual = new Uint8Array(run.memory.buffer, base, PLACE).fill(SENTINEL);
    const expected = new Uint8Array(PLACE).fill(SENTINEL);
    const memory = new DataView(expected.buffer);
    let draws = 0;
    /** @type {Pick<Renderer, 'attach' | 'detach' | 'drawImmediate'>} */
    const sink = {
        attach(){},
        detach(){},
        drawImmediate(_context, _scene, mode, pieces, count){
            assert.ok(count > 0);
            draws++;
            const order = expandMode(mode, count);
            const topology = topologyOf(mode);
            const indices = order?.length ?? 0;
            const offset = HEADER + count * CANONICAL_STRIDE;
            const bytes = offset + 4 * indices;
            assert.equal(owner.immediateBytes(mode, count), bytes);
            const list = topology === 'point-list' ? GL.POINTS
                : topology === 'line-list' ? GL.LINES : GL.TRIANGLES;
            const header = [0x474c4901, bytes, mode, list, count, CANONICAL_STRIDE,
                offset, indices];
            header.forEach((v, i)=>memory.setUint32(START + i * 4, v, true));
            let at = HEADER;
            for (const piece of pieces)
            {
                const used = Math.min(piece.length, offset - at);
                expected.set(piece.subarray(0, used), START + at);
                at += used;
            }
            assert.equal(at, offset);
            order?.forEach((v, i)=>memory.setUint32(START + offset + i * 4, v, true));
        },
    };
    const gl = createOpengl({ run, guest: portOver(expected, {}, width, base),
        screen: ()=>({ width: 4, height: 4 }), holds: testHold, exportAddress: ()=>0x70000000,
        backend: ()=>null, createSampler: ()=>null,
        createRenderer: ()=>/** @type {Renderer} */ (sink) });
    const table = gl.table;
    assert.equal(table.wglSetPixelFormat.handler([1, 1, 0]), 1);
    const handle = table.wglCreateContext.handler([1]);
    assert.ok(typeof handle === 'number' && handle > 0);
    assert.equal(table.wglMakeCurrent.handler([1, handle]), 1);
    /** @type {Set<string>} */
    const covered = new Set();
    /** @param {string} name */
    function error(name){
        assert.equal(kernel.glGetError(id), table.glGetError.handler([]), name);
    }
    /** @param {string} name @param {number[]} words @param {number[]} [args] */
    function call(name, words, args = words){
        covered.add(name);
        assert.equal((immediate[name] ?? kernel[name])(id, ...args),
            table[name].handler(words), name);
        error(name);
    }
    /** @param {string} name @param {number[]} keys @param {number} count */
    function query(name, keys, count){
        covered.add(name);
        expected.fill(SENTINEL, 0, 96);
        actual.fill(SENTINEL, 0, 96);
        assert.equal(table[name].handler([...keys, base + 3]), 0, name);
        const get = immediate[name] ?? kernel[name];
        const label = `${name}(${keys})`;
        assert.equal(get(id, ...keys, low + 3, high, 88), count, label);
        assert.deepEqual(actual.subarray(0, 96), expected.subarray(0, 96), label);
        error(label);
    }
    /** @param {number} [room] @param {number} [at] */
    function reserve(room = CAPACITY, at = START){
        covered.add('reserveImmediate');
        assert.equal(immediate.reserveImmediate(id, low + at, high, room), 0);
    }
    /** @param {number} mode @param {number} [room] @param {number} [at] */
    function begin(mode, room = CAPACITY, at = START){
        expected.fill(SENTINEL, START - 1);
        actual.fill(SENTINEL, START - 1);
        draws = 0;
        call('glBegin', [mode]);
        reserve(room, at);
    }
    /** @param {number} count @param {string} label */
    function compare(count, label){
        assert.equal(draws, count, label);
        assert.deepEqual(actual, expected, label);
        if (high)
        {
            assert.ok(guard.every(value=>value === 0xce), label);
        }
    }
    /** @param {number} count @param {string} label */
    function end(count, label){
        covered.add('pendingImmediateBytes');
        const pending = immediate.pendingImmediateBytes(id);
        call('glEnd', []);
        assert.equal(pending, count ? memory.getUint32(START + 4, true) : 0, label);
        assert.equal(immediate.pendingImmediateBytes(id), 0);
        compare(count ? 1 : 0, label);
    }
    /** @param {string} name @param {number[]} args @param {number} status */
    function refuse(name, args, status){
        const before = state.slice();
        const bytes = actual.slice();
        for (let retry = 0; retry < 2; retry++)
        {
            assert.equal(immediate[name](id, ...args), status, `${name}(${args})`);
            assert.deepEqual(state, before, name);
            assert.deepEqual(actual, bytes, name);
        }
    }
    /** @param {number} [size] */
    function sync(size = 64){
        actual.set(expected.subarray(DATA, DATA + size), DATA);
    }
    // cold: one fixture for a width, including the reference renderer's capture buffer.
    return {
        owner, id, low, high, base, immediate, kernel, actual, expected, state, covered,
        memory, call, query, reserve, begin, end, compare, refuse, sync, run, table,
        close(){
            assert.equal(table.wglDeleteContext.handler([handle]), 1);
            if (area)
            {
                run.give(area);
            }
            run.give(low);
            owner.give(id);
            owner.close();
            run.close();
        },
    };
}

/** @typedef {Awaited<ReturnType<typeof setup>>} Side */

/** @param {Side} side */
function checkCurrents({ query }){
    for (const type of TYPES)
    {
        for (const q of CURRENT)
        {
            const count = q === GL.CURRENT_NORMAL ? 3
                : q === GL.CURRENT_INDEX || q === GL.CURRENT_FOG_COORDINATE ? 1 : 4;
            query(type, [q], count);
        }
    }
}

/** @param {string} type */
function sizeOf(type){
    return type === 'd' ? 8 : type.endsWith('b') ? 1 : type.endsWith('s') ? 2 : 4;
}

/** @param {DataView} view @param {number} at @param {string} type @param {number} v */
function put(view, at, type, v){
    if (type === 'f')
    {
        view.setFloat32(at, v, true);
    }
    else if (type === 'd')
    {
        view.setFloat64(at, v, true);
    }
    else if (type.endsWith('b'))
    {
        view.setUint8(at, v);
    }
    else if (type.endsWith('s'))
    {
        view.setUint16(at, v, true);
    }
    else
    {
        view.setUint32(at, v, true);
    }
}

/** @param {string} type @param {number[]} values */
function wordsOf(type, values){
    if (type !== 'f' && type !== 'd')
    {
        return values;
    }
    const stride = sizeOf(type);
    const view = new DataView(new ArrayBuffer(stride * values.length));
    values.forEach((v, i)=>put(view, i * stride, type, v));
    return [...new Uint32Array(view.buffer)];
}

/** @param {Side} side @param {string} name @param {string} type @param {number[]} values
 * @param {number[]} [prefix] @param {boolean} [retry] */
function vector(side, name, type, values, prefix = [], retry = false){
    const { memory, base, low, high, call, refuse, sync } = side;
    const size = sizeOf(type);
    const bytes = values.length * size;
    values.forEach((v, i)=>put(memory, DATA + i * size, type, v));
    sync();
    const args = [...prefix, low + DATA, high];
    if (retry)
    {
        for (const room of new Set([0, bytes - 1]))
        {
            refuse(name, [...args, room], bytes < 4 ? -8 - bytes : -bytes);
        }
    }
    call(name, [...prefix, base + DATA], [...args, bytes]);
}

const SIGNED = ['s', 'i', 'f', 'd'];
const COLORS = [...SIGNED, 'b', 'ub', 'us', 'ui'];
const COUNTS = [1, 2, 3, 4];

/** @param {Side} side */
function families(side){
    const { call, query, begin, end } = side;
    const cases = /** @type {[string, number[], string[], string, number[]][]} */ ([
        ['Vertex', [2, 3, 4], SIGNED, '', []],
        ['Color', [3, 4], COLORS, '', []],
        ['SecondaryColor', [3], COLORS, 'EXT', []],
        ['Normal', [3], [...SIGNED, 'b'], '', []],
        ['TexCoord', COUNTS, SIGNED, '', []],
        ['MultiTexCoord', COUNTS, SIGNED, 'ARB', [GL.TEXTURE0 + 7]],
        ['Index', [1], [...SIGNED, 'ub'], '', []],
        ['FogCoord', [1], ['f', 'd'], 'EXT', []],
        ['VertexAttrib', COUNTS, ['s', 'f', 'd'], 'ARB', [11]],
        ['VertexAttribI', COUNTS, ['i', 'ui'], '', [11]],
        ['VertexAttribL', COUNTS, ['d'], '', [11]],
    ]);
    for (const [stem, counts, types, suffix, prefix] of cases)
    {
        for (const count of counts)
        {
            for (const type of types)
            {
                const size = counts.length === 1 && count === 1 ? '' : count;
                const name = `gl${stem}${size}${type}`;
                const float = type === 'f' || type === 'd';
                const values = (float ? [-0, 0.123456789, -2.35, 4.7]
                    : [0x80008080, 0xffffffff, 0, 0x7fff7f01]).slice(0, count);
                for (const list of [false, true])
                {
                    begin(GL.POINTS);
                    if (list)
                    {
                        vector(side, name + 'v' + suffix, type, values, prefix, true);
                    }
                    else
                    {
                        call(name + suffix, [...prefix, ...wordsOf(type, values)],
                            [...prefix, ...values]);
                    }
                    if (stem !== 'Vertex')
                    {
                        call('glVertex2i', [91, -32]);
                    }
                    end(1, name);
                    if (stem.startsWith('VertexAttrib'))
                    {
                        query('glGetVertexAttribdvARB', [11, GENERIC], 4);
                    }
                    else
                    {
                        checkCurrents(side);
                    }
                    values.reverse();
                }
            }
        }
    }
    call('glVertexAttrib4NubARB', [11, 0, 128, 255, 0x1ff]);
    for (const suffix of ['4bv', '4iv', '4ubv', '4usv', '4uiv', '4Nbv', '4Nsv', '4Niv',
        '4Nubv', '4Nusv', '4Nuiv', 'I4bv', 'I4sv', 'I4ubv', 'I4usv'])
    {
        const name = 'glVertexAttrib' + suffix + (suffix.startsWith('I') ? '' : 'ARB');
        const type = suffix.replace(/^I?4N?|v$/g, '');
        query('glGetVertexAttribLdv', [11, GENERIC], 4);
        vector(side, name, type, [0x80008080, -1, 0, 0x7fff7f7f], [11], true);
        for (const getter of ['fvARB', 'ivARB', 'dvARB', 'Iiv', 'Iuiv'])
        {
            query('glGetVertexAttrib' + getter, [11, GENERIC], 4);
        }
    }
    call('glEdgeFlag', [0x100]);
    vector(side, 'glEdgeFlagv', 'ub', [1], [], true);
    query('glGetBooleanv', [0x0b43], 0);
    call('glPushAttrib', [GL.CURRENT_BIT]);
    begin(GL.POINTS);
    vector(side, 'glColor4dv', 'd', [-0, Infinity, -Infinity, Number.MIN_VALUE]);
    vector(side, 'glVertex4dv', 'd', [Number.MAX_VALUE, -0, -Number.MIN_VALUE, 1]);
    end(1, 'nonfinite and subnormal components');
    for (const type of ['glGetBooleanv', 'glGetIntegerv', 'glGetFloatv', 'glGetDoublev'])
    {
        query(type, [GL.CURRENT_COLOR], 4);
    }
    call('glPopAttrib', []);
}

/** @param {Side} side */
function packed(side){
    const { call, begin, end, query } = side;
    for (const kind of [GL.INT_2_10_10_10_REV, GL.UNSIGNED_INT_2_10_10_10_REV])
    {
        for (const n of COUNTS)
        {
            const entries = /** @type {[string, number[]][]} */ ([
                ['VertexAttrib', [3, kind, 0x100]], ['VertexAttrib', [3, kind, 1]],
                ['TexCoord', [kind]], ['MultiTexCoord', [GL.TEXTURE0 + 5, kind]],
            ]);
            if (n > 1)
            {
                entries.push(['Vertex', [kind]]);
            }
            if (n >= 3)
            {
                entries.push(['Color', [kind]]);
            }
            if (n === 3)
            {
                entries.push(['Normal', [kind]], ['SecondaryColor', [kind]]);
            }
            for (const [stem, keys] of entries)
            {
                const name = `gl${stem}P${n}ui`;
                begin(GL.LINES);
                call(name, [...keys, 0x800ffe00]);
                if (stem !== 'Vertex')
                {
                    call('glVertex2i', [11, 12]);
                }
                vector(side, name + 'v', 'ui', [0xfff00801], keys, true);
                if (stem !== 'Vertex')
                {
                    call('glVertex2i', [13, 14]);
                }
                end(2, name);
                query('glGetVertexAttribdvARB', [3, GENERIC], 4);
                checkCurrents(side);
            }
        }
    }
}

/** @param {Side} side */
function rectangles(side){
    const { call, reserve, refuse, compare, memory, low, high, base, expected, actual } = side;
    const bytes = HEADER + 4 * CANONICAL_STRIDE + 24;
    for (const type of SIGNED)
    {
        const name = 'glRect' + type;
        const values = [-7.75, 4.25, 30, -0];
        const args = type === 'd' || type === 'f' ? values : values.map(Math.trunc);
        side.begin(GL.POINTS);
        call(name, wordsOf(type, args), args);
        side.end(0, name);
        reserve(bytes - 1);
        refuse(name, args, -bytes);
        reserve(bytes);
        call(name, wordsOf(type, args), args);
        compare(1, name);
        const size = sizeOf(type);
        values.reverse().forEach((v, i)=>put(memory, DATA + i * size, type, v));
        side.sync();
        expected.fill(SENTINEL, START - 1);
        actual.fill(SENTINEL, START - 1);
        reserve(bytes);
        const a = low + DATA;
        const n = 2 * size;
        refuse(name + 'v', [a, high, n - 1, a + n, high, n], -n);
        refuse(name + 'v', [a, high, n, a + n, high, n - 1], -n);
        call(name + 'v', [base + DATA, base + DATA + n], [a, high, n, a + n, high, n]);
        compare(2, name + 'v');
    }
}

/** @param {Side} side */
function seeded(side){
    const { call, begin, query, end } = side;
    for (let seed = 1; seed <= 16; seed++)
    {
        const pick = numbers(0x5ab004 * seed);
        for (let mode = GL.POINTS; mode <= GL.POLYGON; mode++)
        {
            const count = seed <= 6 ? seed - 1 : seed === 7 ? 131 : pick(100);
            call('glShadeModel', [pick(2) ? GL.FLAT : GL.SMOOTH]);
            call('glProvokingVertex', [pick(2) ? GL.FIRST_VERTEX_CONVENTION
                : GL.LAST_VERTEX_CONVENTION]);
            begin(mode);
            for (let k = 0; k < count; k++)
            {
                const values = Array.from({ length: 4 }, ()=>pick(HIGH));
                const coords = values.map(v=>(v | 0) / 1234567);
                switch (pick(8))
                {
                    case 0: call('glColor4ub', values); break;
                    case 1: vector(side, 'glSecondaryColor3svEXT', 's', values.slice(0, 3)); break;
                    case 2: call('glNormal3b', values.slice(0, 3)); break;
                    case 3: vector(side, 'glFogCoorddvEXT', 'd', [coords[0]]); break;
                    case 4: call('glEdgeFlag', [values[0]]); break;
                    case 5: vector(side, 'glColor4fv', 'f', coords); break;
                    case 6: call('glTexCoord3i', values.slice(0, 3)); break;
                    default: call('glIndexi', [values[0]]);
                }
                const unit = GL.TEXTURE0 + pick(17);
                vector(side, 'glMultiTexCoord4dvARB', 'd', coords, [unit]);
                if (pick(2))
                {
                    vector(side, 'glVertex3fv', 'f', coords.slice(0, 3));
                }
                else
                {
                    call('glVertex4d', wordsOf('d', coords), coords);
                }
            }
            end(count, `seed ${seed}, mode ${mode}, vertices ${count}`);
            call('glActiveTextureARB', [GL.TEXTURE0 + pick(16)]);
            query('glGetIntegerv', [GL.PROVOKING_VERTEX], 1);
            checkCurrents(side);
        }
    }
}

/** @param {Side} side */
function arrays(side){
    const { call, query, begin, end, refuse, reserve, low, high, base, memory, sync } = side;
    const stride = 68;
    /** @param {string} name @param {number[]} args @param {number} offset */
    const pointer = (name, args, offset)=>call(name, [...args, base + DATA + offset],
        [...args, low + DATA + offset, high]);
    /** @param {number} i */
    const element = i=>call('glArrayElement', [i], [i, low + DATA, high, 768]);
    call('glPushClientAttrib', [GL.CLIENT_VERTEX_ARRAY_BIT]);
    pointer('glVertexPointer', [3, GL.FLOAT, stride], 0);
    pointer('glColorPointer', [4, GL.UNSIGNED_BYTE, stride], 12);
    pointer('glNormalPointer', [GL.SHORT, stride], 16);
    pointer('glIndexPointer', [GL.INT, stride], 22);
    pointer('glEdgeFlagPointer', [stride], 26);
    pointer('glSecondaryColorPointerEXT', [3, GL.BYTE, stride], 27);
    pointer('glFogCoordPointerEXT', [GL.HALF_FLOAT, stride], 30);
    pointer('glTexCoordPointer', [2, GL.DOUBLE, stride], 32);
    for (const cap of [GL.VERTEX_ARRAY, GL.COLOR_ARRAY, GL.NORMAL_ARRAY, GL.INDEX_ARRAY,
        GL.EDGE_FLAG_ARRAY, GL.SECONDARY_COLOR_ARRAY, GL.FOG_COORDINATE_ARRAY,
        GL.TEXTURE_COORD_ARRAY])
    {
        call('glEnableClientState', [cap]);
    }
    call('glClientActiveTextureARB', [GL.TEXTURE0 + 7]);
    pointer('glTexCoordPointer', [4, GL.INT_2_10_10_10_REV, stride], 48);
    call('glEnableClientState', [GL.TEXTURE_COORD_ARRAY]);
    for (let i = 0; i < 7; i++)
    {
        const at = DATA + stride * i;
        for (let k = 0; k < 3; k++)
        {
            memory.setFloat32(at + k * 4, i * 0.1 - k, true);
            memory.setInt16(at + 16 + k * 2, i * 7890 - k * 1539, true);
            memory.setInt8(at + 27 + k, i * 75 - k);
        }
        memory.setUint32(at + 12, 0x7fff1080 + i, true);
        memory.setUint16(at + 30, [0, 0x8000, 1, 0x3c00, 0x7bff, 0xbe00, 0x4000][i], true);
        memory.setFloat64(at + 32, Math.PI * i, true);
        memory.setFloat64(at + 40, -0.5 * i, true);
        memory.setUint32(at + 48, 0xbff00800 + i, true);
    }
    sync(768);
    element(-1);
    element(0);
    checkCurrents(side);
    call('glPushClientAttrib', [GL.CLIENT_VERTEX_ARRAY_BIT]);
    pointer('glVertexPointer', [1, GL.FLOAT, 0], 5);
    pointer('glNormalPointer', [GL.UNSIGNED_BYTE, 0], 5);
    pointer('glColorPointer', [3, GL.INT_2_10_10_10_REV, 0], 5);
    pointer('glFogCoordPointerEXT', [GL.DOUBLE, -1], 5);
    pointer('glTexCoordPointer', [3, GL.FLOAT, 0], 5);
    call('glDisableClientState', [GL.COLOR_ARRAY]);
    call('glClientActiveTextureARB', [GL.TEXTURE0]);
    call('glPopClientAttrib', []);
    for (const q of [GL.VERTEX_ARRAY_SIZE, GL.COLOR_ARRAY_TYPE, GL.NORMAL_ARRAY_STRIDE,
        GL.TEXTURE_COORD_ARRAY_TYPE, GL.TEXTURE_COORD_ARRAY_SIZE, GL.EDGE_FLAG_ARRAY_STRIDE,
        GL.SECONDARY_COLOR_ARRAY_SIZE, GL.FOG_COORDINATE_ARRAY_TYPE, GL.CLIENT_ACTIVE_TEXTURE])
    {
        query('glGetIntegerv', [q], 1);
    }
    for (const q of [GL.VERTEX_ARRAY_POINTER, GL.COLOR_ARRAY_POINTER, GL.NORMAL_ARRAY_POINTER,
        GL.INDEX_ARRAY_POINTER, GL.TEXTURE_COORD_ARRAY_POINTER, GL.EDGE_FLAG_ARRAY_POINTER,
        GL.SECONDARY_COLOR_ARRAY_POINTER, GL.FOG_COORDINATE_ARRAY_POINTER, 0x8244, 0x8245])
    {
        query('glGetPointerv', [q], 1);
    }
    for (let i = 0; i < 16; i++)
    {
        query('glGetVertexAttribPointervARB', [i, GL.VERTEX_ATTRIB_ARRAY_POINTER_ARB], 1);
        for (const q of [GL.VERTEX_ATTRIB_ARRAY_TYPE_ARB, GL.VERTEX_ATTRIB_ARRAY_ENABLED_ARB,
            GL.VERTEX_ATTRIB_ARRAY_SIZE_ARB, GL.VERTEX_ATTRIB_ARRAY_STRIDE_ARB,
            GL.VERTEX_ATTRIB_ARRAY_NORMALIZED_ARB, GL.VERTEX_ATTRIB_BINDING])
        {
            query('glGetVertexAttribivARB', [i, q], 1);
        }
    }
    begin(GL.QUAD_STRIP, HEADER);
    const need = 6 * stride + 52;
    refuse('glArrayElement', [6, low + DATA + 6 * stride + 1, high, need], -2);
    refuse('glArrayElement', [0x7fffffff, low + DATA, high, need], -2);
    refuse('glArrayElement', [6, low + DATA, high, need - 1], -5);
    side.covered.add('arrayElementBytes');
    assert.equal(side.immediate.arrayElementBytes(side.id, 6, low + DATA, high), need);
    refuse('glArrayElement', [6, low + DATA, high, need], -HEADER - CANONICAL_STRIDE);
    reserve();
    call('glArrayElement', [6], [6, low + DATA, high, need]);
    for (let i = 5; i >= 0; i--)
    {
        element(i);
    }
    end(7, 'array element including the last client coordinate array');
    checkCurrents(side);
    call('glPopClientAttrib', []);
    query('glGetPointerv', [GL.VERTEX_ARRAY_POINTER], 1);
    for (let format = GL.V2F; format <= GL.T4F_C4F_N3F_V4F; format++)
    {
        call('glPushClientAttrib', [GL.CLIENT_VERTEX_ARRAY_BIT]);
        for (let k = 0; k < 64; k++)
        {
            memory.setFloat32(DATA + 4 * k, k / 7 - 2, true);
        }
        sync(256);
        pointer('glInterleavedArrays', [format, 0], 0);
        begin(GL.TRIANGLES);
        element(0);
        element(1);
        element(2);
        end(3, `interleaved ${format}`);
        call('glPopClientAttrib', []);
    }
}

/** @param {Side} side */
function stacks(side){
    const { call, query, begin, end } = side;
    for (let i = 0; i < 16; i++)
    {
        call('glActiveTextureARB', [GL.TEXTURE0 + i]);
        call('glMultiTexCoord3iARB', [GL.TEXTURE0 + i, -i, i * i, 19]);
        call('glVertexAttribI2i', [i, i, 23]);
        call('glColor3ub', [i, 123, 213]);
        call('glProvokingVertex', [GL.LAST_VERTEX_CONVENTION]);
        call('glPushAttrib', [GL.CURRENT_BIT | GL.LIGHTING_BIT]);
        call('glProvokingVertex', [GL.FIRST_VERTEX_CONVENTION]);
        call('glMultiTexCoord2iARB', [GL.TEXTURE0 + i, 8, 9]);
        call('glVertexAttribI3ui', [i, 33, 55, 85]);
    }
    call('glPushAttrib', [GL.CURRENT_BIT]);
    for (let i = 15; i >= 0; i--)
    {
        call('glPopAttrib', []);
        call('glActiveTextureARB', [GL.TEXTURE0 + i]);
        query('glGetVertexAttribdvARB', [i, GENERIC], 4);
        query('glGetIntegerv', [GL.PROVOKING_VERTEX], 1);
        checkCurrents(side);
    }
    call('glPopAttrib', []);
    call('glPushAttrib', [GL.TEXTURE_BIT]);
    call('glTexCoord1i', [333]);
    call('glActiveTextureARB', [GL.TEXTURE0 + 7]);
    call('glPopAttrib', []);
    checkCurrents(side);
    call('glVertex2i', [7, 9]);
    call('glBegin', [0xffffffff]);
    call('glEnd', []);
    call('glVertexAttrib1sARB', [16, 5]);
    call('glMultiTexCoord1sARB', [GL.TEXTURE0 - 1, 3]);
    call('glColorP4ui', [GL.INT, 1]);
    query('glGetVertexAttribfvARB', [16, GENERIC], 0);
    query('glGetVertexAttribfvARB', [1, GL.FOG], 0);
    begin(GL.LINE_LOOP);
    for (const [name, args] of /** @type {[string, number[]][]} */ ([
        ['glVertexAttrib1sARB', [16, 7]], ['glBegin', [0xffffffff]],
    ]))
    {
        assert.equal(side.immediate[name](side.id, ...args), side.table[name].handler(args));
    }
    assert.equal(side.kernel.glGetError(side.id), GL.INVALID_VALUE);
    assert.equal(side.table.glGetError.handler([]), GL.INVALID_VALUE);
    call('glBegin', [GL.QUADS]);
    call('glVertex2i', [7, -1]);
    call('glColorP4ui', [GL.INT, 2]);
    call('glPushAttrib', [GL.CURRENT_BIT]);
    call('glPopClientAttrib', []);
    call('glActiveTextureARB', [GL.TEXTURE0]);
    call('glProvokingVertex', [GL.FIRST_VERTEX_CONVENTION]);
    call('glMateriali', [GL.FRONT, GL.SHININESS, 41]);
    query('glGetVertexAttribfvARB', [1, GENERIC], 0);
    query('glGetDoublev', [GL.CURRENT_NORMAL], 0);
    call('glVertex3i', [9, 0, 55]);
    end(2, 'illegal calls preserve the open loop');
    call('glEnd', []);
}

/** @param {Side} side */
function retries(side){
    const { call, id, owner, immediate, low, high, reserve, begin, end, refuse,
        actual, expected, state, run, kernel } = side;
    const one = HEADER + CANONICAL_STRIDE;
    const whole = HEADER + CANONICAL_STRIDE * 4 + 24;
    const other = owner.create(4, 6, 2, 0, 0, 0);
    const start = low + START;
    const head = owner.word(id) * 4;
    const peer = owner.word(other) * 4;
    const peerBytes = new Uint8Array(run.memory.buffer, peer, owner.bytes);
    const peerBefore = peerBytes.slice();
    assert.equal(owner.immediateBytes(GL.POINTS, 0), 0);
    assert.equal(owner.immediateBytes(GL.POLYGON + 1, 1), -2);
    assert.equal(owner.immediateBytes(GL.TRIANGLE_STRIP, 11000000), -2);
    assert.equal(owner.immediateBytes(GL.POINTS, HIGH + 2), -2);
    const last = run.memory.buffer.byteLength - 7;
    for (const [lo, hi, room] of [[0, 0, whole], [low, high, -1], [low, high, HIGH + 16],
        [low + HIGH, high, whole], [low, HIGH, whole], [low, high, 1.5], [-8, -1, whole],
        [last >>> 0, Math.floor(last / HIGH), whole], [head - 31, 0, whole],
        [peer + owner.bytes - 1, 0, whole], [start, -1, whole]])
    {
        refuse('reserveImmediate', [lo, hi, room], -2);
        refuse('glVertex4dv', [lo, hi, room], -2);
    }
    refuse('reserveImmediate', [start, high, HEADER - 1], -HEADER);
    refuse('glGetVertexAttribdvARB', [3, GENERIC, low + 3, high, 31], -2);
    refuse('glGetPointerv', [GL.VERTEX_ARRAY_POINTER, low + 3, high, high ? 7 : 3], -2);
    call('glBegin', [GL.POINTS]);
    refuse('glVertex3i', [2, 3, 5], -one);
    reserve(one);
    call('glVertex3i', [2, 3, 5]);
    call('glEnd', []);
    assert.deepEqual(actual, expected);
    begin(GL.QUADS, one);
    const spare = 56003;
    reserve(one, spare);
    call('glVertex3i', [1, 2, 3]);
    const written = actual.slice(spare, spare + one);
    assert.ok(written.subarray(0, HEADER).every(v=>v === SENTINEL));
    assert.deepEqual([...new Float32Array(written.buffer, HEADER, 4)], [1, 2, 3, 1]);
    refuse('glVertex2i', [4, 5], -one - CANONICAL_STRIDE);
    refuse('reserveImmediate', [low + spare + one - 1, high, whole], -2);
    refuse('reserveImmediate', [start, high, one - 1], -one);
    refuse('glColor4fv', [low + spare - 15, high, 16], -2);
    refuse('glMultiTexCoord3fvARB', [GL.TEXTURE0, low + spare + one - 1, high, 12], -2);
    assert.equal(immediate.reserveImmediate(other, low + spare, high, one), -2);
    assert.equal(kernel.glGetFloatv(other, GL.CURRENT_COLOR, low + spare, high, 16), -2);
    assert.deepEqual(peerBytes, peerBefore);
    reserve(whole - 1);
    assert.deepEqual(actual.subarray(spare, spare + one), written);
    assert.deepEqual(actual.subarray(START, START + one), written);
    expected.set(written, spare);
    call('glVertex2i', [4, 5]);
    call('glVertex2i', [6, 7]);
    call('glVertex2i', [8, 9]);
    refuse('glEnd', [], -whole);
    reserve(whole);
    end(4, 'retry end at exactly the index limit');
    const finished = actual.slice(START, START + whole);
    call('glColor3ub', [5, 6, 7]);
    call('glBegin', [GL.POINTS]);
    refuse('glVertex2i', [0, 0], -one);
    call('glEnd', []);
    assert.deepEqual(actual.subarray(START, START + whole), finished);
    // Word ten is the existing context prefix's primitive, zero or mode plus one.
    const words = new Uint32Array(state.buffer, state.byteOffset, state.length / 4);
    words[10] = 11;
    refuse('glVertex2i', [2, 3], -1);
    refuse('glEnd', [], -1);
    words[10] = 0;
    owner.give(other);
    assert.equal(immediate.reserveImmediate(other, start, high, one), -1);
}

/** @param {Side} side */
function quadStripRetry(side){
    const { call, id, owner, immediate, actual, expected, begin, reserve, refuse, compare } = side;
    const order = HEADER + 5 * CANONICAL_STRIDE;
    const indices = [0, 1, 3, 0, 3, 2];
    const bytes = order + 4 * indices.length;
    assert.equal(owner.immediateBytes(GL.QUAD_STRIP, 5), bytes);
    for (const at of [START, 56003])
    {
        begin(GL.QUAD_STRIP, bytes - 1, at);
        for (let i = 0; i < 5; i++)
        {
            call('glColor3ub', [i, 255 - i, 17 * i]);
            call('glVertex3i', [i >> 1, i & 1, 10 + i]);
        }
        assert.equal(immediate.pendingImmediateBytes(id), bytes);
        refuse('glEnd', [], -bytes);
        reserve(bytes);
        assert.equal(immediate.pendingImmediateBytes(id), bytes);
        call('glEnd', []);
        assert.equal(immediate.pendingImmediateBytes(id), 0);
        if (at !== START)
        {
            // The old place retains just the five vertices, including the unpaired last one.
            expected.copyWithin(at + HEADER, START + HEADER, START + order);
        }
        compare(1, `five-vertex quad strip from ${at}`);
        const record = new DataView(actual.buffer, actual.byteOffset + START, bytes);
        assert.equal(record.getUint32(16, true), 5);
        assert.equal(record.getUint32(28, true), indices.length);
        indices.forEach((v, i)=>assert.equal(record.getUint32(order + 4 * i, true), v));
        checkCurrents(side);
    }
}

/** @param {Side} side */
function profiles({ owner, kernel, immediate, run }){
    for (const [profile, flags] of [[1, 0], [2, 1]])
    {
        const ref = createGlContext({ version: { major: 4, minor: 6, profile, flags }, run });
        const id = owner.create(4, 6, profile, flags, 0, 0);
        const methods = /** @type {Record<string, (...args: number[]) => void>} */ (
            /** @type {unknown} */ (ref));
        const calls = /** @type {[string, number[]][]} */ ([
            ['glBegin', [GL.TRIANGLES]], ['glColor4f', [1, 2, 3, 4]],
            ['glVertex4f', [4, 3, 2, 1]], ['glTexCoord2f', [0, 1]],
            ['glNormal3f', [2, 1, 0]], ['glEdgeFlag', [0]], ['glIndexi', [4]],
            ['glSecondaryColor3fEXT', [1, 2, 3]], ['glFogCoordfEXT', [2]],
            ['glMultiTexCoord4fARB', [GL.TEXTURE0, 1, 0, 0, 0]],
            ['glVertexAttrib4fARB', [2, 1, 0, 0, 0]], ['glEnd', []],
        ]);
        for (const [name, args] of calls)
        {
            methods[name](...args);
            assert.equal(immediate[name](id, ...args), 0);
            assert.equal(kernel.glGetError(id), ref.glGetError(), name);
        }
        owner.give(id);
        ref.destroy();
    }
}

for (const width of /** @type {const} */ ([4, 8]))
{
    test(`memory${width * 8} immediate calls, current values, records and ordering`, async()=>{
        const side = await setup(width);
        try
        {
            retries(side);
            quadStripRetry(side);
            profiles(side);
            families(side);
            packed(side);
            rectangles(side);
            stacks(side);
            arrays(side);
            seeded(side);
            assert.deepEqual(Object.keys(side.immediate).filter(k=>!side.covered.has(k)), []);
        }
        finally
        {
            side.close();
        }
    });
}
