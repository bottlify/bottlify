/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** OPENGL32's guest port and Cellar's linear memory use independent addresses. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { portOver } from '../../../memory/pointers.fixture.js';
import { roomy } from '../../../cache/testing.fixture.js';
import { createOpengl } from '../exports.js';
import { GL } from '../constants.js';
import { numbers } from './context.fixture.js';
import { openGlContexts } from './context.js';

const HIGH = 2 ** 32;
const SIZE = 1 << 16;
const OUT = 259;
const DATA = 773;
const NAMES = 1219;
const OFFSETS = 1277;
const REST = 1313;
const MARK = 0xa5;

/** @typedef {Awaited<ReturnType<typeof setup>>} Rig */

/** @param {4 | 8} width @param {number} high */
async function setup(width, high){
    const run = await createMemory({ memory: { hot: 64 << 20, reserve: high * HIGH } });
    assert.equal(run.address, high ? 'i64' : 'i32');
    const base = (width === 4 ? HIGH : 2 * HIGH) - SIZE;
    const expected = new Uint8Array(SIZE).fill(MARK);
    const guest = portOver(expected, {}, width, base);
    const gl = createOpengl({ run, guest, screen: ()=>({ width: 4, height: 4 }),
        holds: roomy.api.hold, exportAddress: ()=>0x70000000 });
    const table = /** @type {Record<string, { handler: (args: number[]) => number }>} */ (
        gl.table);
    /** @param {string} name @param {...number} args */
    const js = (name, ...args)=>table[name].handler(args);
    assert.equal(js('wglSetPixelFormat', 1, 1, 0), 1);
    const handle = js('wglCreateContext', 1);
    assert.ok(handle);
    assert.equal(js('wglMakeCurrent', 1, handle), 1);

    const owner = openGlContexts(run, undefined, 0, guest.pointerSize);
    const api = owner.state;
    const root = owner.stateRoot;
    assert.equal(api.guestPointerSize(root), width);
    assert.equal(api.selectGuest(root, width), -1);
    const id = owner.create(4, 6, 2, 0, 0, 0);
    const low = run.place(SIZE);
    const area = high ? run.place(HIGH, { reaching: true }) : 0;
    const at = low + high * HIGH;
    if (high)
    {
        assert.ok(area <= at && at + SIZE <= area + HIGH);
        run.reach(area, at - area, at - area + SIZE);
    }
    const memory = run.memory.buffer;
    const state = new Uint8Array(memory, owner.word(id) * 4, owner.bytes);
    const directory = new Uint8Array(memory, root * 4, owner.directoryBytes);
    const guard = new Uint8Array(memory, low, SIZE).fill(0xce);
    const actual = new Uint8Array(memory, at, SIZE);
    actual.set(expected);
    const view = new DataView(expected.buffer);

    /** @param {string} name @param {...number} args */
    const rust = (name, ...args)=>api[name](root, id, ...args);
    /** @param {number} offset @param {number} size */
    const grant = (offset, size)=>[low + offset, high, size];
    /** @param {string} name */
    function compare(name){
        assert.deepEqual(actual, expected, name);
        if (high)
        {
            assert.ok(guard.every(value=>value === 0xce), name);
        }
    }
    /** @param {string} name @param {number[]} args @param {number} [status] */
    function refuse(name, args, status = -2){
        const before = state.slice();
        const shared = directory.slice();
        for (let k = 0; k < 2; k++)
        {
            assert.equal(rust(name, ...args), status, name);
            assert.deepEqual(state, before, name);
            assert.deepEqual(directory, shared, name);
            compare(name);
        }
    }
    /** @param {string} name @param {number[]} args @param {number[]} [words]
     * @param {string} [method] @param {number} [count] */
    function call(name, args, words = args, method = name, count = 0){
        assert.equal(js(method, ...words), 0, method);
        assert.equal(rust(name, ...args), count, name);
        assert.equal(rust('glGetError'), js('glGetError'), name);
        compare(name);
    }
    /** @param {string} name @param {number[]} args @param {number} bytes
     * @param {number} [count] @param {string} [method] @param {number} [room] */
    function answer(name, args, bytes, count = 1, method = name, room = bytes){
        expected.fill(MARK, OUT - 3, OUT + 32);
        actual.fill(MARK, OUT - 3, OUT + 32);
        call(name, [...args, ...grant(OUT, room)], [...args, base + OUT], method, count);
    }
    /** @param {number} offset @param {number} bytes */
    function send(offset, bytes){
        actual.set(expected.subarray(offset, offset + bytes), offset);
    }
    // cold: one real DLL and one Rust owner for this pair of widths.
    return {
        width, base, low, high, state, api, root, directory, view, call, answer, send,
        rust, grant, refuse, compare,
        close(){
            assert.equal(js('wglDeleteContext', handle), 1);
            owner.give(id);
            assert.equal(api.selectGuest(root, width === 4 ? 8 : 4), -1);
            owner.close();
            if (area)
            {
                run.give(area);
            }
            run.give(low);
            run.close();
        },
    };
}

