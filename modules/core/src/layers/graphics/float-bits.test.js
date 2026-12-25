/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program puts into a float register comes back, and goes to the GPU, bit for bit: it keeps
 * integers and colours there, whose bits may be a NaN's. A JavaScript number loses them: V8 the
 * quiet bit of a signalling one, Safari's engine all of any. The patterns are those Node loses.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceRooms } from '../cache/testing.fixture.js';
import { D3DSWAPEFFECT, D3D_OK } from './d3d9/constants.js';
import { D3DFMT } from './d3d9/constants.js';
import { createDirect3D8 } from './d3d8/device.js';
import { createDirect3D9 } from './d3d9/device.js';
import { packState } from './opengl/glsl-state.js';
import { GL_COMMANDS } from './opengl/commands.js';
import { copyFloats, sameFloats, wordsOf } from '../../system/floats.js';

const BITS = [0x7f812345, 0xff800001, 0x7fa00000, 0xffffffff];
/** @param {number[]} [bits] */
const floatsOf = (bits = BITS)=>new Float32Array(new Uint32Array(bits).buffer);
/** @param {any} floats @returns {string[]} */
const bitsOf = floats=>[...new Uint32Array(floats.buffer, floats.byteOffset, floats.length)]
    .map(word=>word.toString(16));
const GIVEN = bitsOf(floatsOf());

/** @param {typeof createDirect3D8 | typeof createDirect3D9} create @returns {any} */
const deviceOf = create=>{
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(/** @type {any} */ (create)({ ...deviceRooms(),
        vertexShaderVersion: { major: 2, minor: 0 } }).CreateDevice({
        swapEffect: D3DSWAPEFFECT.DISCARD, backBufferWidth: 8, backBufferHeight: 8,
        backBufferFormat: D3DFMT.X8R8G8B8 }, out), D3D_OK);
    return out.device;
};

/** Each API's way to set and get them, over any registers and values. */
const APIS = {
    'Direct3D 8': { create: createDirect3D8, record: (/** @type {any} */ device)=>{
        /** @type {any} */
        const out = {};
        device.EndStateBlock(out);
        return { apply: ()=>device.ApplyStateBlock(out.handle),
            capture: ()=>device.CaptureStateBlock(out.handle) };
    }, sets: [
        ['SetVertexShaderConstant', 'GetVertexShaderConstant'],
        ['SetPixelShaderConstant', 'GetPixelShaderConstant']] },
    'Direct3D 9': { create: createDirect3D9, record: (/** @type {any} */ device)=>{
        /** @type {any} */
        const out = {};
        device.EndStateBlock(out);
        const block = out.block ?? out.stateBlock;
        return { apply: ()=>block.Apply(), capture: ()=>block.Capture() };
    }, sets: [
        ['SetVertexShaderConstantF', 'GetVertexShaderConstantF'],
        ['SetPixelShaderConstantF', 'GetPixelShaderConstantF']] },
};

/** Set, recorded, applied and captured, over one API. @param {typeof APIS[keyof typeof APIS]} api */
const roundTrips = ({ create, record, sets })=>{
    const device = deviceOf(/** @type {any} */ (create));
    const zeros = new Float32Array(4);
    const plane = ()=>{
        const out = /** @type {any} */ ({});
        assert.equal(device.GetClipPlane(0, out), D3D_OK);
        return bitsOf(out.plane);
    };
    /** @param {string} get */
    const constant = get=>{
        const out = /** @type {any} */ ({});
        assert.equal(device[get](1, 1, out), D3D_OK);
        return bitsOf(out.values);
    };
    const check = (/** @type {string} */ when)=>{
        for (const [, get] of sets)
        {
            assert.deepEqual(constant(get), GIVEN, `${get} ${when}`);
        }
        assert.deepEqual(plane(), GIVEN, `the plane ${when}`);
    };
    const put = (/** @type {Float32Array} */ values)=>{
        for (const [set] of sets)
        {
            assert.equal(device[set](1, values, 1), D3D_OK);
        }
        assert.equal(device.SetClipPlane(0, values), D3D_OK);
    };
    put(floatsOf());
    check('set');
    // More values than registers, as an array handed whole.
    for (const [set, get] of sets)
    {
        device[set](1, zeros, 1);
        device[set](1, floatsOf([...BITS, 1, 2, 3, 4]), 1);
        assert.deepEqual(constant(get), GIVEN, 'the first of more');
    }
    put(zeros);
    assert.equal(device.BeginStateBlock(), D3D_OK);
    put(floatsOf());
    const block = record(device);
    block.apply();
    check('recorded and applied');
    put(zeros);
    block.capture();
    put(floatsOf());
    block.capture();
    put(zeros);
    block.apply();
    check('captured and applied');
    // One NaN over another is a change.
    const quiet = floatsOf([0x7fc00000, 0x7fc00000, 0x7fc00000, 0x7fc00000]);
    put(quiet);
    put(floatsOf());
    check('over another NaN');
};

