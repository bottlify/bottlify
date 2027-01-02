/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { testSpanSets } from '../../modules/core/src/system/byte-spans.fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { machine,
    PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { D3DERR_INVALIDCALL } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

/** @param {import('node:test').TestContext} t */
function setup(t){
    const { gpu, services } = machine({});
    // The test double exposes GPUTexture dimensions as extent.
    const make = gpu.device.createTexture.bind(gpu.device);
    gpu.device.createTexture = desc=>{
        const texture = make(desc);
        return Object.assign(texture, texture.extent);
    };
    /** @type {any} */
    const flags = {
        GPUBufferUsage: { COPY_SRC: 4, COPY_DST: 8, VERTEX: 32, INDEX: 16, UNIFORM: 64 },
        GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 },
        GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
    };
    for (const key in flags)
    {
        if (!/** @type {any} */ (globalThis)[key])
        {
            /** @type {any} */ (globalThis)[key] = flags[key];
            t.after(()=>delete /** @type {any} */ (globalThis)[key]);
        }
    }
    return { gpu, services,
        gpuDevice: { ...gpu.device, queue: gpu.queue, createSampler: services.createSampler } };
}

/** @param {import('node:test').TestContext} t */
function fixture(t, replayed = false, notify = ()=>{}){
    const { gpu, services, gpuDevice } = setup(t);
    const factory = rustFactory(services,
        (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h,
            /** @type {any} */ settings)=>
            createProbeSync(device, wasm, w, h, settings), notify,
        replayed);
    t.after(factory.closeAll);
    /** @type {any} */
    const out = {};
    assert.equal(factory.make({ ...services, gpuDevice,
        watchWrites: ()=>({ sets: testSpanSets,
            brought: ()=>0, take: ()=>[] }) }).CreateDevice({ ...PARAMETERS },
        out), 0);
    /** @type {any} */
    const js = {};
    assert.equal(createDirect3D9(services).CreateDevice({ ...PARAMETERS }, js), 0);
    return { js: js.device, rust: out.device, services, gpu };
}

/** @param {any} hr */
const ok = hr=>assert.equal(hr, 0);
/** @type {any} */
const unavailable =
    { Pixel: [0xffff0200, 0xffff], Vertex: [0xfffe0101, 1, 0xc00f0000, 0x90e40000, 0xffff] };
/** @type {any} */
const valid = { Pixel: [0xffff0200, 0x02000001, 0x800f0800, 0xa0e40000, 0xffff],
    Vertex: [0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000, 0x02000001, 0xc00f0000, 0x90e40000,
        0xffff] };
/** @param {any} d */
const stats = d=>d.diagnostics().rustD3D9;
const data = new Uint8Array(48);
const indices = new Uint8Array(Uint16Array.of(0, 1, 2).buffer);
/** @param {...number} words */
const commands = (...words)=>new Uint8Array(Uint32Array.from(words).buffer);
/** @param {any} d */
function draw(d){ return d.DrawPrimitiveUP(4, 1, data, 16); }
/** @param {any} d */
function setupDevice(d){
    ok(d.SetRenderState(137, 0));
    ok(d.SetFVF(0x42));
    ok(d.BeginScene());
}
for (const stage of ['Pixel', 'Vertex'])
{
    const create = 'Create'+stage+'Shader', set = 'Set'+stage+'Shader', get = 'Get'+stage+'Shader';
    const code = stage==='Pixel' ? -9 : -5;
    test(stage+' shader can be bound, captured and released without any emitted replacement', t=>{
        const { js, rust } = fixture(t);
        for (const d of [js, rust])
        {
            const /** @type {any} */ out = {}, /** @type {any} */ saved = {},
                /** @type {any} */ current = {};
            ok(d[create](unavailable[stage], out));
            ok(d[set](out.shader));
            ok(d.ValidateDevice({}));
            ok(d.CreateStateBlock(1, saved));
            ok(d[set](null));
            ok(saved.block.Apply());
            ok(d[get](current));
            assert.equal(current.shader, out.shader);
            current.shader.release();
            ok(d[set](null));
            saved.block.release();
            out.shader.release();
            ok(d.Present(false));
        }
        const s = stats(rust);
        assert.equal(s.unavailableShaders, 1);
        assert.equal(s.lastShaderError.code, code);
        assert.equal(s.draws, 0);
        assert.equal(s.programmable, 0);
    });

    test(stage+' shader refuses every direct draw until replaced, including oversized UP', t=>{
        const { rust: d } = fixture(t);
        const /** @type {any} */ out = {}, /** @type {any} */ good = {},
            /** @type {any} */ src = {}, /** @type {any} */ ib = {};
        setupDevice(d);
        ok(d.CreateVertexBuffer(48, 0, 0x42, 2, src));
        ok(d.CreateIndexBuffer(6, 0, 101, 2, ib));
        ok(d.SetStreamSource(0, src.buffer, 0, 16));
        ok(d.SetIndices(ib.buffer));
        ok(d[create](unavailable[stage], out));
        ok(d[set](out.shader));
        assert.equal(d.DrawPrimitive(4, 0, 1), D3DERR_INVALIDCALL);
        assert.equal(d.DrawIndexedPrimitive(4, 0, 0, 3, 0, 1), D3DERR_INVALIDCALL);
        assert.equal(draw(d), D3DERR_INVALIDCALL);
        assert.equal(d.DrawIndexedPrimitiveUP(4, 0, 3, 1, indices, 101, data, 16),
            D3DERR_INVALIDCALL);
        assert.equal(d.DrawPrimitiveUP(4, 24000, new Uint8Array(24000*48), 16), D3DERR_INVALIDCALL);
        assert.equal(stats(d).refusedShaderDraws, 5);
        assert.equal(stats(d).draws, 0);
        assert.equal(stats(d).pipelineCreates, 0);
        ok(d[create](valid[stage], good));
        ok(d[set](good.shader));
        ok(draw(d));
        ok(d[set](null));
        ok(draw(d));
        ok(d.EndScene());
        ok(d.Present(false));
        assert.equal(stats(d).draws, 2);
        assert.equal(stats(d).programmable, 1);
    });

    test(stage+' shader loses the draw of a packet that asks for it, and stays bound', t=>{
        const { rust: d } = fixture(t);
        const /** @type {any} */ out = {}, /** @type {any} */ current = {};
        setupDevice(d);
        ok(d[create](unavailable[stage], out));
        const packet = commands(commandSlot(set), 12, 1, commandSlot('DrawPrimitiveUP'), 72,
            4, 1, 1, 16, ...new Uint32Array(12));
        assert.equal(d.commands(packet, [out.shader]), 2);
        ok(d[get](current));
        assert.equal(current.shader, out.shader);
        assert.equal(stats(d).refusedShaderDraws, 1);
        assert.equal(stats(d).draws, 0);
        assert.equal(d.commands(commands(commandSlot(set), 12, 1, commandSlot(set), 12, 0),
            [out.shader, null]), 2);
        ok(draw(d));
        ok(d.EndScene());
        ok(d.Present(false));
        assert.equal(stats(d).draws, 1);
        assert.equal(stats(d).unavailableShaders, 1);
    });
}

