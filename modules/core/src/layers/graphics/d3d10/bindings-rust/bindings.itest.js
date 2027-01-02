/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The bindings kept in Rust against `pipeline.js`: seeded runs of the records a program's routines
 * write, of every call there is, over objects made, let go of and bound again; what is bound, what
 * is held, what came loose, what is said and what the draws are counted by.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { random } from '../../../../../../cork/src/testing/frame-programs.js';
import { D3D10_COMMANDS } from '../commands.js';
import { createPipelineState } from '../pipeline.js';
import { createDrawStatistics } from '../queries.js';
import { pastSlots } from '../slot-calls.js';
import { KEEPS_ALL, KEEPS_RASTERIZER, createBindings } from './bindings.js';
import { SOURCE_SHA256 } from './bindings.bytes.js';

const STAGES = /** @type {const} */ (['vs', 'hs', 'ds', 'gs', 'ps', 'cs']);
const OBJECTS = 300;
const ROOM = 1 << 16;
/** What a depth view keeps read-only, and the formats a view reads a stencil by. */
const [KEEPS_DEPTH, KEEPS_STENCIL] = [1, 2];
const STENCIL = [47, 22];

test('the modules are of their source', ()=>{
    assert.equal(SOURCE_SHA256, sourceDigest(PARTS.bindings), 'run build-rust-bytes.mjs');
});

/** @param {(below: number) => number} next @param {number} number */
const resourceOf = (next, number)=>({ number, desc: { Width: 16 + next(64), Height: 16 + next(64),
    SampleDesc: { Count: 1 + next(4) } }, release(){} });

/**
 * @param {(below: number) => number} next @param {number} number @param {number[]} loose
 * @param {ReturnType<typeof resourceOf>[]} resources  what it may be a view of, if it is one
 */
function objectOf(next, number, loose, resources){
    const resource = resources[next(resources.length + 2)] ?? null;
    const range = next(4) === 0 ? null : { mip: next(3), levels: 1 + next(2), first: next(4),
        count: 1 + next(3) };
    const desc = { Format: next(3) === 0 ? STENCIL[next(2)] : 28, Flags: next(4), MipSlice: 0 };
    return { number, pointer: 0x10000 + number * 20, refCount: 1, bound: 0, resource, range,
        dimensionName: next(5) === 0 ? 'TEXTURE3D' : 'TEXTURE2D', desc,
        addRef(){
            this.refCount++;
        },
        release(){},
        unbound: ()=>loose.push(number),
        GetDesc(/** @type {any} */ out){
            out.desc = desc;
        },
        GetResource(/** @type {any} */ out){
            out.resource = resource ?? { desc: { Width: 1, Height: 1 }, release(){} };
        },
        UnmapStorage(){} };
}
/** @typedef {ReturnType<typeof objectOf>} Bound */

test('a pointer names its object however many came and went beside it', async t=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    t.after(()=>run.close());
    const ring = run.place(64);
    const words = new Uint32Array(run.memory.buffer, ring, 16);
    for (let seed = 1; seed <= 20; seed++)
    {
        const next = random(seed);
        const ours = createBindings(run, { objects: 30, keeps: KEEPS_RASTERIZER });
        const block = ours.context();
        const pointers = Array.from({ length: 90 }, (_, one)=>0x10000 + one * (4 << next(6)));
        /** @type {Map<number, number>} */
        const named = new Map();
        for (let step = 0; step < 600; step++)
        {
            const pointer = pointers[next(pointers.length)];
            if (named.delete(pointer))
            {
                ours.name(pointer, 0);
            }
            else if (named.size < 30)
            {
                named.set(pointer, 1 + next(30));
                ours.name(pointer, /** @type {number} */ (named.get(pointer)));
            }
            const asked = pointers[next(pointers.length)];
            words.set([D3D10_COMMANDS.commandSlot('VSSetShader'), 12, asked]);
            ours.walk(block, ring / 4, ring / 4 + 3);
            assert.equal(block[ours.layout.SHADER], named.get(asked) ?? 0, `seed ${seed} ${step}`);
        }
        ours.dispose();
    }
});

