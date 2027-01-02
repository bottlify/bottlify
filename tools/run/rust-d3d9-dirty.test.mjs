/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { machine, PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { bindings } from '../../modules/core/src/layers/graphics/d3d9-core/live/bindings.mjs';
import { commandSlot, runCommands } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { D3DFMT } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { coreAlone } from '../lib/d3d9-core-alone.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));
const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>
    [m.name, ()=>assert.fail('unexpected ' + m.name)]));

for (const volume of [false, true])
{
    const method = volume ? 'VolumeTexture.AddDirtyBox' : 'Texture.AddDirtyRect';
    test(method + ' validates inline data and preserves the same region as JS', ()=>{
        const { services } = machine({});
        const root = createDirect3D9({ ...services, backend: undefined, renderedElsewhere: true });
        /** @type {any} */
        const out = {};
        assert.equal(root.CreateDevice(PARAMETERS, out), 0);
        const device = out.device;
        const make = ()=>{
            /** @type {any} */
            const result = {};
            const code = volume
                ? device.CreateVolumeTexture(8, 8, 4, 1, 0, D3DFMT.A8R8G8B8, 2, result)
                : device.CreateTexture(8, 8, 1, 0, D3DFMT.A8R8G8B8, 2, result);
            assert.equal(code, 0);
            result.texture.takeDirtyRegion();
            return result.texture;
        };
        const target = make(), control = make();
        const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
        assert.equal(core.reset(8, 8), 0);
        assert.ok(core.create_image(17, 8, 8, volume ? 4 : 1, 1, volume ? 4 : 2,
            0, D3DFMT.A8R8G8B8, 2, 0) > 0);
        const head = core.com_changes()/4;
        const slot = commandSlot(method);
        /** @param {any} coords */
        const record = coords=>[slot, 16+4*coords.length, 123, 1234, ...coords];
        const a = record(volume ? [1, 2, 3, 5, 1, 2] : [1, 2, 3, 5]);
        const b = record(volume ? [2, 0, 7, 3, 0, 3] : [2, 0, 7, 3]);
        const words = new Uint32Array(core.memory.buffer);
        /** @param {any} data */
        function replay(data){
            words.set(data, core.input()/4);
            words.set([17, 17], core.objects()/4);
            return core.replay_objects(data.length*4, 2);
        }
        const data = [...a, ...b];
        const bytes = new Uint8Array(Uint32Array.from(data).buffer);
        assert.equal(runCommands(device, bytes, [control, control], name=>assert.fail(name)), 2);
        assert.equal(replay(data), 2);
        assert.equal(bindings(device)(words, head, [target, target]), 2);
        const region = control.takeDirtyRegion();
        assert.equal(region.right, 7);
        assert.equal(region.left, 1);
        assert.deepEqual(target.takeDirtyRegion(), region);
        assert.equal(replay([...a, ...record([0, 0, 2])]), -1);
        assert.equal(replay([...a, ...record(volume ? [0, 0, 8, 8, 0, 5] : [0, 0, 9, 8])]), -1);
        assert.equal(target.takeDirtyRegion(), null);
    });
}
