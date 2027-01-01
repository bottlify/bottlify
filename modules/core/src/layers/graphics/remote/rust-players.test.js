/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which renderer the graphics worker loads (`graphics.rust`): the Rust in place of the JavaScript
 * and never beside it, for Direct3D 7 to 9 unless a run says no, for OpenGL where it is asked for,
 * and the JavaScript where it does not load.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { roomy } from '../../cache/testing.fixture.js';
import { RUST_APIS, drawnInRust } from './apis.js';
import { lendingOver } from './lending.fixture.js';
import { serveGraphics } from './worker.js';
import { linkedGraphics } from './worker.fixture.js';

/**
 * A graphics worker opened with `rust`, asked to bring `api` for a process of `pointerSize`.
 *
 * @param {import('./apis.js').RustAsked | undefined} rust @param {string} api
 * @param {{ pointerSize?: number, fails?: boolean, undrawn?: boolean }} [how]
 */
async function brought(rust, api, { pointerSize = 4, fails = false, undrawn = false } = {}){
    const gpu = createFakeDevice();
    const linking = linkedGraphics(await lendingOver(1 << 20));
    /** @type {string[]} */
    const loaded = [];
    const names = ['opengl', 'd3d7', 'd3d8', 'd3d9', 'd3d10'];
    const parts = Object.fromEntries(names.map(name=>[name, async()=>{
        loaded.push(name);
        if (fails)
        {
            throw new Error('renderer.wasm: 404');
        }
        return { PLAY: { [name]: ()=>null } };
    }]));
    const space = roomy.api.space('rust-players');
    const served = serveGraphics({ postMessage: ()=>{} }, {
        run: linking.run, handlers: linking.handlers, rustParts: parts,
        hold: (key, length, options)=>space.hold(key, length, options),
        gpu: { requestAdapter: async()=>({ features: gpu.device.features, info: {},
            requestDevice: async()=>gpu.device }) },
    });
    await linking.shows.call('graphics', 'open', [{ frames: 'count' }]);
    if (rust !== undefined)
    {
        await linking.shows.call('graphics', 'rust', [rust]);
    }
    await linking.shows.call('graphics', 'bring', [api, pointerSize, undrawn]);
    await linking.shows.call('graphics', 'bring', [api, pointerSize, undrawn]);
    const said = linking.told.filter(({ type })=>type === 'late').map(({ message })=>message);
    await served.close?.();
    await linking.close();
    return { loaded, said };
}

test('a run that says nothing draws Direct3D 7 to 9 in Rust, and OpenGL but for a'
    + ' program that asks for more', async()=>{
    for (const rust of /** @type {const} */ ([undefined, 'direct3d']))
    {
        for (const api of ['d3d7', 'd3d8', 'd3d9'])
        {
            assert.deepEqual(await brought(rust, api), { loaded: [api], said: [] });
            assert.deepEqual(await brought(rust, api, { pointerSize: 8 }),
                { loaded: [], said: [] });
        }
        assert.deepEqual(await brought(rust, 'opengl'),
            { loaded: rust ? [] : ['opengl'], said: [] });
        assert.deepEqual(await brought(rust, 'opengl', { undrawn: true }),
            { loaded: [], said: [] });
    }
    assert.deepEqual(await brought(true, 'opengl', { undrawn: true }),
        { loaded: ['opengl'], said: [] }, 'asked for, it is there whatever the program asks');
});

test('one that says no, or names another, has none of it', async()=>{
    assert.deepEqual(await brought(false, 'opengl'), { loaded: [], said: [] });
    assert.deepEqual(await brought(false, 'd3d9'), { loaded: [], said: [] });
    assert.deepEqual(await brought('direct3d9', 'opengl'), { loaded: [], said: [] });
    assert.deepEqual(await brought('direct3d9', 'd3d8'), { loaded: [], said: [] });
});

test('Direct3D 10 and 11 are in Rust only where they are asked for, at either width', async()=>{
    for (const pointerSize of [4, 8])
    {
        for (const rust of /** @type {const} */ ([undefined, false, 'direct3d', 'direct3d9']))
        {
            assert.deepEqual(await brought(rust, 'd3d10', { pointerSize }),
                { loaded: [], said: [] }, `${rust}`);
        }
        for (const rust of /** @type {const} */ ([true, 'direct3d10']))
        {
            assert.deepEqual(await brought(rust, 'd3d10', { pointerSize }),
                { loaded: ['d3d10'], said: [] });
        }
    }
    assert.deepEqual(await brought('direct3d10', 'd3d9'), { loaded: [], said: [] });
});

test('asked for, it is loaded once, as a library is brought', async()=>{
    assert.deepEqual(await brought(true, 'd3d7'), { loaded: ['d3d7'], said: [] });
    assert.deepEqual(await brought(true, 'd3d8'), { loaded: ['d3d8'], said: [] });
    assert.deepEqual(await brought(true, 'opengl'), { loaded: ['opengl'], said: [] });
    assert.deepEqual(await brought('direct3d9', 'd3d9'), { loaded: ['d3d9'], said: [] });
});

test('a 64-bit process draws OpenGL in Rust, and Direct3D 9, whose addresses it does not hold,'
    + ' in JavaScript', async()=>{
    assert.deepEqual(await brought(true, 'opengl', { pointerSize: 8 }),
        { loaded: ['opengl'], said: [] });
    assert.deepEqual(await brought(true, 'd3d9', { pointerSize: 8 }), { loaded: [], said: [] });
});

test('where it does not load the JavaScript draws, and it is said once', async()=>{
    const { loaded, said } = await brought(true, 'opengl', { fails: true });
    assert.deepEqual(loaded, ['opengl'], 'not asked for again');
    assert.deepEqual(said, ['opengl is drawn in JavaScript: its renderer in Rust did not load:'
        + ' renderer.wasm: 404']);
});

test('the parts themselves load, each playing its API', async()=>{
    for (const [api, load] of Object.entries(RUST_APIS))
    {
        assert.ok(drawnInRust(true, api, 4));
        assert.equal(typeof (await load()).PLAY[api], 'function');
    }
});
