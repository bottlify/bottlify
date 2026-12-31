/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { createBackend } from './backend.js';
import { createFakeDevice } from './internal/checked-device.fixture.js';
import { testScratch } from '../../cache/testing.fixture.js';
import { bytesMadeIn } from '../opengl/allocation-by-file.fixture.js';

/** A layout of one buffer. */
const ONE_BUFFER = [{ binding: 0, visibility: 3, buffer: { type: 'uniform' } }];

// The clock's numbers, which only a build with diagnostics makes, are V8's own where `now`
// is not taken into its callers. And in the last compiler's code the sampling profiler misses
// most of what a pass makes: a closure at each went unseen here while the heap grew by it.
setFlagsFromString('--no-turbofan');
setFlagsFromString('--no-maglev-inlining');

/** @param {any} [options] */
function harness(options = {}){
    const gpu = createFakeDevice(options.fake);
    /** @type {any[]} */
    const presented = [];
    /** The very objects handed over, filled again by the next frame. @type {any[]} */
    const handed = [];
    let clock = 0;
    const backend = createBackend({
        scratches: testScratch,
        device: gpu.device,
        queue: gpu.queue,
        presentTo: frame=>{
            handed.push(frame);
            presented.push({ ...frame });
        },
        now: ()=>{
            clock += 1;
            return clock;
        },
        ...options.backend,
    });
    return { gpu, backend, presented, handed };
}

/** @param {any} backend @param {number} [size] */
const target = (backend, size = 256)=>backend.createSurface({
    width: size,
    height: size,
    format: 'rgba8unorm',
    label: `target-${size}`,
});

/** A texture blocks are uploaded to. */
const ATLAS = { label: 'atlas', size: { width: 16, height: 16 }, format: 'bc1-rgba-unorm',
    usage: 6 };

test('a refused frame names its slot and the latest frame to use it', ()=>{
    const { gpu, backend } = harness();
    backend.beginFrame().end();
    const first = gpu.of('createCommandEncoder')[0].descriptor;
    assert.equal(first.label, 'frame#0');
    assert.equal(backend.describeRefusal('invalid frame#0'), 'invalid frame#0');
    for (let index = 1; index <= 600; index++)
    {
        backend.beginFrame().end();
    }
    const made = gpu.of('createCommandEncoder');
    assert.equal(made[599].descriptor.label, 'frame#599');
    assert.equal(made[600].descriptor, first);
    assert.equal(backend.describeRefusal('invalid frame#0'), 'invalid frame#0 (last frame 600)');
    assert.equal(backend.describeRefusal('invalid frame#1'), 'invalid frame#1');
});

test('a texture destroyed before the frame its compressed texels are for costs that frame nothing',
    ()=>{
        const { gpu, backend } = harness();
        const [gone, kept] = [0, 1].map(()=>{
            const texture = backend.createTexture({ size: { width: 4, height: 4 }, usage: 7,
                format: 'bc1-rgba-unorm' });
            backend.uploadTexture({ texture, format: 'bc1-rgba-unorm', width: 4, height: 4,
                bytesPerRow: 8, data: new Uint8Array(8), staging: true });
            return texture;
        });
        backend.destroyTexture(gone);
        backend.beginFrame().end();
        assert.deepEqual(gpu.of('copyBufferToTexture').map((/** @type {any} */ call)=>
            call.destination.texture), [gone, kept], 'the copies went before it was destroyed');
        assert.deepEqual(gpu.errors, []);
        const order = gpu.calls.map((/** @type {any} */ call)=>call.op);
        assert.ok(order.indexOf('submit') < order.indexOf('destroyTexture'));
    });

test('a frame is one encoder and one submit, however many passes it has', ()=>{
    const { gpu, backend } = harness();
    const a = target(backend, 256);
    const b = target(backend, 128);

    const frame = backend.beginFrame();
    frame.beginPass({ target: a });
    frame.beginPass({ target: b });
    frame.beginPass({ target: a });
    frame.end();

    assert.equal(gpu.count('createCommandEncoder'), 1,
        'a target change is a new pass on the same encoder');
    assert.equal(gpu.count('beginRenderPass'), 3);
    assert.equal(gpu.count('endPass'), 3, 'every pass was closed');
    assert.equal(gpu.count('submit'), 1);
});

test('a colour to blend by is set where the pass has another, and again in the next pass', ()=>{
    const { gpu, backend } = harness();
    const frame = backend.beginFrame();
    const pass = frame.beginPass({ target: target(backend) });
    const one = { r: 0, g: 0.2, b: 0.4, a: 1 };
    const other = { r: 1, g: 1, b: 1, a: 0.5 };
    [one, { ...one }, other, one].forEach(colour=>pass.setBlendConstant(colour));
    frame.beginPass({ target: target(backend) }).setBlendConstant(one);
    frame.end();
    assert.deepEqual(gpu.of('setBlendConstant').map((/** @type {any} */ call)=>call.color),
        [one, other, one, one]);
});

test('a second submit inside a frame cannot be expressed', ()=>{
    const { gpu, backend } = harness();

    const frame = backend.beginFrame();
    frame.beginPass({ target: target(backend) });

    const surface = [...Object.keys(backend), ...Object.keys(frame)];
    assert.ok(!surface.some(name=>/submit|finish|flush/i.test(name)),
        `nothing on the surface reaches the queue: ${surface.join(', ')}`);

    frame.end();
    assert.throws(()=>frame.end(), /already ended/);
    assert.throws(()=>frame.beginPass({ target: target(backend) }), /already ended/);
    assert.equal(gpu.count('submit'), 1);
});

test('two frames cannot be open at once', ()=>{
    const { backend } = harness();

    const frame = backend.beginFrame();
    assert.throws(()=>backend.beginFrame(), /already open/);
    frame.end();
    backend.beginFrame().end();
});

test('a target change resets the viewport and the scissor to the new target', ()=>{
    const { gpu, backend } = harness();
    const big = target(backend, 512);
    const small = target(backend, 128);

    const frame = backend.beginFrame();
    const first = frame.beginPass({ target: big });
    first.setViewport({ x: 0, y: 0, width: 64, height: 64 });
    const second = frame.beginPass({ target: small });
    frame.end();

    const viewports = gpu.of('setViewport').map(call=>call.rect);
    assert.deepEqual(viewports, [
        [0, 0, 512, 512, 0, 1],
        [0, 0, 64, 64, 0, 1],
        [0, 0, 128, 128, 0, 1],
    ], 'a downscale viewport does not stay latched on the next pass');
    assert.deepEqual(gpu.of('setScissorRect').map(call=>call.rect),
        [[0, 0, 512, 512], [0, 0, 64, 64], [0, 0, 128, 128]]);
    assert.deepEqual(second.viewport.scale, [2 / 128, -2 / 128],
        'and the vertex-stage half of the contract was reset with it');
});

test('the two halves of the viewport travel together', ()=>{
    const { gpu, backend } = harness();

    const frame = backend.beginFrame();
    const pass = frame.beginPass({ target: target(backend, 256) });
    const rect = { x: 32, y: 16, width: 64, height: 32 };
    pass.setViewport(rect);
    rect.width = 8;
    assert.throws(()=>pass.setViewport({ ...rect, height: 0 }), /positive/);
    frame.end();

    const last = gpu.of('setViewport').pop();
    assert.deepEqual(last.rect, [32, 16, 64, 32, 0, 1]);
    assert.deepEqual(pass.viewport.offset, [-32, -16]);
    assert.deepEqual(pass.viewport.scale, [2 / 64, -2 / 32]);
});

test('a depth range past 0..1 reaches the GPU held to it, and the pass keeps what was asked', ()=>{
    // Wine's d3d8 depth_clamp_test sets MaxZ 7.5; WebGPU refuses that range and
    // with it the frame's whole command buffer.
    const { gpu, backend } = harness();
    const frame = backend.beginFrame();
    const pass = frame.beginPass({ target: target(backend, 256) });
    pass.setViewport({ x: 0, y: 0, width: 64, height: 32, minDepth: -1, maxDepth: 7.5 });
    frame.end();
    assert.deepEqual(gpu.of('setViewport').pop().rect, [0, 0, 64, 32, 0, 1]);
    assert.equal(pass.viewport.rect.maxDepth, 7.5);
});

test('a viewport past the target keeps its mapping, and its scissor stays on the target', ()=>{
    // A viewport may reach past the attachment -- WebGPU allows it, and so do
    // the APIs above -- but a scissor may not: one past the attachment
    // invalidates the encoder, and a negative origin is refused outright, so
    // either would lose the whole frame instead of the part off the target.
    const { gpu, backend } = harness();

    const frame = backend.beginFrame();
    const pass = frame.beginPass({ target: target(backend, 256) });
    pass.setViewport({ x: 0, y: 0, width: 512, height: 384 });
    pass.setViewport({ x: -64, y: -32, width: 256, height: 256 });
    pass.setViewport({ x: 300, y: 0, width: 64, height: 64 });
    pass.setScissor({ x: -8, y: 200, width: 64, height: 100 });
    frame.end();

    assert.deepEqual(gpu.of('setViewport').map(call=>call.rect).slice(1), [
        [0, 0, 512, 384, 0, 1],
        [-64, -32, 256, 256, 0, 1],
        [300, 0, 64, 64, 0, 1],
    ], 'the viewport itself is passed as the program set it');
    assert.deepEqual(gpu.of('setScissorRect').map(call=>call.rect).slice(1), [
        [0, 0, 256, 256],
        [0, 0, 192, 224],
        [256, 0, 0, 64],
        [0, 200, 56, 56],
    ]);
});