/** @param {number} value */
function split(value){
    return [value >>> 0, Math.floor(value / HIGH)];
}

/** @param {Rig} r */
function pointers(r){
    const { width, base, grant, refuse, answer, call, api, root, view, state } = r;
    const vertex = [GL.VERTEX_ARRAY_POINTER];
    const attr = [0, GL.VERTEX_ATTRIB_ARRAY_POINTER_ARB];
    const get = 'glGetPointerv';
    const generic = 'glGetVertexAttribPointervARB';
    const head = r.directory.slice();
    assert.equal(api.selectGuest(root, width === 4 ? 8 : 4), -1);
    assert.deepEqual(r.directory, head);
    const top = width === 4 ? 0 : -1;
    assert.equal(api.guestRange(root, -4, top, 4), 0);
    assert.equal(api.guestRange(root, -4, top, 5), -2);
    assert.equal(api.guestRange(root, 0, 0, 0), 0);
    assert.equal(api.guestRange(root, 0, 0, 1), -2);
    assert.equal(api.guestRange(root, 0, 1, 4), width === 4 ? -2 : 0);
    for (const [name, keys] of /** @type {[string, number[]][]} */ ([
        [get, vertex], [generic, attr], [get, [0x8244]], [get, [0x8245]],
    ]))
    {
        call(name, [...keys, 0, 0, 0], [...keys, 0]);
        refuse(name, [...keys, ...grant(OUT, width - 1)]);
        refuse(name, [...keys, state.byteOffset, 0, width]);
        refuse(name, [...keys, root * 4 - width + 1, 0, width]);
        answer(name, keys, width);
        assert.equal(view.getUint32(OUT, true), 0);
    }
    const pick = numbers(0x700204);
    for (let i = 0; i < 24; i++)
    {
        const pointer = i === 0 ? base + SIZE - 1 : base + pick(SIZE);
        const shape = [2 + pick(3), GL.FLOAT, pick(80)];
        call('glVertexPointer', [...shape, ...split(pointer)], [...shape, pointer]);
        if (i === 0)
        {
            refuse(get, [...vertex, ...grant(OUT, width - 1)]);
            answer(get, vertex, width);
            refuse(generic, [...attr, ...grant(OUT, width - 1)]);
        }
        answer(get, vertex, width, 1, get, 16);
        answer(generic, attr, width);
        answer('glGetVertexAttribPointerv', attr, width, 1, generic);
        answer('glGetInteger64i_v', [0x82d7, 0], 8);
    }
    if (width === 4)
    {
        refuse('glVertexPointer', [3, GL.FLOAT, 0, 35, 1]);
        refuse('glVertexAttribPointerARB', [3, 4, GL.FLOAT, 0, 0, 35, 1]);
        refuse('glVertexAttribIPointer', [6, 2, GL.INT, 0, 0, 1]);
        refuse('glVertexAttribLPointer', [7, 2, GL.DOUBLE, 0, 0, 1]);
        refuse('glInterleavedArrays', [0x2a23, 0, -3, 0]);
    }
    for (const flag of [0x100, 0x101])
    {
        const shape = [3, 4, GL.UNSIGNED_BYTE, flag, 8];
        const pointer = base + DATA;
        call('glVertexAttribPointerARB', [...shape, ...split(pointer)],
            [...shape, pointer]);
        answer('glGetVertexAttribivARB', [3, 0x886a], 4);
        answer(get, [GL.COLOR_ARRAY_POINTER], width);
    }
    call('glPushClientAttrib', [GL.CLIENT_VERTEX_ARRAY_BIT]);
    call('glInterleavedArrays', [0x2a23, 0, ...split(base + OUT)],
        [0x2a23, 0, base + OUT]);
    answer(get, vertex, width);
    answer(generic, [3, attr[1]], width);
    call('glPopClientAttrib', []);
    answer(get, vertex, width);
    refuse(generic, [3, attr[1], ...grant(OUT, width - 1)]);
    answer(generic, [3, attr[1]], width);
    answer(get, [GL.COLOR_ARRAY_POINTER], width);
    assert.equal(view.getUint32(OUT, true), (base + DATA) >>> 0);
    if (width === 8)
    {
        assert.equal(view.getUint32(OUT + 4, true), Math.floor((base + DATA) / HIGH));
    }
}

