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
import { RUST_APIS } from './apis.js';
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
    try
    {
        await linking.shows.call('graphics', 'bring', [api]);
        await linking.shows.call('graphics', 'bring', [api]);
        return loaded;
    }
    finally
    {
        await served.close?.();
        await linking.close();
    }
}

const APIS = ['d3d7', 'd3d8', 'd3d9', 'd3d10', 'opengl'];

test('every API is in Rust whatever is asked, loaded once, but for Direct3D 7 to 9 by a test\'s'
    + ' false', async()=>{
    for (const rust of /** @type {const} */ ([undefined, true, 'direct3d10', false]))
    {
        for (const api of APIS)
        {
            assert.deepEqual(await brought(rust, api),
                rust === false && /^d3d[789]$/.test(api) ? [] : [api], `${api}, ${rust}`);
        }
    }
});

test('where a renderer does not load it is an error: no other is', async()=>{
    for (const api of APIS)
    {
        await assert.rejects(brought(undefined, api, { fails: true }),
            new RegExp(`${api} is not drawn: .*renderer.wasm: 404`));
    }
});

test('the parts themselves load, each playing its API', async()=>{
    for (const [api, load] of Object.entries(RUST_APIS))
    {
        assert.equal(typeof (await load()).PLAY[api], 'function');
    }
});
