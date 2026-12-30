/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
const packets = process.argv.includes('--packets');
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { recordedDirect3D,
    playedDirect3D } from '../../modules/core/src/layers/graphics/remote/direct3d.js';
import { sharedGuest } from '../../modules/core/src/layers/graphics/remote/lending.fixture.js';
import { carriedTo } from '../../modules/core/src/layers/graphics/remote/ring-fixtures.js';
import { playRust } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { machine,
    PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
Object.assign(globalThis,
    { GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 },
        GPUBufferUsage: { COPY_DST: 8 }, GPUShaderStage: {} });
const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));
const base = 0x40000000;
const putOut = process.argv.includes('--put-out');
const shared = await sharedGuest({ ramBytes: 16<<20, base, putOut,
    unread: detail=>assert.fail(detail) });
const { gpu, services } = machine({});
// The test double exposes GPUTexture dimensions as extent.
const make = gpu.device.createTexture.bind(gpu.device);
gpu.device.createTexture = (/** @type {any} */ desc)=>{
    const t = make(desc);
    return Object.assign(t, t.extent);
};
// The fake implements only dictionary GPUColor, while WebGPU also
// accepts a four-element sequence. Normalize only the fake's entry point.
if (!process.argv.includes('--raw'))
{
    const encoder = gpu.device.createCommandEncoder.bind(gpu.device);
    gpu.device.createCommandEncoder = (/** @type {any[]} */ ...args)=>{
        const object = encoder(...args);
        const begin = object.beginRenderPass.bind(object);
        object.beginRenderPass = (/** @type {any} */ descriptor)=>begin({ ...descriptor,
            colorAttachments: descriptor.colorAttachments.map((/** @type {any} */ a)=>{
                if (!Array.isArray(a?.clearValue))
                {
                    return a;
                }
                const [r, g, b, aValue] = a.clearValue;
                return { ...a, clearValue: { r, g, b, a: aValue } };
            }) });
        return object;
    };
}
let next = base+(8<<20), /** @type {any} */ probe;
const memory =
    { guest: shared.guest,
        allocate: (/** @type {any} */ n)=>{ const a = next; next += n+256; return a; } };
const jsMode = process.argv.includes('--js');
const played = jsMode ? playedDirect3D(s=>{
    const d = createDirect3D9(s);
    const create = d.CreateDevice.bind(d);
    d.CreateDevice = (p, out, ...rest)=>{
        return create(p, out, ...rest);
    };
    return d;
}, { ...services, ...memory, writeBack: shared.raw.setBytes, borrower: shared.borrower })
    : playRust({ ...services, ...memory, writeBack: shared.raw.setBytes,
        gpuDevice: { ...gpu.device, queue: gpu.queue, createSampler: services.createSampler },
        borrower: shared.borrower },
    (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h,
        /** @type {any} */ settings)=>
        (probe = createProbeSync(device, wasm, w, h, { ...settings, batchSubmits: false })),
    ()=>{});
const held = process.argv.includes('--held');
const { sender, pump, close } =
    carriedTo(played, { held, served: true, lending: shared.lent, receiver: { run: shared.run } });
/** @type {any[]} */
const calls = [];
const transport =
    Object.create(sender,
        { called: { value: (/** @type {number} */ wait, /** @type {string} */ name,
            /** @type {any[]} */ ...args)=>
        {
            calls.push({ wait, name });
            return sender.called(wait, name, ...args);
        } } });
import { withRecordedVertices } from '../../modules/core/src/layers/graphics/d3d9-core/live/record-vertices.mjs';
const binary = readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9-record.wasm', import.meta.url));
const source = process.argv.includes('--module') ? new WebAssembly.Module(binary) : binary;
const factory = jsMode||process.argv.includes('--legacy') ? createDirect3D9
    : withRecordedVertices(createDirect3D9, source);
const d3d =
    recordedDirect3D(factory,
        { ...services, ...memory, watchWrites: shared.watchWrites, lastWrite: shared.lastWrite,
            holdPages: shared.holdPages }, transport);
/** @type {any} */
const out = {};
assert.equal(d3d.CreateDevice({ ...PARAMETERS }, out), 0);
sender.flush();pump();

