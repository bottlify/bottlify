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
import { DIVISIONS } from './divide-draws.js';

/** ps_2_0: oC0 = c0. */
const PLAIN_PIXEL = Uint32Array.of(0xffff0200, 0x02000001, 0x800f0800, 0xa0e40000, 0xffff);
const [WARM, FRAMES] = [14, 6];
const DEPTH = { enableAutoDepthStencil: true, autoDepthStencilFormat: D3DFMT.D24S8 };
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
        targets: [0, 1].map(()=>{
            const picture = made('CreateTexture', SIDE, SIDE, 1, 1, D3DFMT.A8R8G8B8,
                D3DPOOL.DEFAULT);
            /** @type {any} */
            const level = {};
            assert.equal(picture.GetSurfaceLevel(0, level), D3D_OK);
            return { picture, surface: level.surface };
        }),
        depth: made('CreateDepthStencilSurface', SIDE, SIDE, D3DFMT.D24S8),
        queries: [0, 1, 2, 3].map(()=>made('CreateQuery', 9)),
        shader: (/** @type {Uint32Array} */ tokens)=>made('CreateVertexShader', tokens),
        pixels: (/** @type {Uint32Array} */ tokens)=>made('CreatePixelShader', tokens),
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
        level(/** @type {any} */ into, /** @type {number} */ level){
            /** @type {any} */
            const out = {};
            assert.equal(into.LockRect(level, out, null, 0), D3D_OK);
            guest.setBytes(out.pBits, r.bytes(out.Pitch * Math.max(1, SIDE >> level)));
            into.UnlockRect(level);
        },
        draw: (/** @type {any} */ buffer = r.buffer, first = 0)=>{
            d.SetStreamSource(0, buffer, 0, STRIDE);
            assert.equal(d.DrawPrimitive(4, first, 1), D3D_OK);
        },
        /** The pair drawn into, null for the device's own. @param {any} target @param {any} [z] */
        into(target, z){
            assert.equal(d.SetRenderTarget(0, target?.surface ?? r.back), D3D_OK);
            assert.equal(d.SetDepthStencilSurface(target ? z : r.backDepth), D3D_OK);
        },
        textured(/** @type {any} */ with_){
            d.SetTexture(0, with_);
            r.draw();
        },
    };
    /** @type {any} */
    const own = {};
    assert.equal(d.GetBackBuffer(0, 0, 0, own), D3D_OK);
    r.back = own.surface;
    assert.equal(d.GetDepthStencilSurface(own), D3D_OK);
    r.backDepth = own.surface;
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
    'a picture drawn into a texture, cleared first, and then drawn from': r=>{
        r.into(r.targets[0], r.depth);
        r.d.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER, 0, 1, 0);
        r.draw();
        r.into(null);
        r.textured(r.targets[0].picture);
        r.d.SetTexture(0, null);
    },
    'two pictures, one drawn from the other, under one depth': r=>{
        r.into(r.targets[0], r.depth);
        r.d.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER, 0, 1, 0);
        r.draw();
        r.into(r.targets[1], r.depth);
        r.d.Clear(0, null, D3DCLEAR.TARGET, 0, 1, 0);
        r.textured(r.targets[0].picture);
        r.into(null);
        r.textured(r.targets[1].picture);
        r.d.SetTexture(0, null);
    },
    'the back buffer left for a picture and come back to': r=>{
        r.draw();
        times(3, k=>{
            r.into(r.targets[k & 1], r.depth);
            r.d.SetTexture(0, null);
            r.draw();
            r.into(null);
            r.textured(r.targets[k & 1].picture);
        });
        r.d.SetTexture(0, null);
    },
    'a target set and nothing drawn in it': r=>{
        r.draw();
        r.into(r.targets[0], r.depth);
        r.into(null);
        r.draw();
    },
    'depth cleared between two halves of a frame': r=>{
        r.draw();
        r.d.Clear(0, null, D3DCLEAR.ZBUFFER, 0, 1, 0);
        r.draw();
    },
    'occlusion queries': r=>r.queries.forEach((/** @type {any} */ query)=>{
        query.Issue(2);
        r.draw();
        query.Issue(1);
        r.draw();
    }),
};

/**
 * The targets passes load and store, each the whole of it on a tiled GPU.
 *
 * @param {any[]} passes
 */
function passWork(passes){
    const work = { 'colour loads': 0, 'colour stores': 0, 'depth loads': 0, 'depth stores': 0 };
    for (const { descriptor } of passes)
    {
        for (const one of descriptor.colorAttachments)
        {
            work['colour loads'] += one?.loadOp === 'load' ? 1 : 0;
            work['colour stores'] += one?.storeOp === 'store' ? 1 : 0;
        }
        const z = descriptor.depthStencilAttachment;
        work['depth loads'] += z?.depthLoadOp === 'load' ? 1 : 0;
        work['depth stores'] += z?.depthStoreOp === 'store' ? 1 : 0;
    }
    return work;
}

