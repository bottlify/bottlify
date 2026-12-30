/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A device keeps what it is set, not the structure it is set with: the command ring fills one
 * light, material, viewport and rectangle again at each call, and the device writes over its
 * own. Direct3D 8's device and 9's alike.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDirect3D8 } from './device.js';
import { D3DFMT, D3DSBT, D3DSWAPEFFECT, D3D_OK } from './constants.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { blankLight, blankMaterial, createViewports, sameViewport, writeLight, writeMaterial }
    from './state-values.js';
import { deviceRooms } from '../../cache/testing.fixture.js';
import { settledBytes } from '../opengl/allocation.fixture.js';

const PARAMETERS = { swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1, backBufferWidth: 640,
    backBufferHeight: 480, backBufferFormat: D3DFMT.X8R8G8B8, enableAutoDepthStencil: true,
    autoDepthStencilFormat: D3DFMT.D24S8 };

/** @param {8 | 9} version @returns {any} */
function deviceOf(version){
    const root = /** @type {any} */ (version === 8 ? createDirect3D8(deviceRooms())
        : createDirect3D9(deviceRooms()));
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(root.CreateDevice({ ...PARAMETERS }, out), D3D_OK);
    return out.device;
}

/** The structures filled with values of `n`. */
const LIGHT = blankLight();
const MATERIAL = blankMaterial();
const VIEWPORT = { X: 0, Y: 0, Width: 0, Height: 0, MinZ: 0, MaxZ: 1 };
/** @param {number} n */
const fill = n=>{
    LIGHT.Type = 1 + n % 3;
    LIGHT.Diffuse.r = n + 0.25;
    LIGHT.Position.y = n + 0.5;
    LIGHT.Direction.z = n + 0.75;
    LIGHT.Phi = n / 64;
    MATERIAL.Ambient.g = n + 0.125;
    MATERIAL.Power = n + 0.5;
    VIEWPORT.X = n;
    VIEWPORT.Width = 100 + n;
    VIEWPORT.Height = 50;
    VIEWPORT.MinZ = n / 128;
};
/** What each holds for `n`, apart from the structures. @param {number} n */
const valuesOf = n=>{
    fill(n);
    return { light: writeLight(blankLight(), LIGHT), material: writeMaterial(blankMaterial(),
        MATERIAL), viewport: { ...VIEWPORT } };
};

