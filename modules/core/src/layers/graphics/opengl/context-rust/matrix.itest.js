/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { GL } from '../constants.js';
import { IDENTITY, multiply, rotation } from '../matrix.js';
import { TEXTURE_UNITS } from '../state.js';
import {
    HOST_MATCHES, MATRIX_INPUTS, OTHER, PROBE_ANGLES, TYPES, numbers, pair,
} from './context.fixture.js';
import { openGlContexts } from './context.js';

for (const reserve of [0, 2 ** 32])
{
    const width = reserve ? 'i64' : 'i32';
    test(`${width} exact rotation matrices or explicit host refusal`, async t=>{
        const run = await createMemory({ memory: { hot: 32 << 20, reserve } });
        let reports = 0;
        const owner = openGlContexts(run, (op, code)=>{
            assert.equal(op, 0x524f5441);
            assert.equal(code, -3);
            reports++;
        });
        const id = owner.create(4, 6, 2, 0, 0, 0);
        const gl = owner.kernel;
        const out = run.place(128);
        const m = new Float64Array(run.memory.buffer, out, 16);
        const operand = new Float64Array(16);
        const expected = new Float64Array(16);
        const angles = [...PROBE_ANGLES, 0, -0, 30, 45, 60, 90, 180, 270, 360, 720, -90,
            -180, -360, 1e-14, 89.99999999999999, 45000, -12345678, 30000000,
            49.22717683017254];
        for (let i = 0; i < 8192; i++)
        {
            angles.push((i - 4096) * 0.4278564453125);
        }
        const pick = numbers(43197);
        const signed = ()=>pick(2 ** 32) / 2 ** 31 - 1;
        for (let i = 0; i < 8192; i++)
        {
            angles.push(signed() * 30000000);
        }
        /** @param {string} name @param {number[]} args */
        function check(name, args){
            assert.equal(gl.glLoadIdentity(id), 0);
            if (HOST_MATCHES)
            {
                const values = name === 'glRotatef' ? args.map(Math.fround) : args;
                multiply(IDENTITY, rotation(operand, values), expected);
                assert.equal(gl[name](id, ...args), 0);
            }
            else
            {
                assert.throws(()=>gl[name](id, ...args), /unsupported/);
                expected.set(IDENTITY);
            }
            assert.equal(gl.glGetDoublev(id, GL.MODELVIEW_MATRIX, out, 0, 128), 16);
            assert.deepEqual(m, expected, `${name}(${args})`);
        }
        for (const a of angles)
        {
            check('glRotated', [a, 0, 0, 1]);
        }
        for (let i = 0; i < 20000; i++)
        {
            const angle = signed() * [90, 360, 720, 30000000][i % 4];
            const args = [angle, signed(), signed(), signed()];
            check('glRotated', args);
            check('glRotatef', args);
        }
        assert.equal(reports, HOST_MATCHES ? 0 : angles.length + 40000);
        t.diagnostic(`${angles.length + 40000} matrices, ${reports} reported refusals`);
        run.give(out);
        owner.give(id);
        owner.close();
        run.close();
    });

    test(`${width} cold unmatched host rejects every rotation before writes`, async t=>{
        const run = await createMemory({ memory: { hot: 32 << 20, reserve } });
        const cos = Math.cos;
        const sin = Math.sin;
        const radians = PROBE_ANGLES.map(angle=>angle * Math.PI / 180);
        t.mock.method(Math, 'cos', (/** @type {number} */ x)=>
            x === radians[0] ? OTHER[0] : x === radians[1] ? OTHER[1] : cos(x));
        t.mock.method(Math, 'sin', (/** @type {number} */ x)=>
            x === radians[2] ? -OTHER[2] : sin(x));
        /** @type {number[][]} */
        const losses = [];
        const owner = openGlContexts(run, (op, code)=>losses.push([op, code]));
        t.mock.restoreAll();
        const gl = owner.kernel;
        const id = owner.create(4, 6, 2, 0, 0, 0);
        const other = owner.create(4, 6, 2, 0, 0, 0);
        const out = run.place(128);
        const data = new Float32Array(run.memory.buffer, out, 32);
        data.set([55, 1, 2, 3]);
        const original = data.slice();
        for (const live of [id, other])
        {
            assert.equal(gl.glTranslated(live, 1.5, 2, 3), 0);
            assert.equal(gl.glPushMatrix(live), 0);
            assert.equal(gl.glMatrixMode(live, GL.COLOR), 0);
            const state = new Uint8Array(run.memory.buffer, owner.word(live) * 4, owner.bytes);
            const before = state.slice();
            for (const [name, ...args] of /** @type {[string, ...number[]][]} */ ([
                ['glRotated', PROBE_ANGLES[0], 1, 2, 3], ['glRotatef', 35, 1, 0, 0],
                ['glRotatefv', out, 0, 16], ['glRotated', 0, 0, 0, 0],
            ]))
            {
                assert.throws(()=>gl[name](live, ...args), /unsupported/);
                assert.deepEqual(losses.splice(0), [[0x524f5441, -3]]);
                assert.deepEqual(state, before);
                assert.deepEqual(data, original);
            }
            assert.equal(gl.glGetError(live), GL.INVALID_ENUM);
            assert.equal(gl.glBegin(live, GL.POINTS), 0);
            assert.equal(gl.glRotated(live, 5, 1, 2, 3), 0);
            assert.equal(gl.glGetError(live), GL.INVALID_OPERATION);
            assert.equal(gl.glEnd(live), 0);
            assert.equal(gl.glOrtho(live, -2, 2, -3, 3, 2, 5), 0);
            assert.equal(gl.glFrustum(live, -1, 1, -1, 1, 1, 7), 0);
            assert.equal(gl.glGetError(live), 0);
            assert.equal(gl.matrixVersion(live), 3);
            assert.equal(gl.glPopMatrix(live), 0);
            assert.equal(gl.glGetFloatv(live, GL.MODELVIEW_MATRIX, out, 0, 64), 16);
            assert.deepEqual([...data.slice(12, 16)], [1.5, 2, 3, 1]);
            data.set(original);
            owner.give(live);
        }
        assert.deepEqual(losses, []);
        run.give(out);
        owner.close();
        run.close();
    });
}