test('a pass sends a buffer or a group it already holds once, and binds again in the next pass',
    ()=>{
        // Draws that share a vertex buffer, an index buffer or a texture set
        // it again for each draw; the pass already holds it, and every call is
        // a trip into the browser.
        const { gpu, backend } = harness();
        const layout = backend.createBindGroupLayout({ entries: ONE_BUFFER });
        const view = {};
        const vertices = gpu.device.createBuffer({ size: 64, usage: 0x20 });
        const indices = gpu.device.createBuffer({ size: 64, usage: 0x10 });
        const frame = backend.beginFrame();
        const pass = frame.beginPass({ target: target(backend) });
        for (let draw = 0; draw < 3; draw++)
        {
            pass.setVertexBuffer(0, vertices, 0);
            // Another place in the buffer is the draw's to say.
            pass.setIndexBuffer(indices, 'uint16', draw * 4);
            pass.setBindings(1, layout, [{ binding: 0, resource: view }]);
            pass.drawIndexed(1);
        }
        assert.equal(gpu.count('setVertexBuffer'), 1);
        assert.equal(gpu.count('setIndexBuffer'), 1);
        assert.equal(gpu.count('setBindGroup'), 1);

        // Another offset, format or block is another binding.
        pass.setVertexBuffer(0, vertices, 32);
        pass.setIndexBuffer(indices, 'uint32', 0);
        pass.drawIndexed(1);
        const block = pass.uniforms(new Uint8Array(64));
        pass.setBindings(1, layout, [{ binding: 0, resource: block }]);
        pass.setBindings(1, layout, [{ binding: 0, resource: block }]);
        pass.setBindings(1, layout, [{ binding: 0, resource: pass.uniforms(new Uint8Array(64)) }]);
        assert.equal(gpu.count('setVertexBuffer'), 2);
        assert.equal(gpu.count('setIndexBuffer'), 2);
        assert.equal(gpu.count('setBindGroup'), 3, 'the same block once, the next at its offset');

        // A pass begins with nothing bound.
        const next = frame.beginPass({ target: target(backend) });
        next.setVertexBuffer(0, vertices, 32);
        next.setIndexBuffer(indices, 'uint32', 0);
        next.drawIndexed(1);
        assert.equal(gpu.count('setVertexBuffer'), 3);
        assert.equal(gpu.count('setIndexBuffer'), 3);
        frame.end();
    });

test('a draw reads the indices it was given, wherever the buffer is bound from', ()=>{
    for (let seed = 1; seed <= 40; seed++)
    {
        let state = seed;
        const random = (/** @type {number} */ below)=>{
            state = state * 48271 % 0x7fffffff;
            return state % below;
        };
        const { gpu, backend } = harness();
        const buffers = [0, 1, 2].map(()=>gpu.device.createBuffer({ size: 4096, usage: 0x10 }));
        const counts = gpu.device.createBuffer({ size: 256, usage: 0x100 });
        /** What each draw was asked: the buffer, format, first byte, and the rest. @type {any[]} */
        const asked = [];
        const frame = backend.beginFrame();
        let pass = frame.beginPass({ target: target(backend) });
        let own = [buffers[0], 'uint16', 0];
        pass.setIndexBuffer(...own);
        for (let step = 0; step < 200; step++)
        {
            const kind = random(10);
            if (kind < 5)
            {
                const format = random(4) === 0 ? 'uint32' : 'uint16';
                const size = format === 'uint32' ? 4 : 2;
                own = [buffers[random(8) === 0 ? 1 + random(2) : 0], format, random(100) * size];
                pass.setIndexBuffer(...own);
            }
            else if (kind === 9 && random(4) === 0)
            {
                pass = frame.beginPass({ target: target(backend) });
                pass.setIndexBuffer(...own);
            }
            else if (kind === 8)
            {
                pass.drawIndirect(counts, 0, true);
                asked.push([...own, 'indirect']);
            }
            else
            {
                const [first, base, instance] = [random(50), random(9) - 4, random(3)];
                const size = own[1] === 'uint32' ? 4 : 2;
                pass.drawIndexed(3, 1, first, base, instance);
                asked.push([own[0], own[1], own[2] + first * size, 3, 1, base, instance]);
            }
        }
        frame.end();
        /** @type {any} */
        let bound = null;
        /** @type {any[]} */
        const read = [];
        for (const call of gpu.calls)
        {
            if (call.op === 'setIndexBuffer')
            {
                bound = call;
            }
            else if (call.op === 'drawIndexed')
            {
                const [count, instances, first, base, instance = 0] = call.args;
                read.push([bound.buffer, bound.format, (bound.offset ?? 0)
                    + first * (bound.format === 'uint32' ? 4 : 2), count, instances, base,
                instance]);
            }
            else if (call.op === 'drawIndexedIndirect')
            {
                read.push([bound.buffer, bound.format, bound.offset ?? 0, 'indirect']);
            }
        }
        assert.deepEqual(read, asked, `seed ${seed}`);
        assert.deepEqual(gpu.errors, []);
    }
});

test('indices that begin inside an index are refused, and none is read from before them', ()=>{
    const { gpu, backend } = harness();
    const pass = backend.beginFrame().beginPass({ target: target(backend) });
    const buffer = gpu.device.createBuffer({ size: 64, usage: 0x10 });
    assert.throws(()=>pass.setIndexBuffer(buffer, 'uint16', 3), /uint16 at byte 3/);
    assert.throws(()=>pass.setIndexBuffer(buffer, 'uint32', 6), /uint32 at byte 6/);
    pass.setIndexBuffer(buffer, 'uint16', 6);
});

test('the binding cache survives a pass boundary and a frame boundary', ()=>{
    // A group names a layout, a view, a sampler and the uniform ring: nothing
    // that changes per draw, so the one made in the first pass is the one
    // bound in every pass after it. A group per draw per frame was a
    // descriptor churn the device did not always keep up with.
    const { gpu, backend } = harness();
    const layout = backend.createBindGroupLayout({ entries: ONE_BUFFER });
    const view = {};
    const entries = ()=>[{ binding: 0, resource: view }];

    const frame = backend.beginFrame();
    const first = frame.beginPass({ target: target(backend) });
    first.setBindings(0, layout, entries());
    first.setBindings(0, layout, entries());
    assert.equal(gpu.count('createBindGroup'), 1, 'reused inside the pass');

    frame.beginPass({ target: target(backend) }).setBindings(0, layout, entries());
    assert.equal(gpu.count('createBindGroup'), 1, 'and across a pass');
    frame.end();
    backend.beginFrame().beginPass({ target: target(backend) }).setBindings(0, layout, entries());
    assert.equal(gpu.count('createBindGroup'), 1, 'and across a frame');
});

test('two draws in one pass with different uniform blocks share a group at two offsets', ()=>{
    const { gpu, backend } = harness();
    const layout = backend.createBindGroupLayout({ entries: ONE_BUFFER });

    const frame = backend.beginFrame();
    const pass = frame.beginPass({ target: target(backend) });

    const first = pass.uniforms(new Uint8Array(64).fill(1));
    pass.setBindings(0, layout, [{ binding: 0, resource: first }]);
    pass.draw(3);
    const second = pass.uniforms(new Uint8Array(64).fill(2));
    pass.setBindings(0, layout, [{ binding: 0, resource: second }]);
    pass.draw(3);
    frame.end();

    assert.equal(first.buffer, second.buffer, 'one ring');
    assert.notEqual(first.dynamicOffset, second.dynamicOffset,
        'or every draw in the pass shows the last write');
    const bound = gpu.of('setBindGroup');
    assert.equal(bound[0].group, bound[1].group, 'one group, bound twice');
    assert.deepEqual(bound.map(call=>call.offsets), [[0], [256]], 'each at its own offset');
    assert.equal(gpu.count('createBindGroup'), 1);
});

test('a pipeline with an automatic bind-group layout is refused', async()=>{
    const { backend } = harness();

    await assert.rejects(backend.createRenderPipelineAsync({ layout: 'auto', vertex: {} }),
        /explicit/);
    await assert.rejects(backend.createRenderPipelineAsync({ vertex: {} }), /explicit/);
    const layout = backend.createPipelineLayout({ bindGroupLayouts: [] });
    assert.ok(await backend.createRenderPipelineAsync({ layout, vertex: {} }));
});

test('dirty buffers are uploaded once, before the frame is submitted', ()=>{
    const { gpu, backend } = harness();
    const vertices = backend.createDynamicBuffer({ size: 1024, usage: 0x2c, label: 'vertices' });

    const frame = backend.beginFrame();
    const pass = frame.beginPass({ target: target(backend) });
    const lock = vertices.lock(0, 32, backend.LockFlags.DISCARD);
    lock.data.fill(9);
    vertices.unlock(lock);
    pass.setVertexBuffer(0, vertices);
    pass.draw(3);
    frame.end();

    const order = gpu.calls.map(call=>call.op);
    const write = order.lastIndexOf('writeBuffer');
    assert.ok(write >= 0 && write < order.indexOf('submit'), 'the bytes are on the queue first');
    assert.equal(gpu.count('writeBuffer'), 1);
    assert.equal(gpu.of('setVertexBuffer')[0].buffer, vertices.gpu,
        'the draw was recorded against the buffer generation it will read');
});

