/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of constant buffers laid among a frame's uniforms (`render.js`, `laidConstants`) beside
 * those bound as themselves: seeded programs that write them every way, bind them to both stages
 * and draw, the bytes each draw read held to a model, on a GPU that takes offsets and on one that
 * takes none, drawn here and played by a graphics worker.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScratches } from '../../cache/scratch.js';
import { devicesRun, testCache } from '../../cache/testing.fixture.js';
import { createBackend } from '../webgpu/backend.js';
import { boundAtDraws } from '../webgpu/internal/bound-at-draws.fixture.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { GuestSpan } from '../internal/guest-span.js';
import { playedAtOnce } from '../remote/direct3d.js';
import { playedDirect3D10, recordedDirect3D10 } from '../remote/d3d10.js';
import { guestMemory, random } from '../remote/played-fixtures.js';
import {
    D3D10_BIND, D3D10_CPU_ACCESS, D3D10_MAP, D3D10_USAGE, D3D11_BIND_UNORDERED_ACCESS,
    DXGI_FORMAT, S_OK,
} from './constants.js';
import { SHADER_KIND, SYSTEM_VALUE } from './dxbc.js';
import { createDirect3D10 } from './root.js';
import {
    add, assemble, cb, dclConstantBuffer, dclInput, dclOutput, dclOutputSiv, mov, o, ret, v,
} from './shader-fixtures.js';
import { createRenderer as createRenderer10 } from './render.js';

/** The registers each stage's shaders declare, by slot: past LAID_BYTES, and more than offsets. */
const DECLARED = [[1, 4], [2, 1, 3], [6, 1, 1, 1, 1, 2, 1], [1100, 2]];

/** What a window the renderer cannot hold a shader to says. */
const SAID = /a window of a constant buffer the GPU wrote/;

/** @param {number[]} registers @param {boolean} vertex */
const shaderOf = (registers, vertex)=>assemble({
    kind: vertex ? SHADER_KIND.VERTEX : SHADER_KIND.PIXEL,
    ...(vertex ? { inputs: [{ name: 'POSITION', register: 0 }] } : {}),
    outputs: [{ name: vertex ? 'SV_POSITION' : 'SV_TARGET', register: 0,
        systemValue: vertex ? SYSTEM_VALUE.POSITION : SYSTEM_VALUE.TARGET }],
    instructions: [
        ...registers.map((size, slot)=>dclConstantBuffer(slot, size)),
        ...(vertex ? [dclInput(v(0)), dclOutputSiv(o(0), SYSTEM_VALUE.POSITION)]
            : [dclOutput(o(0))]),
        mov(o(0), cb(0, 0)),
        ...registers.slice(1).map((size, slot)=>add(o(0), cb(slot + 1, size - 1), cb(0, 0))),
        ret(),
    ],
});

/**
 * @param {number} seed @param {{ offsets: number, recorded: boolean }} how
 *     `offsets`: how many the GPU takes a pipeline
 */