const MODES = [GL.MODELVIEW, GL.PROJECTION, GL.TEXTURE];
const MATRICES = [GL.MODELVIEW_MATRIX, GL.PROJECTION_MATRIX, GL.TEXTURE_MATRIX];
const DEPTHS = [GL.MODELVIEW_STACK_DEPTH, GL.PROJECTION_STACK_DEPTH, GL.TEXTURE_STACK_DEPTH];
const STATE = [GL.MATRIX_MODE, GL.ACTIVE_TEXTURE, ...DEPTHS, ...MATRICES];
const HIGH = 2 ** 32;

/** @param {ReturnType<typeof pair>} side @param {string} type */
function compare({ get, call }, type){
    for (const q of STATE)
    {
        get(type, q);
    }
    call('glGetError');
}

/** @param {ReturnType<typeof pair>} side */
function stacks(side){
    const { call, matrix, get } = side;
    for (let i = 0; i < TEXTURE_UNITS + 2; i++)
    {
        const mode = Math.min(2, i);
        matrix('glMatrixMode', MODES[mode]);
        if (i >= 2)
        {
            call('glActiveTextureARB', GL.TEXTURE0 + i - 2);
        }
        matrix('glPopMatrix');
        call('glGetError');
        for (let level = 1; level <= (i === 0 ? 32 : 2); level++)
        {
            matrix('glTranslated', level, i + 0.25, -level / 3);
            matrix('glPushMatrix');
            call('glGetError');
            get('glGetIntegerv', DEPTHS[mode]);
        }
    }
    for (const mask of [GL.TRANSFORM_BIT, GL.TEXTURE_BIT, GL.ENABLE_BIT, GL.ALL_ATTRIB_BITS])
    {
        matrix('glMatrixMode', GL.TEXTURE);
        call('glActiveTextureARB', GL.TEXTURE0 + 1);
        call('glPushAttrib', mask);
        matrix('glScalef', 1.1, 2.2, 3.3);
        call('glActiveTextureARB', GL.TEXTURE0 + 13);
        matrix('glMatrixMode', GL.PROJECTION);
        matrix('glLoadIdentity');
        call('glPopAttrib');
        matrix('glTranslated', 17, -8, 5);
        compare(side, 'glGetDoublev');
    }
    for (let i = TEXTURE_UNITS + 1; i >= 0; i--)
    {
        const mode = Math.min(2, i);
        matrix('glMatrixMode', MODES[mode]);
        if (i >= 2)
        {
            call('glActiveTextureARB', GL.TEXTURE0 + i - 2);
        }
        for (let level = 0; level < (i === 0 ? 32 : 2); level++)
        {
            compare(side, 'glGetDoublev');
            matrix('glPopMatrix');
            call('glGetError');
        }
    }
    matrix('glMatrixMode', GL.COLOR);
    matrix('glPopMatrix');
    call('glGetError');
    call('glGetError');
    for (const name of ['glFrustum', 'glOrtho'])
    {
        for (const args of [[0, 0, 1, 2, 3, 4], [0, 1, 2, 2, 3, 4], [0, 1, 2, 3, 4, 4],
            [0, 1, 2, 3, 0, 4], [0, 1, 2, 3, 1, -3], [3, 2, 4, 1, 3, 2]])
        {
            matrix(name, ...args);
            compare(side, 'glGetDoublev');
        }
    }
    matrix('glLoadIdentity');
    matrix('glRotated', 50, 0, 0, 0);
    matrix('glRotated', 45, 1e-250, 0, 0);
    matrix('glRotated', -37, 1e300, 2, -3);
    const data = [-0, 0, 1, -1, 1.5, -1.5, 0.5, -0.5, 2 ** 63, -(2 ** 64),
        2 ** 32 + 3, 0.49999999999999994, 1e-50, 1e70, 0.1, 0.2];
    matrix('glLoadMatrixd', ...data);
    matrix('glLoadMatrixd', 0, ...data.slice(1));
    for (const type of TYPES)
    {
        compare(side, type);
    }
}