// `test:jsc` takes a test by these words in its name, and runs it alone on Safari's engine.
test('Direct3D 8: a shader constant or clip plane, a state block\'s too, keeps a NaN\'s bits', ()=>
    roundTrips(APIS['Direct3D 8']));

test('Direct3D 9: a shader constant or clip plane, a state block\'s too, keeps a NaN\'s bits', ()=>
    roundTrips(APIS['Direct3D 9']));

test('OpenGL: a built-in state uniform of floats keeps a NaN\'s bits', ()=>{
    const out = new Float32Array(8);
    packState('gl_ClipPlane', /** @type {any} */ ({ glslState: ()=>({
        clipPlanes: [floatsOf(), new Float32Array(4)] }) }), [], out, 0);
    assert.deepEqual(bitsOf(out.subarray(0, 4)), GIVEN);
    const matrix = floatsOf([...BITS, ...BITS, ...BITS, ...BITS]);
    const whole = new Float32Array(16);
    packState('gl_ModelViewMatrix', /** @type {any} */ ({ modelview: matrix }), [], whole, 0);
    assert.deepEqual(bitsOf(whole), bitsOf(matrix));
});

test('OpenGL: glUniform1f to 4f off the ring keeps a NaN\'s bits', ()=>{
    for (const n of [1, 2, 3, 4])
    {
        /** @type {string[]} */
        let given = [];
        const context = { uniform: (/** @type {any[]} */ ...args)=>{
            given = bitsOf(args[2]);
        } };
        const record = new Uint32Array(3 + n);
        record.set([GL_COMMANDS.commandSlot(`glUniform${n}f`), record.byteLength, 7,
            ...BITS.slice(0, n)]);
        assert.equal(GL_COMMANDS.runCommands(/** @type {any} */ (context),
            new Uint8Array(record.buffer), [], ()=>{}), 1);
        assert.deepEqual(given, GIVEN.slice(0, n));
    }
});

test('a copy of floats, whole or in part, keeps a NaN\'s bits, and so does a compare', ()=>{
    const to = new Float32Array(6);
    copyFloats(to, 1, floatsOf());
    assert.deepEqual(bitsOf(to), ['0', ...GIVEN, '0']);
    to.fill(0);
    copyFloats(to, 4, floatsOf(), 1, 2);
    assert.deepEqual(bitsOf(to), ['0', '0', '0', '0', ...GIVEN.slice(1, 3)]);
    copyFloats(to, 0, [1, 0.1, 2], 1, 2);
    assert.deepEqual([...to.subarray(0, 2)], [Math.fround(0.1), 2]);
    assert.ok(sameFloats(floatsOf(), floatsOf()));
    assert.ok(!sameFloats(floatsOf([0x7fc00000]), floatsOf([0x7fc00001])));
    assert.ok(!sameFloats(floatsOf([0]), floatsOf([0x80000000])), 'a zero of the other sign');
    const view = to.subarray(2, 4);
    assert.equal(wordsOf(view), wordsOf(view), 'made once for an array');
    assert.equal(wordsOf(view).length, 2);
});