test('seeded writes over frames, with buffers released between them, each reach the queue in '
    + 'the frame they were written in', ()=>{
    const { gpu, backend } = harness();
    let seed = 0x5eed;
    const next = (/** @type {number} */ n)=>{
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 8) % n;
    };
    /** @type {any[]} */
    const live = [];
    for (let frameIndex = 0; frameIndex < 40; frameIndex++)
    {
        while (live.length < 4)
        {
            live.push(backend.createDynamicBuffer({ size: 64, usage: 0x2c, label: 'seeded' }));
        }
        if (next(3) === 0)
        {
            backend.releaseDynamicBuffer(live.splice(next(live.length), 1)[0]);
        }
        const frame = backend.beginFrame();
        const pass = frame.beginPass({ target: target(backend, 16) });
        const before = gpu.count('writeBuffer');
        /** @type {Set<any>} */
        const written = new Set();
        for (let k = next(4); k > 0; k--)
        {
            const buffer = live[next(live.length)];
            const lock = buffer.lock(0, 16, 0);
            lock.data.fill(frameIndex);
            buffer.unlock(lock);
            written.add(buffer);
        }
        if (next(4) === 0 && written.size > 0)
        {
            const gone = [...written][0];
            live.splice(live.indexOf(gone), 1);
            backend.releaseDynamicBuffer(gone);
            written.delete(gone);
        }
        pass.draw(3);
        frame.end();
        const sent = gpu.calls.filter(call=>call.op === 'writeBuffer').slice(before);
        for (const buffer of written)
        {
            assert.ok(sent.some(call=>call.buffer === buffer.gpu && call.bytes[0] === frameIndex),
                `frame ${frameIndex}: a written buffer's bytes reached the queue`);
        }
    }
});

test('a finished frame leaves only through the presentation path', ()=>{
    const { backend, presented, handed } = harness();
    const chain = backend.createSwapChain({ width: 320, height: 240, format: 'rgba8unorm' });

    const idle = backend.beginFrame();
    idle.end();
    assert.equal(presented.length, 0, 'a frame that presented nothing hands nothing over');

    const frame = backend.beginFrame();
    const surface = chain.acquire();
    frame.beginPass({ target: surface });
    frame.present(surface);
    frame.end();

    assert.equal(presented.length, 1);
    assert.equal(presented[0].surface, surface);
    assert.equal(backend.lastPresented(), handed[0],
        'a read-back has the composed frame available and no reason to go round it');
});

test('the frame handed over and the list submitted are filled again', ()=>{
    const { backend, gpu, handed } = harness();
    /** @type {{ list: any[], held: any[] }[]} */
    const submits = [];
    const { submit } = gpu.queue;
    gpu.queue.submit = (/** @type {any[]} */ list)=>{
        submits.push({ list, held: list.slice() });
        submit(list);
    };
    const chain = backend.createSwapChain({ width: 64, height: 64, format: 'rgba8unorm' });
    for (let i = 0; i < 3; i++)
    {
        const frame = backend.beginFrame();
        const surface = chain.acquire();
        frame.beginPass({ target: surface });
        frame.present(surface);
        frame.end();
    }
    assert.equal(new Set(handed).size, 1);
    assert.equal(new Set(submits.map(({ list })=>list)).size, 1);
    assert.equal(new Set(submits.map(({ held })=>held[0])).size, 3, 'each frame its own commands');
    assert.deepEqual(submits[0].list, [null], 'no command buffer is held past its submit');
});

test('a swap chain rotates its colour targets', ()=>{
    const { backend } = harness();
    const chain = backend.createSwapChain({
        width: 64,
        height: 64,
        format: 'rgba8unorm',
        count: 3,
    });

    const seen = [chain.acquire(), chain.acquire(), chain.acquire(), chain.acquire()];
    assert.equal(seen[0], seen[3]);
    assert.equal(new Set(seen).size, 3);
});

test('a clear defaults to opaque, so a downscale chain cannot decay to nothing', ()=>{
    const { gpu, backend } = harness();

    const frame = backend.beginFrame();
    frame.beginPass({ target: target(backend), clear: true });
    frame.beginPass(
        { target: target(backend), clear: true, clearValue: { r: 0, g: 0, b: 0, a: 0 } });
    frame.end();

    const attachments = gpu.of('beginRenderPass').map(call=>call.descriptor.colorAttachments[0]);
    assert.equal(attachments[0].loadOp, 'clear');
    assert.equal(attachments[0].clearValue.a, 1);
    assert.equal(attachments[1].clearValue.a, 0, 'an explicit transparent clear is still allowed');
});

test('a texture upload outside a frame is submitted before that frame draws anything', ()=>{
    const { gpu, backend } = harness();
    const texture = gpu.device.createTexture(ATLAS);

    backend.uploadTexture({
        texture,
        format: 'bc1-rgba-unorm',
        width: 16,
        height: 16,
        data: new Uint8Array(128),
    });
    const frame = backend.beginFrame();
    frame.beginPass({ target: target(backend) });
    frame.end();

    const order = gpu.calls.map(call=>call.op);
    assert.equal(gpu.count('copyBufferToTexture'), 1);
    assert.ok(order.indexOf('copyBufferToTexture') < order.indexOf('beginRenderPass'),
        'a copy cannot be recorded inside a render pass');
});

test('small uploads in a frame share one staging buffer, and later frames take it again', async()=>{
    const { gpu, backend } = harness();
    const texture = gpu.device.createTexture(ATLAS);
    const stagings = ()=>gpu.of('createBuffer').filter(call=>
        call.descriptor.label?.startsWith('staging:')).length;
    let settled = 0;
    for (let turn = 0; turn < 40; turn++)
    {
        const frame = backend.beginFrame();
        const written = gpu.count('writeBuffer');
        for (let k = 0; k < 8; k++)
        {
            backend.uploadTexture({ texture, format: 'bc1-rgba-unorm', width: 16, height: 16,
                data: new Uint8Array(128).fill(turn * 8 + k) });
        }
        assert.equal(gpu.count('writeBuffer'), written, 'written once, as the frame ends');
        frame.end();
        // Every other frame ends before the device answered for the one before it.
        turn & 1 && await new Promise(setImmediate);
        settled = turn === 3 ? stagings() : settled;
    }
    assert.deepEqual(gpu.errors, []);
    assert.ok(settled <= 2, `${settled} buffers`);
    assert.equal(stagings(), settled, 'none made since');
    assert.equal(gpu.count('destroy'), 0);
    const level = texture.blocks.get('0:0');
    assert.equal((level.bytes ?? level)[0], 39 * 8 + 7 & 255, 'the last upload\'s texels');
    backend.dispose();
    assert.equal(gpu.count('destroy'), settled);
});

test('a staging buffer of a large mid-frame upload is destroyed once the device took that frame,'
    + ' not before', async()=>{
    const { gpu, backend } = harness();
    const texture = gpu.device.createTexture({ ...ATLAS, size: [256, 256] });

    const frame = backend.beginFrame();
    backend.uploadTexture({
        texture, format: 'bc1-rgba-unorm', width: 256, height: 256,
        data: new Uint8Array(32 << 10),
    });
    assert.equal(gpu.count('destroy'), 0, 'the frame has not submitted yet');
    frame.end();
    assert.equal(gpu.count('destroy'), 0, 'the device has not answered yet');
    await new Promise(setImmediate);

    assert.equal(gpu.count('destroy'), 1, 'freed once its frame is taken');
    const order = gpu.calls.map(call=>call.op);
    assert.ok(order.indexOf('submit') < order.indexOf('destroy'),
        'destroyed after the submit, never before');
});

test('a staging buffer for an upload between frames goes with its submit, ahead of the frame',
    async()=>{
        const { gpu, backend } = harness();
        const texture = gpu.device.createTexture(ATLAS);

        backend.uploadTexture({
            texture, format: 'bc1-rgba-unorm', width: 16, height: 16, data: new Uint8Array(128),
        });
        assert.equal(gpu.count('destroy'), 0, 'its copy is not submitted yet');

        const frame = backend.beginFrame();
        assert.equal(gpu.count('submit'), 1);
        frame.end();
        assert.equal(gpu.count('submit'), 2);
        const order = gpu.calls.map(call=>call.op);
        assert.ok(order.indexOf('writeBuffer') < order.indexOf('submit'), 'its bytes before it');
        assert.deepEqual(gpu.errors, []);
    });

test('dispose() destroys the staging buffers of copies queued but never encoded into a frame',
    ()=>{
        const { gpu, backend } = harness();
        const texture = gpu.device.createTexture(ATLAS);

        backend.uploadTexture({
            texture, format: 'bc1-rgba-unorm', width: 16, height: 16, data: new Uint8Array(128),
        });
        assert.equal(gpu.count('destroy'), 0, 'queued between frames, nothing has encoded it yet');

        backend.dispose();
        assert.equal(gpu.count('destroy'), 1,
            'a process replacement with copies still queued does not leak their buffers');
    });

test('dispose() destroys the staging buffers of a frame that was opened and never ended', ()=>{
    const { gpu, backend } = harness();
    const texture = gpu.device.createTexture(ATLAS);

    backend.beginFrame();
    backend.uploadTexture({
        texture, format: 'bc1-rgba-unorm', width: 16, height: 16, data: new Uint8Array(128),
    });
    assert.equal(gpu.count('destroy'), 0, 'the frame has not submitted yet');

    backend.dispose();
    assert.equal(gpu.count('destroy'), 1,
        'a fault mid-frame does not leak the open frame\'s staging buffer');
});

