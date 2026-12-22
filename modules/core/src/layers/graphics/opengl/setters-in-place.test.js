/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The calls that set a few numbers of state write them where they lie. Whatever kept the
 * list before has to have copied it: what glPushAttrib saved, what a draw was made with,
 * what a query answered.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { createGpuRenderer } from './gpu.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { glRun } from './run.fixture.js';
import { bytesAllocatedBy } from './allocation.fixture.js';

function context(){
    const fake = createFakeDevice({ quiet: true });
    const renderer = createGpuRenderer({ backend: createBackend({ scratches: testScratch,
        device: fake.device, queue: fake.queue, presentTo: ()=>{} }),
    createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    const gl = /** @type {any} */ (createGlContext({ run: glRun, holds: roomy.api.hold,
        memory: { guest: portOver(new Uint8Array(0x10000)) }, gpu: renderer }));
    gl.attach({ width: 64, height: 64, doubleBuffered: true, depthBits: 24 });
    return gl;
}

/**
 * Each setter: sets a value made of `v` (0 to 1), and what is read back of it.
 * @type {Record<string, [(gl: any, v: number) => void, (gl: any) => number[]]>}
 */
const SETTERS = {};
for (const [name, parameter] of Object.entries({ ambient: GL.AMBIENT, diffuse: GL.DIFFUSE,
    specular: GL.SPECULAR, position: GL.POSITION, spotDirection: GL.SPOT_DIRECTION }))
{
    SETTERS[`light ${name}`] = [(gl, v)=>gl.glLightfv(GL.LIGHT0, parameter, [v, 0, v, 1]),
        gl=>gl.glGetLightfv(GL.LIGHT0, parameter)];
}
for (const [name, parameter] of Object.entries({ ambient: GL.AMBIENT, diffuse: GL.DIFFUSE,
    specular: GL.SPECULAR, emission: GL.EMISSION }))
{
    SETTERS[`material ${name}`] = [
        (gl, v)=>gl.glMaterialfv(GL.FRONT_AND_BACK, parameter, [v, 0, v, 1]),
        gl=>gl.glGetMaterialfv(GL.FRONT, parameter)];
}
Object.assign(SETTERS, {
    'spot exponent': [(/** @type {any} */ gl, /** @type {number} */ v)=>
        gl.glLightf(GL.LIGHT0, GL.SPOT_EXPONENT, v),
    (/** @type {any} */ gl)=>gl.glGetLightfv(GL.LIGHT0, GL.SPOT_EXPONENT)],
    'light model': [(/** @type {any} */ gl, /** @type {number} */ v)=>
        gl.glLightModelfv(GL.LIGHT_MODEL_AMBIENT, [v, 0, v, 1]),
    (/** @type {any} */ gl)=>gl.glGetFloatv(GL.LIGHT_MODEL_AMBIENT)],
    'fog colour': [(/** @type {any} */ gl, /** @type {number} */ v)=>
        gl.glFogfv(GL.FOG_COLOR, [v, 0, v, 1]),
    (/** @type {any} */ gl)=>gl.glGetFloatv(GL.FOG_COLOR)],
    'fog density': [(/** @type {any} */ gl, /** @type {number} */ v)=>
        gl.glFogf(GL.FOG_DENSITY, v),
    (/** @type {any} */ gl)=>gl.glGetFloatv(GL.FOG_DENSITY)],
    'blend colour': [(/** @type {any} */ gl, /** @type {number} */ v)=>
        gl.glBlendColor(v, 0, v, 1),
    (/** @type {any} */ gl)=>gl.glGetFloatv(GL.BLEND_COLOR)],
    'clip plane': [(/** @type {any} */ gl, /** @type {number} */ v)=>
        gl.glClipPlane(GL.CLIP_PLANE0, [v, 0, v, 1]),
    (/** @type {any} */ gl)=>gl.glGetClipPlane(GL.CLIP_PLANE0)],
    'environment colour': [(/** @type {any} */ gl, /** @type {number} */ v)=>
        gl.glTexEnvfv(GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, [v, 0, v, 1]),
    (/** @type {any} */ gl)=>gl.glGetTexEnvfv(GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR)],
    'object plane': [(/** @type {any} */ gl, /** @type {number} */ v)=>
        gl.glTexGenfv(GL.S, GL.OBJECT_PLANE, [v, 0, v, 1]),
    (/** @type {any} */ gl)=>gl.glGetTexGenfv(GL.S, GL.OBJECT_PLANE)],
    'eye plane': [(/** @type {any} */ gl, /** @type {number} */ v)=>
        gl.glTexGenfv(GL.S, GL.EYE_PLANE, [v, 0, v, 1]),
    (/** @type {any} */ gl)=>gl.glGetTexGenfv(GL.S, GL.EYE_PLANE)],
});

for (const [name, [set, get]] of Object.entries(SETTERS))
{
    test(`${name}: what was pushed, compiled or answered keeps its value past the next set`, ()=>{
        const gl = context();
        set(gl, 0.25);
        const first = [...get(gl)];
        assert.ok(first.includes(0.25), `${first}`);
        const answered = get(gl);
        gl.glPushAttrib(GL.ALL_ATTRIB_BITS);
        set(gl, 0.5);
        gl.glPushAttrib(GL.ALL_ATTRIB_BITS);
        const second = [...get(gl)];
        assert.notDeepEqual(second, first);
        set(gl, 0.75);
        assert.deepEqual([...answered], first, 'an answer is the caller\'s');
        gl.glPopAttrib();
        assert.deepEqual([...get(gl)], second);
        // Popped, the state is the context's own again, not what the outer push saved.
        set(gl, 1);
        gl.glPopAttrib();
        assert.deepEqual([...get(gl)], first);
        const list = gl.glGenLists(1);
        gl.glNewList(list, GL.COMPILE);
        set(gl, 0.5);
        set(gl, 0.25);
        gl.glEndList();
        set(gl, 1);
        gl.glCallList(list);
        assert.deepEqual([...get(gl)], first, 'a list keeps each call\'s values');
        assert.equal(gl.glGetError(), GL.NO_ERROR);
    });
}

test('a mode set by a call of one value is taken from a display list', ()=>{
    const gl = context();
    gl.glGenTextures(1);
    gl.glBindTexture(GL.TEXTURE_2D, 1);
    const list = gl.glGenLists(1);
    gl.glNewList(list, GL.COMPILE);
    gl.glTexEnvi(GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, GL.DECAL);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    gl.glTexParameterf(GL.TEXTURE_2D, GL.TEXTURE_WRAP_S, GL.CLAMP);
    gl.glTexGeni(GL.S, GL.TEXTURE_GEN_MODE, GL.SPHERE_MAP);
    gl.glFogf(GL.FOG_MODE, GL.LINEAR);
    gl.glEndList();
    gl.glCallList(list);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    assert.deepEqual([gl.glGetTexEnviv(GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE),
        gl.glGetTexParameteriv(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER),
        gl.glGetTexParameteriv(GL.TEXTURE_2D, GL.TEXTURE_WRAP_S),
        gl.glGetTexGenfv(GL.S, GL.TEXTURE_GEN_MODE), gl.glGetIntegerv(GL.FOG_MODE)]
        .map(([value])=>value), [GL.DECAL, GL.LINEAR, GL.CLAMP, GL.SPHERE_MAP, GL.LINEAR]);
});

test('setting state each draw anew makes no list a call', async()=>{
    const gl = context();
    const values = [0, 0, 0, 1];
    const many = ()=>{
        for (let n = 0; n < 2000; n++)
        {
            values[0] = (n & 7) / 8;
            gl.glLightfv(GL.LIGHT0, GL.DIFFUSE, values);
            gl.glLightfv(GL.LIGHT0, GL.POSITION, values);
            gl.glLightf(GL.LIGHT0, GL.SPOT_EXPONENT, n & 7);
            gl.glMaterialfv(GL.FRONT, GL.DIFFUSE, values);
            gl.glLightModelfv(GL.LIGHT_MODEL_AMBIENT, values);
            gl.glFogfv(GL.FOG_COLOR, values);
            gl.glFogf(GL.FOG_DENSITY, n & 7);
            gl.glBlendColor(n & 1, 0, 0, 1);
            gl.glBlendFuncSeparate(GL.ONE, GL.ZERO, GL.ONE, GL.ZERO);
            gl.glTexEnvfv(GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, values);
            gl.glTexGenfv(GL.S, GL.OBJECT_PLANE, values);
            gl.glTexGenfv(GL.S, GL.EYE_PLANE, values);
            gl.glClipPlane(GL.CLIP_PLANE0, values);
        }
    };
    for (let round = 0; round < 10; round++)
    {
        many();
        await new Promise(resolve=>{
            setImmediate(resolve);
        });
    }
    const bytes = await bytesAllocatedBy(many, { within: '/graphics/opengl/', windows: 8 });
    const calls = 2000 * 13;
    // A list or two a call and the inverse's rows were 288; a number handed on is 18.
    assert.ok(bytes < calls * 48, `${(bytes / calls).toFixed(1)} bytes a call`);
});
