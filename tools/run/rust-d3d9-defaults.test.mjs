/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { resources } from '../../modules/core/src/layers/graphics/d3d9-core/live/resources.mjs';
import { machine, PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { D3DFMT } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { coreAlone } from '../lib/d3d9-core-alone.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));
const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>
    [m.name, ()=>assert.fail('unexpected ' + m.name)]));

for (const enabled of [false, true])
{
    test('implicit backbuffer survives slot 37, auto depth ' + enabled, ()=>{
        const { services } = machine({});
        const root = createDirect3D9({ ...services, backend: undefined, renderedElsewhere: true });
        /** @type {any} */
        const out = {};
        const p = { ...PARAMETERS, enableAutoDepthStencil: enabled,
            autoDepthStencilFormat: D3DFMT.D24S8 };
        assert.equal(root.CreateDevice(p, out), 0);
        const { device } = out;
        const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
        /** @type {any[]} */
        const defaults = [];
        const probe = {
            /** @param {any} rt @param {any} ds */
            setDefaultSurfaces(rt, ds){
                defaults.push([rt, ds]);
                assert.equal(core.default_surfaces(rt, ds), 0);
            },
            /** @param {any} w @param {any} h */
            reset(w, h){ assert.equal(core.reset_state(w, h), 0); },
        };
        assert.equal(core.reset(8, 8), 0);
        const store = resources(device, services.guest, probe, {});
        const verify = ()=>{
            const [color, depth] = defaults.at(-1);
            assert.ok(color > 0);
            assert.equal(depth !== 0, enabled);
            const /** @type {any} */ current = {}, /** @type {any} */ back = {};
            assert.equal(device.GetRenderTarget(0, current), 0);
            assert.equal(store.identify(current.surface), color);
            assert.equal(device.GetBackBuffer(0, 0, 0, back), 0);
            assert.equal(store.identify(back.surface), color);
            assert.equal(current.surface, back.surface);
            back.surface.release();
            assert.equal(current.surface.release(), 0);
            const slot = commandSlot('SetRenderTarget');
            new Uint32Array(core.memory.buffer, core.input(), 4).set([slot, 16, 0, 123]);
            new Uint32Array(core.memory.buffer, core.objects(), 1)[0] = color;
            assert.equal(core.replay_objects(16, 1), 1);
            if (enabled)
            {
                assert.equal(device.GetDepthStencilSurface(current), 0);
                assert.equal(store.identify(current.surface), depth);
                assert.equal(current.surface.release(), 0);
            }
        };
        verify();
        assert.equal(defaults.length, 1);
        assert.equal(device.Reset({ ...p, backBufferWidth: 16 }), 0);
        store.reset(16, 8, enabled);
        verify();
        assert.equal(defaults.length, 2);
        assert.notEqual(defaults[0][0], defaults[1][0]);
    });
}