test('a backing a buffer retired comes back to its pool once its frame is submitted, though no '
    + 'frame touches the buffer again', ()=>{
    // The frame's end visits only the buffers with work for it; one waiting to
    // free a retired backing stays among them until it has.
    const { gpu, backend } = harness();
    const idle = Array.from({ length: 200 }, (_, i)=>backend.createDynamicBuffer({
        size: 256, usage: 0x2c, label: `idle${i}` }));
    const buffer = backend.createDynamicBuffer({ size: 256, usage: 0x2c, label: 'b' });
    const made = ()=>gpu.calls.filter(call=>call.op === 'createBuffer'
        && String(call.descriptor?.label).startsWith('b#')).length;
    let frame = backend.beginFrame();
    buffer.unlock(buffer.lock(0, 64, backend.LockFlags.NONE));
    buffer.markRead();
    // Presented before the rename, as a frame recorded and queued is: the
    // backing waits for a submit past this frame's.
    backend.markPresent();
    buffer.unlock(buffer.lock(0, 64, backend.LockFlags.DISCARD));
    assert.equal(made(), 2, 'renamed: a second backing');
    frame.end();
    for (let i = 0; i < 2; i++)
    {
        frame = backend.beginFrame();
        idle[i].unlock(idle[i].lock(0, 16, backend.LockFlags.NONE));
        backend.markPresent();
        frame.end();
    }
    frame = backend.beginFrame();
    buffer.markRead();
    buffer.unlock(buffer.lock(0, 64, backend.LockFlags.DISCARD));
    assert.equal(made(), 2, 'the retired backing taken back, no third one made');
    frame.end();
});

test('a backing a recorded frame still reads stays retired through frames that end ahead of it',
    ()=>{
        // Frames are recorded ahead of their replay. A frame that replays no
        // recording (a read of what is shown) ends on the queue all the same;
        // counted as a recorded frame, it handed back a backing the next
        // frame's draws still read, and the ring's next wrap wrote over them.
        const { gpu, backend } = harness();
        const buffer = backend.createDynamicBuffer({ size: 256, usage: 0x2c, label: 'b' });
        const made = ()=>gpu.calls.filter(call=>call.op === 'createBuffer'
            && String(call.descriptor?.label).startsWith('b#')).length;
        const { DISCARD } = backend.LockFlags;
        buffer.unlock(buffer.lock(0, 64, DISCARD));
        buffer.markRead();
        const first = backend.markPresent();
        // The next frame draws from the backing, then wraps the ring.
        buffer.markRead();
        const read = buffer.gpu;
        buffer.unlock(buffer.lock(0, 64, DISCARD));
        buffer.markRead();
        backend.beginFrame({ cut: null }).end();
        backend.beginFrame({ cut: first }).end();
        for (let wrap = 0; wrap < 2; wrap++)
        {
            buffer.unlock(buffer.lock(0, 64, DISCARD));
            assert.notEqual(buffer.gpu, read, 'its draws are not submitted: not reused');
        }
        const second = backend.markPresent();
        backend.beginFrame({ cut: second }).end();
        const before = made();
        buffer.unlock(buffer.lock(0, 64, DISCARD));
        assert.equal(made(), before, 'once they are, the pool hands it back');
    });

test('a backing one device\'s queued frame still reads stays retired while another device\'s later '
    + 'frame is submitted first', ()=>{
    // Each device replays its own frames in order, on a chain of its own: one
    // waiting for its pipelines let another's later cut reach the queue first,
    // and counting every earlier cut submitted with it handed back a backing
    // the waiting frame's draws still read.
    const { gpu, backend } = harness();
    const buffer = backend.createDynamicBuffer({ size: 256, usage: 0x2c, label: 'b' });
    const made = ()=>gpu.calls.filter(call=>call.op === 'createBuffer'
        && String(call.descriptor?.label).startsWith('b#')).length;
    const { DISCARD } = backend.LockFlags;
    buffer.unlock(buffer.lock(0, 64, DISCARD));
    buffer.markRead();
    const read = buffer.gpu;
    const first = backend.markPresent();
    // Device A's frame `first` waits; device B marks and submits two frames.
    buffer.unlock(buffer.lock(0, 64, DISCARD));
    for (let frame = 0; frame < 2; frame++)
    {
        const other = backend.markPresent();
        backend.beginFrame({ cut: other }).end();
        buffer.unlock(buffer.lock(0, 64, DISCARD));
        assert.notEqual(buffer.gpu, read, `B's frame ${frame}: A's draws are not submitted`);
    }
    assert.equal(backend.diagnostics().unsubmittedCuts, 1, 'A\'s cut still waits');
    backend.beginFrame({ cut: first }).end();
    const before = made();
    buffer.unlock(buffer.lock(0, 64, DISCARD));
    assert.equal(made(), before, 'once it is submitted, the pool hands the backing back');
    assert.equal(backend.diagnostics().unsubmittedCuts, 0);
});

test('what an owner lets go of waits for the recording it has open, whatever another presents',
    ()=>{
    // Counted for all owners at once, a process's present and submit freed what another
    // had let go of and its frame, still recorded, was about to read.
        const { gpu, backend } = harness();
        const [one, other] = [backend.scope(), backend.scope()];
        const texture = one.createSurface({ width: 4, height: 4, format: 'rgba8unorm' });
        const released = one.createDynamicBuffer({ size: 256, usage: 0x2c, label: 'released' });
        const renamed = one.createDynamicBuffer({ size: 256, usage: 0x2c, label: 'renamed' });
        const { DISCARD } = backend.LockFlags;
        renamed.unlock(renamed.lock(0, 64, DISCARD));
        renamed.markRead();
        const read = [released.gpu, texture.texture];
        const backing = renamed.gpu;
        renamed.unlock(renamed.lock(0, 64, DISCARD));
        one.releaseDynamicBuffer(released);
        one.releaseSurface(texture);
        for (let frame = 0; frame < 3; frame++)
        {
            other.beginFrame({ cut: other.markPresent() }).end();
            assert.ok(read.every(object=>!object.destroyed), `its frame ${frame}`);
            renamed.markRead();
            renamed.unlock(renamed.lock(0, 64, DISCARD));
            assert.notEqual(renamed.gpu, backing, 'nor is a renamed backing written again');
        }
        one.beginFrame({ cut: one.markPresent() }).end();
        assert.ok(read.every(object=>object.destroyed), 'gone once its own frame is submitted');
        assert.deepEqual(gpu.errors, []);
    });

test('what an owner within another held waits for its own frames when the outer one ends first',
    ()=>{
        // A process ends with a device's frame waiting for its pipelines: the buffer was
        // stamped by the device's count and tried against the process's, which another
        // device had taken further.
        const { gpu, backend } = harness();
        const process = backend.scope();
        const [one, other] = [process.scope(), process.scope()];
        const [buffer, renamed] = ['kept', 'renamed'].map(label=>
            one.createDynamicBuffer({ size: 256, usage: 0x2c, label }));
        const { DISCARD } = backend.LockFlags;
        renamed.unlock(renamed.lock(0, 64, DISCARD));
        renamed.markRead();
        const texture = one.createSurface({ width: 4, height: 4, format: 'rgba8unorm' });
        const read = [buffer.gpu, renamed.gpu, texture.texture];
        renamed.unlock(renamed.lock(0, 64, DISCARD));
        read.push(renamed.gpu);
        for (let frame = 0; frame < 3; frame++)
        {
            other.beginFrame({ cut: other.markPresent() }).end();
        }
        const cut = one.markPresent();
        // Begun and never cut: it holds nothing once its owner ends.
        one.openRecording();
        process.giveBack();
        assert.ok(read.every(object=>!object.destroyed), 'its frame still waits');
        one.beginFrame({ cut }).end();
        assert.ok(read.every(object=>object.destroyed), 'gone once it is submitted');
        // The device's own end comes after, and finds nothing.
        one.giveBack();
        assert.deepEqual(gpu.errors, []);
    });

test('the snapshot is deep enough to find a regression that is not in the top rows', ()=>{
    const { backend } = harness();
    const vertices = backend.createDynamicBuffer({ size: 4096, usage: 0x2c, label: 'vertices' });
    const indices = backend.createDynamicBuffer({ size: 1024, usage: 0x2c, label: 'indices' });
    const layout = backend.createBindGroupLayout({ entries: ONE_BUFFER });

    for (let index = 0; index < 2; index++){
        const frame = backend.beginFrame();
        const pass = frame.beginPass({ target: target(backend) });
        for (const buffer of [vertices, indices])
        {
            const lock = buffer.lock(0, 64, backend.LockFlags.DISCARD);
            buffer.unlock(lock);
        }
        pass.setBindings(0, layout, [{ binding: 0, resource: pass.uniforms(new Uint8Array(16)) }]);
        pass.setBindings(0, layout,
            [{ binding: 0, resource: { buffer: vertices.gpu, offset: 0 } }]);
        pass.draw(3);
        frame.end();
    }

    const snapshot = backend.diagnostics();
    assert.equal(snapshot.frames, 2);
    assert.equal(snapshot.counters.submits, 2, 'one submit a frame is a number, not a promise');
    assert.equal(snapshot.counters.passes, 2);
    assert.equal(snapshot.counters.draws, 2);
    assert.equal(snapshot.counters.bufferUploads, 4);
    assert.equal(snapshot.counters.bufferUploadBytes, 4 * 64);
    assert.equal(snapshot.counters.bindGroupsCreated, 3,
        'the uniform group once, and the vertex buffer once per generation');
    assert.equal(snapshot.counters.bindGroupsReused, 1,
        'the second frame bound the uniform group again');
    assert.deepEqual(snapshot.uploadsByLabel.vertices, { count: 2, bytes: 128 },
        'per-buffer rows, because the decisive row is rarely near the top');
    assert.deepEqual(snapshot.uploadsByLabel.indices, { count: 2, bytes: 128 });
    assert.equal(snapshot.recentFrames.length, 2);
    assert.equal(snapshot.recentFrames[1].draws, 1);
    assert.ok(snapshot.recentFrames[1].phases.passes >= 0, 'time is attributed by phase');
    assert.ok(snapshot.recentFrames[1].totalMs > 0);
});