/** @param {Rig} r */
function vertexArrays(r){
    const { call, grant, view, base, width, answer } = r;
    call('glCreateVertexArrays', [1, ...grant(NAMES, 4)], [1, base + NAMES],
        'glCreateVertexArrays', 1);
    const vao = view.getUint32(NAMES, true);
    assert.ok(vao > 0);
    call('glBindVertexArray', [vao]);
    const a = base + DATA;
    const b = base + DATA + 16;
    call('glVertexAttribIPointer', [6, 2, GL.INT, 0, ...split(a)],
        [6, 2, GL.INT, 0, a]);
    call('glVertexAttribLPointer', [7, 2, GL.DOUBLE, 0, ...split(b)],
        [7, 2, GL.DOUBLE, 0, b]);
    call('glBindVertexArray', [0]);
    for (const index of [6, 7])
    {
        answer('glGetVertexArrayIndexed64iv', [vao, index, 0x82d7], 8);
        answer('glGetVertexAttribPointervARB', [index, 0x8645], width);
    }
    call('glBindVertexArray', [vao]);
    for (const index of [6, 7])
    {
        answer('glGetVertexAttribPointervARB', [index, 0x8645], width);
    }
    call('glBindVertexArray', [0]);
}

/** @param {Rig} r */
function arrays(r){
    const { call, rust, base, grant, width, answer, refuse, send, view, low, high } = r;
    const pick = numbers(719);
    const shape = [4, GL.UNSIGNED_BYTE, 8];
    const start = base + DATA + 3;
    call('glColorPointer', [...shape, ...split(start)], [...shape, start]);
    call('glEnableClientState', [GL.COLOR_ARRAY]);
    for (let k = 0; k < 64; k++)
    {
        view.setUint8(DATA + k, pick(256));
    }
    send(DATA, 64);
    const index = 3;
    const n = 3 + index * 8 + 4;
    const args = [index, ...split(base + DATA), low + DATA, high];
    assert.equal(rust('mappedArrayElementBytes', ...args), n);
    refuse('mappedArrayElement', [...args, n - 1], -5);
    refuse('mappedArrayElement', [index, ...split(start + 25), ...grant(DATA, n)]);
    refuse('mappedArrayElement', [index, ...split(start), r.root * 4, 0, 64]);
    call('mappedArrayElement', [...args, n], [index], 'glArrayElement');
    answer('glGetFloatv', [GL.CURRENT_COLOR], 16, 4);
    answer('glGetPointerv', [GL.COLOR_ARRAY_POINTER], width);

    const last = base + SIZE - 4;
    view.setUint32(SIZE - 4, 0x7f2080ff, true);
    send(SIZE - 4, 4);
    call('glColorPointer', [...shape, ...split(last)], [...shape, last]);
    call('mappedArrayElement', [0, ...split(last), ...grant(SIZE - 4, 4)], [0],
        'glArrayElement');
    answer('glGetFloatv', [GL.CURRENT_COLOR], 16, 4);
    if (width === 4)
    {
        refuse('mappedArrayElement', [1, ...split(last), ...grant(DATA, 12)]);
        call('glColorPointer', [...shape, -3, 0], [...shape, last + 1]);
        refuse('mappedArrayElement', [0, -3, 0, ...grant(DATA, 4)]);
    }
    call('glDisableClientState', [GL.COLOR_ARRAY]);
}

