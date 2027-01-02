/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { machine } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { edge, record } from './d3d9-scenes.mjs';
import { passState } from '../../modules/core/src/layers/graphics/d3d9-core/pass-adapter.mjs';

test('WebGPU state is scoped to the current pass, including the scratch dynamic offsets', ()=>{
    /** @type {any} */
    const stats = {};
    const cache = passState(stats);
    /** @type {any[]} */
    const log = [];
    const pass = Object.fromEntries([...Object.keys(cache), 'setBlendConstant']
        .map(k=>[k, ()=>log.push(k)]));
    const a = {}, b = {};
    const words = Int32Array.of(0, 0, 16, 16, 0, 0, 0x01020304, 1, 0, 16, 16,
        7);
    const floats = new Float32Array(words.buffer);
    floats[5] = 1;
    const offset = Uint32Array.of(256);
    function apply(){
        cache.setPipeline(a);
        floats[5] = 1;
        cache.setViewport(words, floats, 0);
        cache.setBlendColour(words, 6);
        cache.setScissorRect(words, 0);
        cache.setStencilReference(words, 0);
        cache.setIndexBuffer(a, 'uint16', 0);
        cache.setBindGroup(0, a, offset, 0, 1);
        cache.setBindGroup(1, b, offset, 0, 1);
        cache.setBindGroup(2, a);
        cache.setVertexBuffer(0, a, 0);
        cache.setVertexBuffer(2, b, 256);
    }
    cache.begin(pass);
    apply();
    apply();
    assert.equal(stats.gpuSkipped, 11);
    assert.equal(log.length, 11);
    offset[0] = 512;
    apply();
    assert.deepEqual(log.slice(11), ['setBindGroup', 'setBindGroup']);
    cache.setPipeline(b);
    floats[5] = 0.5;
    cache.setViewport(words, floats, 0);
    words[6]++;
    cache.setBlendColour(words, 6);
    cache.setScissorRect(words, 7);
    cache.setStencilReference(words, 11);
    cache.setIndexBuffer(a, 'uint32', 0);
    cache.setIndexBuffer(a, 'uint32', 4);
    cache.setBindGroup(1, a, offset, 0, 1);
    cache.setBindGroup(2, b);
    cache.setVertexBuffer(0, b, 0);
    cache.setVertexBuffer(2, b, 512);
    assert.equal(log.length, 24);
    apply();
    const before = log.length;
    cache.begin(pass);
    apply();
    cache.begin(null);
    cache.begin(pass);
    apply();
    assert.equal(log.length, before+22);
    assert.equal(stats.gpuSets, log.length);
});

