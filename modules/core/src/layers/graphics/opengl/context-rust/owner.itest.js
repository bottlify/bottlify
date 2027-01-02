/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { rustModule } from '../../../../system/rust-module.js';
import { roomy } from '../../../cache/testing.fixture.js';
import { portOver } from '../../../memory/pointers.fixture.js';
import { parseProgram } from '../arb-program.js';
import { GL_COMMANDS } from '../commands.js';
import { compileShader } from '../context-glsl.js';
import { createOpengl } from '../exports.js';
import { linkProgram } from '../glsl-link.js';
import { createLight, createMaterial, lightVertex, normalMatrix } from '../lighting.js';
import { GL } from '../constants.js';
import { spirvFixture } from '../spirv-fixtures.js';
import { GL_CONTEXT_32, GL_CONTEXT_64 } from './context.bytes.js';
import { numbers } from './context.fixture.js';
import { openGlContexts } from './context.js';
import { HIGH, INPUT, setup } from './objects.fixture.js';
import { OPERATIONS } from './operations.fixture.js';
import { metadata } from './programs.fixture.js';

const SIZE = 65536;
const BLOCK = 8192;
const OUT = 16523;
const NIL = [0, 0, 0];
const ARRAY = GL.ARRAY_BUFFER;

/** @typedef {Awaited<ReturnType<typeof dll>>} Rig */