/**
 * What a scene's frame asks, on the average.
 *
 * @param {(r: Tools) => void} scene @param {boolean} rust @param {number} [flags]  the device's
 */
async function askedBy(scene, rust, flags, divided = ''){
    const gpu = createFakeDevice();
    Object.assign(gpu.device, { createSampler: ()=>({}) });
    const { scope, linking, served } = await openedWorker(gpu);
    linking.handlers.graphics.rust(rust);
    const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {} });
    try
    {
        await linking.handlers.graphics.debug({ divide: divided });
        const { device } = deviceOn(sender, {}, flags, DEPTH);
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
            ...passWork(gpu.of('beginRenderPass')),
            copied: sum('copyBufferToBuffer', call=>call.size),
        });
        /** @type {ReturnType<typeof now> | null} */
        let before = null;
        for (let frame = 0; frame < WARM + FRAMES; frame++)
        {
            before = frame === WARM ? now() : before;
            device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER, 0xff000000, 1, 0);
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

test('either renderer has its draws divided, and asks the GPU for nothing it refuses', async()=>{
    for (const rust of [false, true])
    {
        for (const how of Object.keys(DIVISIONS))
        {
            const { draws, passes } = await askedBy(r=>{
                r.d.SetPixelShader(r.plain ??= r.pixels(PLAIN_PIXEL));
                r.draw();
                r.d.SetPixelShader(null);
                r.textured(r.texture);
                r.d.SetTexture(0, null);
            }, rust, DEVICES.hardware, how);
            // The whole target is a small one here.
            assert.equal(draws, { 'no fixed': 1, 'no small': 0 }[how] ?? 2, `${how}, ${rust}`);
            assert.equal(passes, 1, how);
        }
    }
});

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
            for (const what of ['submits', 'passes', 'texture writes', 'colour loads',
                'colour stores', 'depth loads', 'depth stores'])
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
            const { device } = deviceOn(sender, {}, 0, DEPTH);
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
                    next(3) || r.texture.PreLoad();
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

test('a texture preloaded is on the GPU before a draw, and its first draw sends nothing', async()=>{
    for (const rust of [false, true])
    {
        const gpu = createFakeDevice();
        Object.assign(gpu.device, { createSampler: ()=>({}) });
        const { scope, linking, served } = await openedWorker(gpu);
        linking.handlers.graphics.rust(rust);
        const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {} });
        const sent = ()=>gpu.count('writeTexture') + gpu.count('copyBufferToTexture');
        const shown = async(/** @type {any} */ device)=>{
            await device.Present();
            sender.flush();
            for (let turn = 0; turn < 500 && (turn < 3 || sender.behind() > 0); turn++)
            {
                await settle();
            }
            return sent();
        };
        try
        {
            const { device } = deviceOn(sender, {}, 0, DEPTH);
            const r = toolsOf(device);
            device.SetFVF(XYZ_TEX1);
            r.draw();
            const before = await shown(device);
            r.texels(r.texture, null);
            times(8, level=>r.level(r.chain, level));
            r.texels(r.system, null);
            assert.equal(await shown(device), before, 'kept till a draw or a PreLoad');
            r.texture.PreLoad();
            r.chain.PreLoad();
            r.system.PreLoad();
            const loaded = await shown(device);
            // A level each; a texture of the system's memory is drawn from by nothing.
            assert.equal(loaded - before, 9, `${rust}`);
            r.textured(r.texture);
            r.textured(r.chain);
            r.texture.PreLoad();
            assert.equal(await shown(device), loaded, 'nothing is left to send');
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

test('a managed texture let be goes up by itself, and one written each frame does not', async()=>{
    for (const rust of [false, true])
    {
        const gpu = createFakeDevice();
        Object.assign(gpu.device, { createSampler: ()=>({}) });
        const { scope, linking, served } = await openedWorker(gpu);
        linking.handlers.graphics.rust(rust);
        const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {} });
        try
        {
            const { device } = deviceOn(sender, {}, 0, DEPTH);
            const r = toolsOf(device);
            device.SetFVF(XYZ_TEX1);
            r.draw();
            /** @type {number[]} */
            const sent = [];
            for (let frame = 0; frame < 8; frame++)
            {
                frame === 1 && r.texels(r.texture, null);
                frame === 1 && r.texels(r.system, null);
                // Written again at each frame, its texels would go up for nothing.
                r.texels(r.one, null, 1);
                await device.Present();
                sender.flush();
                for (let turn = 0; turn < 500 && (turn < 3 || sender.behind() > 0); turn++)
                {
                    await settle();
                }
                sent.push(gpu.count('writeTexture') + gpu.count('copyBufferToTexture'));
            }
            assert.deepEqual(sent.map(count=>count - sent[0]), [0, 0, 0, 1, 1, 1, 1, 1], `${rust}`);
            const { aheadTextures, aheadBytes } = sender.sent();
            assert.deepEqual([aheadTextures, aheadBytes], [1, SIDE * SIDE * 4]);
            r.textured(r.texture);
            r.textured(r.one);
            await device.Present();
            sender.flush();
            await settle(60);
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