async function run(seed, { offsets, recorded }){
    const pick = random(seed);
    const gpu = createFakeDevice();
    const guest = await guestMemory(32);
    /** @type {string[]} */
    const said = [];
    const [rooms, own, shadows] = await Promise.all([0, 1, 2].map(async()=>
        createScratches((await testCache()).space('scratch').hold)));
    /** @param {typeof rooms} from */
    const holding = from=>({ holds: (/** @type {string} */ name, /** @type {number} */ length,
        /** @type {boolean | undefined} */ whole)=>from.hold(name, length, whole) });
    gpu.device.limits = /** @type {any} */ ({ ...gpu.device.limits,
        maxDynamicUniformBuffersPerPipelineLayout: offsets });
    const backend = createBackend({ scratches: name=>shadows.scratch(name), device: gpu.device,
        queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 });
    // Another's frame holds a whole page of the uniforms: ours is not its GPU buffer's first.
    const before = backend.recordUniforms().reserve((1 << 20) / 4);
    assert.equal(before.dynamicOffset, 0);
    assert.ok(backend.recordUniforms().reserve(4).dynamicOffset > 0);
    const drawing = { ...holding(rooms), backend,
        direct3d10Renderer: createRenderer10,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        divergence: (/** @type {string} */ api, /** @type {string} */ detail)=>
            void said.push(`${api}: ${detail}`) };
    const root = recorded
        ? recordedDirect3D10(createDirect3D10, { ...holding(own), guest: guest.storage,
            run: devicesRun, holdPages: guest.shared.holdPages },
        playedAtOnce(playedDirect3D10(createDirect3D10, { ...drawing,
            borrower: guest.shared.borrower, writeBack: guest.shared.raw.setBytes }),
        guest.shared))
        : createDirect3D10({ ...drawing, guest: guest.storage });
    const made = /** @type {any} */ ({ wantDevice: true, wantContext: true });
    assert.equal(root.CreateDevice11(null, 1, null, 0, null, made), S_OK);
    const { device, context } = made;

    /** @param {string} call @param {any[]} args @returns {any} what it handed out */
    const create = (call, ...args)=>{
        const out = /** @type {any} */ ({});
        assert.equal(device[call](...args, out), S_OK, call);
        return out.resource ?? out.view ?? out.shader ?? out.layout;
    };
    const PROGRAM = 0x800;
    /** The program's bytes at a call, written over after it. @param {Uint8Array} bytes */
    const given = bytes=>{
        guest.store(PROGRAM, bytes);
        return new GuestSpan(/** @type {any} */ (guest.storage.memory), PROGRAM, bytes.length);
    };
    const target = create('CreateRenderTargetView', create('CreateTexture2D', { Width: 8, Height: 8,
        MipLevels: 1, ArraySize: 1, Format: DXGI_FORMAT.R8G8B8A8_UNORM,
        SampleDesc: { Count: 1, Quality: 0 }, Usage: D3D10_USAGE.DEFAULT,
        BindFlags: D3D10_BIND.RENDER_TARGET, CPUAccessFlags: 0, MiscFlags: 0 }, null), null);
    context.OMSetRenderTargets([target], null);
    context.RSSetViewports([{ TopLeftX: 0, TopLeftY: 0, Width: 8, Height: 8, MinDepth: 0,
        MaxDepth: 1 }]);
    context.IASetPrimitiveTopology(4);
    context.IASetVertexBuffers(0, [create('CreateBuffer', { ByteWidth: 48,
        Usage: D3D10_USAGE.DEFAULT, BindFlags: D3D10_BIND.VERTEX_BUFFER, CPUAccessFlags: 0,
        MiscFlags: 0 }, null)], [16], [0]);
    const stages = [true, false].map(vertex=>DECLARED.map(registers=>{
        const code = shaderOf(registers, vertex);
        return { registers, shader: create(vertex ? 'CreateVertexShader' : 'CreatePixelShader',
            code), layout: vertex ? create('CreateInputLayout', [{ SemanticName: 'POSITION',
            SemanticIndex: 0, Format: DXGI_FORMAT.R32G32B32A32_FLOAT, InputSlot: 0,
            AlignedByteOffset: 0, InputSlotClass: 0, InstanceDataStepRate: 0 }], code) : null };
    }));

    /** @param {number} length  bits of any float, no number among them */
    const bytes = length=>Uint8Array.from({ length }, ()=>(pick.below(3) === 0 ? 0xff
        : pick.below(256)));
    const buffers = Array.from({ length: 7 }, (_, index)=>{
        const size = 16 * [1, 2, 4, 6, 9, 1200, 3][index];
        const dynamic = index % 2 === 0;
        const content = bytes(size);
        return { size, dynamic, content, copied: false, resource: create('CreateBuffer', {
            ByteWidth: size,
            Usage: dynamic ? D3D10_USAGE.DYNAMIC : D3D10_USAGE.DEFAULT,
            BindFlags: D3D10_BIND.CONSTANT_BUFFER,
            CPUAccessFlags: dynamic ? D3D10_CPU_ACCESS.WRITE : 0, MiscFlags: 0 },
        { pSysMem: given(content), SysMemPitch: 0, SysMemSlicePitch: 0 }) };
    });
    /** One a shader may write, whose bytes are the GPU's to say. */
    const written = { content: bytes(1200 * 16), resource: /** @type {any} */ (null) };
    written.resource = create('CreateBuffer', { ByteWidth: written.content.length,
        Usage: D3D10_USAGE.DEFAULT, BindFlags: D3D11_BIND_UNORDERED_ACCESS, CPUAccessFlags: 0,
        MiscFlags: 0 }, { pSysMem: given(written.content), SysMemPitch: 0, SysMemSlicePitch: 0 });
    /** @type {({ of: typeof buffers[number], first: number, count: number } | null)[][]} */
    const bound = [new Array(8).fill(null), new Array(8).fill(null)];
    /** The shader of each stage. */
    const shaders = [stages[0][0], stages[1][0]];
    /** @type {string[]} */
    const trace = [];
    /** What each draw is to read: by stage, by slot. @type {(string | null)[][][]} */
    const wanted = [];
    const choose = ()=>shaders.forEach((one, stage)=>{
        context[stage === 0 ? 'VSSetShader' : 'PSSetShader'](one.shader);
        stage === 0 && context.IASetInputLayout(one.layout);
    });
    choose();
    /** What each read, as `wanted`. @type {Map<number, string>[][]} */
    const drawn = [];
    const { queue } = gpu;
    const submitted = queue.submit;
    queue.submit = (/** @type {any[]} */ lists)=>{
        submitted.call(queue, lists);
        // Now, before a next frame writes there or a buffer outgrown in this one goes.
        boundAtDraws(gpu.calls).slice(drawn.length).forEach(groups=>drawn.push(groups.map(group=>
            new Map(group.map(({ binding, range })=>
                [binding, Buffer.from(range).toString('hex')])))));
    };
    const submit = async()=>{
        context.Flush();
        await device.idle();
    };
    for (let step = 0; step < 90; step++)
    {
        const one = buffers[pick.below(buffers.length)];
        const what = pick.below(14);
        trace.push(`${step}: ${what} b${buffers.indexOf(one)}`);
        if (what < 3)
        {
            const stage = pick.below(2);
            const slot = pick.below(8);
            const next = pick.below(6) === 0 ? null : one;
            const call = stage === 0 ? 'VSSetConstantBuffers' : 'PSSetConstantBuffers';
            const window = pick.below(2) === 0 ? null : [16 * pick.below(pick.below(4) * 26 + 1),
                16 * pick.below(5) ** 2];
            if (window && pick.below(8) === 0)
            {
                // A window of no whole sixteens: the call is dropped.
                window[pick.below(2)]++;
                context[call](slot, [next?.resource ?? null], [window[0]], [window[1]]);
                continue;
            }
            bound[stage][slot] = next && { first: window?.[0] ?? 0,
                count: window?.[1] ?? 4096, of: next };
            window ? context[call](slot, [next?.resource ?? null], [window[0]], [window[1]])
                : context[call](slot, [next?.resource ?? null]);
        }
        else if (what < 6 && one.dynamic)
        {
            const whole = pick.below(3) > 0;
            if (!whole)
            {
                // The program's word that no draw reads there: those that do are drawn first.
                await submit();
            }
            const out = /** @type {any} */ ({});
            assert.equal(await one.resource.Map(0, whole ? D3D10_MAP.WRITE_DISCARD
                : D3D10_MAP.WRITE_NO_OVERWRITE, 0, out), S_OK);
            const at = whole ? 0 : 4 * pick.below(one.size / 4);
            const fresh = bytes(whole ? one.size : 4 * (1 + pick.below((one.size - at) / 4)));
            guest.store(out.pData + at, fresh);
            one.content.set(fresh, at);
            one.resource.Unmap(0);
        }
        else if (what < 8 && !one.dynamic)
        {
            one.copied && await submit();
            one.content.set(bytes(one.size));
            context.UpdateSubresource(one.resource, 0, null, given(one.content), one.size,
                one.size);
        }
        else if (what === 8 && !one.dynamic)
        {
            // From then on the GPU's copy is the newer, and the buffer is bound as itself. What is
            // read of the frame is its end, so the draws before a copy are read first.
            await submit();
            one.copied = true;
            context.CopySubresourceRegion(one.resource, 0, 0, 0, 0, written.resource, 0,
                { left: 0, top: 0, front: 0, right: one.size, bottom: 1, back: 1 });
            one.content.set(written.content.subarray(0, one.size));
        }
        else if (what === 9)
        {
            const stage = pick.below(2);
            shaders[stage] = stages[stage][pick.below(DECLARED.length)];
            choose();
        }
        else if (what === 10)
        {
            await submit();
        }
        else
        {
            context.Draw(3, 0);
            wanted.push(shaders.map(({ registers }, stage)=>registers.map((size, slot)=>{
                const read = new Uint8Array(size * 16);
                const window = bound[stage][slot];
                if (window?.of.copied && window.count < size)
                {
                    // Its bytes are the GPU's, which reads on past the window: said (`SAID`).
                    return null;
                }
                if (window)
                {
                    read.set(window.of.content.subarray(window.first * 16,
                        window.first * 16 + Math.min(read.length, window.count * 16)));
                }
                return Buffer.from(read).toString('hex');
            })));
        }
    }
    await submit();
    return { gpu, said, trace, wanted, drawn };
}

