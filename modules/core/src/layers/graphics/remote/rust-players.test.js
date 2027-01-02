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
 * A graphics worker opened with `rust`, asked to bring `api`.
 *
 * @param {import('./apis.js').RustAsked | undefined} rust @param {string} api
 * @param {{ fails?: boolean }} [how]
 */
async function brought(rust, api, { fails = false } = {}){
    const gpu = createFakeDevice();
    const linking = linkedGraphics(await lendingOver(1 << 20));
    /** @type {string[]} */
    const loaded = [];
    const names = ['opengl', 'd3d7', 'd3d8', 'd3d9', 'd3d10', 'd3d10-whole',
        'd3d10-census'];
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
    /** @type {string[]} */
    const refused = [];
    for (let k = 0; k < 2; k++)
    {
        await linking.shows.call('graphics', 'bring', [api])
            .catch((/** @type {any} */ e)=>refused.push(e.message));
    }
    const said = linking.told.filter(({ type })=>type === 'unloaded')
        .map(({ message })=>message);
    await served.close?.();
    await linking.close();
    return { loaded, said, ...refused.length ? { refused } : {} };
}

test('a run that says nothing draws Direct3D 7 to 9 in Rust', async()=>{
    for (const rust of /** @type {const} */ ([undefined, 'direct3d']))
    {
        for (const api of ['d3d7', 'd3d8', 'd3d9'])
        {
            assert.deepEqual(await brought(rust, api), { loaded: [api], said: [] });
        }
    }
});

test('OpenGL is in Rust whatever a run says', async()=>{
    for (const rust of /** @type {const} */ ([undefined, false, true, 'direct3d9', 'direct3d10']))
    {
        assert.deepEqual(await brought(rust, 'opengl'), { loaded: ['opengl'], said: [] });
    }
});

test('one that says no, or names another, has none of it', async()=>{
    assert.deepEqual(await brought(false, 'd3d9'), { loaded: [], said: [] });
    assert.deepEqual(await brought('direct3d9', 'd3d8'), { loaded: [], said: [] });
});

test('Direct3D 10 and 11 are in Rust only where they are asked for', async()=>{
    for (const rust of /** @type {const} */ ([undefined, false, 'direct3d', 'direct3d9']))
    {
        assert.deepEqual(await brought(rust, 'd3d10'), { loaded: [], said: [] }, `${rust}`);
    }
    // Their shaders alone, or all of the drawing.
    assert.deepEqual(await brought(true, 'd3d10'), { loaded: ['d3d10'], said: [] });
    assert.deepEqual(await brought('direct3d10', 'd3d10'), { loaded: ['d3d10-whole'], said: [] });
    assert.deepEqual(await brought('direct3d10-census', 'd3d10'),
        { loaded: ['d3d10-census'], said: [] });
    assert.deepEqual(await brought('direct3d10', 'd3d9'), { loaded: [], said: [] });
});

test('asked for, it is loaded once, as a library is brought', async()=>{
    assert.deepEqual(await brought(true, 'd3d7'), { loaded: ['d3d7'], said: [] });
    assert.deepEqual(await brought(true, 'd3d8'), { loaded: ['d3d8'], said: [] });
    assert.deepEqual(await brought('direct3d9', 'd3d9'), { loaded: ['d3d9'], said: [] });
});

test('where it does not load the JavaScript draws, and it is said once', async()=>{
    const { loaded, said } = await brought(true, 'd3d9', { fails: true });
    assert.deepEqual(loaded, ['d3d9'], 'not asked for again');
    assert.deepEqual(said, ['d3d9 is drawn in JavaScript: its renderer in Rust did not load:'
        + ' renderer.wasm: 404']);
});

test('OpenGL has no JavaScript to draw it: refused, and said once', async()=>{
    const { said, refused } = await brought(undefined, 'opengl', { fails: true });
    assert.deepEqual(said, ['opengl is not drawn: its renderer did not load: renderer.wasm: 404']);
    assert.equal(refused?.length, 2);
});

test('the parts themselves load, each playing its API', async()=>{
    for (const [name, load] of Object.entries(RUST_APIS))
    {
        const [api] = name.split('-');
        assert.ok(drawnInRust(true, api));
        assert.equal(typeof (await load()).PLAY[api], 'function');
    }
});