/** @param {import('node:test').TestContext} t */
function probe(t){
    const { gpu } = machine({});
    const wasm = new WebAssembly.Module(readFileSync(new URL(
        '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));
    const rust = createProbeSync({ ...gpu.device, queue: gpu.queue }, wasm, edge, edge,
        // Room for a few of them: each takes as much and more for its text.
        { moduleBytes: 9 * 400_000 });
    t.after(()=>rust.destroy());
    /** @param {...any} commands */
    function run(...commands){
        const data = new Uint8Array(Uint32Array.from(commands.flat()).buffer);
        rust.input.set(data);
        assert.equal(rust.replay(data.length), commands.length);
    }
    return { rust, run, queue: gpu.queue };
}

test('unused shaders stay lazy and evicting a module preserves cached pipelines', t=>{
    const { rust, run } = probe(t);
    rust.createVertexBuffer(18, 80, 520, 0, 0);
    rust.createVertexDeclaration(486, new Uint8Array(
        Uint32Array.of(0, 2, 0xc0000, 0x50001).buffer));
    rust.createVertexShader(482, Uint32Array.of(0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000,
        0x02000001, 0xc00f0000, 0x90e40000, 0xffff));
    for (let id = 1; id <= 100; id++)
    {
        // ps_2_0: def c0, id, 0, 0, 0; mov oC0, c0.
        rust.createPixelShader(id, Uint32Array.of(0xffff0200, 0x05000051, 0xa00f0000,
            new Uint32Array(Float32Array.of(id).buffer)[0], 0, 0, 0, 0x02000001, 0x800f0800,
            0xa0e40000, 0xffff));
    }
    assert.equal(rust.stats.shaderCreates, 0);
    run(record('BeginScene'), record('SetStreamSource', 0, 18, 0, 20),
        record('SetVertexDeclaration', 486), record('SetVertexShader', 482));
    /** @param {any} id */
    const draw = id=>run(record('SetPixelShader', id), record('DrawPrimitive', 5, 0, 2));
    for (let id = 1; id <= 70; id++)
    {
        draw(id);
    }
    // One goes for each that comes, and never the vertex shader, which every pipeline asks for.
    assert.equal(rust.stats.shaderCreates, 71);
    const held = rust.stats.liveShaders;
    assert.ok(held > 2 && held < 9, `${held} of them`);
    assert.equal(rust.stats.moduleEvictions, 71 - held);
    draw(1);
    assert.equal(rust.stats.shaderCreates, 71);
    assert.equal(rust.stats.pipelineHits, 1);
    run(record('SetRenderState', 22, 1));
    draw(1);
    assert.equal(rust.stats.shaderCreates, 72);
    assert.equal(rust.stats.pipelineCreates, 71);
    run(record('SetVertexShader', 0), record('SetPixelShader', 0), record('EndScene'));
    rust.releaseVertexShader(482);
    for (let id = 1; id <= 100; id++)
    {
        rust.releasePixelShader(id);
    }
    // Kept for whoever makes them again (`born-once.test.js`).
    assert.equal(rust.stats.liveShaders, held);
});

test('writes after a draw keep their order in one submission', t=>{
    const { rust, run } = probe(t);
    rust.createVertexBuffer(18, 80, 520, 0, 0);
    rust.lock(18).fill(0);
    rust.unlock(18);
    run(record('BeginScene'), record('SetStreamSource', 0, 18, 0, 20),
        record('SetFVF', 0x44), record('DrawPrimitive', 5, 0, 2));
    rust.lock(18, 20, 20).fill(1);
    rust.unlock(18);
    run(record('DrawPrimitive', 5, 0, 2), record('EndScene'));
    assert.equal(rust.stats.submits, 0);
    rust.flush();
    // The second draw reads another buffer: no pass is cut for the write.
    assert.equal(rust.stats.renamed, 1);
    assert.equal(rust.stats.bufferWrites, 2);
    assert.equal(rust.stats.stagedWrites, 0);
    assert.equal(rust.stats.draws, 2);
    assert.equal(rust.stats.passes, 1);
    assert.equal(rust.stats.submits, 1);
});

test('compatible back buffer packets reuse a pass until a flush', t=>{
    const { rust, run } = probe(t);
    rust.createVertexBuffer(18, 80, 520, 0, 0);
    rust.lock(18).fill(0);
    rust.unlock(18);
    run(record('BeginScene'), record('SetStreamSource', 0, 18, 0, 20),
        record('SetFVF', 0x44), record('DrawPrimitive', 5, 0, 2));
    for (let i = 1; i < 52; i++) run(record('DrawPrimitive', 5, 0, 2));
    rust.flush();
    assert.equal(rust.stats.draws, 52);
    assert.equal(rust.stats.passes, 1);
    assert.equal(rust.stats.submits, 1);
    run(record('DrawPrimitive', 5, 0, 2), record('EndScene'));
    rust.flush();
    assert.equal(rust.stats.passes, 2);
    assert.equal(rust.stats.submits, 2);
});

test('a long pass is split where it has a stencil reference to lose, and only there', t=>{
    for (const stencil of [0, 1])
    {
        const { rust, run } = probe(t);
        rust.createVertexBuffer(18, 80, 520, 0, 0);
        rust.lock(18).fill(0);
        rust.unlock(18);
        run(record('BeginScene'), record('SetStreamSource', 0, 18, 0, 20), record('SetFVF', 0x44),
            record('SetRenderState', 52, stencil), record('SetRenderState', 57, 3));
        const draws = Array.from({ length: 10 }, ()=>record('DrawPrimitive', 5, 0, 2));
        for (let i = 0; i < 52; i++) run(...draws);
        rust.flush();
        assert.equal(rust.stats.draws, 520);
        assert.equal(rust.stats.passes, 1 + stencil);
    }
});

test('single texture targets share packets until a clear or a target switch', t=>{
    const { rust, run } = probe(t);
    rust.setDefaultSurfaces(1, 2);
    rust.createTexture(21, edge, edge, 1, 1, 21, 0);
    rust.getSurfaceLevel(23, 21, 0);
    rust.createVertexBuffer(18, 80, 520, 0, 0);
    rust.lock(18).fill(0);
    rust.unlock(18);
    const draw = record('DrawPrimitive', 5, 0, 2);
    run(record('BeginScene'), record('SetStreamSource', 0, 18, 0, 20),
        record('SetFVF', 0x44), record('SetDepthStencilSurface', 0),
        record('SetRenderTarget', 0, 23), draw);
    run(draw);
    assert.equal(rust.stats.passes, 1);
    run(record('Clear', 0, 0, 1, 0x80402010, 0, 0), draw);
    assert.equal(rust.stats.passes, 2);
    run(record('SetRenderTarget', 0, 1), draw, record('EndScene'));
    rust.flush();
    assert.equal(rust.stats.passes, 3);
    assert.equal(rust.stats.draws, 4);
});

test('the first occlusion query opens a pass that counts, and the next share it', async t=>{
    const { rust, run } = probe(t);
    rust.createVertexBuffer(18, 80, 520, 0, 0);
    rust.lock(18).fill(0);
    rust.unlock(18);
    const draw = record('DrawPrimitive', 5, 0, 2);
    run(record('BeginScene'), record('SetStreamSource', 0, 18, 0, 20),
        record('SetFVF', 0x44), draw);
    const queries = [0, 1, 2].map(()=>rust.createOcclusionQuery());
    for (const query of queries)
    {
        rust.beginOcclusion(query);
        run(draw);
        rust.endOcclusion(query);
        run(draw);
    }
    assert.equal(rust.stats.passes, 2);
    assert.equal(rust.stats.submits, 0);
    assert.equal(rust.occlusionResult(queries[0], false).state, 'pending');
    assert.equal(rust.stats.submits, 0, 'nobody waits for it yet');
    await rust.occlusionResult(queries[2], true).settled;
    assert.equal(rust.stats.submits, 1, 'asked for with a flush');
    assert.deepEqual(queries.map(query=>rust.occlusionResult(query, true).state),
        ['done', 'done', 'done']);
    assert.equal(rust.stats.submits, 1);
});

test('adjacent appends share a pass, and wrapping into earlier vertices takes another buffer', t=>{
    const { rust, run, queue } = probe(t);
    const write = queue.writeBuffer;
    let append;
    queue.writeBuffer = (buffer, offset, data, at, size)=>{
        if (offset === 0 && size === 320)
        {
            append = new Uint8Array(data, at, size).slice();
        }
        write(buffer, offset, data, at, size);
    };
    rust.createVertexBuffer(18, 320, 520, 0, 0);
    rust.lock(18, 0, 80).fill(0);
    rust.unlock(18);
    run(record('BeginScene'), record('SetStreamSource', 0, 18, 0, 20),
        record('SetFVF', 0x44), record('DrawPrimitive', 5, 0, 2));
    for (let i = 1; i < 4; i++)
    {
        rust.lock(18, i * 80, 80).fill(i === 2 ? 255 : i);
        rust.unlock(18);
        run(record('DrawPrimitive', 5, i * 4, 2));
    }
    assert.equal(rust.stats.passes, 1);
    rust.lock(18, 0, 80).fill(4);
    rust.unlock(18);
    run(record('DrawPrimitive', 5, 0, 2), record('EndScene'));
    rust.flush();
    assert.equal(rust.stats.draws, 5);
    assert.equal(rust.stats.passes, 1);
    assert.equal(rust.stats.renamed, 1);
    assert.equal(rust.stats.bufferWrites, 2);
    assert.equal(rust.stats.bufferBytes, 400);
    assert.equal(rust.stats.stagedWrites, 0);
    const expected = new Uint8Array(320).fill(1, 80).fill(255, 160, 240).fill(3, 240);
    assert.deepEqual(append, expected);
});

test('a pass with a stencil reference is no longer than Safari keeps it, cleared among its draws'
    + ' or not', t=>{
    for (const light of [Infinity, 20, 1])
    {
        const { gpu } = machine({});
        const wasm = new WebAssembly.Module(readFileSync(new URL(
            '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));
        const rust = createProbeSync({ ...gpu.device, queue: gpu.queue }, wasm, edge, edge, {});
        t.after(()=>rust.destroy());
        const run = (/** @type {number[][]} */ ...commands)=>{
            const data = new Uint8Array(Uint32Array.from(commands.flat()).buffer);
            rust.input.set(data);
            assert.equal(rust.replay(data.length), commands.length);
        };
        rust.createVertexBuffer(18, 80, 520, 0, 0);
        rust.createIndexBuffer(19, 12, 0, 101, 0);
        const before = gpu.count('beginRenderPass');
        run(record('BeginScene'), record('SetStreamSource', 0, 18, 0, 20), record('SetFVF', 0x42),
            record('SetIndices', 19), record('SetRenderState', 52, 1),
            record('SetRenderState', 57, 128), record('Clear', 0, 0, 7, 0, 0x3f800000, 0));
        for (let at = 0; at < 600; at++)
        {
            // Direct3D 9 clears where the viewport is: a light's part of the stencil.
            at % light === 0 && run(record('SetViewport', 1, 1, 1, edge - 2, edge - 2, 0,
                0x3f800000),
            record('Clear', 0, 0, 4, 0, 0, 0));
            run(record('DrawIndexedPrimitive', 4, 0, 0, 3, 0, 1));
        }
        run(record('EndScene'));
        rust.flush();
        assert.equal(gpu.count('drawIndexed'), 600);
        assert.deepEqual(gpu.errors, [], `a clear each ${light} draws`);
        assert.ok(gpu.count('beginRenderPass') - before <= 4);
    }
});