for (const recorded of [false, true])
{
    for (const offsets of [8, 3, 0])
    {
        test(`each draw reads the constants given before it, ${recorded ? 'played'
            : 'drawn here'}, ${offsets} offsets a pipeline`, async()=>{
            let reads = 0;
            for (let seed = 1; seed <= 25; seed++)
            {
                const { gpu, said, trace, wanted, drawn } = await run(seed, { offsets, recorded });
                assert.deepEqual(gpu.errors, [], `seed ${seed}`);
                assert.deepEqual(said.filter(line=>!SAID.test(line)), [], `seed ${seed}`);
                assert.equal(drawn.length, wanted.length, `seed ${seed}: every draw is drawn`);
                drawn.forEach((groups, draw)=>wanted[draw].forEach((slots, stage)=>
                    slots.forEach((bytes, slot)=>{
                        if (bytes === null)
                        {
                            return;
                        }
                        reads++;
                        const read = groups[stage].get(slot)?.slice(0, bytes.length);
                        read === bytes || assert.fail(`seed ${seed}, draw ${draw}, stage ${stage},`
                            + ` slot ${slot}: ${read}, not ${bytes}\n${trace.join('\n')}`);
                    })));
            }
            assert.ok(reads > 2000, `${reads} reads`);
        });
    }
}
