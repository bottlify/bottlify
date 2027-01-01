/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { machine,
    PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));
import { surfacePitch,
    surfaceBytes } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
const fresh = ()=>{
    const imports = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>[m.name, ()=>{}]));
    return /** @type {any} */ (new WebAssembly.Instance(wasm, { gpu: imports }).exports);
};
const clear = [0, 0, 0, 0];
/** @param {any} core @param {number} id @param {any} layout @param {number[][]} copies */
function select(core, id, layout, copies){
    const count = layout.length;
    const table =
        new Uint32Array(core.memory.buffer, core.texture_update_words(),
            4*count+5*copies.length);
    table.fill(0x42424242);
    layout.forEach((/** @type {any} */ [base, pitch], /** @type {number} */ i)=>
        table.set([base, base / 2 ** 32, pitch], 4*i));
    table.set(copies.flatMap(([to, ...rest])=>[to, to / 2 ** 32, ...rest]), 4*count);
    const hits = core.texture_updates(id, count, copies.length);
    assert.ok(hits>=0, String(hits));
    const out =
        layout.map((/** @type {any} */ _, /** @type {number} */ i)=>[...table.slice(4*i, 4*i+4)]);
    assert.equal(hits, out.filter((/** @type {any} */ v)=>v[2]).length);
    return out;
}

test('real Wasm handles odd guest pitch, level boundary, non-monotone cube faces and shape limits',
    ()=>{
        const core = fresh();
        assert.ok(core.create_image(17, 15, 15, 1, 4, 3, 0, 23, 0, 0)>0);
        const layout = [];
        for (const face of [4, 2, 3, 5, 0, 1])
        {
            let base = 0xe0000000+face*4096;
            for (const side of [15, 7, 3, 1])
            {
                layout.push([base, surfacePitch(23, side)]);
                base += surfaceBytes(23, side, side);
            }
        }
        const moves = [[layout[7][0], 4, 2, 1], [layout[21][0]+2*16+8, 16, 6, 3],
            [layout[2][0]+4+8*2, 8, 2, 1], [layout[0][0]+32+2, 32, 8, 3]];
        const want = layout.map(()=>clear);
        want[0] = [1, 1, 5, 4]; want[2] = [2, 2, 3, 3]; want[7] = [0, 0, 1, 1]; want[21] =
            [4, 2, 7, 5];
        assert.deepEqual(select(core, 17, layout, moves), want);
        for (const args of [[17, 24, 0], [17, 25, 1], [17, 24, 25], [17, 91, 1], [999, 24, 1]])
        {
            assert.ok(core.texture_updates(...args)<0);
        }
        assert.ok(core.create_image(18, 16, 16, 4, 1, 4, 0, 21, 0, 0)>0);
        assert.ok(core.texture_updates(18, 1, 1)<0);
    });

test('levels past 4 GiB, and two of them 4 GiB apart, are told from one another', ()=>{
    const core = fresh();
    assert.ok(core.create_image(3, 32, 32, 1, 2, 2, 0, 21, 0, 0)>0);
    const far = 0x140010000;
    const layout = [[far, 128], [far + 2 ** 32, 64]];
    assert.deepEqual(select(core, 3, layout, [[far + 2 ** 32 + 4, 64, 8, 2]]),
        [clear, [1, 0, 3, 2]]);
    assert.deepEqual(select(core, 3, layout, [[far - 2 ** 32, 128, 4, 1]]), [clear, clear]);
    // A level across the 4 GiB boundary.
    const across = 2 ** 32 - 128;
    assert.deepEqual(select(core, 3, [[across, 128], [far, 64]], [[2 ** 32 + 8, 128, 4, 1]]),
        [[2, 1, 3, 2], clear]);
});

test('compressed levels and bad texel alignment take the full matching level only', ()=>{
    const core = fresh();
    assert.ok(core.create_image(1, 32, 32, 1, 2, 2, 0, 0x31545844, 0, 0)>0);
    const layout = [[1000, 64], [1512, 32]];
    assert.deepEqual(select(core, 1, layout, [[1512, 32, 8, 1]]), [clear, [0, 0, 16, 16]]);
    assert.ok(core.create_image(2, 32, 32, 1, 2, 2, 0, 21, 0, 0)>0);
    const a = [[0x10000, 128], [0x11000, 64]];
    for (const copy of [[0x10001, 128, 4, 1], [0x10000, 127, 4, 2], [0x10000, 128, 5, 2],
        [0x10000, 128, 4, 0], [0x10000, 128, 4, 33], [0x1007c, 128, 8, 1]])
    {
        assert.deepEqual(select(core, 2, a, [copy]), [[0, 0, 32, 32], clear]);
    }
    assert.deepEqual(select(core, 2, a, [[0x10000, 128, 4, 1], [0x10108, 128, 8, 3]]),
        [[0, 0, 4, 5], clear]);
});