/** @type {any[]} */
const locks = [];
if (probe)
{
    probe.processVertices = ()=>assert.fail('duplicate CPU work on played');
    const original = probe.lock;
    probe.lock =
        (/** @type {any} */ id, /** @type {any} */ start, /** @type {any} */ size,
            /** @type {any[]} */ ...rest)=>
        {
            locks.push([start, size]);
            return original(id, start, size, ...rest);
        };
}
const d = out.device;
/** @param {any} hr */
const ok = hr=>assert.equal(hr, 0);
const streams = [];
const /** @type {any} */ src3 = {}, /** @type {any} */ dst3 = {};
ok(d.CreateVertexBuffer(48, 0, 0x42, 2, src3));
ok(d.CreateVertexBuffer(60, 0, 0x44, 1, dst3));
const points = Float32Array.of(0, 0, .25, 0, 0, .5, .25, 0, .5, 0, .25, 0);
const colors = new Uint32Array(points.buffer);
colors[3] = colors[7] = colors[11] = 0xff238149;
shared.guest.setBytes(src3.buffer.base, new Uint8Array(points.buffer));
for (const x of [0, .5, -.5, .25, -.25])
{
    const world = Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1);
    if (packets)
    {
        const words = Uint32Array.of(commandSlot('SetRenderState'), 16, 137, 0,
            commandSlot('SetTransform'), 80, 256, 1, ...new Uint32Array(world.buffer));
        assert.equal(d.commands(new Uint8Array(words.buffer), []), 2);
    }
    else
    {
        ok(d.SetRenderState(137, 0));
        ok(d.SetTransform(256, world));
    }
    ok(d.SetFVF(0x42));
    ok(d.SetStreamSource(0, src3.buffer, 0, 16));
    const sparse = x===.25, partial = x===-.25;
    colors[3] = colors[7] = colors[11] = sparse ? 0xff111111 : partial ? 0xff999999 : 0xff238149;
    shared.guest.setBytes(src3.buffer.base, new Uint8Array(points.buffer));
    ok(d.ProcessVertices(+partial, +partial, partial?1:3, dst3.buffer, null, +sparse));
    if (held)
    {
        shared.guest.setBytes(src3.buffer.base, new Uint8Array(48).fill(0));
    }
    const result = shared.guest.snapshot(dst3.buffer.base, 60);
    assert.deepEqual([...new Uint32Array(result.buffer, result.byteOffset, 15)]
        .filter((_, i)=>i%5===4), [0xff238149, partial?0xff999999:0xff238149, 0xff238149]);
    const guest = [...shared.guest.snapshot(dst3.buffer.base, 60)];
    sender.flush();pump();
    const at = gpu.calls.length;
    ok(d.SetFVF(0x44));
    ok(d.SetStreamSource(0, dst3.buffer, 0, 20));
    if (packets)
    {
        const words = Uint32Array.of(commandSlot('BeginScene'), 8,
            commandSlot('DrawPrimitive'), 20, 4, 0, 1, commandSlot('EndScene'), 8);
        assert.equal(d.commands(new Uint8Array(words.buffer), []), 3);
    }
    else
    {
        ok(d.BeginScene());
        ok(d.DrawPrimitive(4, 0, 1));
        ok(d.EndScene());
    }
    const done = d.Present(true);
    sender.flush();pump();
    ok(await done);
    sender.flush();pump();
    if (jsMode)
    {
        await d.idle();
    }
    sender.flush();pump();
    const ops = gpu.calls.slice(at);
    const vb = ops.find(v=>v.op==='setVertexBuffer' && v.slot===0);
    const bound = [...vb.buffer.bytes.slice(vb.offset, vb.offset+60)];
    const uploads = gpu.calls.slice(at).filter(c=>c.op==='writeBuffer');
    const exact = guest.every((v, i)=>v===bound[i]);
    streams.push({ x, guest, bound, exact, uploads: uploads.map(c=>c.size) });
}
if (!jsMode)
{
    assert.deepEqual(locks, [[0, 60], [0, 60], [0, 60], [0, 56], [20, 20]]);
    assert.ok(streams.every(s=>s.exact));
}
assert.deepEqual(calls.filter(c=>c.name==='ProcessVertices').map(c=>c.wait), [0, 0, 0, 0, 0]);
assert.deepEqual(gpu.errors, []);
console.log(
    JSON.stringify({ jsMode, held, putOut, packets, streams, calls, locks, errors: gpu.errors },
        null, 2));
close();
if (!jsMode)
{
    played.root.closeRust();
}
