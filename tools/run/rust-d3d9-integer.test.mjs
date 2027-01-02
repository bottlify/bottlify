/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { packets, constantLimit } from '../../modules/core/src/layers/graphics/d3d9-core/live/packets.mjs';
import { machine, PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { commandSlot, runCommands } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { D3DERR_INVALIDCALL } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { coreAlone } from './d3d9-core-alone.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));
const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>
    [m.name, ()=>assert.fail('unexpected ' + m.name)]));
function fixture(){
    /** @type {any} */
    const out = {};
    assert.equal(createDirect3D9(machine({}).services).CreateDevice({ ...PARAMETERS }, out), 0);
    const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
    assert.equal(core.reset(1024, 768), 0);
    const input = new Uint8Array(core.memory.buffer, core.input(), core.capacity());
    const replay = (/** @type {number} */ n)=>core.replay_objects(n, 0);
    const pipe = packets({ input, replay, replayDirect: replay });
    return { core, device: out.device, input, pipe };
}
/** @param {string} name @param {number} start @param {number} n @param {any} data */
const record = (name, start, n, data)=>
    [commandSlot(name), 20 + data.length*4, start, 1, n, ...data];
/** @param {any} core @param {any} pixel @param {any} bool */
const read = (core, pixel, bool)=>new Uint32Array(core.memory.buffer,
    core.extra_constant_words(+pixel, +bool), bool ? 16 : 64).slice();
for (const pixel of [false, true])
{
    for (const bool of [false, true])
    {
        const name = (pixel ? 'Pixel' : 'Vertex') + 'ShaderConstant' + (bool ? 'B' : 'I');
        const set = 'Set' + name;
        const width = bool ? 1 : 4;
        const Type = bool ? Uint32Array : Int32Array;
        test(set + ' preserves JS register bits, boundaries, isolation and reset', ()=>{
            const { device, core, input, pipe } = fixture();
            assert.equal(constantLimit(set), 16);
            const data = Type.from([77, -1, 0x80000000, 0, 0x7fffffff, 2, 7, 0, 1])
                .subarray(1, 1 + width*2);
            const verify = ()=>{
                /** @type {any} */
                const out = {};
                assert.equal(device['Get' + name](0, 16, out), 0);
                assert.deepEqual(read(core, pixel, bool), new Uint32Array(out.values.buffer));
                assert.equal(read(core, !pixel, bool).some(Boolean), false);
                assert.equal(read(core, pixel, !bool).some(Boolean), false);
            };
            assert.equal(device[set](14, data, 2), 0);
            assert.equal(pipe.single(set, [14, data, 2]), 1);
            verify();
            const batch = new Uint8Array(Uint32Array.from(record(set, 0, 2, data)).buffer);
            assert.equal(runCommands(device, batch, [], n=>assert.fail(n)), 1);
            assert.equal(pipe.send(batch), 1);
            verify();
            assert.equal(device[set](16, data, 0), 0);
            assert.equal(pipe.single(set, [16, data, 0]), 1);
            verify();
            assert.equal(device[set](15, data, 2), D3DERR_INVALIDCALL);
            assert.equal(pipe.single(set, [15, data, 2]), -1);
            assert.equal(pipe.single(set, [0xffffffff, data, 1]), -1);
            assert.throws(()=>pipe.single(set, [0, data, 3]), /Malformed/);
            verify();

            // One invalid record rolls back earlier valid writes to the same file.
            const valid = record(set, 3, 2, data);
            const truncated = record(set, 4, 2, data.subarray(1));
            const joined = Uint32Array.from([...valid, ...truncated]);
            input.set(new Uint8Array(joined.buffer));
            assert.equal(core.replay_objects(joined.byteLength, 0), -1);
            verify();
            assert.equal(core.reset_state(320, 240), 0);
            assert.equal(read(core, pixel, bool).some(Boolean), false);
        });
    }
}