test('unavailable shaders do not weaken compiler or Create validation', t=>{
    const { gpuDevice } = setup(t);
    const strict = createProbeSync(gpuDevice, wasm, 8, 8, { comBindings: true });
    t.after(()=>strict.destroy());
    assert.throws(()=>strict.createPixelShader(1, Uint32Array.from(unavailable.Pixel)),
        /compiler error -9/);
    assert.throws(()=>strict.createVertexShader(2, Uint32Array.from(unavailable.Vertex)),
        /compiler error -5/);
    const { rust: d } = fixture(t);
    /** @type {any} */
    const out = {};
    assert.equal(d.CreatePixelShader(valid.Vertex, out), D3DERR_INVALIDCALL);
    assert.equal(d.CreateVertexShader(null, out), D3DERR_INVALIDCALL);
    assert.equal(out.shader, undefined);
    assert.equal(stats(d).unavailableShaders, undefined);
});

const up = [commandSlot('DrawPrimitiveUP'), 72, 4, 1, 1, 16, ...new Uint32Array(12)];
const indexedUp = [commandSlot('DrawIndexedPrimitiveUP'), 96, 4, 0, 3, 1, 1, 101, 1, 16,
    0x10000, 2, ...new Uint32Array(12)];
for (const stage of ['Pixel', 'Vertex'])
{
    const set = 'Set'+stage+'Shader';
    const get = 'Get'+stage+'Shader';
    test(stage+' recorded packet keeps both good draws and the unbind', t=>{
        /** @type {any[]} */
        const reports = [];
        const { rust: d } =
            fixture(t, true,
                /** @type {any} */ ((/** @type {any} */ status)=>reports.push(status)));
        const /** @type {any} */ out = {}, /** @type {any} */ current = {};
        setupDevice(d);
        ok(d['Create'+stage+'Shader'](unavailable[stage], out));
        const words = commands(...up, commandSlot(set), 12, 1, ...up, ...indexedUp,
            commandSlot(set), 12, 0, ...up);
        assert.equal(d.commands(words, [out.shader, null]), 6);
        ok(d[get](current));
        assert.equal(current.shader, null);
        assert.equal(stats(d).draws, 2);
        assert.equal(stats(d).refusedShaderDraws, 2);
        assert.equal(reports.filter(s=>s.refusedDraw).length, 1);
        const { refusedDraw } = reports.find(s=>s.refusedDraw);
        assert.equal(Boolean(refusedDraw.pixel), stage==='Pixel');
        assert.equal(refusedDraw.command, 2);
        assert.equal(refusedDraw.offset, 84);
        assert.equal(refusedDraw.slot, commandSlot('DrawPrimitiveUP'));
        assert.equal(d.commands(words, [out.shader, null]), 6);
        assert.equal(stats(d).refusedShaderDraws, 4);
        assert.equal(reports.filter(s=>s.refusedDraw).length, 1);
        ok(d.EndScene());
        ok(d.Present(false));
        assert.equal(stats(d).draws, 4);
    });
    test(stage+' bad geometry of a played packet is lost alone', t=>{
        /** @type {any[]} */
        const reports = [];
        const { rust: d } =
            fixture(t, true, /** @type {any} */ ((/** @type {any} */ s)=>reports.push(s)));
        const /** @type {any} */ out = {}, /** @type {any} */ current = {};
        setupDevice(d);
        ok(d['Create'+stage+'Shader'](unavailable[stage], out));
        for (const tail of [[...up, 1, 0], [commandSlot('DrawPrimitiveUP'), 24, 4, 1, 1, 16],
            [commandSlot('DrawIndexedPrimitive'), 12, 4],
            [commandSlot('DrawPrimitive'), 20, 4, 0, 0],
            [...indexedUp.slice(0, 10), 0x10000, 3, ...new Uint32Array(12)]])
        {
            const { draws } = stats(d);
            const send = ()=>d.commands(commands(...up, commandSlot(set), 12, 1, ...tail,
                commandSlot(set), 12, 0), [out.shader, null]);
            // What is no record at all ends the packet.
            tail.length > up.length && tail[0] === up[0]
                ? assert.throws(send, /D3D9 error -1/) : assert.equal(send(), 4);
            ok(d[get](current));
            ok(d[set](null));
            assert.ok(stats(d).draws <= draws + 1);
            assert.equal(stats(d).refusedShaderDraws, undefined);
        }
        assert.equal(reports.filter(s=>s.refusedDraw).length, 0);
        const { draws } = stats(d);
        ok(draw(d));
        ok(d.EndScene());
        ok(d.Present(false));
        assert.equal(stats(d).draws, draws + 1);
    });
}