/** @param {number} high @param {4 | 8} width */
async function dll(high, width){
    const run = await createMemory({ memory: { hot: 64 << 20, reserve: high * HIGH } });
    assert.equal(run.address, high ? 'i64' : 'i32');
    const base = (width === 4 ? HIGH : 2 * HIGH) - SIZE;
    const expected = new Uint8Array(SIZE).fill(0xa5);
    const view = new DataView(expected.buffer);
    const guest = portOver(expected, {}, width, base);
    const gl = createOpengl({
        run, guest, screen: ()=>({ width: 4, height: 4 }), holds: roomy.api.hold,
        exportAddress: ()=>0x70000000, scratch: { allocate: ()=>base + BLOCK, free(){} },
    });
    const table = /** @type {Record<string, { handler: (args: number[]) => number }>} */ (
        gl.table);
    /** @param {string} name @param {...number} args */
    const js = (name, ...args)=>table[name].handler(args);
    assert.equal(js('wglSetPixelFormat', 1, 1, 0), 1);
    const handle = js('wglCreateContext', 1);
    assert.ok(handle);
    assert.equal(js('wglMakeCurrent', 1, handle), 1);

    const owner = openGlContexts(run, undefined, 1 << 20, width);
    const root = owner.stateRoot;
    const api = owner.engine;
    const next = /** @type {import('./context.js').Kernel} */ (/** @type {unknown} */ (
        rustModule(run.memory, GL_CONTEXT_32, GL_CONTEXT_64)));
    const id = owner.create(4, 6, 2, 0, 0, 0);
    const low = run.place(SIZE, { name: 'glwave' });
    const area = high ? run.place(HIGH, { reaching: true, name: 'glhigh' }) : 0;
    const at = low + high * HIGH;
    if (high)
    {
        assert.ok(area <= at && at + SIZE <= area + HIGH);
        run.reach(area, at - area, at - area + SIZE);
    }
    const memory = run.memory.buffer;
    const guard = new Uint8Array(memory, low, SIZE).fill(0xce);
    const actual = new Uint8Array(memory, at, SIZE);
    actual.set(expected);
    const state = new Uint8Array(memory, owner.word(id) * 4, owner.bytes);
    const directory = new Uint8Array(memory, root * 4, owner.directoryBytes);
    /** @param {string} name @param {...number} args */
    const rust = (name, ...args)=>api[name](root, id, ...args);
    /** @param {number} offset @param {number} size */
    const grant = (offset, size)=>[low + offset, high, size];
    /** @param {number} offset @param {Uint8Array} data */
    function send(offset, data){
        expected.set(data, offset);
        actual.set(data, offset);
    }
    /** @param {string} label */
    function compare(label){
        assert.deepEqual(actual, expected, label);
        if (high)
        {
            assert.ok(guard.every(v=>v === 0xce), label);
        }
    }
    /** @param {string} name @param {number[]} args @param {number} [status] */
    function refuse(name, args, status = -2){
        const before = state.slice();
        const shared = directory.slice();
        const output = actual.slice();
        for (const raw of [api, next])
        {
            assert.equal(raw[name](root, id, ...args), status, name);
            assert.deepEqual(state, before, name);
            assert.deepEqual(directory, shared, name);
            assert.deepEqual(actual, output, name);
        }
    }
    /** @param {string} name @param {number[]} args @param {number[]} [words]
     * @param {number} [answer] @param {string} [method] */
    function pair(name, args, words = args, answer = 0, method = name){
        assert.equal(js(method, ...words), 0, method);
        assert.equal(rust(name, ...args), answer, name);
        assert.equal(next.glGetError(root, id), js('glGetError'), name);
        compare(name);
    }
    // cold: one DLL, two Wasm imports of the same memory and one isolated guest.
    return {
        api, next, root, id, js, rust, pair, grant, send, compare, refuse, state,
        width, base, expected, actual, view,
        close(){
            assert.equal(js('wglDeleteContext', handle), 1);
            owner.give(id);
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

/** @param {Rig} r */
function windows(r){
    const { api, root, id, next, js, pair } = r;
    assert.equal(api.contextFormat(root, id, 1), 0);
    assert.equal(api.wglDrawable(root, 1, 31, 4, 4), 0);
    assert.equal(api.wglDrawable(root, 2, 31, 4, 4), 0);
    assert.equal(api.wglDrawable(root, 3, 32, 7, 9), 0);
    assert.equal(api.wglSetPixelFormat(root, 7, 1, 1), 1);
    assert.equal(next.wglGetPixelFormat(root, 7, 2), js('wglGetPixelFormat', 1));
    assert.equal(api.wglSelect(root, 7, id, 1, 3, 0), 0);
    assert.equal(api.wglLastError(root, 7), 2000);
    assert.equal(api.wglSetPixelFormat(root, 7, 3, 1), 1);
    assert.equal(api.wglSelect(root, 7, id, 1, 3, 0), 1);
    assert.equal(next.selectedDrawable(root, id, 1, 1), 7);
    assert.equal(next.selectedDrawable(root, id, 0, 0), 31);
    assert.equal(next.wglSelect(root, 8, id, 2, 1, 0), 0);
    assert.equal(api.wglLastError(root, 8), 170);
    assert.equal(api.wglLastError(root, 7), 2000);
    assert.equal(api.threadEnded(root, 8), 0);
    assert.equal(api.wglLastError(root, 8), 0);
    r.refuse('glPushName', [8, 0], -22);
    pair('glPushName', [8, 1], [8]);
    for (const mode of [0x1c02, 0x1c01, 0x1c00, 0x1c03])
    {
        pair('glRenderMode', [mode]);
        pair('glGetIntegerv', [0xc40, ...r.grant(OUT, 4)], [0xc40, r.base + OUT], 1);
    }
    assert.equal(api.putError(root, id, 0x501, 451), 0);
    assert.equal(next.errorCause(root, id, 1), 451);
    assert.equal(next.glGetError(root, id), 0x501);
    assert.equal(api.threadEnded(root, 7), 1);
}

/** @param {Rig} r */
function maps(r){
    const { pair, grant, refuse, base, width, rust, js, send, compare, next, root, id } = r;
    const pick = numbers(0x10ba71);
    pair('glGenBuffersARB', [1, ...grant(OUT, 4)], [1, base + OUT], 1);
    const name = r.view.getUint32(OUT, true);
    pair('glBindBufferARB', [ARRAY, name]);
    send(INPUT, Uint8Array.from({ length: 128 }, ()=>pick(256)));
    pair('glBufferDataARB', [ARRAY, 128, ...grant(INPUT, 128), GL.DYNAMIC_DRAW],
        [ARRAY, 128, base + INPUT, GL.DYNAMIC_DRAW]);
    const version = rust('storeVersion', name);
    assert.equal(version, 1);
    const token = rust('storesAsked', name, 1, 1);
    const pending = next.pixelDevice(root, token);
    assert.ok(pending > token);
    assert.equal(rust('storesAsked', ARRAY, 0, 0), pending);
    refuse('bufferStore', [name, pending, version, ...grant(OUT, 128)], -16);
    refuse('takeStore', [name, pending, version + 1, ...grant(INPUT, 128)], -17);
    refuse('takeStore', [name, pending, version, ...grant(INPUT, 127)]);
    assert.equal(rust('takeStore', name, pending, version, ...grant(INPUT, 128)), 1);
    refuse('takeStore', [name, pending, version, ...grant(INPUT, 128)], -17);
    const data = new Uint32Array([52, 32, ARRAY, 2, 7, 1, 0x4030201, 0x8070605]);
    send(1024, new Uint8Array(data.buffer));
    refuse('uploadRing', grant(1024, 28));
    pair('uploadRing', grant(1024, 32), [ARRAY, 2, 7, base + 1048], 0, 'glBufferSubDataARB');
    pair('glGetNamedBufferSubData', [name, 0, 0, 128, ...grant(OUT, 128)],
        [name, 0, 128, base + OUT], 128);
    for (let k = 0; k < 12; k++)
    {
        const offset = 1 + pick(70);
        const length = 8 + pick(32);
        const start = BLOCK + offset % 64;
        const p = base + start;
        const split = [p >>> 0, Math.floor(p / HIGH)];
        const lease = [...split, ...grant(start, length)];
        const args = [ARRAY, offset, length, k % 2 ? 3 : 18];
        if (!k)
        {
            refuse('glMapBufferRange', [...args, 0, 0, ...NIL], -19);
            refuse('glMapBufferRange', [...args, ...split, ...grant(start, length - 1)]);
            refuse('glMapBufferRange', [...args, ...split, root * 4, 0, length]);
            const skewed = [split[0] + 1, split[1], ...grant(start, length)];
            refuse('glMapBufferRange', [...args, ...skewed]);
        }
        assert.equal(js('glMapBufferRange', ...args), p);
        assert.equal(rust('glMapBufferRange', ...args, ...lease), 1);
        compare('mapped bytes');
        if (!k)
        {
            refuse('glGetBufferPointervARB', [ARRAY, 0x88bd, ...grant(start, width)]);
            refuse('glUnmapBufferARB', [ARRAY, ...split, ...grant(start + 1, length)]);
            pair('glMapBufferRange', [...args, ...lease], args);
        }
        pair('glGetBufferPointervARB', [ARRAY, 0x88bd, ...grant(OUT, width)],
            [ARRAY, 0x88bd, base + OUT], 1);
        for (const q of [0x88bb, 0x88bc, 0x911f, 0x9120, 0x9121])
        {
            pair('glGetBufferParameterivARB', [ARRAY, q, ...grant(OUT, 4)],
                [ARRAY, q, base + OUT], 1);
        }
        send(start, Uint8Array.from({ length }, ()=>pick(256)));
        if (!(k % 2))
        {
            pair('glFlushMappedBufferRange', [ARRAY, 2, 5, ...lease], [ARRAY, 2, 5]);
        }
        assert.equal(next.glUnmapNamedBuffer(root, id, name, ...lease),
            js('glUnmapBufferARB', ARRAY));
        pair('glGetNamedBufferSubData', [name, 0, 0, 128, ...grant(OUT, 128)],
            [ARRAY, 0, 128, base + OUT], 128, 'glGetBufferSubDataARB');
        pair('glGetBufferPointervARB', [ARRAY, 0x88bd, ...grant(OUT, width)],
            [ARRAY, 0x88bd, base + OUT], 1);
    }
    return name;
}

/** @param {Rig} r */
function persistent(r){
    const { rust, js, pair, grant, send, base, refuse, compare } = r;
    pair('glCreateBuffers', [1, ...grant(OUT, 4)], [1, base + OUT], 1);
    const name = r.view.getUint32(OUT, true);
    pair('glNamedBufferStorage', [name, 32, ...grant(INPUT, 32), 0x1c3],
        [name, 32, base + INPUT, 0x1c3]);
    const pointer = base + BLOCK + 4;
    const lease = [pointer >>> 0, Math.floor(pointer / HIGH), ...grant(BLOCK + 4, 20)];
    assert.equal(js('glMapNamedBufferRange', name, 4, 20, 0xc3), pointer);
    assert.equal(rust('glMapNamedBufferRange', name, 4, 20, 0xc3, ...lease), 1);
    compare('persistent map');
    send(BLOCK + 7, Uint8Array.of(12, 21, 33, 54));
    const read = [name, 0, 0, 32, ...grant(OUT, 32)];
    refuse('glGetNamedBufferSubData', read, -19);
    assert.equal(rust('dirtyBuffer'), name);
    const token = rust('storesAsked', name, 1, 1);
    assert.equal(r.next.pixelDevice(r.root, token), -19);
    assert.equal(rust('storesAsked', name, 1, 1), token);
    refuse('refreshBufferMap', [name, ...lease.slice(0, -1), 19]);
    assert.equal(rust('refreshBufferMap', name, ...lease), 0);
    assert.equal(rust('dirtyBuffer'), 0);
    const version = rust('storeVersion', name);
    assert.equal(rust('refreshBufferMap', name, ...lease), 0);
    assert.equal(rust('storeVersion', name), version);
    pair('glGetNamedBufferSubData', read, [name, 0, 32, base + OUT], 32);
    const device = r.next.pixelDevice(r.root, token);
    assert.ok(device > token);
    refuse('glGetNamedBufferSubData', read, -16);
    assert.equal(r.api.pixelSupply(r.root, device, ...grant(OUT, 31)), -2);
    assert.equal(r.api.pixelSupply(r.root, device, ...grant(OUT, 32)), 1);
    compare('persistent device reply');
    send(INPUT, Uint8Array.of(65, 66, 67, 68, 69, 70));
    for (const x of [1, 21])
    {
        pair('glNamedBufferSubData', [name, x, 0, 6, ...grant(INPUT, 6)],
            [name, x, 6, base + INPUT]);
    }
    const clear = 'glClearNamedBufferSubData';
    const args = [name, GL.RGBA8, 0, 16, GL.RGBA, GL.UNSIGNED_BYTE];
    refuse(clear, [...args, ...grant(INPUT, 3)]);
    pair(clear, [...args, ...grant(INPUT, 4)], [...args, base + INPUT]);
    args[2] = 3;
    pair(clear, [...args, ...NIL], [...args, 0]);
    assert.equal(rust('glUnmapNamedBuffer', name, ...lease), js('glUnmapNamedBuffer', name));
    pair('glGetNamedBufferSubData', read, [name, 0, 32, base + OUT], 32);
}

/** @param {Rig} r */
function assembly(r){
    const { rust, pair, grant, send, base, refuse } = r;
    const target = 0x8620;
    pair('glGenProgramsARB', [1, ...grant(OUT, 4)], [1, base + OUT], 1);
    const name = r.view.getUint32(OUT, true);
    assert.equal(rust('glIsProgramARB', name), r.js('glIsProgramARB', name));
    pair('glBindProgramARB', [target, name]);
    assert.equal(rust('glIsProgramARB', name), r.js('glIsProgramARB', name));
    const pick = numbers(0x10a4b);
    for (const kind of ['Local', 'Env'])
    {
        const get = `glGetProgram${kind}ParameterfvARB`;
        for (let k = 0; k < 8; k++)
        {
            const index = pick(kind === 'Env' ? 96 : 256);
            const values = Float32Array.from({ length: 4 }, ()=>pick(700) / 37);
            send(INPUT, new Uint8Array(values.buffer));
            pair(`glProgram${kind}Parameter4fARB`, [target, index, ...values],
                [target, index, base + INPUT], 0, `glProgram${kind}Parameter4fvARB`);
            pair(get, [target, index, ...grant(OUT, 16)], [target, index, base + OUT], 4);
        }
        const put = `glProgram${kind}Parameter4dvARB`;
        const read = `glGetProgram${kind}ParameterdvARB`;
        const doubles = Float64Array.of(1 / 7, -0.75, 43.125, -1 / 3);
        send(INPUT, new Uint8Array(doubles.buffer));
        refuse(put, [target, 1, ...grant(INPUT, 31)]);
        pair(put, [target, 1, ...grant(INPUT, 32)], [target, 1, base + INPUT]);
        refuse(read, [target, 1, ...grant(OUT, 31)]);
        pair(read, [target, 1, ...grant(OUT, 32)], [target, 1, base + OUT], 4);
    }
    const text = '!!ARBvp1.0\nMOV result.position, vertex.position;\nEND';
    const parsed = parseProgram(text);
    assert.ok(!('error' in parsed));
    const c = parsed.counts;
    const counts = [c.instructions, c.temporaries, c.parameters, c.attribs,
        c.addressRegisters, c.alu, c.tex];
    const src = new TextEncoder().encode(text);
    send(INPUT, src);
    send(1024, new Uint8Array(new Uint32Array(counts).buffer));
    const load = 'glProgramStringARB';
    const args = [target, 0x8875, ...grant(INPUT, src.length), src.length];
    const ticket = rust('assemblyInput', target, 0);
    const serial = rust('assemblyInput', target, 1);
    refuse(load, [...args, 0, 0, 0, 0, ...NIL], -20);
    refuse(load, [...args, ticket, serial + 1, 41, 0, ...grant(1024, 28)], -17);
    refuse(load, [...args, ticket, serial, 41, 0, ...grant(1024, 27)]);
    pair(load, [...args, ticket, serial, 41, 0, ...grant(1024, 28)],
        [target, 0x8875, src.length, base + INPUT]);
    refuse(load, [...args, ticket, serial, 41, 0, ...grant(1024, 28)], -17);
    const bad = parseProgram('!');
    assert.ok('error' in bad);
    const log = new TextEncoder().encode(bad.error.message);
    send(INPUT, new Uint8Array([33]));
    send(1024, log);
    pair(load, [target, 0x8875, ...grant(INPUT, 1), 1, ticket + 1, serial,
        0, bad.error.position, ...grant(1024, log.length)], [target, 0x8875, 1, base + INPUT]);
    pair('glGetIntegerv', [0x864b, ...grant(OUT, 4)], [0x864b, base + OUT], 1);
    for (const q of [0x8627, 0x8876, 0x8677, 0x88a0, 0x88a1, 0x88b4, 0x88b5])
    {
        pair('glGetProgramivARB', [target, q, ...grant(OUT, 4)], [target, q, base + OUT], 1);
    }
    pair('glGetProgramStringARB', [target, 0x8628, ...grant(OUT, src.length)],
        [target, 0x8628, base + OUT], src.length);
}

/** @param {Rig} r */
function callbacks(r){
    const { rust, send, refuse, grant, actual, pair } = r;
    pair('glEnable', [0x92e0]);
    send(INPUT, new Uint8Array([65, 66, 67]));
    const header = [0x824a, 0x8251, 77, 0x9146];
    const args = [...header, ...grant(INPUT, 3), 3];
    assert.equal(rust('glDebugMessageCallback', 17, 0, 22, 0), 0);
    refuse('glDebugMessageInsert', [...args, ...NIL], -21);
    refuse('glDebugMessageInsert', [...args, ...grant(OUT, 39)]);
    refuse('glDebugMessageInsert', [...args, ...grant(INPUT - 1, 40)]);
    assert.equal(rust('glDebugMessageInsert', ...args, ...grant(OUT, 40)), 40);
    const bytes = new Uint8Array(40);
    bytes.set(new Uint8Array(new Uint32Array([17, 0, 22, 0, ...header, 4]).buffer));
    bytes.set([65, 66, 67], 36);
    assert.deepEqual(actual.slice(OUT, OUT + 40), bytes);
    assert.equal(rust('glDebugMessageCallback', 0, 0, 0, 0), 0);
    assert.equal(rust('glDebugMessageInsert', ...args, ...NIL), 0);
    refuse('glGetDebugMessageLog', [1, 4, ...grant(OUT, 23)]);
    assert.equal(rust('glGetDebugMessageLog', 1, 3, ...grant(OUT, 24)), 0);
    assert.equal(rust('glGetDebugMessageLog', 1, 4, ...grant(OUT, 24)), 1);
    assert.deepEqual(actual.slice(OUT, OUT + 24), bytes.slice(16));
    assert.equal(rust('glGetDebugMessageLog', 1, 4, ...NIL), 0);
}

/** @param {number} high */
async function evaluators(high){
    const rig = await setup(high);
    const a = rig.context(2, true);
    const { owner, input, low, send } = rig;
    const { id, js, reserve, call, compare, error, clear } = a;
    const api = owner.engine;
    /** @param {string} method @param {number[]} args @param {number[]} [values] */
    function run(method, args, values){
        const params = [...args];
        if (values)
        {
            values.forEach((v, i)=>input.setFloat32(i * 4, v, true));
            send();
            params.push(low + INPUT, high, values.length * 4);
        }
        js[method](...args, ...(values ? [values] : []));
        assert.equal(api[method](owner.stateRoot, id, ...params), 0, method);
        error(method);
    }
    const pick = numbers(0x10e4a1);
    try
    {
        for (const q of [0xd97, 0xd90, 0xd95, 0xdb7, 0xd80])
        {
            call('glEnable', [q]);
        }
        run('glMapGrid1f', [4, 0, 1]);
        run('glMapGrid2f', [2, 0, 1, 2, 0, 1]);
        run('glMap2f', [0xdb7, 0, 1, 6, 2, 0, 1, 3, 2],
            [0, 0, 0, 0, 2, 0, 2, 0, 0, 2, 2, 0]);
        for (let k = 0; k < 10; k++)
        {
            clear();
            run('glMap1f', [0xd97, 0, 1, 3, 3],
                Array.from({ length: 9 }, ()=>pick(16) - 8));
            run('glMap1f', [0xd90, 0, 1, 4, 2], [1, 0, 0, 1, 0, 0, 1, 1]);
            run('glMap1f', [0xd95, 0, 1, 3, 1], [1, 2, 3]);
            call('glNewList', [1, GL.COMPILE]);
            call('glBegin', [GL.POINTS]);
            run('glEvalPoint1', [pick(5)]);
            run('glEvalCoord1f', [pick(9) / 8]);
            run('glEvalPoint2', [1, 1]);
            run('glEvalCoord2f', [0.25, 0.75]);
            call('glEnd', []);
            run('glEvalMesh1', [GL.LINE, 0, 4]);
            run('glEvalMesh2', [GL.FILL, 0, 2, 0, 2]);
            call('glEndList', []);
            const bytes = owner.immediateBytes(GL.POINTS, 4)
                + owner.immediateBytes(GL.LINE_STRIP, 5)
                + 2 * owner.immediateBytes(GL.QUAD_STRIP, 6);
            if (!k)
            {
                a.refuse('glCallList', [1], -bytes);
                reserve(bytes - 1);
                a.refuse('glCallList', [1], -bytes);
            }
            reserve(bytes);
            call('glCallList', [1]);
            assert.equal(a.rust('listBytes'), bytes);
            assert.equal(compare(), bytes);
            a.check(GL.CURRENT_COLOR, GL.CURRENT_NORMAL, GL.CURRENT_TEXTURE_COORDS);
        }
        run('glEvalMesh1', [GL.FILL, 0, 2]);
        clear();
        lighting(rig, a);
        checkPipeline(rig, a);
        subroutines(rig, a);
        inventory(rig, a);
    }
    finally
    {
        a.close();
        rig.close();
    }
}

// The producer owns the parser. Build a sparse result including holes in both
// the default uniform locations and the subroutine function indices.
/** @param {Rig} r */
function reflection(r){
    const { rust, grant, send, refuse, next, root, actual } = r;
    const utf8 = new TextEncoder();
    const names = ['table[1][0]', 'data[0].tint', 'one', 'five', 'op'];
    const ticket = rust('programTicket');
    const words = 18 + 20 * names.length + 3;
    const bytes = new Uint8Array(words * 4 + names.join('').length + 8);
    const view = new DataView(bytes.buffer);
    /** @param {number} offset @param {number[]} values */
    const put = (offset, values)=>values.forEach((v, k)=>view.setUint32(offset + k * 4, v, true));
    put(0, [0x474c4c01, bytes.length, ticket, 47, 32, names.length, 3, 1, 1, 1]);
    let cursor = words * 4;
    for (const [k, name] of names.entries())
    {
        const kind = k < 2 ? 0x92e1 : k < 4 ? 0x92ed : 0x92f3;
        const location = [11, 12, 1, 5, 0][k];
        put(72 + k * 80, [kind, cursor, name.length, k < 2 ? GL.FLOAT : 0, k ? 1 : 2,
            location, 32, -1, 0, 0, 0, 0, -1, k === 4 ? 2 : 0, k === 1 ? 2 : 0]);
        bytes.set(utf8.encode(name), cursor);
        cursor += name.length;
    }
    put(cursor, [1, 5]);
    const stage = 0x91b9;
    const create = 'glCreateShaderProgramv';
    const args = [stage, 1, ...grant(INPUT, 4), ticket, ...grant(2048, bytes.length),
        bytes.length, ...NIL, 0];
    send(INPUT, new Uint8Array(4));
    send(2048, bytes);
    refuse(create, [stage, 1, ...grant(INPUT, 4), 0, ...NIL, 0, ...NIL, 0], -20);
    refuse(create, args);
    put(72 + 80 + 20, [27]);
    put(cursor, [1, 6]);
    send(2048, bytes);
    refuse(create, args);
    put(cursor, [1, 5]);
    send(2048, bytes);
    const p = rust(create, ...args);
    assert.ok(p > 0);
    assert.equal(rust('glUseProgram', p), 0);
    for (const [name, location] of /** @type {[string, number][]} */ ([
        ['table[1]', 11], ['table[1][0]', 11], ['table[1][1]', 12],
        ['table[1][2]', -1], ['data[0].tint', 27], ['data.tint', -1],
    ]))
    {
        send(INPUT, utf8.encode(name));
        assert.equal(rust('glGetUniformLocation', p, ...grant(INPUT, name.length),
            name.length), location + 1, name);
    }
    send(INPUT, utf8.encode('five'));
    assert.equal(rust('glGetSubroutineIndex', p, stage, ...grant(INPUT, 4), 4), 6);
    const values = Float32Array.of(3.75, -1.5, 23.125);
    send(INPUT, new Uint8Array(values.buffer));
    refuse('glUniform1fv', [11, 2, ...grant(INPUT, 7)]);
    assert.equal(rust('glUniform1fv', 11, 2, ...grant(INPUT, 8)), 0);
    assert.equal(rust('glProgramUniform1f', p, 27, values[2]), 0);
    assert.equal(rust('glGetError'), 0);
    for (const gap of [0, 10, 13, 26, 28])
    {
        assert.equal(rust('glUniform1f', gap, 91), 0);
        assert.equal(rust('glGetError'), GL.INVALID_OPERATION);
    }
    for (const [i, location] of [11, 12, 27].entries())
    {
        assert.equal(rust('glGetUniformfv', p, location, ...grant(OUT + 4 * i, 4)), 1);
    }
    assert.deepEqual(actual.slice(OUT, OUT + 12), new Uint8Array(values.buffer));
    const query = [p, stage, 0, 0x8e4b];
    refuse('glGetActiveSubroutineUniformiv', [...query, ...grant(OUT, 7)]);
    assert.equal(rust('glGetActiveSubroutineUniformiv', ...query, ...grant(OUT, 8)), 2);
    assert.deepEqual(actual.slice(OUT, OUT + 8), bytes.slice(cursor));
    const data = new DataView(actual.buffer, actual.byteOffset, SIZE);
    for (const choice of [5, 3])
    {
        send(INPUT, new Uint8Array(new Uint32Array([choice]).buffer));
        assert.equal(rust('glUniformSubroutinesuiv', stage, 1, ...grant(INPUT, 4)), 0);
        assert.equal(rust('glGetError'), choice === 3 ? GL.INVALID_VALUE : 0);
        assert.equal(rust('glGetUniformSubroutineuiv', stage, 0, ...grant(OUT, 4)), 1);
        assert.equal(data.getUint32(OUT, true), 5);
    }
    const grid = [2, 4, 8];
    const dispatch = 'glDispatchCompute';
    const n = rust(dispatch, ...grid, ...NIL);
    assert.ok(n > 128 && n <= SIZE - OUT);
    refuse(dispatch, [...grid, ...grant(OUT, n - 1)]);
    assert.equal(rust(dispatch, ...grid, ...grant(OUT, n)), n);
    const seq = next.commandInfo(root, 0, 0);
    assert.ok(seq > 0);
    const exe = rust('programIdentity', p, 1);
    assert.equal(next.commandInfo(root, seq, 8), exe);
    assert.equal(next.commandInfo(root, seq, 12), seq - 1);
    assert.equal(next.commandInfo(root, seq, 6), 20);
    assert.equal(next.waitPlayed(root, seq), -15);
    const record = actual.slice(OUT, OUT + n);
    assert.equal(next.readCommand(root, seq, 0, 128, ...grant(OUT, 128)), -2);
    assert.equal(next.readCommand(root, seq, n - 1, 2, ...grant(INPUT, 2)), -2);
    assert.equal(next.readCommand(root, seq, 0, 128, ...grant(INPUT, 128)), 128);
    assert.deepEqual(actual.slice(INPUT, INPUT + 128), record.slice(0, 128));
    assert.deepEqual(grid.map((_, i)=>data.getUint32(OUT + 60 + i * 4, true)), grid);
    const control = OUT + data.getUint32(OUT + 56, true);
    const link = OUT + data.getUint32(control + 24, true);
    const copied = link + data.getUint32(link + 24, true);
    assert.equal(data.getUint32(copied + 72 + 4 * 80 + 56, true), 6);
    assert.equal(rust('glUseProgram', 0), 0);
    assert.equal(rust('glDeleteProgram', p), 0);
    assert.equal(next.commandHolds(root, exe), 1);
    assert.deepEqual(actual.slice(OUT, OUT + n), record);
    assert.equal(next.imagePlayed(root, seq), 1);
    assert.equal(next.readCommand(root, seq, 0, 128, ...grant(INPUT, 128)), -17);
    assert.equal(next.waitPlayed(root, seq), 0);
    assert.equal(next.commandHolds(root, exe), 0);
    assert.equal(next.imagePlayed(root, seq), -17);
}

for (const high of [0, 1])
{
    test(`owner evaluator lists, memory${high ? 64 : 32}`, async()=>{
        await evaluators(high);
    });
    for (const width of /** @type {const} */ ([4, 8]))
    {
        test(`OPENGL32 owner, memory${high ? 64 : 32}, guest${8 * width}`, async()=>{
            const r = await dll(high, width);
            try
            {
                windows(r);
                const store = maps(r);
                persistent(r);
                assembly(r);
                namedObjects(r);
                routines(r);
                binaries(r);
                callbacks(r);
                reflection(r);
                feedback(r, store);
            }
            finally
            {
                r.close();
            }
        });
    }
}

/** @typedef {Awaited<ReturnType<typeof setup>>} Capture */
/** @typedef {ReturnType<Capture['context']>} Side */

/** @param {Capture} rig @param {Side} a */
function lighting(rig, a){
    const { owner, low, high, actual } = rig;
    const { id, call } = a;
    const api = owner.engine;
    const root = owner.stateRoot;
    const dst = low + OUT;
    const view = new DataView(actual.buffer, actual.byteOffset + OUT, 104);
    const pick = numbers(0x10ee);
    call('glEnable', [GL.LIGHTING]);
    call('glEnable', [GL.LIGHT0]);
    call('glEnable', [GL.NORMALIZE]);
    call('glEnable', [GL.TEXTURE_GEN_S]);
    call('glEnable', [GL.TEXTURE_GEN_T]);
    call('glScalef', [2, 4, 8]);
    const m = [2, 0, 0, 0, 0, 4, 0, 0, 0, 0, 8, 0, 0, 0, 0, 1];
    const expected = new Float32Array(normalMatrix(m));
    assert.equal(api.builtinMatrix(root, id, 19, 0, dst, high, 36), 9);
    assert.deepEqual(actual.slice(OUT, OUT + 36), new Uint8Array(expected.buffer));
    for (let k = 0; k < 10; k++)
    {
        const x = pick(16);
        const y = pick(16);
        const before = a.state.slice();
        const bytes = actual.slice();
        assert.equal(api.generatedVertex(root, id, 0, x, y, 0, 1, dst, high, 103), -2);
        assert.deepEqual(actual, bytes);
        assert.equal(api.generatedVertex(root, id, 0, x, y, 0, 1, dst, high, 104), 104);
        assert.deepEqual(a.state, before);
        const lit = lightVertex({
            position: [2 * x, 4 * y, 0, 1], normal: [0, 0, 1], material: createMaterial(),
            model: { ambient: [0.2, 0.2, 0.2, 1], localViewer: false, separateSpecular: false },
            lights: [createLight(0)],
        });
        assert.deepEqual(actual.slice(OUT, OUT + 16),
            new Uint8Array(Float32Array.from(lit.primary).buffer));
        assert.equal(view.getFloat32(88, true), 2 * x);
        assert.equal(view.getFloat32(92, true), 4 * y);
    }
}

/** @param {Capture} rig @param {Side} a */
function checkPipeline(rig, a){
    const { low, high, owner, actual } = rig;
    const { js, id } = a;
    const api = owner.engine;
    /** @param {string} method @param {...number} args */
    const raw = (method, ...args)=>api[method](owner.stateRoot, id, ...args);
    const text = '#version 330\nuniform vec4 tint; out vec4 c; void main(){ c = tint; }';
    const unit = compileShader([text], 'fragment');
    assert.ok(unit.unit, unit.log);
    const linked = linkProgram({ vertex: [], fragment: [unit.unit], attribBindings: new Map() });
    assert.ok(linked.ok, linked.log);
    const ticket = raw('programTicket');
    const blob = metadata(api, linked.program, ticket);
    const utf8 = new TextEncoder();
    const log = utf8.encode(unit.log + linked.log);
    const src = new Uint8Array(4 + text.length);
    new DataView(src.buffer).setUint32(0, text.length, true);
    src.set(utf8.encode(text), 4);
    actual.set(src, INPUT);
    actual.set(blob, 2048);
    actual.set(log, 12000);
    const stage = GL.FRAGMENT_SHADER;
    const p = raw('glCreateShaderProgramv', stage, 1, low + INPUT, high, src.length, ticket,
        low + 2048, high, blob.length, blob.length, low + 12000, high, log.length, log.length);
    assert.equal(p, js.glCreateShaderProgramv(stage, [text]));
    assert.ok(p > 0);
    const dst = low + OUT;
    assert.equal(raw('pipelineNames', 1, 0, dst, high, 4), 1);
    const view = new DataView(actual.buffer, actual.byteOffset + OUT, 256);
    const name = view.getUint32(0, true);
    assert.deepEqual([name], js.genProgramPipelines(1, false));
    assert.equal(raw('pipelineStages', name, 2, p, 0), 0);
    js.glUseProgramStages(name, 2, p);
    const validate = 'glValidateProgramPipeline';
    const key = Array.from({ length: 4 }, (_, i)=>raw('validationInput', name, i));
    const before = a.state.slice();
    assert.equal(raw(validate, name, 0, 0, 0, 0, 0, ...NIL, 0), -20);
    assert.equal(raw(validate, name, ...key, 1, dst, high, 4, 3), -2);
    assert.deepEqual(a.state, before);
    js[validate](name);
    const result = js.glGetProgramPipelineiv(name, GL.VALIDATE_STATUS);
    assert.ok(Array.isArray(result));
    const message = utf8.encode(String(js.glGetProgramPipelineInfoLog(name)));
    actual.set(message, INPUT);
    assert.equal(raw(validate, name, ...key, result[0], low + INPUT, high,
        message.length, message.length), 0);
    assert.equal(raw('pipelineGet', name, GL.VALIDATE_STATUS, dst, high, 4), 1);
    assert.deepEqual([view.getInt32(0, true)], result);
    assert.equal(raw('glGetProgramPipelineInfoLog', name, 256, dst, high, 256), message.length);
    assert.deepEqual(actual.slice(OUT, OUT + message.length), message);
    assert.equal(view.getUint8(message.length), 0);
    assert.equal(raw('pipelineStages', name, 2, 0, 0), 0);
    js.glUseProgramStages(name, 2, 0);
    assert.equal(raw(validate, name, ...key, 1, ...NIL, 0), -17);
    a.error(validate);
}

/** @param {Rig} r */
function namedObjects(r){
    const { pair, grant, base, view, refuse } = r;
    /** @param {string} kind */
    function create(kind){
        pair('glCreate' + kind, [1, ...grant(OUT, 4)], [1, base + OUT], 1);
        const name = view.getUint32(OUT, true);
        assert.ok(name);
        return name;
    }
    /** @param {string} method @param {...number} args */
    function read(method, ...args){
        refuse(method, [...args, ...grant(OUT, 3)]);
        pair(method, [...args, ...grant(OUT, 4)], [...args, base + OUT], 1);
        return view.getUint32(OUT, true);
    }
    const fb = create('Framebuffers');
    const rb = create('Renderbuffers');
    pair('glNamedRenderbufferStorage', [rb, GL.RGBA8, 3, 5]);
    pair('glNamedFramebufferRenderbuffer', [fb, GL.COLOR_ATTACHMENT0, GL.RENDERBUFFER, rb]);
    const query = 'glGetNamedFramebufferAttachmentParameteriv';
    assert.equal(read(query, fb, GL.COLOR_ATTACHMENT0, 0x8cd1), rb);
    assert.equal(read('glGetNamedRenderbufferParameteriv', rb, 0x8d42), 3);
    const vao = create('VertexArrays');
    pair('glVertexArrayAttribFormat', [vao, 6, 3, GL.FLOAT, 0, 8]);
    pair('glVertexArrayAttribBinding', [vao, 6, 2]);
    pair('glEnableVertexArrayAttrib', [vao, 6]);
    assert.equal(read('glGetVertexArrayIndexediv', vao, 6, 0x8622), 1);
    for (const q of [0x8ca6, 0x8ca7, 0x85b5])
    {
        assert.equal(read('glGetIntegerv', q), 0);
    }
    const clear = 'glClearNamedFramebufferfv';
    const args = [fb, 0x1800, 0, ...grant(INPUT, 16)];
    const values = new Uint8Array(new Float32Array([0.75, 0.125, 1, 0]).buffer);
    r.send(INPUT, values);
    const size = r.rust(clear, ...args, ...NIL);
    assert.ok(size > 128 && size <= SIZE - OUT);
    refuse(clear, [...args, ...grant(OUT, size - 1)]);
    refuse(clear, [...args, ...grant(INPUT, size)]);
    assert.equal(r.rust(clear, ...args, ...grant(OUT, size)), size);
    const seq = r.next.commandInfo(r.root, 0, 0);
    const data = new DataView(r.actual.buffer, r.actual.byteOffset + OUT, size);
    assert.equal(data.getUint32(32, true), r.rust('framebufferNamed', fb));
    assert.equal(data.getUint32(64, true), GL.FLOAT);
    assert.deepEqual(r.actual.slice(OUT + 72, OUT + 88), values);
    assert.equal(r.next.imagePlayed(r.root, seq), 1);
    r.actual.set(r.expected.subarray(OUT, OUT + size), OUT);
    assert.equal(read('glGetIntegerv', 0x8ca6), 0);
    bindings(r);
}

/** @param {Rig} r */
function bindings(r){
    const { send, rust, js, pair, grant, refuse, base } = r;
    const block = new Uint32Array(306 + 144);
    const source = new Uint8Array(block.buffer);
    const old = 4096;
    block[2] = 2;
    block[3] = 1;
    block[24] = 3;
    block.set([1, 3, GL.FLOAT, 16, 40], 306);
    block[306 + 17 * 8] = 1;
    send(INPUT, source);
    send(old, new Uint8Array(576));
    const args = [...grant(INPUT, source.length), ...grant(old, 576)];
    refuse('takeBound', args, -17);
    block[306 + 17 * 8] = 0;
    send(INPUT, source);
    refuse('takeBound', [...grant(INPUT, source.length), ...grant(INPUT, 576)]);
    refuse('takeBound', [...grant(INPUT, source.length - 1), ...grant(old, 576)]);
    assert.equal(rust('takeBound', ...args), 0);
    assert.equal(rust('takeBound', ...args), 0);
    r.expected.set(source.subarray(306 * 4), old);
    assert.equal(js('glBindBufferARB', ARRAY, 0), 0);
    assert.equal(js('glClientActiveTextureARB', GL.TEXTURE0 + 2), 0);
    assert.equal(js('glActiveTextureARB', GL.TEXTURE0 + 3), 0);
    assert.equal(js('glVertexPointer', 3, GL.FLOAT, 16, 40), 0);
    assert.equal(js('glEnableClientState', GL.VERTEX_ARRAY), 0);
    for (const q of [0x8894, 0x84e0, 0x84e1, 0x8074, 0x807a, 0x807b, 0x807c])
    {
        pair('glGetIntegerv', [q, ...grant(OUT, 4)], [q, base + OUT], 1);
    }
    assert.equal(rust('ringArrays'), 1);
}

/** @param {Capture} rig @param {Side} a */
function inventory(rig, a){
    // 147 was the walk of a run's marks, which the live core has now (`play_ring`).
    const previous = new Set([140, 143, 147, 150, 153, 154, 155, 156, 157, 158, 159, 160, 161,
        162, 163, 164, 165, 166, 167, 292, 293, 294, 295, 296, 297, 299, 317,
        527, 528, 529, 530, 531, 532, 533, 534, 535, 536, 537, 538]);
    /** @type {Record<number, string>} */
    const aliases = {
        5: 'shareLists', 141: 'drawRing', 142: 'drawRing', 151: 'recordDraw',
        177: 'glClearBufferData', 215: 'glDebugMessageCallback', 216: 'glGetPointerv',
        240: 'glNamedBufferData', 242: 'glNamedFramebufferRenderbuffer',
        243: 'glNamedFramebufferTexture', 248: 'glNamedRenderbufferStorage',
        291: 'activeExecutable', 545: 'glVertexArrayAttribFormat',
    };
    let count = 0;
    for (const [id, method, prior] of OPERATIONS)
    {
        if (prior !== -3 || previous.has(id))
        {
            continue;
        }
        count++;
        assert.equal(typeof a.js[method], 'function', method);
        assert.equal(typeof rig.owner.engine[aliases[id] ?? method], 'function', method);
    }
    assert.equal(count, 81);
}

/** @param {Rig} r */
function binaries(r){
    const { send, rust, js, pair, grant, refuse, base } = r;
    const shader = js('glCreateShader', GL.VERTEX_SHADER);
    assert.equal(rust('glCreateShader', GL.VERTEX_SHADER), shader);
    assert.ok(shader);
    refuse('glCompileShader', [shader, 0, 0, ...NIL, 0], -20);
    const binary = spirvFixture('vertex');
    const format = GL.SHADER_BINARY_FORMAT_SPIR_V;
    send(INPUT, new Uint8Array(new Uint32Array([shader]).buffer));
    send(2048, binary);
    const args = [1, ...grant(INPUT, 4), format, ...grant(2048, binary.length), binary.length];
    const ticket = rust('programTicket');
    refuse('glShaderBinary', [...args, 0, 0], -20);
    refuse('glShaderBinary', [1, ...grant(INPUT, 4), format, ...grant(INPUT, 20), 20,
        ticket, 1]);
    pair('glShaderBinary', [...args, ticket, 1],
        [1, base + INPUT, format, base + 2048, binary.length]);
    refuse('glShaderBinary', [...args, ticket, 1], -17);
    /** @param {number} q */
    function query(q){
        for (const name of ['glGetObjectParameterivARB', 'glGetObjectParameterfvARB'])
        {
            refuse(name, [shader, q, ...grant(OUT, 3)]);
            pair(name, [shader, q, ...grant(OUT, 4)], [shader, q, base + OUT], 1);
        }
    }
    const params = [0x8b4e, 0x8b4f, GL.COMPILE_STATUS, GL.SPIR_V_BINARY, GL.SHADER_SOURCE_LENGTH];
    for (const q of params)
    {
        query(q);
    }
    const rev = rust('programRevision', shader);
    const entry = [shader, ...grant(INPUT, 4), 4, 0, ...NIL, ...NIL];
    const method = 'glSpecializeShader';
    send(INPUT, new TextEncoder().encode('none\0'));
    refuse(method, [...entry, 0, 0, 0, ...NIL, 0], -20);
    pair(method, [...entry, rev, GL.INVALID_VALUE, 0, ...NIL, 0],
        [shader, base + INPUT, 0, 0, 0]);
    send(INPUT, new TextEncoder().encode('main\0'));
    pair(method, [...entry, rev, 0, 43, ...NIL, 0], [shader, base + INPUT, 0, 0, 0]);
    refuse(method, [...entry, rev, 0, 43, ...NIL, 0], -17);
    query(GL.COMPILE_STATUS);
    query(GL.SPIR_V_BINARY);
    pair('glDeleteShader', [shader]);
}

// Insert stage rows between the ordinary interface rows and their initial store.
// Names stay in resource order. The compiler's compatible list is in source order.
/** @param {Uint8Array} plain @param {import('../glsl-link.js').StageSubroutines} table */
function withChoices(plain, table){
    const first = new DataView(plain.buffer, plain.byteOffset, plain.length);
    const count = first.getUint32(20, true);
    const start = 72 + count * 80;
    const functions = table.functions.slice().sort((a, b)=>a.index - b.index);
    /** @type {[string, number, number, number[]][]} */
    const rows = [];
    for (const f of functions)
    {
        rows.push([f.name, 0x92ec, f.index, []]);
    }
    for (const u of table.uniforms)
    {
        rows.push([u.name, 0x92f2, u.location, u.compatible]);
    }
    const extra = rows.length * 80;
    const names = new TextEncoder();
    const length = table.functions.reduce((n, f)=>n + f.name.length, 0)
        + table.uniforms.reduce((n, u)=>n + u.name.length + 4 * u.compatible.length, 0);
    const bytes = new Uint8Array(plain.length + extra + length);
    bytes.set(plain.subarray(0, start));
    bytes.set(plain.subarray(start), start + extra);
    const view = new DataView(bytes.buffer);
    /** @param {number} offset @param {number} n */
    const put = (offset, n)=>view.setUint32(offset, n, true);
    put(4, bytes.length);
    put(20, count + rows.length);
    for (let i = 76; i < start; i += 80)
    {
        put(i, first.getUint32(i, true) + extra);
    }
    let at = plain.length + extra;
    for (const [k, row] of rows.entries())
    {
        const [name, kind, loc, list] = row;
        const words = [kind, at, name.length, 0, 1, loc, 16, -1, 0, 0, 0, 0, -1, list.length];
        words.forEach((v, j)=>put(start + 80 * k + j * 4, v));
        bytes.set(names.encode(name), at);
        at += name.length;
        for (const value of list)
        {
            put(at, value);
            at += 4;
        }
    }
    assert.equal(at, bytes.length);
    return bytes;
}

/** @param {Capture} rig @param {Side} a */
function subroutines(rig, a){
    const { owner, high, low, actual } = rig;
    const { js, id } = a;
    const api = owner.engine;
    /** @param {string} method @param {...number} args */
    const raw = (method, ...args)=>api[method](owner.stateRoot, id, ...args);
    const source = `#version 430
out vec4 c;
subroutine vec4 Paint(vec4 v);
subroutine(Paint) vec4 keep(vec4 v) { return v; }
layout(index = 5) subroutine(Paint) vec4 swapPair(vec4 v) { return v.yxwz; }
layout(location = 2) subroutine uniform Paint paint;
layout(std140) uniform Tone { vec4 value[2]; } tones[2];
void main(){ c = paint(tones[1].value[0]); }`;
    const unit = compileShader([source], 'fragment');
    assert.ok(unit.unit, unit.log);
    const linked = linkProgram({ vertex: [], fragment: [unit.unit], attribBindings: new Map() });
    assert.ok(linked.ok, linked.log);
    const table = linked.program.subroutines?.fragment;
    assert.ok(table);
    const ticket = raw('programTicket');
    const blob = withChoices(metadata(api, linked.program, ticket), table);
    const text = new TextEncoder();
    const data = new DataView(actual.buffer, actual.byteOffset, SIZE);
    data.setUint32(INPUT, source.length, true);
    actual.set(text.encode(source), INPUT + 4);
    actual.set(blob, 2048);
    const stage = GL.FRAGMENT_SHADER;
    const create = ()=>raw('glCreateShaderProgramv', stage, 1, low + INPUT, high,
        4 + source.length, ticket, low + 2048, high, blob.length, blob.length, ...NIL, 0);
    // A type-zero active row must match a subroutine uniform of this stage.
    const nameAt = 2048 + data.getUint32(2048 + 76, true);
    assert.equal(data.getUint32(2048 + 84, true), 0);
    actual[nameAt] ^= 1;
    assert.equal(create(), -2);
    assert.equal(raw('programTicket'), ticket);
    actual[nameAt] ^= 1;
    const p = create();
    assert.equal(p, js.glCreateShaderProgramv(stage, [source]));
    assert.ok(p > 0);
    /** @param {string} name @param {...number} args */
    function query(name, ...args){
        const expected = js[name](...args);
        assert.ok(Array.isArray(expected), name);
        const n = expected.length;
        assert.equal(raw(name, ...args, low + OUT, high, n * 4), n, name);
        assert.deepEqual(Array.from({ length: n }, (_, i)=>data.getUint32(OUT + 4 * i, true)),
            expected, name);
        a.error(name);
    }
    for (const q of [0x8de5, 0x8de6, 0x8e47, 0x8e48, 0x8e49])
    {
        query('glGetProgramStageiv', p, stage, q);
    }
    query('glGetActiveSubroutineUniformiv', p, stage, 0, 0x8e4b);
    for (const [i, block] of linked.program.blocks.entries())
    {
        actual.set(text.encode(block.name), INPUT);
        const n = block.name.length;
        assert.equal(raw('glGetUniformBlockIndex', p, low + INPUT, high, n, n) - 1,
            js.glGetUniformBlockIndex(p, block.name));
        query('glGetActiveUniformBlockiv', p, i, 0x8a43);
    }
    assert.equal(raw('glUseProgram', p), 0);
    js.glUseProgram(p);
    for (const list of [[0, 0], [1, 0, 5], [0, 0, 5]])
    {
        actual.set(new Uint8Array(new Uint32Array(list).buffer), INPUT);
        js.glUniformSubroutinesuiv(stage, list);
        assert.equal(raw('glUniformSubroutinesuiv', stage, list.length, low + INPUT,
            high, 4 * list.length), 0);
        a.error('glUniformSubroutinesuiv');
        query('glGetUniformSubroutineuiv', stage, 2);
    }
    assert.equal(raw('glUseProgram', p), 0);
    js.glUseProgram(p);
    query('glGetUniformSubroutineuiv', stage, 2);
}

/** @param {Rig} r */
function routines(r){
    const { send, rust, js, pair, grant, refuse, base, actual, expected } = r;
    const slot = GL_COMMANDS.commandSlot;
    assert.equal(slot('glEnable'), 3);
    assert.equal(slot('glActiveTextureARB'), 8);
    assert.equal(slot('glViewport'), 35);
    assert.equal(slot('glDrawElements'), 48);
    const mask = new Uint8Array(64);
    mask[8] = 2;
    mask[3] = 1;
    send(4096, mask);
    assert.equal(rust('leaves', 1, ...grant(4096, mask.length)), 0);
    const pick = numbers(0x10ac);
    for (let k = 0; k < 8; k++)
    {
        const unit = GL.TEXTURE0 + pick(8);
        const box = [pick(8), pick(32), pick(64), pick(80)];
        const words = new Uint32Array([8, 12, unit, 3, 12, GL.LIGHTING, 35, 24, ...box,
            8, 12, GL.TEXTURE0 + 1]);
        send(INPUT, new Uint8Array(words.buffer));
        refuse('commands', grant(INPUT, words.byteLength - 4));
        assert.equal(rust('commands', ...grant(INPUT, words.byteLength)), 4);
        assert.equal(js('glActiveTextureARB', unit), 0);
        assert.equal(js('glViewport', ...box), 0);
        for (const q of [GL.ACTIVE_TEXTURE, GL.VIEWPORT, GL.LIGHTING])
        {
            pair('glGetIntegerv', [q, ...grant(OUT, 16)], [q, base + OUT],
                q === GL.VIEWPORT ? 4 : 1);
        }
    }
    assert.equal(rust('leaves', 0, ...NIL), 0);
    const elements = new Uint32Array(512);
    elements.set([48, 2048, GL.TRIANGLES, 1011, GL.UNSIGNED_SHORT, 0x4320]);
    for (let i = 6; i < elements.length; i++)
    {
        elements[i] = pick(2 ** 31);
    }
    const bytes = new Uint8Array(elements.buffer);
    send(INPUT, bytes);
    const record = grant(INPUT, bytes.length);
    refuse('ringMarks', [...record, 0], -23);
    assert.equal(rust('ringMarks', ...record, 2), 2);
    assert.equal(rust('ringMarks', ...record, 3), 3);
    const n = rust('keepRing', ...record, ...NIL);
    assert.equal(n, 2042);
    refuse('keepRing', [...record, ...grant(INPUT, n)]);
    refuse('keepRing', [...record, ...grant(OUT, n - 1)]);
    assert.equal(rust('keepRing', ...record, ...grant(OUT, n)), n);
    const [lo, hi] = grant(OUT + 20, 2022);
    const row = new Uint32Array([0x4320, 0, lo, hi, 2022]);
    expected.set(new Uint8Array(row.buffer), OUT);
    expected.set(bytes.subarray(24, 2046), OUT + 20);
    assert.deepEqual(actual, expected);
    carried(r);
}

/** @param {Rig} r */
function carried(r){
    const { send, rust, next, root, grant, refuse, actual, expected } = r;
    const points = new Float32Array([0, 0, 1, 99, 1, 0, 1, 98, 0, 1, 1]);
    const vertices = new Uint8Array(points.buffer);
    const data = new DataView(actual.buffer, actual.byteOffset + OUT, SIZE - OUT);
    for (const slot of [47, 49])
    {
        const words = slot === 47 ? [47, 72, GL.TRIANGLES, 0, 3, 40, 44]
            : [49, 88, GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 8, 65536, 2, 1, 40, 44];
        const input = new Uint8Array(new Uint32Array(words).buffer);
        const args = [...grant(INPUT, words[1]), 17];
        send(INPUT, input);
        send(INPUT + input.length, vertices);
        if (slot === 49)
        {
            send(INPUT + 40, Uint8Array.of(45, 0, 0, 0));
            refuse('drawRing', [...args, ...NIL]);
            send(INPUT, input);
        }
        const n = rust('drawRing', ...args, ...NIL);
        assert.ok(n > 128 && n <= SIZE - OUT);
        refuse('drawRing', [...args, ...grant(INPUT, n)]);
        refuse('drawRing', [...args, ...grant(OUT, n - 1)]);
        assert.equal(rust('drawRing', ...args, ...grant(OUT, n)), n);
        const seq = next.commandInfo(root, 0, 0);
        send(INPUT, new Uint8Array(words[1]));
        assert.equal(data.getUint32(88, true), 17);
        const start = OUT + data.getUint32(124, true) + 80;
        assert.deepEqual(actual.slice(start, start + vertices.length), vertices);
        if (slot === 49)
        {
            const list = OUT + data.getUint32(116, true) + 80;
            assert.deepEqual(actual.slice(list, list + 6), input.slice(24, 30));
        }
        assert.equal(next.imagePlayed(root, seq), 1);
        actual.set(expected.subarray(OUT, OUT + n), OUT);
    }
}

/** @param {Rig} r @param {number} store */
function feedback(r, store){
    const { api, rust, next, root, grant, send, actual, refuse } = r;
    const source = '#version 330\nout vec3 xyz; void main(){ xyz = vec3(1); '
        + 'gl_Position = vec4(0,0,0,1); }';
    const unit = compileShader([source], 'vertex');
    assert.ok(unit.unit, unit.log);
    const link = linkProgram({ vertex: [unit.unit], fragment: [], attribBindings: new Map(),
        feedback: { names: ['xyz'], mode: 'interleaved' } });
    assert.ok(link.ok, link.log);
    const ticket = rust('programTicket');
    const blob = metadata(api, link.program, ticket);
    const data = new DataView(actual.buffer, actual.byteOffset, SIZE);
    data.setUint32(INPUT, source.length, true);
    send(INPUT + 4, new TextEncoder().encode(source));
    send(2048, blob);
    const p = rust('glCreateShaderProgramv', GL.VERTEX_SHADER, 1, ...grant(INPUT,
        4 + source.length), ticket, ...grant(2048, blob.length), blob.length, ...NIL, 0);
    assert.ok(p > 0);
    assert.equal(rust('pipelineNames', 1, 1, ...grant(INPUT, 4)), 1);
    const pipeline = data.getUint32(INPUT, true);
    assert.equal(rust('pipelineStages', pipeline, 1, p, 0), 0);
    assert.equal(rust('pipelineBind', pipeline), 0);
    const executable = rust('programIdentity', p, 1);
    assert.equal(rust('activeExecutable', 0, 2), executable);
    assert.equal(rust('feedbackNames', 1, 1, ...grant(INPUT, 4)), 1);
    const object = data.getUint32(INPUT, true);
    assert.equal(rust('feedbackBuffer', object, 0, store, 0, 0, 0, 0, 0), 0);
    assert.equal(rust('feedbackBind', 0x8e22, object), 0);
    const token = rust('storesAsked', store, 1, 1);
    const version = rust('storeVersion', store);
    assert.equal(rust('bufferStore', store, token, version, ...grant(1024, 128)), 128);
    const original = actual.slice(1024, 1152);
    refuse('recordFeedback', [0, GL.TRIANGLES, ...grant(OUT, 287)]);
    assert.equal(rust('recordFeedback', 0, GL.TRIANGLES, ...grant(OUT, 288)), 288);
    const seq = next.commandInfo(root, 0, 0);
    assert.equal(next.commandInfo(root, seq, 8), executable);
    assert.equal(next.commandInfo(root, seq, 16), token);
    assert.equal(rust('recordFeedback', 3, 0, ...grant(OUT + 288, 128)), 128);
    const end = rust('captureSequence', object);
    assert.equal(end, seq + 1);
    send(1024, Uint8Array.from(original, v=>v ^ 0xff));
    assert.equal(rust('glNamedBufferSubData', store, 0, 0, 128, ...grant(1024, 128)), 0);
    const replacement = rust('storesAsked', store, 1, 1);
    assert.notEqual(replacement, token);
    const before = actual.slice();
    for (const raw of [api, next])
    {
        assert.equal(raw.readGeneration(root, seq, replacement, 0, 128, ...grant(1024, 128)), -17);
        assert.equal(raw.readGeneration(root, seq, token, 1, 128, ...grant(1024, 128)), -2);
        assert.equal(raw.readGeneration(root, seq, token, 0, 128, ...grant(OUT, 128)), -2);
        assert.deepEqual(actual, before);
    }
    assert.equal(next.readGeneration(root, seq, token, 0, 128, ...grant(1024, 128)), 128);
    assert.deepEqual(actual.slice(1024, 1152), original);
    refuse('captureCount', [object, end, 3], -15);
    const draw = 'drawTransformFeedback';
    const args = [GL.TRIANGLES, object, 0, 1, ...grant(INPUT, 20)];
    refuse(draw, [...args, ...NIL], -15);
    assert.equal(next.imagePlayed(root, seq), 1);
    assert.equal(next.readGeneration(root, seq, token, 0, 128, ...grant(1024, 128)), -17);
    assert.equal(next.imagePlayed(root, end), 1);
    refuse('captureCount', [object, seq, 3], -17);
    assert.equal(rust('captureCount', object, end, 3), 0);
    refuse('captureCount', [object, end, 4], -17);
    const [lo, hi] = grant(4096, 48);
    send(INPUT, new Uint8Array(new Uint32Array([40, 0, lo, hi, 48]).buffer));
    const n = rust(draw, ...args, ...NIL);
    assert.ok(n > 128 && n <= SIZE - OUT);
    refuse(draw, [...args, ...grant(OUT, n - 1)]);
    assert.equal(rust(draw, ...args, ...grant(OUT, n)), n);
    assert.equal(data.getUint32(OUT + 68, true), 3);
    assert.equal(next.waitPlayed(root, end + 1), -15);
    assert.equal(next.imagePlayed(root, end + 1), 1);
}