for (const version of /** @type {(8 | 9)[]} */ ([8, 9]))
{
    /** @param {any} device @param {number} index */
    const read = (device, index)=>{
        /** @type {any} */
        const out = {};
        device.GetLight(index, out);
        device.GetMaterial(out);
        device.GetViewport(out);
        return { light: out.light, material: out.material, viewport: out.viewport };
    };
    /** @param {any} device @param {number} index @param {number} n */
    const set = (device, index, n)=>{
        fill(n);
        assert.equal(device.SetLight(index, LIGHT), D3D_OK);
        assert.equal(device.SetMaterial(MATERIAL), D3D_OK);
        assert.equal(device.SetViewport(VIEWPORT), D3D_OK);
        fill(63);
    };

    test(`Direct3D ${version} keeps the values of a structure filled again after the call`, ()=>{
        const device = deviceOf(version);
        set(device, 0, 1);
        assert.deepEqual(read(device, 0), valuesOf(1));
        const answered = read(device, 0);
        set(device, 1, 2);
        assert.deepEqual(read(device, 0).light, valuesOf(1).light, 'the other light its own');
        set(device, 0, 3);
        assert.deepEqual(read(device, 0), valuesOf(3), 'written over whole');
        assert.deepEqual(answered, valuesOf(1), 'what a getter answered is the caller\'s');
        answered.light.Diffuse.r = 99;
        answered.material.Ambient.g = 99;
        assert.deepEqual(read(device, 0), valuesOf(3), 'and nothing written there reaches it');
        assert.equal(device.release(), 0);
    });

    test(`a Direct3D ${version} state block holds what was captured, whatever is set after`, ()=>{
        const device = deviceOf(version);
        set(device, 0, 1);
        /** @type {any} */
        const out = {};
        assert.equal(device.CreateStateBlock(D3DSBT.ALL, out), D3D_OK);
        const apply = ()=>(version === 8 ? device.ApplyStateBlock(out.handle)
            : out.block.Apply());
        const capture = ()=>(version === 8 ? device.CaptureStateBlock(out.handle)
            : out.block.Capture());
        set(device, 0, 2);
        assert.equal(apply(), D3D_OK);
        assert.deepEqual(read(device, 0), valuesOf(1), 'as created');
        set(device, 0, 4);
        assert.deepEqual(read(device, 0), valuesOf(4));
        assert.equal(apply(), D3D_OK);
        assert.deepEqual(read(device, 0), valuesOf(1), 'a set after an apply did not reach it');
        set(device, 0, 5);
        assert.equal(capture(), D3D_OK);
        set(device, 0, 6);
        assert.equal(apply(), D3D_OK);
        assert.deepEqual(read(device, 0), valuesOf(5), 'as captured');
        // A block recorded between Begin and End.
        assert.equal(device.BeginStateBlock(), D3D_OK);
        set(device, 0, 7);
        assert.equal(device.EndStateBlock(out), D3D_OK);
        assert.deepEqual(read(device, 0), valuesOf(5), 'recorded, not set');
        assert.equal(apply(), D3D_OK);
        assert.deepEqual(read(device, 0), valuesOf(7), 'as recorded');
    });

    test(`Direct3D ${version}'s setters of a light, a material and a viewport a frame goes`
        + ' between make nothing', async()=>{
        const device = deviceOf(version);
        const frames = ()=>{
            for (let n = 0; n < 4000; n++)
            {
                fill(n % 8);
                device.SetLight(n & 1, LIGHT);
                device.SetMaterial(MATERIAL);
                device.SetViewport(VIEWPORT);
            }
        };
        frames();
        frames();
        const made = await settledBytes(frames, 65536);
        // Neither the copies nor the closures a setter once made at every call.
        assert.ok(made < 65536, `${made} bytes for 12000 calls`);
    });
}

test('a viewport set again is the one made before, and another\'s depth words are another', ()=>{
    const viewportOf = createViewports();
    const value = { X: 1, Y: 2, Width: 3, Height: 4, MinZ: 0, MaxZ: 1 };
    const first = viewportOf(value);
    assert.equal(viewportOf({ ...value }), first);
    assert.notEqual(viewportOf({ ...value, MinZ: -0 }), first, 'a zero of the other sign');
    const quiet = viewportOf({ ...value, MinZ: NaN, MinZWord: 0x7fc00000 });
    const signalling = viewportOf({ ...value, MinZ: NaN, MinZWord: 0x7f800001 });
    assert.notEqual(quiet, signalling);
    assert.equal(viewportOf({ ...value, MinZ: NaN, MinZWord: 0x7f800001 }), signalling);
    assert.deepEqual(signalling.depthWords, [0x7f800001, 0x3f800000]);
    for (let n = 0; n < 40; n++)
    {
        assert.equal(viewportOf({ ...value, X: 10 + n }).rect.x, 10 + n);
    }
    assert.deepEqual(viewportOf(value).rect, first.rect, 'made again once others took its place');
});

test('the initial viewport compares exact float words without stored depth words', ()=>{
    const make = createViewports();
    const set = make(VIEWPORT);
    const initial = { ...set };
    delete initial.depthWords;
    assert.ok(sameViewport(initial, set));
    assert.ok(!sameViewport(initial, make({ ...VIEWPORT, MinZ: -0 })));
    assert.ok(!sameViewport(initial, make({ ...VIEWPORT, MaxZWord: 0x3f800001 })));
    assert.ok(!sameViewport(initial, make({ ...VIEWPORT, Width: VIEWPORT.Width + 1 })));
});