test('recorded streamed and UP refusals keep the buffer and index shadows in sync', t=>{
    const { rust: d } = fixture(t, true);
    const /** @type {any} */ out={}, /** @type {any} */ vb={}, /** @type {any} */ ib={},
        /** @type {any} */ stream={}, /** @type {any} */ index={};
    setupDevice(d);
    ok(d.CreateVertexBuffer(48, 0, 0x42, 2, vb));
    ok(d.CreateIndexBuffer(6, 0, 101, 2, ib));
    ok(d.SetStreamSource(0, vb.buffer, 0, 16));
    ok(d.SetIndices(ib.buffer));
    ok(d.CreatePixelShader(unavailable.Pixel, out));
    const set = commandSlot('SetPixelShader');
    assert.equal(d.commands(commands(set, 12, 1, commandSlot('DrawPrimitive'), 20, 4, 0, 1,
        commandSlot('DrawIndexedPrimitive'), 32, 4, 0, 0, 3, 0, 1), [out.shader]), 3);
    ok(d.GetStreamSource(0, stream));
    assert.equal(stream.buffer, vb.buffer);
    stream.buffer.release();
    ok(d.GetIndices(index));
    assert.equal(index.buffer, ib.buffer);
    index.buffer.release();
    assert.equal(d.commands(commands(...indexedUp, set, 12, 0), [null]), 2);
    ok(d.GetStreamSource(0, stream));
    assert.deepEqual(stream, { buffer: null, offset: 0, stride: 16 });
    ok(d.GetIndices(index));
    assert.equal(index.buffer, null);
    assert.equal(stats(d).refusedShaderDraws, 3);
    assert.equal(stats(d).draws, 0);
    ok(draw(d));
    ok(d.EndScene());
    ok(d.Present(false));
    assert.equal(stats(d).draws, 1);
});

test('split packet counts refused draws only once and never submits a malformed prefix', t=>{
    const { rust: d } = fixture(t, true);
    setupDevice(d);
    /** @type {any} */
    const out={};
    ok(d.CreateVertexShader(unavailable.Vertex, out));
    const set = commandSlot('SetVertexShader');
    const words = new Uint32Array(4100*up.length + 2*3 + up.length + 2);
    let at = 0;
    for (let i=0; i<4100; i++)
    {
        if (i===100)
        {
            words.set([set, 12, 1, ...up, set, 12, 0], at);
            at+=up.length+6;
        }
        words.set(up, at);
        at+=up.length;
    }
    const all=new Uint8Array(words.buffer);
    assert.throws(()=>d.commands(all, [out.shader, null]), /D3D9 error -1/);
    assert.equal(stats(d).draws, 0);
    assert.equal(stats(d).refusedShaderDraws, undefined);
    assert.equal(d.commands(all, [out.shader, null], 0, at*4), 4103);
    ok(d.EndScene());
    ok(d.Present(false));
    assert.equal(stats(d).draws, 4100);
    assert.equal(stats(d).refusedShaderDraws, 1);
});