test('the frame history is a ring, not a leak', ()=>{
    const { backend } = harness({ backend: { frameHistory: 3 } });

    for (let index = 0; index < 10; index++){
        backend.beginFrame().end();
    }

    const snapshot = backend.diagnostics();
    assert.equal(snapshot.frames, 10);
    assert.equal(snapshot.recentFrames.length, 3);
    assert.equal(snapshot.recentFrames[2].index, 9);
});

/**
 * The pipeline tests below are the other kind: they assert the commands the
 * backend issued through the recording device, never the pixels a device would
 * produce. A real GPU's bytes are not reproducible across drivers, so a stored
 * image cannot be compared against one; what a device is *asked* to do is
 * exactly reproducible, and that is what is checked here. The formula itself is
 * checked byte-exactly against a software reference in `internal/reference.test.js`.
 */

/** A minimal fixed-function state: position and diffuse, no stages. */
const drawState = (over = {})=>({
    fvf: 0x142,
    vertexShader: 0,
    pixelShader: 0,
    targetFormat: 'rgba8unorm',
    depthTest: false,
    depthWrite: false,
    depthFunc: 8,
    cullMode: 1,
    blend: false,
    srcBlend: 5,
    destBlend: 6,
    blendOp: 1,
    colorWrite: 0xf,
    alphaTest: false,
    alphaFunc: 8,
    fogMode: 0,
    stages: [],
    ...over,
});

test('a pipeline is built from state, with an explicit layout and a checked shader', async()=>{
    const { gpu, backend } = harness();
    const built = await backend.pipelineFor(drawState());

    assert.ok(built.gpu, 'a pipeline came back');
    const descriptor = gpu.of('createRenderPipeline')[0].descriptor;
    assert.notEqual(descriptor.layout, 'auto',
        'an automatic layout drops a binding the shader did not use, and the draw vanishes');
    assert.equal(descriptor.vertex.entryPoint, 'vertexMain');
    assert.equal(descriptor.fragment.targets[0].format, 'rgba8unorm');
    // Every module is asked what the compiler thought; one that was rejected
    // still binds and still draws, wrongly.
    assert.equal(gpu.count('getCompilationInfo'), 1);
});

test('two draws with the same state compile one shader', async()=>{
    const { gpu, backend } = harness();

    await backend.pipelineFor(drawState());
    await backend.pipelineFor(drawState());

    assert.equal(gpu.count('createShaderModule'), 1);
    assert.equal(gpu.count('createRenderPipeline'), 1);
    const { latest, buildMs, churn, ...counts } = backend.diagnostics().pipelines;
    assert.ok(buildMs >= 0 && Array.isArray(churn));
    assert.deepEqual(counts, { built: 1, reused: 1, resident: 1 });
    assert.equal(latest.length, 1, 'the one key built is listed');
});

test('a draw that differs only in a later stage gets its own pipeline', async()=>{
    // The cascade at stage one selects a different fragment formula. A key that
    // folded only stage zero would hand both draws the pipeline built for the
    // first, and the second would render with the wrong formula and no error.
    const { gpu, backend } = harness();
    const stage = (over = {})=>({
        colorOp: 4, colorArg1: 2, colorArg2: 0,
        alphaOp: 4, alphaArg1: 2, alphaArg2: 0,
        texCoordIndex: 0,
        ...over,
    });
    const withTexture = { fvf: 0x142 | (2 << 8) };

    await backend.pipelineFor(drawState({ ...withTexture, stages: [stage(), stage()] }));
    await backend.pipelineFor(drawState({
        ...withTexture,
        stages: [stage(), stage({ texCoordIndex: 1 })],
    }));

    assert.equal(gpu.count('createRenderPipeline'), 2);
    assert.equal(backend.diagnostics().pipelines.built, 2);
});

test('a stage takes a texture and a sampler binding, declared not inferred', async()=>{
    const { gpu, backend } = harness();
    await backend.pipelineFor(drawState({
        fvf: 0x142 | (1 << 8),
        stages: [{
            colorOp: 4, colorArg1: 2, colorArg2: 0,
            alphaOp: 4, alphaArg1: 2, alphaArg2: 0,
            texCoordIndex: 0,
        }],
    }));

    const layout = gpu.of('createBindGroupLayout')[0].descriptor;
    assert.deepEqual(layout.entries.map((/** @type {any} */ e)=>e.binding), [0, 1, 2],
        'the uniform block, then a texture and a sampler for the one stage');
});

test('a bound vertex shader is refused rather than quietly given fixed function', async()=>{
    // Translating one is somebody else's job; producing a fixed-function
    // pipeline for it would draw the wrong geometry and report nothing.
    const { backend } = harness();
    await assert.rejects(
        ()=>backend.pipelineFor(drawState({ vertexShader: 7 })),
        /must be translated before it reaches the backend/,
    );
});

test('a surface can be six layers with a cube view, and defaults to one plain layer', ()=>{
    const { gpu, backend } = harness();
    const cube = backend.createSurface({
        width: 32, height: 32, format: 'rgba8unorm', layers: 6, dimension: 'cube', label: 'cube',
    });
    const plain = target(backend, 16);

    const [cubeTexture, plainTexture] = gpu.of('createTexture');
    assert.equal(cubeTexture.descriptor.size.depthOrArrayLayers, 6);
    assert.equal(plainTexture.descriptor.size.depthOrArrayLayers, 1);
    assert.equal(cube.layers, 6);
    assert.equal(plain.layers, 1);
    const [cubeView, plainView] = gpu.of('createView');
    assert.equal(cubeView.view.viewDescriptor.dimension, 'cube');
    assert.equal(plainView.view.viewDescriptor.dimension, undefined,
        'a plain surface leaves the view dimension to the texture');
});

test('a pass takes a stencil reference as dynamic state', ()=>{
    const { gpu, backend } = harness();
    const frame = backend.beginFrame();
    const pass = frame.beginPass({ target: target(backend) });
    pass.setStencilReference(0x80);
    frame.end();
    assert.deepEqual(gpu.of('setStencilReference').map((/** @type {any} */ c)=>c.reference),
        [0x80]);
});

test('a pass of several colour targets attaches each at its location', ()=>{
    const { gpu, backend } = harness();
    const a = target(backend, 64);
    const b = target(backend, 64);
    const frame = backend.beginFrame();
    const pass = frame.beginPass({
        targets: [a, null, b],
        clearValues: [{ r: 1, g: 0, b: 0, a: 1 }, null, null],
    });
    pass.setScissor({ x: 0, y: 0, width: 512, height: 512 });
    frame.end();
    const [begun] = gpu.of('beginRenderPass');
    const attachments = begun.descriptor.colorAttachments;
    assert.equal(attachments.length, 3);
    assert.deepEqual([attachments[0].view, attachments[0].loadOp, attachments[0].clearValue],
        [a.view, 'clear', { r: 1, g: 0, b: 0, a: 1 }], 'a value clears its own target');
    assert.equal(attachments[1], null, 'a location with nothing bound stays empty');
    assert.deepEqual([attachments[2].view, attachments[2].loadOp], [b.view, 'load']);
    assert.equal(pass.target, a, 'the first target sizes the pass');
    assert.deepEqual(gpu.of('setScissorRect').map(call=>call.rect).at(-1), [0, 0, 64, 64],
        'the scissor is clamped to the targets');
});

test('the colour targets of one pass are one size, and a pass has some target', ()=>{
    const { backend } = harness();
    const frame = backend.beginFrame();
    assert.throws(()=>frame.beginPass({ targets: [target(backend, 64), target(backend, 32)] }),
        /one size/);
    assert.throws(()=>frame.beginPass({ targets: [] }), /no target/);
    frame.end();
});

test('a pass may draw depth alone, sized by its depth target', ()=>{
    const { gpu, backend } = harness();
    const depth = backend.createSurface({ width: 32, height: 16, format: 'depth32float',
        label: 'shadow' });
    const frame = backend.beginFrame();
    frame.beginPass({
        targets: [],
        depthTarget: depth,
        depthStencilAttachment: { view: depth.view, depthLoadOp: 'clear', depthStoreOp: 'store',
            depthClearValue: 1 },
    });
    frame.end();
    const [begun] = gpu.of('beginRenderPass');
    assert.deepEqual(begun.descriptor.colorAttachments, []);
    assert.equal(begun.descriptor.depthStencilAttachment.view, depth.view);
    assert.deepEqual(gpu.of('setViewport')[0].rect, [0, 0, 32, 16, 0, 1]);
});

test('a pass takes a blend constant as dynamic state', ()=>{
    const { gpu, backend } = harness();
    const frame = backend.beginFrame();
    const pass = frame.beginPass({ target: target(backend) });
    pass.setBlendConstant({ r: 0.5, g: 0.25, b: 0, a: 1 });
    frame.end();
    assert.deepEqual(gpu.of('setBlendConstant').map((/** @type {any} */ c)=>c.color),
        [{ r: 0.5, g: 0.25, b: 0, a: 1 }]);
});