test('all 90 cube slots, including the last 1x1 level, can be hit together', ()=>{
    const core = fresh();
    assert.ok(core.create_image(41, 16384, 16384, 1, 15, 3, 0, 28, 0, 0)>0);
    let at = 0x1000;
    const layout = Array.from({ length: 90 }, (_, i)=>{
        const size = 16384>>(i%15), pitch = surfacePitch(28, size), base = at;
        at += size*pitch;
        return [base, pitch];
    });
    const moves = layout.map(([base, pitch])=>[base, pitch, 1, 1]);
    assert.deepEqual(select(core, 41, layout, moves), layout.map(()=>[0, 0, 1, 1]));
});
/** @param {import('node:test').TestContext} t */
function activeDevice(t){
    const { gpu, services } = machine({});
    const gpuDevice = { ...gpu.device, createSampler: services.createSampler, queue: gpu.queue };
    /** @type {any[]} */
    const seen = [];
    const Native = WebAssembly.Instance;
    WebAssembly.Instance = class extends Native {
        /** @param {WebAssembly.Module} m @param {any} imports */
        constructor(m, imports){
            super(m, imports);
            if (m!==wasm)
            {
                return;
            }
            const /** @type {any} */ exports = { ...this.exports },
                /** @type {any} */ invoke = exports.texture_updates;
            exports.texture_updates =
                (/** @type {any} */ id, /** @type {number} */ slots, /** @type {any} */ moves)=>{
                    const hr = invoke(id, slots, moves);
                    const words =
                    new Uint32Array(exports.memory.buffer, exports.texture_update_words(), 4*slots);
                    for (let i = 0;i<slots;i++)
                    {
                        const [left, top, right, bottom] = words.subarray(i*4, i*4+4);
                        if (right)
                        {
                            seen.push([i%3, Math.floor(i/3), { left, top, right, bottom }]);
                        }
                    }
                    return hr;
                };
            Object.defineProperty(this, 'exports', { value: exports });
        }
    };
    t.after(()=>{ WebAssembly.Instance = Native; });
    let layout;
    const factory =
        rustFactory(services,
            (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h,
                /** @type {any} */ settings)=>
            {
                const probe = createProbeSync(device, wasm, w, h, settings);
                const moves = probe.invalidateMoves;
                probe.invalidateMoves = (...args)=>{
                    layout ??= args[1];
                    assert.equal(args[1], layout);
                    return moves(...args);
                };
                return probe;
            }, ()=>{});
    /** @type {any} */
    const rust = {};
    assert.equal(factory.make({ ...services, gpuDevice }).CreateDevice({ ...PARAMETERS }, rust), 0);
    t.after(factory.closeAll);
    t.after(()=>assert.deepEqual(gpu.errors, []));
    return { d: rust.device, seen };
}
for (const cube of [false, true])
{
    test('active '+(cube?'cube':'2D')
        +' copies to shorter chain, projects only matching face and mips', t=>{
        const { d, seen } = activeDevice(t);
        /** @param {number} side @param {number} count @param {number} pool */
        const make = (side, count, pool)=>{
            /** @type {any} */
            const o = {};
            const hr =
                cube?d.CreateCubeTexture(side, count, 0, 21, pool, o)
                    :d.CreateTexture(side, side, count, 0, 21, pool, o);
            assert.equal(hr, 0);
            return o.texture;
        };
        const src = make(32, 4, 2), dst = make(16, 3, 0);
        const sync = ()=>assert.equal(d.UpdateTexture(src, dst, {}), 0);
        sync();
        assert.equal(d.SetTexture(0, dst), 0);
        seen.length = 0;
        for (const face of cube?[5, 2]:[0, 0])
        {
            assert.equal(src.AddDirtyRect({ left: 8, top: 8, right: 24, bottom: 24 }, face), 0);
            sync();
            assert.deepEqual(seen.splice(0), [4, 2, 1].map((n, level)=>
                [level, face, { left: n, top: n, right: 3*n, bottom: 3*n }]));
            sync();
            assert.deepEqual(seen, []);
        }
    });
}