/** @param {ReturnType<typeof pair>[]} sides @param {number} seed */
function program(sides, seed){
    const pick = numbers(3749 * seed);
    const value = ()=>(pick(8192) - 4096) / 1327;
    for (let turn = 0; turn < 300; turn++)
    {
        const index = pick(sides.length);
        const side = sides[index];
        const { call, matrix } = side;
        side.label(`seed ${seed}, turn ${turn}, context ${index}`);
        const f = pick(2) ? 'f' : 'd';
        switch (pick(19))
        {
            case 0: case 1: matrix('glMatrixMode', MODES[pick(3)]); break;
            case 2: call('glActiveTextureARB', GL.TEXTURE0 + pick(TEXTURE_UNITS + 1)); break;
            case 3: matrix('glPushMatrix'); break;
            case 4: matrix('glPopMatrix'); break;
            case 5: call('glPushAttrib', pick(0x100000)); break;
            case 6: call('glPopAttrib'); break;
            case 7: matrix('glLoadIdentity'); break;
            case 8: matrix('glTranslate' + f, value(), value(), value()); break;
            case 9: matrix('glScale' + f, value(), value(), value()); break;
            case 10: matrix('glRotate' + f, value() * 360, value(), value(), value()); break;
            case 11: matrix('glOrtho', value(), 4, value(), 7, value(), -6); break;
            case 12: matrix('glFrustum', -4, value(), -6, value(), value(), 7); break;
            case 13: call('glClientActiveTextureARB', GL.TEXTURE0 + pick(8)); break;
            case 14: call('glBegin', GL.LINES); break;
            case 15: call('glEnd'); break;
            default: matrix(MATRIX_INPUTS[pick(8)], ...Array.from({ length: 16 }, value));
        }
        compare(side, TYPES[pick(TYPES.length)]);
        compare(side, 'glGetDoublev');
    }
    for (const side of sides)
    {
        side.call('glEnd');
        side.call('glGetError');
        for (let unit = 0; unit < TEXTURE_UNITS; unit++)
        {
            side.call('glActiveTextureARB', GL.TEXTURE0 + unit);
            compare(side, 'glGetDoublev');
        }
    }
}