test('occlusion queries count through the frame\'s query set, read once the frame ends',
    async()=>{
        const { gpu, backend } = harness({ fake: { occlusionSamples: (/** @type {number} */ index)=>
            (index + 1) * 10 } });
        const frame = backend.beginFrame();
        const first = frame.beginPass({ target: target(backend), occlusion: true });
        const zero = first.beginOcclusionQuery();
        first.draw(3, 1, 0, 0);
        first.endOcclusionQuery();
        // A second pass counts on in the same set.
        const second = frame.beginPass({ target: target(backend, 64), occlusion: true });
        const one = second.beginOcclusionQuery();
        second.endOcclusionQuery();
        const read = frame.occlusionResults();
        frame.end();
        assert.deepEqual([zero, one], [0, 1]);
        const [made] = gpu.of('createQuerySet');
        assert.equal(made.descriptor.type, 'occlusion');
        assert.equal(gpu.count('createQuerySet'), 1, 'one set');
        for (const pass of gpu.of('beginRenderPass'))
        {
            assert.equal(pass.descriptor.occlusionQuerySet, made.createQuerySet);
        }
        const [resolved] = gpu.of('resolveQuerySet');
        assert.deepEqual([resolved.firstQuery, resolved.queryCount], [0, 2]);
        assert.deepEqual(await read(), [10, 20]);
        // The next frame counts in the same, and reads back what was read already.
        const buffers = gpu.count('createBuffer');
        const next = backend.beginFrame();
        const pass = next.beginPass({ target: target(backend), occlusion: true });
        assert.equal(pass.beginOcclusionQuery(), 0);
        pass.endOcclusionQuery();
        const again = next.occlusionResults();
        next.end();
        assert.deepEqual(await again(), [10]);
        assert.equal(gpu.count('createQuerySet'), 1);
        assert.equal(gpu.count('createBuffer'), buffers);
        backend.dispose();
        assert.equal(gpu.count('destroyQuerySet'), 1, 'the set goes with the backend');
    });

test('a query left open by a draw that threw ends with its pass, and the frame is taken', ()=>{
    // A frame ends whatever its replay came to, and the GPU refuses the whole of one that ends a
    // pass in the middle of a query.
    const { gpu, backend } = harness();
    const frame = backend.beginFrame();
    frame.beginPass({ target: target(backend), occlusion: true }).beginOcclusionQuery();
    const next = frame.beginPass({ target: target(backend), occlusion: true });
    next.beginOcclusionQuery();
    frame.end();
    assert.equal(gpu.count('endOcclusionQuery'), 2);
    assert.deepEqual(gpu.errors, []);
    backend.dispose();
});

test('a pass not opened for occlusion cannot count, and a frame that counts nothing makes no set',
    async()=>{
        const { gpu, backend } = harness();
        const frame = backend.beginFrame();
        const pass = frame.beginPass({ target: target(backend) });
        assert.throws(()=>pass.beginOcclusionQuery(), /occlusion/);
        const read = frame.occlusionResults();
        frame.end();
        assert.deepEqual(await read(), []);
        assert.equal(gpu.count('createQuerySet'), 0);
        assert.equal(gpu.count('resolveQuerySet'), 0);
    });

test('a snapshot reads texels of any width, from any layer', async()=>{
    const { gpu, backend } = harness();
    const wide = backend.createSurface({ width: 20, height: 3, format: 'rgba16float',
        layers: 2, label: 'wide' });
    const frame = backend.beginFrame();
    const read = frame.snapshot({ ...wide, layer: 1, bytesPerTexel: 8 });
    frame.end();
    const [copy] = gpu.of('copyTextureToBuffer');
    assert.deepEqual(copy.source.origin, { x: 0, y: 0, z: 1 });
    assert.equal(copy.destination.bytesPerRow, 256, 'twenty eight-byte texels, a row of 256');
    const image = await read();
    assert.equal(image.data.length, 20 * 3 * 8);
});

test('a texture copy closes the pass it interrupts and records on the frame encoder', ()=>{
    const { gpu, backend } = harness();
    const a = target(backend, 64);
    const b = target(backend, 64);
    const frame = backend.beginFrame();
    frame.beginPass({ target: a });
    frame.copyTexture({ texture: a.texture }, { texture: b.texture, mipLevel: 0 },
        { width: 8, height: 8, depthOrArrayLayers: 1 });
    frame.end();
    const ops = gpu.calls.map((/** @type {any} */ c)=>c.op)
        .filter((/** @type {string} */ op)=>['beginRenderPass', 'endPass', 'copyTextureToTexture']
            .includes(op));
    assert.deepEqual(ops, ['beginRenderPass', 'endPass', 'copyTextureToTexture']);
    assert.equal(gpu.count('createCommandEncoder'), 1);
});

test('a snapshot keeps its staging buffer for the next one of the same size, and two in flight'
    + ' do not share it', async()=>{
    const { gpu, backend } = harness();
    const a = target(backend, 64);
    const stagings = ()=>gpu.calls.filter((/** @type {any} */ c)=>
        c.op === 'createBuffer' && c.descriptor.label === 'snapshot');

    // One after the other: the second read reuses the buffer the first
    // unmapped, so a program that reads its target back every frame does not
    // allocate a surface's worth of mappable memory every frame.
    let frame = backend.beginFrame();
    frame.beginPass({ target: a });
    const first = frame.snapshot(a);
    frame.end();
    await first();
    frame = backend.beginFrame();
    frame.beginPass({ target: a });
    const second = frame.snapshot(a);
    frame.end();
    await second();
    assert.equal(stagings().length, 1);

    // In flight together: the kept buffer is busy, so the second gets its own,
    // and whichever finishes second gives its buffer up.
    frame = backend.beginFrame();
    frame.beginPass({ target: a });
    const third = frame.snapshot(a);
    const fourth = frame.snapshot(a);
    frame.end();
    assert.equal(stagings().length, 2);
    await third();
    await fourth();
    frame = backend.beginFrame();
    frame.beginPass({ target: a });
    const fifth = frame.snapshot(a);
    frame.end();
    await fifth();
    assert.equal(stagings().length, 2, 'the kept one served the fifth');

    // A different size is a different buffer.
    const b = target(backend, 32);
    frame = backend.beginFrame();
    frame.beginPass({ target: b });
    const sixth = frame.snapshot(b);
    frame.end();
    await sixth();
    assert.equal(stagings().length, 3);
});

test('a snapshot\'s reader is given the bytes a copy would hold, and the buffer after it is kept,'
    + ' its reader failing or not', async()=>{
    for (const [width, format, bytesPerTexel] of /** @type {const} */ ([[20, 'rgba16float', 8],
        [64, 'bgra8unorm', 4], [33, 'bgra8unorm', 4], [7, 'r32float', 4], [5, 'rgba32float', 16]]))
    {
        const { gpu, backend } = harness();
        const surface = backend.createSurface({ width, height: 5, format, label: 'read' });
        /** The next read's rows as the card left them, a different byte everywhere. */
        const filled = ()=>{
            const { buffer } = gpu.of('mapAsync').at(-1);
            buffer.bytes.forEach((/** @type {number} */ _, /** @type {number} */ at)=>{
                buffer.bytes[at] = at * 31 + (at >> 8);
            });
        };
        /** @param {(pixels: Uint8Array) => void} [consume] */
        const read = consume=>{
            const frame = backend.beginFrame();
            const reader = frame.snapshot({ ...surface, bytesPerTexel }, consume);
            frame.end();
            const coming = reader();
            filled();
            return coming;
        };
        const copied = await read();
        /** @type {Uint8Array | null} */
        let given = null;
        const answer = await read(pixels=>{ given = pixels.slice(); });
        const what = `${width} of ${format}`;
        assert.equal(copied.data.length, width * 5 * bytesPerTexel, what);
        assert.deepEqual(given, copied.data, what);
        assert.equal(answer.data.length, 0, 'no copy of them beside');
        await assert.rejects(read(()=>{
            throw new Error('no room');
        }), /no room/);
        assert.deepEqual((await read()).data, copied.data, what);
        assert.equal(gpu.calls.filter((/** @type {any} */ call)=>call.op === 'createBuffer'
            && call.descriptor.label === 'snapshot').length, 1, 'one buffer served all four');
    }
});

test('a snapshot still in flight at dispose() destroys its buffer instead of parking it',
    async()=>{
        // spareStaging is a place the *next* snapshot's buffer is served from;
        // once this instance is disposed nothing will ever read it again, so a
        // buffer parked there after dispose() is a leak for the rest of the run.
        const { gpu, backend } = harness();
        const a = target(backend, 64);

        const frame = backend.beginFrame();
        frame.beginPass({ target: a });
        const read = frame.snapshot(a);
        frame.end();

        const before = gpu.count('destroy');
        const pending = read();
        backend.dispose();
        await pending;

        assert.equal(gpu.count('destroy'), before + 1,
            'the in-flight snapshot destroys its buffer rather than parking it into spareStaging');
    });