for (const [name, limit] of /** @type {const} */ ([['a memory32', undefined],
    ['a memory64', 2 ** 33]]))
{
    for (const eleven of [false, true])
    {
        test(`seeded records bind what they bound in JavaScript, Direct3D ${eleven ? 11 : 10}, in`
            + ` ${name}`, async t=>{
            const run = await createMemory({ memory: { hot: 8 << 20,
                ...limit === undefined ? {} : { limit } } });
            t.after(()=>run.close());
            const ring = run.place(ROOM);
            const words = new Uint32Array(run.memory.buffer, ring, ROOM / 4);
            const floats = new Float32Array(run.memory.buffer, ring, ROOM / 4);
            /** @type {Record<string, number>} */
            const met = { loose: 0, unbound: 0, none: 0, past: 0, samples: 0, hosts: 0 };
            /** @type {Set<number>} */
            const calls = new Set();
            for (let seed = 1; seed <= 40; seed++)
            {
                const next = random(seed);
                const ours = createBindings(run, { objects: OBJECTS,
                    keeps: eleven ? KEEPS_ALL : KEEPS_RASTERIZER });
                const { layout: l, head, rows } = ours;
                const block = ours.context();
                const doubles = new Float64Array(block.buffer, block.byteOffset, l.BLOCK / 2);
                /** @type {string[]} */
                const said = [];
                /** @type {number[]} */
                const loose = [];
                const state = createPipelineState({ diverge: detail=>said.push(detail),
                    keepsBound: eleven, keepsRasterizer: true });
                const statistics = createDrawStatistics();
                /** @type {Bound[]} */
                const objects = [];
                const resources = [1, 2, 3, 4, 5, 6].map(number=>resourceOf(next, number));
                /** @type {Map<number, Bound>} */
                const byPointer = new Map();
                const make = ()=>{
                    const one = objectOf(next, objects.length + 1, loose, resources);
                    objects.push(one);
                    byPointer.set(one.pointer, one);
                    ours.name(one.pointer, one.number);
                    const { resource, range, desc } = one;
                    rows.set([0, 1, resource?.number ?? 0, range?.mip ?? 0, range?.levels ?? 0,
                        range?.first ?? 0, range?.count ?? 0, (range ? 1 : 0)
                        | (one.dimensionName === 'TEXTURE3D' ? 2 : 0)
                        | (STENCIL.includes(desc.Format) ? 4 : 0)
                        | (desc.Flags & KEEPS_DEPTH ? 8 : 0)
                        | (desc.Flags & KEEPS_STENCIL ? 16 : 0),
                        resource?.desc.Width ?? 1, resource?.desc.Height ?? 1,
                        resource?.desc.SampleDesc.Count ?? 1], one.number * l.ROW);
                    return one;
                };
                const some = ()=>{
                    const one = next(6) === 0 ? null : objects.length < OBJECTS && next(4) === 0
                        ? make() : objects[next(objects.length)] ?? null;
                    // One let go of is bound no more by a program that knows what it does; one
                    // that does not names it still.
                    return one && (one.refCount > 0 || next(8) === 0) ? one.pointer : next(40) === 0
                        ? 0xdead0 : 0;
                };
                const several = (/** @type {number} */ count)=>Array.from({ length: count }, some);
                let end = 0;
                /** @param {string} method @param {number[]} args @param {number[]} [reals] */
                const record = (method, args, reals = [])=>{
                    const slot = D3D10_COMMANDS.commandSlot(method);
                    const length = 2 + args.length + reals.length;
                    words.set([slot, length * 4, ...args], end);
                    floats.set(reals, end + 2 + args.length);
                    end += length;
                    calls.add(slot);
                };
                /** Slots from `start`, now and then past the last. @param {number} slots */
                const places = slots=>{
                    const count = next(5);
                    return [next(30) === 0 ? slots - 1 : next(slots - 4), count];
                };
                const stage = ()=>['VS', 'GS', 'PS'][next(3)];
                const word = ()=>(next(2) ? next(64) : 0xffffffff - next(64)) >>> 0;
                const few = (/** @type {number} */ most)=>(next(25) === 0 ? most + 1
                    : next(Math.min(most, 4) + 1));
                const steps = [
                    ()=>record(`${stage()}SetShader`, [some()]),
                    ()=>{
                        const [start, count] = places(14);
                        record(`${stage()}SetConstantBuffers`, [start, count, ...several(count)]);
                    },
                    ()=>{
                        const [start, count] = places(next(2) ? 12 : 128);
                        record(`${stage()}SetShaderResources`, [start, count, ...several(count)]);
                    },
                    ()=>{
                        const [start, count] = places(16);
                        record(`${stage()}SetSamplers`, [start, count, ...several(count)]);
                    },
                    ()=>record('IASetInputLayout', [some()]),
                    ()=>{
                        const [start, count] = places(32);
                        record('IASetVertexBuffers', [start, count, ...several(count),
                            ...Array.from({ length: count * 2 }, word)]);
                    },
                    ()=>record('IASetIndexBuffer', [some(), next(60), word()]),
                    ()=>record('IASetPrimitiveTopology', [next(16)]),
                    ()=>record('RSSetState', [some()]),
                    ()=>{
                        const count = few(16);
                        record('Context.RSSetViewports', [count], Array.from({ length: count * 6 },
                            ()=>(next(4000) - 400) / 16));
                    },
                    ()=>{
                        const count = few(16);
                        const at = end + 3;
                        record('RSSetViewports', [count, ...Array.from({ length: count * 6 },
                            (_, part)=>(part % 6 < 2 ? next(60) - 20 : next(90)) >>> 0)]);
                        for (let one = 0; one < count; one++)
                        {
                            floats.set([next(9) / 8, next(9) / 8], at + one * 6 + 4);
                        }
                    },
                    ()=>{
                        const count = few(16);
                        record('RSSetScissorRects', [count, ...Array.from({ length: count * 4 },
                            word)]);
                    },
                    ()=>{
                        const count = few(8);
                        record('OMSetRenderTargets', [count, some(), ...several(count)]);
                    },
                    ()=>record('OMSetBlendState', [some(), word(), next(2)],
                        Array.from({ length: 4 }, ()=>next(9) / 8)),
                    ()=>record('OMSetDepthStencilState', [some(), next(256)]),
                    ()=>record('Draw', [next(50), next(9)]),
                    ()=>record('DrawIndexed', [next(50), next(9), word()]),
                    ()=>record('DrawInstanced', [next(50), next(4), 0, 0]),
                    ()=>record('DrawIndexedInstanced', [next(50), next(4), 0, word(), 0]),
                    ()=>record('ClearRenderTargetView', [some()], [1, 0, 0, 1]),
                    ()=>record('ClearDepthStencilView', [some(), 3, 0, 0]),
                    ()=>record('UpdateSubresource', [some(), 16, 0, 16, 1, 2, 3, 4]),
                    ()=>record('Buffer.Unmap', [some(), 0, 4]),
                ];
                const note = (/** @type {any} */ draw)=>statistics.note(state.counted(), draw);
                const device = { ...state.methods,
                    Draw: (/** @type {number} */ vertexCount)=>note({ vertexCount }),
                    DrawIndexed: (/** @type {number} */ indexCount)=>note({ vertexCount: 0,
                        indexCount }),
                    DrawInstanced: (/** @type {number} */ vertexCount,
                        /** @type {number} */ instanceCount)=>note({ vertexCount, instanceCount }),
                    DrawIndexedInstanced: (/** @type {number} */ indexCount,
                        /** @type {number} */ instanceCount)=>note({ vertexCount: 0, indexCount,
                        instanceCount }),
                    ClearRenderTargetView(){}, ClearDepthStencilView(){}, UpdateSubresource(){} };
                const base = ring / 4;
                for (let round = 0; round < 60; round++)
                {
                    end = 0;
                    for (let step = 1 + next(40); step > 0; step--)
                    {
                        steps[next(steps.length)]();
                    }
                    const where = `seed ${seed}, round ${round}`;
                    said.length = loose.length = 0;
                    head.fill(0, l.SAID, l.LOOSE + 1);
                    const bytes = new Uint8Array(words.buffer, ring, end * 4);
                    const named = D3D10_COMMANDS.commandObjects(bytes,
                        pointer=>byPointer.get(pointer) ?? null);
                    D3D10_COMMANDS.runCommands(device, bytes, named, ()=>assert.fail(where));
                    /** @type {number[]} */
                    const freed = [];
                    /** @type {number[]} */
                    const hosts = [];
                    for (let at = base; at < base + end;)
                    {
                        const to = ours.walk(block, at, base + end);
                        assert.ok(to > at, `${where}: stands at ${at - base}`);
                        freed.push(...head.subarray(l.LOOSE_LIST, l.LOOSE_LIST + head[l.LOOSE]));
                        hosts.push(...head.subarray(l.HOST_LIST, l.HOST_LIST + head[l.HOSTS]));
                        head[l.LOOSE] = head[l.HOSTS] = 0;
                        at = to;
                    }
                    assert.deepEqual(freed.sort((a, b)=>a - b), loose.sort((a, b)=>a - b), where);
                    met.loose += loose.length;
                    for (const at of hosts)
                    {
                        assert.ok([34, 98].includes(words[at - base]), where);
                        met.hosts++;
                    }
                    for (const one of objects)
                    {
                        assert.equal(rows[one.number * l.ROW], one.bound, `${where}, holds`);
                    }
                    const { pipeline } = state;
                    const numbers = (/** @type {any[]} */ slots)=>slots.map(one=>one?.number ?? 0);
                    const part = (/** @type {number} */ from, /** @type {number} */ count = 1)=>
                        [...block.subarray(from, from + count)];
                    const unsigned = (/** @type {number[]} */ list)=>list.map(one=>one >>> 0);
                    STAGES.forEach((each, index)=>{
                        const at = index * l.STAGE;
                        const one = pipeline.stages[each];
                        const what = `${where}, ${each}`;
                        assert.deepEqual(part(at + l.SHADER), numbers([one.shader]), what);
                        assert.deepEqual(part(at + l.BUFFERS, 14), numbers(one.constantBuffers),
                            what);
                        assert.deepEqual(part(at + l.WINDOW_FIRST, 14), one.constantWindows.first);
                        assert.deepEqual(part(at + l.WINDOW_COUNT, 14), one.constantWindows.count);
                        assert.deepEqual(part(at + l.RESOURCES, 128), numbers(one.shaderResources),
                            what);
                        assert.deepEqual(part(at + l.SAMPLERS, 16), numbers(one.samplers), what);
                    });
                    const factor = new Float32Array(block.buffer,
                        block.byteOffset + l.FACTOR * 4, 4);
                    assert.deepEqual([part(l.LAYOUT), part(l.VERTICES, 32), part(l.STRIDES, 32),
                        part(l.OFFSETS, 32), part(l.INDICES, 5), part(l.TARGETS, 9),
                        part(l.PIXEL_VIEWS, 128), part(l.BLEND), [...factor],
                        part(l.SAMPLE_MASK, 3),
                        part(l.STREAMED, 10)], [numbers([pipeline.inputLayout]),
                        numbers(pipeline.vertexBuffers), unsigned(pipeline.vertexStrides),
                        unsigned(pipeline.vertexOffsets), [...numbers([pipeline.indexBuffer]),
                            pipeline.indexFormat, pipeline.indexOffset, pipeline.topology,
                            ...numbers([pipeline.rasterizerState])],
                        numbers([...pipeline.renderTargets, pipeline.depthStencilView]),
                        new Array(128).fill(0), numbers([pipeline.blendState]),
                        pipeline.blendFactor,
                        [pipeline.sampleMask, ...numbers([pipeline.depthStencilState]),
                            pipeline.stencilRef], new Array(10).fill(0)], where);
                    assert.deepEqual([...doubles.subarray(l.VIEWPORTS / 2,
                        l.VIEWPORTS / 2 + block[l.VIEWPORT_COUNT] * 6)],
                    pipeline.viewports.flatMap(one=>[one.TopLeftX, one.TopLeftY, one.Width,
                        one.Height, one.MinDepth, one.MaxDepth]), where);
                    assert.deepEqual(part(l.SCISSORS, block[l.SCISSOR_COUNT] * 4),
                        unsigned(pipeline.scissorRects.flatMap(one=>[one.left, one.top, one.right,
                            one.bottom])), where);
                    const totals = statistics.snapshot();
                    assert.deepEqual([...doubles.subarray(l.TOTALS / 2, l.TOTALS / 2 + 5)],
                        [totals.iaVertices, totals.iaPrimitives, totals.vsInvocations,
                            totals.psInvocations, totals.samples], where);
                    met.samples = Math.max(met.samples, totals.samples);
                    const told = new Set(said);
                    const none = [...told].some(one=>one.includes('is set as none'));
                    const unbound = [...told].some(one=>one.includes('is unbound from'));
                    assert.equal(head[l.SAID], (none ? 1 : 0) | (unbound ? 2 : 0), where);
                    met.none += none ? 1 : 0;
                    met.unbound += unbound ? 1 : 0;
                    /** @type {string[]} */
                    const past = [];
                    for (let slot = 0; slot < 128; slot++)
                    {
                        if (head[l.PAST + (slot >> 5)] >>> (slot & 31) & 1)
                        {
                            past.push(pastSlots(D3D10_COMMANDS.commandName(slot)));
                        }
                    }
                    assert.deepEqual(past.sort(), [...told].filter(one=>one.includes('past the'))
                        .sort(), where);
                    met.past += past.length;
                    for (let gone = next(6); gone > 0 && objects.length > 0; gone--)
                    {
                        const one = objects[next(objects.length)];
                        one.refCount = next(5) === 0 ? 1 : 0;
                        rows[one.number * l.ROW + l.LIVE] = one.refCount;
                        if (next(4) === 0)
                        {
                            byPointer.delete(one.pointer);
                            ours.name(one.pointer, 0);
                        }
                        else if (!byPointer.has(one.pointer))
                        {
                            byPointer.set(one.pointer, one);
                            ours.name(one.pointer, one.number);
                        }
                    }
                }
                ours.dispose();
            }
            assert.equal(calls.size, 31, 'every call a record is of');
            for (const [what, times] of Object.entries(met))
            {
                assert.ok(times > 50, `${what}: met ${times} times`);
            }
        });
    }
}