/** @param {Rig} r */
function buffers(r){
    const { base, width, grant, call, view, answer, refuse, send } = r;
    const generated = [2, ...grant(NAMES, 8)];
    call('glCreateBuffers', generated, [2, base + NAMES], 'glCreateBuffers', 2);
    const name = view.getUint32(NAMES, true);
    assert.ok(name > 0);
    call('glBindBufferARB', [GL.ARRAY_BUFFER, name]);
    const q = [GL.ARRAY_BUFFER, GL.BUFFER_MAP_POINTER];
    refuse('glGetBufferPointervARB', [...q, ...grant(OUT, width - 1)]);
    answer('glGetBufferPointervARB', q, width);
    answer('glGetBufferPointerv', q, width, 1, 'glGetBufferPointervARB');
    answer('glGetNamedBufferPointerv', [name, q[1]], width);
    call('glBindBufferARB', [GL.ARRAY_BUFFER, 0]);
    answer('glGetBufferPointervARB', q, width, 0);
    /** @param {number} at @param {number} value */
    function iptr(at, value){
        if (width === 4)
        {
            view.setInt32(at, value, true);
        }
        else
        {
            view.setBigInt64(at, BigInt(value), true);
        }
    }
    const names = grant(NAMES, 8);
    const offsets = grant(OFFSETS, 2 * width);
    const sizes = grant(REST, 2 * width);
    const src = [base + NAMES, base + OFFSETS, base + REST];
    const delta = width === 4 ? 0 : HIGH;
    iptr(OFFSETS, 256);
    iptr(OFFSETS + width, delta + 512);
    iptr(REST, 32);
    iptr(REST + width, delta + 64);
    send(OFFSETS, 2 * width);
    send(REST, 2 * width);
    const range = 'bindBuffersRangeGuest';
    const target = [GL.UNIFORM_BUFFER, 3, 2];
    refuse(range, [...target, ...names, ...offsets, ...grant(REST, 2 * width - 1)]);
    refuse(range, [...target, ...names, ...offsets, r.state.byteOffset, 0, 2 * width]);
    call(range, [...target, ...names, ...offsets, ...sizes], [...target, ...src],
        'glBindBuffersRange');
    for (const index of [3, 4])
    {
        answer('glGetInteger64i_v', [GL.UNIFORM_BUFFER_START, index], 8);
        answer('glGetInteger64i_v', [GL.UNIFORM_BUFFER_SIZE, index], 8);
    }
    iptr(REST, -1);
    iptr(REST + width, 288);
    send(REST, 2 * width);
    call(range, [...target, ...names, ...offsets, ...sizes], [...target, ...src],
        'glBindBuffersRange');
    answer('glGetInteger64i_v', [GL.UNIFORM_BUFFER_SIZE, 3], 8);
    answer('glGetInteger64i_v', [GL.UNIFORM_BUFFER_SIZE, 4], 8);
    const vertex = 'bindVertexBuffersGuest';
    const strides = grant(REST, 8);
    view.setInt32(REST, 12, true);
    view.setInt32(REST + 4, 20, true);
    send(REST, 8);
    refuse(vertex, [4, 2, ...names, ...grant(OFFSETS, 2 * width - 1), ...strides]);
    refuse(vertex, [4, 2, ...names, ...offsets, ...grant(REST, 7)]);
    call(vertex, [4, 2, ...names, ...offsets, ...strides], [4, 2, ...src],
        'glBindVertexBuffers');
    for (const index of [4, 5])
    {
        answer('glGetInteger64i_v', [0x82d7, index], 8);
        answer('glGetIntegeri_v', [0x82d8, index], 4);
        answer('glGetVertexAttribPointervARB', [index, 0x8645], width);
    }
    call(vertex, [4, 2, 0, 0, 0, ...offsets, ...strides], [4, 2, 0, 0, 0],
        'glBindVertexBuffers');
    answer('glGetVertexAttribPointervARB', [5, 0x8645], width);
}

test('two owners can select different process widths in the same memory64', async()=>{
    const run = await createMemory({ memory: { hot: 64 << 20, reserve: HIGH } });
    const first = openGlContexts(run, undefined, 0, 4);
    const second = openGlContexts(run, undefined, 0);
    const api = second.state;
    const root = second.stateRoot;
    const place = new Uint8Array(run.memory.buffer, root * 4, second.directoryBytes);
    const before = place.slice();
    assert.equal(api.guestPointerSize(root), 8);
    for (const bad of [0, 1, 2, 3, 5, 16, -1])
    {
        assert.equal(api.selectGuest(root, bad), -1);
        assert.deepEqual(place, before);
    }
    assert.equal(api.selectGuest(root, 8), 0);
    assert.equal(api.guestPointerSize(first.stateRoot), 4);
    assert.equal(api.guestPointerSize(root), 8);
    const at = run.place(16);
    const out = new Uint8Array(run.memory.buffer, at, 16);
    for (const owner of [first, second])
    {
        const id = owner.create(4, 6, 2, 0, 0, 0);
        out.fill(MARK);
        assert.equal(owner.immediate.glGetPointerv(id, 0x808e, at, 0, 16), 1);
        const wanted = new Uint8Array(16).fill(MARK);
        wanted.fill(0, 0, owner === first ? 4 : 8);
        assert.deepEqual(out, wanted);
        if (owner === second)
        {
            // The wasm ABI accepts exact words beyond the JS Number range.
            const hi = 0x200000;
            const lo = 0x12345679;
            assert.equal(api.glVertexPointer(root, id, 3, GL.FLOAT, 0, lo, hi), 0);
            const view = new DataView(wanted.buffer);
            view.setUint32(0, lo, true);
            view.setUint32(4, hi, true);
            assert.equal(api.glGetPointerv(root, id, 0x808e, at, 0, 8), 1);
            assert.deepEqual(out, wanted);
            out.fill(MARK);
            assert.equal(api.glGetInteger64i_v(root, id, 0x82d7, 0, at, 0, 8), 1);
            assert.deepEqual(out, wanted);
        }
        owner.give(id);
        owner.close();
    }
    run.give(at);
    run.close();
});

for (const high of [0, 1])
{
    for (const width of /** @type {const} */ ([4, 8]))
    {
        test(`GL guest${8 * width} with memory${high ? 64 : 32} grants`, async()=>{
            const rig = await setup(width, high);
            try
            {
                pointers(rig);
                vertexArrays(rig);
                arrays(rig);
                buffers(rig);
            }
            finally
            {
                rig.close();
            }
        });
    }
}