test('a group bound again from what the last binding at its index named is the group the cache keys'
    + ' those entries by, over seeded bindings', ()=>{
    for (let seed = 1; seed <= 20; seed++)
    {
        let state = seed;
        const below = (/** @type {number} */ n)=>{
            state = (Math.imul(state, 1103515245) + 12345) >>> 0;
            return (state >>> 8) % n;
        };
        const { gpu, backend } = harness();
        // What each is for is not said: the groups are of every length.
        const layouts = [0, 1, 2].map(()=>backend.createBindGroupLayout(
            /** @type {any} */ ({ label: 'any' })));
        const views = Array.from({ length: 4 }, (_, index)=>({ kind: 'view', index }));
        const samplers = Array.from({ length: 3 }, (_, index)=>({ kind: 'sampler', index }));
        // A renderer's lists of uniform entries, one per length, written over
        // at every draw as its blocks are given slots in the ring.
        const blockLists = [1, 2, 3].map(length=>Array.from({ length }, (_, binding)=>({
            binding, resource: { buffer: null, offset: 0, size: 0, dynamicOffset: 0 } })));
        // A renderer's lists of texture entries, made once for each set.
        const samplerLists = Array.from({ length: 6 }, ()=>{
            const count = 1 + below(2);
            return Array.from({ length: count * 2 }, (_, binding)=>({ binding,
                resource: binding % 2 === 0 ? views[below(views.length)]
                    : samplers[below(samplers.length)] }));
        });
        /** @type {Map<object, number>} */
        const ids = new Map();
        /** @param {object} object */
        const idOf = object=>{
            if (!ids.has(object))
            {
                ids.set(object, ids.size + 1);
            }
            return ids.get(object);
        };
        /** @type {Set<string>} */
        const keys = new Set();
        let frame = backend.beginFrame();
        let pass = frame.beginPass({ target: target(backend) });
        for (let step = 0; step < 400; step++)
        {
            const choice = below(20);
            if (choice === 0)
            {
                frame.end();
                frame = backend.beginFrame();
                pass = frame.beginPass({ target: target(backend) });
                continue;
            }
            if (choice === 1)
            {
                pass = frame.beginPass({ target: target(backend) });
                continue;
            }
            if (choice === 2)
            {
                // A block larger than the ring: the ring is made anew, and the
                // groups bound so far name the one before.
                pass.uniforms(new Uint8Array((1 << 22) + 256));
                continue;
            }
            const index = below(3);
            const layout = layouts[below(2) === 0 ? index : below(3)];
            /** @type {any[]} */
            let entries;
            if (index < 2)
            {
                entries = blockLists[below(blockLists.length)];
                for (const entry of entries)
                {
                    pass.uniforms(new Uint8Array(64 * (1 + below(3))), entry.resource);
                }
            }
            else
            {
                entries = samplerLists[below(samplerLists.length)];
            }
            const group = pass.setBindings(index, layout, entries);
            const asked = entries.map(entry=>(entry.resource.buffer
                ? [entry.binding, idOf(entry.resource.buffer), entry.resource.offset ?? 0,
                    entry.resource.size ?? -1]
                : [entry.binding, idOf(entry.resource)]));
            keys.add(JSON.stringify([idOf(layout), asked]));
            assert.equal(group.descriptor.layout, layout, `seed ${seed} step ${step}: layout`);
            assert.deepEqual(group.descriptor.entries.map((/** @type {any} */ entry)=>(
                entry.resource.buffer
                    ? [entry.binding, idOf(entry.resource.buffer), entry.resource.offset ?? 0,
                        entry.resource.size ?? -1]
                    : [entry.binding, idOf(entry.resource)])), asked,
            `seed ${seed} step ${step}: the group names what was asked`);
        }
        frame.end();
        assert.equal(gpu.count('createBindGroup'), keys.size,
            `seed ${seed}: one group for each set of entries, no more`);
    }
});

test('a pass begun makes its pass and nothing for its label, its viewport or its record',
    async()=>{
        const { backend } = harness();
        const a = target(backend, 256);
        const b = target(backend, 128);
        /** The viewport each pass was begun with, by its target. @type {Set<any>[]} */
        const viewports = [new Set(), new Set()];
        const frames = ()=>{
            for (let f = 0; f < 50; f++)
            {
                const frame = backend.beginFrame();
                for (let p = 0; p < 20; p++)
                {
                    viewports[p & 1].add(frame.beginPass({ target: p & 1 ? a : b }).viewport);
                }
                frame.end();
            }
        };
        // Warm: what compiling and tiering the loop makes is not the passes'.
        for (let round = 0; round < 5; round++)
        {
            frames();
        }
        const bytes = await bytesMadeIn(['webgpu/backend.js', 'internal/viewport.js'], frames,
            { windows: 5, idle: ['internal/viewport.js'] });
        // A target's whole viewport is made once, not twice at every pass.
        assert.deepEqual(viewports.map(made=>made.size), [1, 1]);
        // Its label, two viewports with their rectangles and lists, and a record of the
        // write, made at every pass, came to 530 to 550 bytes with its frame's share. 19 now.
        assert.ok(bytes / 1000 < 60, `${(bytes / 1000).toFixed(0)} bytes a pass`);
        assert.equal(backend.diagnostics().surfaceWrites.length, 600);
    });

test('what a frame counted is its own, read while later frames are open or done', async()=>{
    // Slot k of any set counts 10 + k: which frame's set was read is told by how many.
    const { backend } = harness({ fake: {
        occlusionSamples: (/** @type {number} */ slot)=>10 + slot } });
    const into = target(backend, 8);
    /** @type {(() => Promise<number[]>)[]} */
    const counted = [];
    for (const queries of [1, 3, 0, 2])
    {
        const frame = backend.beginFrame();
        const pass = frame.beginPass({ target: into, occlusion: queries > 0 });
        for (let k = 0; k < queries; k++)
        {
            pass.beginOcclusionQuery();
            pass.endOcclusionQuery();
        }
        counted.push(frame.occlusionResults());
        frame.end();
    }
    const open = backend.beginFrame();
    open.beginPass({ target: into });
    const read = await Promise.all(counted.map(one=>one()));
    open.end();
    assert.deepEqual(read, [[10], [10, 11, 12], [], [10, 11]]);
});

test('a pass or a frame that has ended takes no call', ()=>{
    const { backend } = harness();
    const into = target(backend, 8);
    const frame = backend.beginFrame();
    const pass = frame.beginPass({ target: into });
    pass.draw(3);
    frame.end();
    assert.throws(()=>pass.draw(3));
    assert.throws(()=>frame.beginPass({ target: into }), /already ended/);
    assert.throws(()=>frame.end(), /already ended/);
});

test('a frame and its passes leave a bounded few bytes of the backend\'s own', async()=>{
    const gpu = createFakeDevice({ quiet: true });
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{} });
    const [one, two] = [target(backend, 8), target(backend, 16)];
    const buffer = backend.createDynamicBuffer({ size: 256, usage: 0x20, label: 'vertices' });
    const FRAMES = 200;
    const PASSES = 10;
    const DESCRIPTORS = [{ target: one }, { target: two }];
    const frames = ()=>{
        for (let n = 0; n < FRAMES; n++)
        {
            const frame = backend.beginFrame();
            for (let k = 0; k < PASSES; k++)
            {
                const pass = frame.beginPass(DESCRIPTORS[k & 1]);
                pass.setVertexBuffer(0, buffer);
                pass.draw(3);
            }
            frame.present(one);
            frame.end();
        }
    };
    frames();
    const bytes = await bytesMadeIn('/webgpu/backend.js', frames, { windows: 12 });
    // An object of twenty calls a frame and one of lists a pass came to 6 KB; now 250 to 380.
    assert.ok(bytes <= FRAMES * 500, `${bytes / FRAMES} bytes a frame of ${PASSES} passes`);
});

test('a report says what a frame writes into the copies dynamic buffers keep', async()=>{
    const { backend } = harness();
    const { LockFlags } = backend;
    const vertices = backend.createDynamicBuffer({ size: 1024, usage: 0x2c, label: 'vertices' });
    for (const length of [64, 256, 0, 128])
    {
        const frame = backend.beginFrame();
        if (length > 0)
        {
            vertices.unlock(vertices.lock(0, length, LockFlags.DISCARD));
        }
        frame.end();
    }
    assert.deepEqual(backend.dynamicHeld().copied, { frame: 0, most: 256, total: 448, frames: 3,
        sameOver: 0, sameOverBytes: 0 });
});

test('indices are on the GPU before a draw that reads them is encoded, in every order a program'
    + ' writes and draws in', ()=>{
    const { gpu, backend } = harness();
    const { BufferUsage, LockFlags } = backend;
    const into = target(backend);
    const indices = backend.createDynamicBuffer({ label: 'indices', size: 64,
        usage: BufferUsage.INDEX | BufferUsage.COPY_DST });
    /** @type {{ first: number, buffer: any, value: number }[]} */
    let draws = [];
    /** @param {number} at @param {number} value @param {number} flags */
    const write = (at, value, flags)=>{
        const lock = indices.lock(at, 16, flags);
        lock.data.fill(value);
        indices.unlock(lock);
    };
    /** @param {number} at @param {number} value  what it is to read */
    const draw = (at, value)=>{
        indices.markRead(at, at + 16);
        draws.push({ first: at, buffer: indices.gpu, value });
    };
    /** @param {number} cut @param {typeof draws} recorded */
    const replay = (cut, recorded)=>{
        const frame = backend.beginFrame({ cut });
        const pass = frame.beginPass({ target: into });
        for (const { buffer, first } of recorded)
        {
            pass.setIndexBuffer(buffer, 'uint16', first);
            pass.drawIndexed(8);
        }
        frame.end();
        for (const { buffer, first, value } of recorded)
        {
            assert.deepEqual([...buffer.bytes.subarray(first, first + 16)],
                new Array(16).fill(value));
        }
    };
    const cutOff = ()=>{
        const recorded = draws;
        draws = [];
        return { cut: backend.markPresent(), recorded };
    };
    // Written, drawn, appended to, drawn; then begun anew and written over a range drawn from.
    write(0, 1, LockFlags.DISCARD);
    draw(0, 1);
    write(16, 2, LockFlags.NOOVERWRITE);
    draw(16, 2);
    write(0, 3, LockFlags.DISCARD);
    draw(0, 3);
    write(0, 4, LockFlags.NONE);
    draw(0, 4);
    const first = cutOff();
    // The next one's writes, come while the first waits for its pipelines.
    write(32, 5, LockFlags.NOOVERWRITE);
    draw(32, 5);
    draw(0, 4);
    write(0, 6, LockFlags.NONE);
    draw(0, 6);
    const second = cutOff();
    replay(first.cut, first.recorded);
    replay(second.cut, second.recorded);
    // The same range of the same buffer, written again a frame later.
    write(0, 7, LockFlags.NONE);
    draw(0, 7);
    const third = cutOff();
    replay(third.cut, third.recorded);
    assert.deepEqual(gpu.errors, []);
});

