/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What each way a program draws and writes asks of the GPU a frame, by the core in Rust and by the
 * renderer in JavaScript: submits, passes, uploads and their bytes. A frame of one command by
 * itself, as a program's stream of many hides what one of them costs (`asks.itest.js` has those).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D3DCLEAR, D3DFMT, D3DPOOL, D3D_OK } from '../d3d8/constants.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import {
    deviceOn, emptied, openedWorker, programMemory, rootOn, settle,
} from './played-root.fixture.js';

const [WARM, FRAMES] = [14, 6];
const [DYNAMIC, DISCARD, NOOVERWRITE] = [0x208, 0x2000, 0x1000];
/** D3DFVF_XYZ | D3DFVF_TEX1, and a vertex of it. */
const [XYZ_TEX1, STRIDE] = [0x102, 20];
const [LARGE, SIDE] = [20000, 128];
const CORNER = { left: 0, top: 0, right: 8, bottom: 8 };
const WHOLE = { left: 0, top: 0, right: SIDE, bottom: SIDE };
const MIDDLE = { left: 100, top: 100, right: 108, bottom: 108 };

/**
 * What a frame is made with: each write fills with a byte no write before it had.
 *
 * @param {any} d  the recorded device
 */
function toolsOf(d){
    const guest = programMemory();
    let written = 0;
    const made = (/** @type {string} */ call, /** @type {any[]} */ ...args)=>{
        /** @type {any} */
        const out = {};
        assert.equal(d[call](...args, out), D3D_OK, call);
        return Object.values(out)[0];
    };
    const texture = (/** @type {number} */ levels, /** @type {number} */ pool,
        /** @type {number} */ format = D3DFMT.A8R8G8B8)=>
        made('CreateTexture', SIDE, SIDE, levels, 0, format, pool);
    /** @type {any} */
    const r = {
        d,
        buffer: made('CreateVertexBuffer', 4096, 0, XYZ_TEX1, D3DPOOL.MANAGED),
        dynamic: made('CreateVertexBuffer', LARGE, DYNAMIC, XYZ_TEX1, D3DPOOL.DEFAULT),
        managed: made('CreateVertexBuffer', LARGE, 0, XYZ_TEX1, D3DPOOL.MANAGED),
        indices: made('CreateIndexBuffer', 4096, 0, 101, D3DPOOL.MANAGED),
        texture: texture(1, D3DPOOL.MANAGED), chain: texture(0, D3DPOOL.MANAGED),
        one: texture(1, D3DPOOL.MANAGED, D3DFMT.L8),
        system: texture(1, D3DPOOL.SYSTEMMEM), updated: texture(1, D3DPOOL.DEFAULT),
        queries: [0, 1, 2, 3].map(()=>made('CreateQuery', 9)),
        shader: (/** @type {Uint32Array} */ tokens)=>made('CreateVertexShader', tokens),
        bytes: (/** @type {number} */ length)=>new Uint8Array(length).fill(++written & 63),
        /** @param {any} buffer @param {number} at @param {number} length */
        write(buffer, at, length, flags = 0){
            /** @type {any} */
            const out = {};
            assert.equal(buffer.Lock(at, length, out, flags), D3D_OK);
            guest.setBytes(out.pBits, r.bytes(length));
            buffer.Unlock();
        },
        texels(/** @type {any} */ into, /** @type {any} */ rect, bytes = 4){
            /** @type {any} */
            const out = {};
            assert.equal(into.LockRect(0, out, rect, 0), D3D_OK);
            const { left, top, right, bottom } = rect ?? WHOLE;
            const row = r.bytes((right - left) * bytes);
            for (let y = 0; y < bottom - top; y++)
            {
                guest.setBytes(out.pBits + y * out.Pitch, row);
            }
            into.UnlockRect(0);
        },
        draw: (/** @type {any} */ buffer = r.buffer, first = 0)=>{
            d.SetStreamSource(0, buffer, 0, STRIDE);
            assert.equal(d.DrawPrimitive(4, first, 1), D3D_OK);
        },
        textured(/** @type {any} */ with_){
            d.SetTexture(0, with_);
            r.draw();
        },
    };
    return r;
}

/** vs_2_0, a skinned model's: a0.x = v0.x; oPos = c[a0.x + 4]; oT0 = v0. */
const SKINNED = Uint32Array.of(0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000,
    0x0200002e, 0xb0010000, 0x90000000, 0x03000001, 0x800f0000, 0xa0e42004, 0xb0000000,
    0x02000001, 0xc00f0000, 0x80e40000, 0x02000001, 0xe00f0000, 0x90e40000, 0xffff);