for (const reserve of [0, HIGH])
{
    const width = reserve ? 'i64' : 'i32';
    test(`${width} all matrix levels, attribute selectors and 16 seeded programs`, async()=>{
        const run = await createMemory({ memory: { hot: 32 << 20, reserve } });
        assert.equal(run.address, width);
        const owner = openGlContexts(run);
        const one = ()=>pair(run, owner, new Set(), [4, 6, 2, 0]);
        const side = one();
        stacks(side);
        side.close();
        for (let seed = 1; seed <= 16; seed++)
        {
            const sides = [one(), one(), one()];
            program(sides, seed);
            sides.forEach(s=>s.close());
        }
        owner.close();
        run.close();
    });

    test(`${width} popping an empty texture unit preserves the other unit's stack`, async()=>{
        const run = await createMemory({ memory: { hot: 32 << 20, reserve } });
        const owner = openGlContexts(run);
        const gl = owner.kernel;
        const id = owner.create(4, 6, 2, 0, 0, 0);
        const out = run.place(128);
        const m = new Float64Array(run.memory.buffer, out, 16);
        const state = new Uint8Array(run.memory.buffer, owner.word(id) * 4, owner.bytes);
        assert.equal(gl.glMatrixMode(id, GL.TEXTURE), 0);
        for (let unit = 0; unit < TEXTURE_UNITS; unit++)
        {
            const next = (unit + 1) % TEXTURE_UNITS;
            assert.equal(gl.glActiveTextureARB(id, GL.TEXTURE0 + unit), 0);
            assert.equal(gl.glTranslated(id, unit + 1, 0, 0), 0);
            assert.equal(gl.glPushMatrix(id), 0);
            assert.equal(gl.glTranslated(id, 17, 0, 0), 0);
            assert.equal(gl.glActiveTextureARB(id, GL.TEXTURE0 + next), 0);
            assert.equal(gl.glGetError(id), GL.NO_ERROR);
            const before = state.slice();
            assert.equal(gl.glPopMatrix(id), 0);
            assert.equal(gl.glGetError(id), GL.STACK_UNDERFLOW);
            assert.deepEqual(state, before);
            assert.equal(gl.glGetDoublev(id, GL.TEXTURE_STACK_DEPTH, out, 0, 8), 1);
            assert.equal(m[0], 1);
            assert.equal(gl.glActiveTextureARB(id, GL.TEXTURE0 + unit), 0);
            assert.equal(gl.glGetDoublev(id, GL.TEXTURE_STACK_DEPTH, out, 0, 8), 1);
            assert.equal(m[0], 2);
            assert.equal(gl.glGetDoublev(id, GL.TEXTURE_MATRIX, out, 0, 128), 16);
            assert.equal(m[12], unit + 18);
            assert.equal(gl.glPopMatrix(id), 0);
            assert.equal(gl.glGetError(id), GL.NO_ERROR);
            assert.equal(gl.glGetDoublev(id, GL.TEXTURE_MATRIX, out, 0, 128), 16);
            assert.equal(m[12], unit + 1);
        }
        run.give(out);
        owner.give(id);
        owner.close();
        run.close();
    });

    test(`${width} matrix grants, retry, aliasing and reuse`, async()=>{
        const run = await createMemory({ memory: { hot: 32 << 20, reserve } });
        /** @type {number[][]} */
        const losses = [];
        const owner = openGlContexts(run, (op, code)=>losses.push([op, code]));
        const { kernel: gl, bytes } = owner;
        const other = owner.create(4, 6, 2, 0, 0, 0);
        const id = owner.create(4, 6, 2, 0, 0, 0);
        const base = owner.word(id) * 4;
        const foreign = owner.word(other) * 4;
        const out = run.place(144);
        const low = new Uint8Array(run.memory.buffer, out, 144).fill(0xa5);
        const area = reserve && run.place(HIGH, { reaching: true });
        if (reserve)
        {
            run.reach(area, HIGH + out - area, HIGH + out - area + 144);
        }
        const buffer = run.memory.buffer;
        const state = new Uint8Array(buffer, base, bytes);
        const peer = new Uint8Array(buffer, foreign, bytes);
        const peerBefore = peer.slice();
        // Only groups have been allocated. The peer holds slot one throughout this test.
        const group = owner.groupOffset;
        const pristine = state.slice();
        assert.equal(new DataView(peerBefore.buffer).getUint32(group, true), 1);
        assert.equal(new DataView(pristine.buffer).getUint32(group, true), 2);
        const expected = peerBefore.slice();
        new DataView(expected.buffer).setUint32(group, 2, true);
        assert.deepEqual(pristine.slice(16), expected.slice(16));
        const view = new DataView(buffer, reserve + out, 144);
        const hi = reserve ? 1 : 0;
        const input = new Uint8Array(buffer, reserve + out, 144);
        const read = gl.glGetDoublev;
        for (const name of MATRIX_INPUTS)
        {
            const size = name.endsWith('f') ? 64 : 128;
            const write = gl[name];
            assert.equal(gl.glLoadIdentity(id), 0);
            assert.equal(gl.glScaled(id, 2, -3, 5), 0);
            assert.equal(gl.glMatrixMode(id, -1), 0);
            const before = state.slice();
            input.fill(0x5a);
            for (let i = 0; i < 16; i++)
            {
                if (size === 64)
                {
                    view.setFloat32(3 + 4 * i, i + 0.25, true);
                }
                else
                {
                    view.setFloat64(3 + 8 * i, i + 0.25, true);
                }
            }
            const original = input.slice();
            for (const [lo, high, room] of [[0, 0, size], [-7, -1, size], [out, 0, HIGH],
                [base, 0, size], [base - size + 1, 0, size], [base + bytes - 1, 0, size],
                [foreign, 0, size], [foreign - size + 1, 0, size],
                [foreign + bytes - 1, 0, size], [out, 0, -1],
                [out + HIGH, 0, size], [out, HIGH, size], [out + 0.1, 0, size],
                [(buffer.byteLength - size + 1) >>> 0, Math.floor(
                    (buffer.byteLength - size + 1) / HIGH), size]])
            {
                assert.equal(write(id, lo, high, room), -2, name);
                assert.deepEqual(state, before);
                assert.deepEqual(peer, peerBefore);
                assert.deepEqual(input, original);
            }
            for (let room = 0; room < size; room++)
            {
                assert.equal(write(id, out + 3, hi, room), -size, name);
                assert.deepEqual(input, original);
                assert.deepEqual(state, before);
                assert.deepEqual(peer, peerBefore);
            }
            assert.equal(write(id, out + 3, hi, size), 0);
            assert.deepEqual(input, original);
            assert.equal(gl.glGetError(id), GL.INVALID_ENUM);
            assert.equal(read(id, GL.MODELVIEW_MATRIX, foreign, 0, 128), -2);
            assert.equal(read(id, GL.MODELVIEW_MATRIX, out + 3, hi, 127), -2);
            assert.deepEqual(input, original);
            assert.equal(read(id, GL.MODELVIEW_MATRIX, out + 3, hi, 128), 16);
            for (let i = 0; i < 16; i++)
            {
                const j = name.includes('Transpose') ? (i % 4) * 4 + (i >> 2) : i;
                const factor = name.startsWith('glMult') ? [2, -3, 5, 1][i % 4] : 1;
                assert.equal(view.getFloat64(3 + 8 * i, true), factor * (j + 0.25), name);
            }
            assert.deepEqual(peer, peerBefore);
            if (reserve)
            {
                assert.ok(low.every(v=>v === 0xa5));
            }
        }
        for (const [name, size] of /** @type {[string, number][]} */ ([
            ['glTranslatefv', 12], ['glScalefv', 12], ['glRotatefv', 16],
            ['glOrthov', 48], ['glFrustumv', 48],
        ]))
        {
            input.fill(0);
            for (let i = 0; i < 6; i++)
            {
                if (size === 48)
                {
                    view.setFloat64(3 + 8 * i, i + 1, true);
                }
                else
                {
                    view.setFloat32(3 + 4 * i, i + 1, true);
                }
            }
            const saved = state.slice();
            const source = input.slice();
            assert.equal(gl[name](id, out + 3, hi, size - 1), -size, name);
            assert.deepEqual(state, saved);
            if (name === 'glRotatefv' && !HOST_MATCHES)
            {
                assert.throws(()=>gl[name](id, out + 3, hi, size), /unsupported/);
                assert.deepEqual(losses.splice(0), [[0x524f5441, -3]]);
                assert.deepEqual(state, saved);
            }
            else
            {
                assert.equal(gl[name](id, out + 3, hi, size), 0);
            }
            assert.deepEqual(input, source);
            assert.equal(gl.glGetError(id), GL.NO_ERROR);
        }
        const before = state.slice();
        assert.throws(()=>gl.glRotated(id, 1e100, 1, 0, 0), /unsupported/);
        assert.deepEqual(state, before);
        view.setFloat64(3 + 15 * 8, Infinity, true);
        assert.equal(gl.glLoadMatrixd(id, out + 3, hi, 128), 0);
        const original = input.slice();
        assert.throws(()=>gl.glGetInteger64v(id, GL.MODELVIEW_MATRIX, out + 3, hi, 128),
            /unsupported/);
        assert.deepEqual(input, original);
        assert.deepEqual(losses, [[0x524f5441, -3], [GL.MODELVIEW_MATRIX, -3]]);
        owner.give(id);
        const held = [];
        let next = owner.create(4, 6, 2, 0, 0, 0);
        while (owner.word(next) * 4 !== base && held.length < 16)
        {
            held.push(next);
            next = owner.create(4, 6, 2, 0, 0, 0);
        }
        assert.equal(owner.word(next) * 4, base);
        assert.equal(gl.glLoadMatrixd(id, out + 3, hi, 128), -1);
        assert.equal(gl.glPushMatrix(id), -1);
        assert.equal(gl.matrixVersion(next), 0);
        // Each intervening allocation takes the lowest free group even if Cellar
        // returns a different physical place. Check the entire payload including that word.
        assert.deepEqual(peer, peerBefore);
        const nextGroup = 2 + held.length;
        assert.equal(new DataView(buffer, base, bytes).getUint32(group, true), nextGroup);
        new DataView(pristine.buffer).setUint32(group, nextGroup, true);
        assert.deepEqual(state.slice(16), pristine.slice(16));
        held.forEach(owner.give);
        owner.give(next);
        owner.give(other);
        owner.close();
        if (area)
        {
            run.give(area);
        }
        run.give(out);
        run.close();
    });
}