/** A buffer that keeps its contents, renamed: 32 bytes of 1, a draw of them, the first 8 then 2. */
const renamed = ()=>{
    const { gpu, backend } = harness();
    const { BufferUsage, LockFlags } = backend;
    const buffer = backend.createDynamicBuffer({ label: 'kept', size: 32,
        usage: BufferUsage.VERTEX | BufferUsage.COPY_DST });
    /** @param {number} at @param {number} length @param {number} value */
    const write = (at, length, value)=>{
        const lock = buffer.lock(at, length, LockFlags.NOOVERWRITE);
        lock.data.fill(value);
        buffer.unlock(lock);
    };
    write(0, 32, 1);
    backend.beginFrame({ cut: backend.markPresent() }).end();
    buffer.markRead(0, 32);
    write(0, 8, 2);
    /** Its bytes on the GPU, one of every eight. */
    const held = ()=>[0, 8, 16, 24].map(at=>buffer.gpu.bytes[at]);
    return { gpu, backend, buffer, write, held, cut: backend.markPresent() };
};

test('what is written into a renamed buffer while its frame is encoded stands over what the rename'
    + ' carried', ()=>{
    const { gpu, backend, write, held, cut } = renamed();
    const frame = backend.beginFrame({ cut });
    write(8, 8, 3);
    frame.end();
    assert.deepEqual(held(), [2, 3, 1, 1]);
    assert.deepEqual(gpu.errors, []);
});

test('what a rename carries is there though the frame it was to go with failed as it began', ()=>{
    const { gpu, backend, held, cut } = renamed();
    const make = gpu.device.createCommandEncoder;
    gpu.device.createCommandEncoder = (/** @type {any} */ given)=>{
        if (given?.label?.startsWith('frame#'))
        {
            throw new Error('no encoder');
        }
        return make(given);
    };
    assert.throws(()=>backend.beginFrame({ cut }), /no encoder/);
    gpu.device.createCommandEncoder = make;
    backend.beginFrame({ cut }).end();
    assert.deepEqual(held(), [2, 1, 1, 1]);
});

test('a renamed buffer destroyed while its frame is encoded costs that frame nothing', ()=>{
    const { gpu, backend, buffer, cut } = renamed();
    const frame = backend.beginFrame({ cut });
    backend.destroyDynamicBuffer(buffer);
    frame.end();
    assert.deepEqual(gpu.errors, []);
});

test('texels copied from format to format go through one buffer, each copy its own, let go of when'
    + ' it is no longer used', ()=>{
    const { gpu, backend } = harness();
    const seed = [...'0123'].map((_, k)=>k * 50 + 7);
    const surfaces = seed.map((byte, k)=>{
        const size = 4 << k;
        const [from, to] = ['rgba8unorm', 'bgra8unorm'].map(format=>backend.createSurface({
            width: size, height: size, format, label: `${format}-${size}`, usage: 0x17 }));
        backend.uploadTexture({ texture: from.texture, format: 'rgba8unorm', width: size,
            height: size, data: new Uint8Array(size * size * 4).fill(byte) });
        return { from, to, size };
    });
    const made = ()=>gpu.of('createBuffer').filter((/** @type {any} */ one)=>
        one.descriptor.label === 'reinterpreted');
    const copyAll = ()=>{
        const frame = backend.beginFrame();
        // The largest first, then the smaller through a part of the same.
        for (const { from, to, size } of [...surfaces].reverse())
        {
            frame.copyThroughBuffer({ texture: from.texture }, { texture: to.texture },
                { width: size, height: size }, 4);
        }
        frame.present(surfaces[0].to);
        frame.end();
    };
    copyAll();
    copyAll();
    assert.deepEqual(gpu.errors, []);
    surfaces.forEach(({ to }, k)=>assert.ok(to.texture.bytes.every((/** @type {number} */ one)=>
        one === seed[k]), `the ${k}th texture has its own texels`));
    assert.equal(made().length, 1);
    const [{ createBuffer: buffer }] = made();
    for (let shown = 0; shown < 240; shown++)
    {
        const frame = backend.beginFrame();
        frame.present(surfaces[0].to);
        frame.end();
    }
    assert.equal(buffer.destroyed, true, 'no copy asked for it in two hundred frames');
    copyAll();
    assert.equal(made().length, 2, 'and one is made again where it is asked for');
    backend.dispose();
    assert.equal(made()[1].createBuffer.destroyed, true);
    assert.deepEqual(gpu.errors, []);
});

test('a read-back is the texels alone, whatever its rows are padded to, time after time',
    async()=>{
        const { gpu, backend } = harness();
        // Rows of 20, of 252 and of just 256 bytes, the pitch a copy asks for.
        for (const width of [5, 63, 64])
        {
            const surface = backend.createSurface({ width, height: 3, format: 'rgba8unorm',
                usage: 0x17 });
            for (const turn of [1, 2])
            {
                const data = Uint8Array.from({ length: width * 3 * 4 }, (_, k)=>k * 7 * turn);
                backend.uploadTexture({ texture: surface.texture, format: 'rgba8unorm', width,
                    height: 3, data });
                const frame = backend.beginFrame();
                const read = frame.snapshot(surface);
                frame.end();
                assert.deepEqual((await read()).data, data, `${width} wide, turn ${turn}`);
            }
        }
        assert.deepEqual(gpu.errors, []);
    });

test('the screen is told of every texture written before the GPU is given the write', ()=>{
    /** What the screen was told of, and what the queue was given, in their order. @type {any[]} */
    const seen = [];
    const { gpu, backend } = harness({ backend: { onScreen: {
        wrote: (/** @type {any} */ texture)=>seen.push(texture),
        overwriting: (/** @type {any} */ texture)=>seen.push(texture),
        submitting: ()=>seen.push('submitting'),
    } } });
    const queue = /** @type {any} */ (gpu.queue);
    for (const name of ['submit', 'writeTexture'])
    {
        const own = queue[name].bind(queue);
        queue[name] = (/** @type {any[]} */ ...args)=>{
            seen.push(name);
            return own(...args);
        };
    }
    const texture = (/** @type {string} */ format)=>backend.createTexture({
        size: { width: 8, height: 8 }, usage: 0x07, format });
    const [blocks, texels, other] = ['bc1-rgba-unorm', 'rgba8unorm', 'rgba8unorm'].map(texture);
    const size = { width: 8, height: 8 };
    const staged = ()=>backend.uploadTexture({ texture: blocks, format: 'bc1-rgba-unorm', ...size,
        data: new Uint8Array(32) });
    const direct = ()=>backend.uploadTexture({ texture: texels, format: 'rgba8unorm', ...size,
        data: new Uint8Array(256) });
    /** @param {(frame: any) => void} work */
    const within = work=>()=>{
        const frame = backend.beginFrame();
        seen.length = 0;
        work(frame);
        frame.end();
    };
    const drawn = target(backend, 8);
    /** Each road into a texture, by what it writes. @type {[string, any, () => void][]} */
    const roads = [
        ['texels copied between frames', blocks, ()=>{
            staged();
            backend.beginFrame().end();
        }],
        ['texels written between frames', texels, direct],
        ['texels copied in a frame', blocks, within(staged)],
        ['a copy in a frame', other, within(frame=>
            frame.copyTexture({ texture: texels }, { texture: other }, size))],
        ['a copy between formats', other, within(frame=>
            frame.copyThroughBuffer({ texture: texels }, { texture: other }, size, 4))],
        ['a pass', drawn.texture, within(frame=>frame.beginPass({ target: drawn }))],
        ['its end', other, ()=>backend.destroyTexture(other)],
    ];
    for (const [road, written, take] of roads)
    {
        seen.length = 0;
        take();
        const told = seen.indexOf(written);
        const given = seen.findIndex(one=>one === 'submit' || one === 'writeTexture');
        assert.ok(told >= 0, `${road}: told of`);
        assert.ok(given < 0 || told < given, `${road}: before the GPU has it`);
    }
    assert.deepEqual(gpu.errors, []);
});

test('another device\'s commands go ahead of the frame\'s, in its one submit', ()=>{
    const { gpu, backend } = harness();
    const theirs = gpu.device.createCommandEncoder().finish();
    const frame = backend.beginFrame();
    frame.ahead(theirs);
    frame.end();
    const sent = gpu.calls.filter((/** @type {any} */ call)=>call.op === 'submit');
    assert.deepEqual(sent.map((/** @type {any} */ call)=>call.buffers.length), [2]);
    assert.equal(sent[0].buffers[0], theirs);
    assert.deepEqual(gpu.errors, []);
});