/** @typedef {ReturnType<typeof toolsOf>} Tools */
/** @param {number} count @param {(k: number) => void} each */
const times = (count, each)=>Array.from({ length: count }, (_, k)=>each(k));
/** A frame each, by what it does. @type {Record<string, (r: Tools) => void>} */
const SCENES = {
    'both ends of a managed buffer written': r=>{
        r.write(r.managed, 0, 64);
        r.write(r.managed, LARGE - 64, 64);
        r.draw(r.managed);
        r.draw(r.managed, LARGE / STRIDE - 3);
    },
    'a dynamic buffer discarded and written whole for each draw': r=>times(4, ()=>{
        r.write(r.dynamic, 0, LARGE, DISCARD);
        r.draw(r.dynamic);
    }),
    'a dynamic buffer appended to, a draw of each piece': r=>times(10, k=>{
        r.write(r.dynamic, k * 2000, 2000, k ? NOOVERWRITE : DISCARD);
        r.draw(r.dynamic, k * 100);
    }),
    'a managed buffer written again between draws': r=>times(6, ()=>{
        r.write(r.managed, 0, 60);
        r.draw(r.managed);
    }),
    'vertices of the program\'s memory': r=>times(6, ()=>
        r.d.DrawPrimitiveUP(4, 200, r.bytes(600 * STRIDE), STRIDE)),
    'more vertices of it than one buffer of uploads has': r=>times(20, ()=>
        r.d.DrawPrimitiveUP(4, 200, r.bytes(600 * STRIDE), STRIDE)),
    'a corner of a texture written': r=>{
        r.texels(r.texture, CORNER);
        r.textured(r.texture);
    },
    'two corners of a texture written': r=>{
        r.texels(r.texture, CORNER);
        r.texels(r.texture, MIDDLE);
        r.textured(r.texture);
    },
    'a texture written whole between draws of it': r=>times(3, ()=>{
        r.texels(r.texture, null);
        r.textured(r.texture);
    }),
    'the top of a chain of levels written': r=>{
        r.texels(r.chain, null);
        r.textured(r.chain);
    },
    'a texture of one byte a texel written': r=>{
        r.texels(r.one, null, 1);
        r.textured(r.one);
    },
    'a corner of a texture updated from memory': r=>{
        r.texels(r.system, CORNER);
        r.d.UpdateTexture(r.system, r.updated);
        r.textured(r.updated);
    },
    'an update with nothing written': r=>{
        r.d.UpdateTexture(r.system, r.updated);
        r.textured(r.updated);
    },
    'a world of its own for each draw': r=>times(20, k=>{
        r.d.SetTransform(256, Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, k,
            r.bytes(1)[0], 0, 1));
        r.draw();
    }),
    'a skinned model, its bones written for each draw': r=>{
        r.d.SetVertexShader(r.skinned ??= r.shader(SKINNED));
        times(12, ()=>{
            r.d.SetVertexShaderConstantF(4, new Float32Array(60 * 4).fill(r.bytes(1)[0]), 60);
            r.draw();
        });
        r.d.SetVertexShader(null);
    },
    'occlusion queries': r=>r.queries.forEach((/** @type {any} */ query)=>{
        query.Issue(2);
        r.draw();
        query.Issue(1);
        r.draw();
    }),
};

/**
 * What a scene's frame asks, on the average.
 *
 * @param {(r: Tools) => void} scene @param {boolean} rust @param {number} [flags]  the device's
 */
async function askedBy(scene, rust, flags){
    const gpu = createFakeDevice();
    Object.assign(gpu.device, { createSampler: ()=>({}) });
    const { scope, linking, served } = await openedWorker(gpu);
    linking.handlers.graphics.rust(rust);
    const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {} });
    try
    {
        const { device } = deviceOn(sender, {}, flags);
        const r = toolsOf(device);
        device.SetFVF(XYZ_TEX1);
        device.SetIndices(r.indices);
        const sum = (/** @type {string} */ op, /** @type {(call: any) => number} */ of)=>
            gpu.of(op).reduce((/** @type {number} */ all, /** @type {any} */ call)=>
                all + of(call), 0);
        const now = ()=>({
            submits: gpu.count('submit'), passes: gpu.count('beginRenderPass'),
            draws: gpu.count('draw') + gpu.count('drawIndexed'),
            'texture writes': gpu.count('writeTexture') + gpu.count('copyBufferToTexture'),
            // What goes up by a buffer mapped as it is made is as much sent as what is written.
            bytes: sum('writeBuffer', call=>call.bytes.length) + sum('createBuffer',
                call=>(call.descriptor.mappedAtCreation ? call.descriptor.size : 0)),
            copied: sum('copyBufferToBuffer', call=>call.size),
        });
        /** @type {ReturnType<typeof now> | null} */
        let before = null;
        for (let frame = 0; frame < WARM + FRAMES; frame++)
        {
            before = frame === WARM ? now() : before;
            device.Clear(0, null, D3DCLEAR.TARGET, 0xff000000, 1, 0);
            device.BeginScene();
            scene(r);
            device.EndScene();
            await device.Present();
            sender.flush();
            for (let turn = 0; turn < 500 && (turn < 3 || sender.behind() > 0); turn++)
            {
                await settle();
            }
        }
        const after = now();
        assert.deepEqual(gpu.errors, []);
        return Object.fromEntries(Object.entries(after).map(([name, count])=>[name,
            (count - /** @type {any} */ (before)[name]) / FRAMES]));
    }
    finally
    {
        sender.close();
        served.close();
        await linking.close();
        emptied();
    }
}

/** D3DCREATE's: who processes vertices decides how many constants a shader has. */
const DEVICES = { hardware: 0x40, software: 0x20, mixed: 0x80 };
for (const [kind, flags] of Object.entries(DEVICES))
{
    for (const [name, scene] of Object.entries(SCENES))
    {
        test(`on a ${kind} device the core in Rust asks the GPU for no more than JavaScript: ${
            name}`, async()=>{
            const script = await askedBy(scene, false, flags);
            const rust = await askedBy(scene, true, flags);
            const both = JSON.stringify({ script, rust });
            assert.ok(script.draws > 0, 'it draws');
            assert.equal(rust.draws, script.draws, both);
            for (const what of ['submits', 'passes', 'texture writes'])
            {
                assert.ok(rust[what] <= script[what], `${what}: ${both}`);
            }
            // A call the host makes ends a run, and the first draw of the next has its constants
            // sent again: 1.4 KB, as often as there are draws at the most.
            assert.ok(rust.bytes <= script.bytes + 1500 * (rust.draws + 1), `bytes: ${both}`);
            assert.ok(rust.copied <= script.copied + LARGE, `copied on the GPU: ${both}`);
        });
    }
}

test('parts of a texture written in any order are on the GPU as the program wrote them', async()=>{
    for (const rust of [false, true])
    {
        const gpu = createFakeDevice();
        Object.assign(gpu.device, { createSampler: ()=>({}) });
        const { scope, linking, served } = await openedWorker(gpu);
        linking.handlers.graphics.rust(rust);
        const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {} });
        try
        {
            const { device } = deviceOn(sender);
            const r = toolsOf(device);
            device.SetFVF(XYZ_TEX1);
            const mirror = new Uint8Array(SIDE * SIDE * 4);
            let state = 7;
            const next = (/** @type {number} */ below)=>{
                state = Math.imul(state, 1103515245) + 12345 >>> 0;
                return (state >>> 8) % below;
            };
            for (let frame = 0; frame < 60; frame++)
            {
                device.Clear(0, null, D3DCLEAR.TARGET, 0xff000000, 1, 0);
                times(1 + next(4), ()=>{
                    const [left, top] = [next(SIDE - 1), next(SIDE - 1)];
                    const rect = { left, top, right: left + 1 + next(Math.min(40, SIDE - left)),
                        bottom: top + 1 + next(Math.min(40, SIDE - top)) };
                    r.texels(r.texture, rect);
                    // Each pixel of it as `texels` filled it: one byte, the last taken.
                    const [value] = r.bytes(1);
                    for (let y = rect.top; y < rect.bottom; y++)
                    {
                        mirror.fill(value - 1 & 63, (y * SIDE + rect.left) * 4,
                            (y * SIDE + rect.right) * 4);
                    }
                    next(3) || r.textured(r.texture);
                });
                r.textured(r.texture);
                await device.Present();
                sender.flush();
                for (let turn = 0; turn < 500 && (turn < 3 || sender.behind() > 0); turn++)
                {
                    await settle();
                }
                const held = gpu.of('createTexture').map((/** @type {any} */ one)=>one.texture)
                    .filter((/** @type {any} */ one)=>one.bytes?.length === mirror.length
                        && one.bytes.some((/** @type {number} */ byte)=>byte !== 0));
                assert.ok(held.some((/** @type {any} */ one)=>Buffer.compare(
                    Buffer.from(one.bytes), Buffer.from(mirror)) === 0),
                `frame ${frame}, in ${rust ? 'Rust' : 'JavaScript'}`);
            }
            assert.deepEqual(gpu.errors, []);
        }
        finally
        {
            sender.close();
            served.close();
            await linking.close();
            emptied();
        }
    }
});
