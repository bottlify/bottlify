/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a context has bound kept in Rust (`bound.js`) against `pipeline.fixture.js`: seeded runs of
 * the records a program's routines write, of every call there is, and of every other setter, over
 * objects made, let go of and bound again, two contexts of a device, swaps and the copies command
 * lists start from. All a program can ask, every object's counts, what came loose, what is said and
 * what the draws are counted by.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { random } from '../../../../../../cork/src/testing/frame-programs.js';
import { NoRoom } from '../../../cache/scratch.js';
import { commandSet } from '../../d3d8/commands.js';
import { lostCalls, playedCall } from '../../internal/lost-rooms.js';
import { createBound } from '../bound.js';
import { ComObject, attachCom } from '../com.js';
import { D3D10_COMMANDS } from '../commands.js';
import { createPipelineState } from '../pipeline.fixture.js';
import { createDrawStatistics } from '../queries.js';
import { ID3D10DEVICE_SLOTS } from '../slots.js';
import { RUN_WIDTHS, runOf } from '../../../../system/wide-run.fixture.js';
import { SOURCE_SHA256 } from './bindings.bytes.js';

const STAGES = /** @type {const} */ (['VS', 'HS', 'DS', 'GS', 'PS', 'CS']);
const OBJECTS = 700;
const ROOM = 1 << 16;
const KEEP = 0xffffffff;
/** The formats a view reads a stencil by. */
const STENCIL = [47, 22];

test('the modules are of their source', ()=>{
    assert.equal(SOURCE_SHA256, sourceDigest(PARTS.bindings), 'run build-rust-bytes.mjs');
});

/** An object of one side, the same on the other but for who binds it. */
class One extends ComObject {
    hidden = 0;

    /** @param {number} number @param {any} of  what both are made of @param {string[]} told */
    constructor(number, of, told){
        super();
        this.number = number;
        this.pointer = 0x10000 + number * 20;
        this.resource = of.resource;
        this.range = of.range;
        this.dimensionName = of.dimensionName;
        this.desc = of.desc;
        this.told = told;
        attachCom(this, { interfaces: [], onGone: ()=>told.push(`gone ${number}`) });
    }

    GetDesc(/** @type {any} */ out){
        out.desc = this.desc;
    }

    GetResource(/** @type {any} */ out){
        // What is no view covers nothing.
        out.resource = this.resource ?? { desc: { SampleDesc: { Count: 0 } }, release(){} };
    }

    UnmapStorage(/** @type {number[]} */ ...args){
        this.told.push(`unmapped ${this.number} ${args}`);
    }

    setInitialCount(/** @type {number} */ count){
        this.hidden = count;
    }
}

/** @param {(below: number) => number} next @param {any[]} resources */
const shapeOf = (next, resources)=>{
    const range = next(4) === 0 ? null : { mip: next(3), levels: 1 + next(2), first: next(4),
        count: 1 + next(3) };
    return { range, resource: resources[next(resources.length + 2)] ?? null,
        dimensionName: next(5) === 0 ? 'TEXTURE3D' : 'TEXTURE2D',
        desc: { Format: next(3) === 0 ? STENCIL[next(2)] : 28, Flags: next(4),
            MipSlice: range?.mip ?? 0 } };
};

/**
 * All a context's getters answer, objects by their numbers, and each let go of again.
 *
 * @param {Record<string, any>} methods
 */
const answers = methods=>{
    /** @type {any[]} */
    const all = [];
    const ask = (/** @type {string} */ name, /** @type {any[]} */ ...args)=>{
        /** @type {Record<string, any>} */
        const out = {};
        methods[name](...args, out);
        const plain = (/** @type {any} */ value)=>{
            if (!(value instanceof One))
            {
                return value;
            }
            value.release();
            return `object ${value.number}`;
        };
        all.push([name, Object.fromEntries(Object.entries(out).map(([key, value])=>[key,
            Array.isArray(value) ? value.map(plain) : plain(value)]))]);
    };
    for (const stage of STAGES)
    {
        ask(`${stage}GetShader`);
        ask(`${stage}GetConstantBuffers`, 0, 14);
        ask(`${stage}GetShaderResources`, 0, 128);
        ask(`${stage}GetSamplers`, 0, 16);
        ask(`${stage}GetSamplers`, 14, 4);
    }
    ask('IAGetInputLayout');
    ask('IAGetVertexBuffers', 0, 32);
    ask('IAGetVertexBuffers', 30, 4);
    ask('IAGetIndexBuffer');
    ask('IAGetPrimitiveTopology');
    ask('RSGetState');
    ask('RSGetViewports');
    ask('RSGetScissorRects');
    ask('OMGetRenderTargets', 8);
    ask('OMGetRenderTargetsAndUnorderedAccessViews', 3, 2, 6);
    ask('OMGetBlendState');
    ask('OMGetDepthStencilState');
    ask('CSGetUnorderedAccessViews', 0, 8);
    ask('SOGetTargets', 4);
    ask('GetPredication');
    return all;
};

test('as many objects as there are slots are bound at once, and numbers come back', async t=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    t.after(()=>run.close());
    for (const keepsBound of [false, true])
    {
        const bound = createBound(run, assert.fail);
        const { methods, clear } = bound.context({ keepsBound });
        const plain = { resource: null, range: null, dimensionName: 'TEXTURE2D', desc: {} };
        let made = 0;
        const several = ()=>Array.from({ length: 128 }, ()=>new One(++made, plain, []));
        const all = STAGES.map(several);
        const call = /** @type {Record<string, Function>} */ (methods);
        STAGES.forEach((stage, at)=>call[`${stage}SetShaderResources`](0, all[at]));
        STAGES.forEach((stage, at)=>{
            /** @type {{ views?: any[] }} */
            const out = {};
            call[`${stage}GetShaderResources`](0, 128, out);
            assert.deepEqual(out.views?.map(one=>one?.number), all[at].map(one=>one.number));
            assert.ok(all[at].every(one=>
                one.bound === (keepsBound ? 1 : 0)),
            `${stage}: each is held as often as it is to be`);
        });
        clear();
        const most = made;
        for (let round = 0; round < 40; round++)
        {
            // Let go of while bound, and bound when it is gone already.
            const now = several();
            now.slice(64).forEach(one=>one.release());
            call.PSSetShaderResources(0, now);
            assert.ok(Math.max(...now.map(one=>one.boundAs)) < most * 2, `round ${round}`);
            now.slice(0, 64).forEach(one=>one.release());
        }
        bound.dispose();
    }
});

test('what the walk has not the device makes in its turn, and a call with no room ends no run',
    async t=>{
        const run = await createMemory({ memory: { hot: 8 << 20 } });
        t.after(()=>run.close());
        /** @type {string[]} */
        const said = [];
        // A set with one call more than the walk has, over two objects.
        const more = commandSet([...ID3D10DEVICE_SLOTS, ['Buffer.Unmap', 2],
            ['Context.RSSetViewports', 2], ['CopiedWhole', 2]], { CopiedWhole: {
            args: 2, objects: [0, 1], make: (d, c)=>{
                d.CopiedWhole(c.object(), c.object());
            } } });
        const bound = createBound(run, detail=>said.push(detail), more);
        const context = bound.context({ keepsBound: true });
        const plain = { resource: null, range: null, dimensionName: 'TEXTURE2D', desc: {} };
        const [one, two, three] = [1, 2, 3].map(number=>new One(number, plain, []));
        /** @type {any[]} */
        const made = [];
        const layout = ()=>{
            const out = /** @type {any} */ ({});
            context.methods.IAGetInputLayout(out);
            out.layout?.release();
            return out.layout?.number;
        };
        const device = {
            /** @param {One} to @param {One} from */
            CopiedWhole: (to, from)=>made.push(['copied', to.number, from.number, layout()]),
            /** @param {One} buffer */
            UpdateSubresource(buffer){
                made.push(['updated', buffer.number]);
                throw new NoRoom('d3d10/resource', 16);
            } };
        const slot = (/** @type {string} */ name)=>D3D10_COMMANDS.commandSlot(name);
        const records = Uint32Array.from([slot('IASetInputLayout'), 12, 1,
            more.commandSlot('CopiedWhole'), 16, 2, 3, slot('UpdateSubresource'), 28, 2, 4, 0, 4, 9,
            slot('IASetInputLayout'), 12, 3, slot('UpdateSubresource'), 28, 1, 4, 0, 4, 9,
            slot('IASetPrimitiveTopology'), 12, 4]);
        playedCall();
        assert.equal(context.take(device, new Uint8Array(records.buffer),
            [one, two, three, two, three, one]), 6);
        assert.match(String(lostCalls()), /^2 calls not made: no room/);
        assert.deepEqual(made, [['copied', 2, 3, 1], ['updated', 2], ['updated', 1]]);
        assert.equal(layout(), 3);
        // What no set has ends the run, and is said.
        assert.deepEqual(said, []);
        assert.equal(context.take(device, new Uint8Array(Uint32Array.of(120, 12, 1,
            slot('IASetInputLayout'), 12, 1).buffer), [one]), 0);
        assert.equal(said.length, 1);
        assert.equal(layout(), 3);
        context.dispose();
        bound.dispose();
    });

for (const name of RUN_WIDTHS)
{
    for (const eleven of [false, true])
    {
        test(`seeded calls bind what they bound in JavaScript, Direct3D ${eleven ? 11 : 10}, in`
            + ` ${name}`, async t=>{
            const run = await runOf(name, 8 << 20);
            t.after(()=>run.close());
            const placed = run.place(ROOM);
            /** @type {Record<string, number>} */
            const met = { gone: 0, unbound: 0, none: 0, past: 0, samples: 0, hosts: 0, swaps: 0,
                copies: 0, lists: 0 };
            /** @type {Set<number | string>} */
            const calls = new Set();
            for (let seed = 1; seed <= 40; seed++)
            {
                const next = random(seed);
                // Where the walk reads them as they lie, and where it cannot.
                const words = seed % 2 ? new Uint32Array(ROOM / 4)
                    : new Uint32Array(run.memory.buffer, placed, ROOM / 4);
                const floats = new Float32Array(words.buffer, words.byteOffset, words.length);
                /** What each side said, was told and answered. */
                const said = [([]), /** @type {string[]} */ ([])];
                const told = [([]), /** @type {string[]} */ ([])];
                const bound = createBound(run, detail=>said[1].push(detail));
                const keeps = { keepsBound: eleven, keepsRasterizer: true };
                const wanted = ()=>createPipelineState({ diverge: detail=>said[0].push(detail),
                    ...keeps });
                /** The immediate context and a deferred one, each on both sides. */
                const contexts = [0, 1].map(()=>({ sides: /** @type {const} */ ([wanted(),
                    bound.context(keeps)]), kept: /** @type {any[][]} */ ([]),
                copies: /** @type {any[][]} */ ([]) }));
                const statistics = createDrawStatistics();
                /** @type {One[][]} */
                const objects = [];
                const resources = [1, 2, 3, 4, 5, 6].map(()=>({ desc: { Width: 16 + next(64),
                    Height: 16 + next(64), SampleDesc: { Count: 1 + next(4) } }, release(){} }));
                /** @type {Map<number, One[]>} */
                const byPointer = new Map();
                const make = ()=>{
                    const shape = shapeOf(next, resources);
                    const pair = told.map(list=>new One(objects.length + 1, shape, list));
                    objects.push(pair);
                    byPointer.set(pair[0].pointer, pair);
                    return pair;
                };
                /**
                 * One the program has, one it let go of and names still, or none. A rasterizer
                 * state is that alone: it is what Direct3D 10's device keeps.
                 */
                const pick = (rasterizer = false)=>{
                    const pair = next(6) === 0 ? null : objects.length < OBJECTS && next(4) === 0
                        ? make() : objects[next(objects.length)] ?? null;
                    return pair && (pair[0].number % 8 === 0) === rasterizer
                        && (pair[0].refCount > 0 || next(8) === 0) ? pair : null;
                };
                /** Of a record: one Direct3D 11's context let go of in the run is not named in it
                 * again, where a run tells what came loose once. */
                const some = (rasterizer = false)=>{
                    const one = pick(rasterizer)?.[0];
                    return one && (!eleven || one.refCount > 0) ? one.pointer
                        : next(40) === 0 ? 0xdead0 : 0;
                };
                const several = (/** @type {number} */ count)=>Array.from({ length: count },
                    ()=>some());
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
                    ()=>record('RSSetState', [some(true)]),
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
                    ()=>{
                        const count = few(4);
                        record('SOSetTargets', [count, ...several(count),
                            ...Array.from({ length: count }, word)]);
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
                /** Objects of a call the host makes, for each side. @param {number} count
                 * @param {boolean} [rasterizer] */
                const pairs = (count, rasterizer = false)=>{
                    const picked = Array.from({ length: count }, ()=>pick(rasterizer));
                    return [0, 1].map(side=>picked.map(one=>one?.[side] ?? null));
                };
                /** @param {typeof contexts[number]} context @param {string} method
                 * @param {(side: number) => any[]} args */
                const made = ({ sides }, method, args)=>{
                    calls.add(method);
                    sides.forEach((side, index)=>/** @type {any} */ (side.methods)[method](
                        ...args(index)));
                };
                const any = ()=>STAGES[next(6)];
                /** @param {typeof contexts[number]} context */
                const host = context=>[
                    ()=>{
                        const one = pairs(1);
                        made(context, `${any()}SetShader`, side=>one[side]);
                    },
                    ()=>{
                        const [start, count] = places(14);
                        const all = pairs(count);
                        const first = all[0].map(()=>next(9) * 16 + (next(20) === 0 ? 1 : 0));
                        const size = all[0].map(()=>next(300) * 16);
                        const how = next(4);
                        made(context, `${any()}SetConstantBuffers`, side=>[start, all[side],
                            ...how === 0 ? [] : how === 1 ? [first, null] : [first, size]]);
                    },
                    ()=>{
                        const [start, count] = places(next(2) ? 12 : 128);
                        const all = pairs(count);
                        made(context, `${any()}SetShaderResources`, side=>[start, all[side]]);
                    },
                    ()=>{
                        const [start, count] = places(16);
                        const all = pairs(count);
                        made(context, `${any()}SetSamplers`, side=>[start, all[side]]);
                    },
                    ()=>{
                        const targets = pairs(few(8));
                        const depth = pairs(1);
                        made(context, 'OMSetRenderTargets', side=>[targets[side], depth[side][0]]);
                    },
                    ()=>{
                        const targets = pairs(next(4));
                        const depth = pairs(1);
                        const views = pairs(next(4));
                        const start = next(9);
                        const counts = views[0].map(()=>(next(2) ? next(50) : KEEP));
                        const [keepTargets, keepViews] = [next(4) === 0, next(4) === 0];
                        made(context, 'OMSetRenderTargetsAndUnorderedAccessViews', side=>[
                            keepTargets ? KEEP : targets[side].length, targets[side],
                            depth[side][0], start, keepViews ? KEEP : views[side].length,
                            views[side], counts]);
                    },
                    ()=>{
                        const views = pairs(next(4));
                        const start = next(8);
                        const counts = views[0].map(()=>(next(2) ? next(50) : KEEP));
                        made(context, 'CSSetUnorderedAccessViews', side=>[start, views[side],
                            counts]);
                    },
                    ()=>{
                        const buffers = pairs(few(4));
                        made(context, 'SOSetTargets', side=>[buffers[side], [4, 0]]);
                    },
                    ()=>{
                        const one = pairs(1);
                        const value = next(2) === 1;
                        made(context, 'SetPredication', side=>[one[side][0], value]);
                    },
                    ()=>{
                        const one = pairs(1);
                        made(context, 'IASetInputLayout', side=>one[side]);
                    },
                    ()=>{
                        const [start, count] = places(32);
                        const all = pairs(count);
                        const strides = all[0].map(word);
                        made(context, 'IASetVertexBuffers', side=>[start, all[side], strides,
                            strides]);
                    },
                    ()=>{
                        const one = pairs(1);
                        made(context, 'IASetIndexBuffer', side=>[one[side][0], 57, 12]);
                    },
                    ()=>made(context, 'IASetPrimitiveTopology', ()=>[4]),
                    ()=>{
                        const one = pairs(1, true);
                        made(context, 'RSSetState', side=>one[side]);
                    },
                    ()=>{
                        const list = Array.from({ length: few(16) }, ()=>({ TopLeftX: next(9) / 4,
                            TopLeftY: 0 - next(9), Width: next(99), Height: next(99),
                            MinDepth: 0, MaxDepth: next(4) / 4 }));
                        made(context, 'RSSetViewports', ()=>[list]);
                    },
                    ()=>{
                        const list = Array.from({ length: few(16) }, ()=>({ left: 0 - next(9),
                            top: next(9), right: next(99), bottom: next(99) }));
                        made(context, 'RSSetScissorRects', ()=>[list]);
                    },
                    ()=>{
                        const one = pairs(1);
                        const factor = next(2) ? null : [0.5, next(3), 0, 1];
                        made(context, 'OMSetBlendState', side=>[one[side][0], factor, next.length]);
                    },
                    ()=>{
                        const one = pairs(1);
                        made(context, 'OMSetDepthStencilState', side=>[one[side][0], 7]);
                    },
                    ()=>{
                        // A state swapped on: another's bindings, those before kept whole.
                        const on = next(2) === 0 ? null : context.kept.pop() ?? null;
                        context.kept.push(context.sides.map((side, index)=>
                            side.exchange(on?.[index] ?? null)));
                        met.swaps++;
                    },
                    ()=>{
                        // A state let go of, with all it held.
                        const gone = context.kept.pop();
                        gone && context.sides.forEach((side, index)=>side.letGo(gone[index]));
                    },
                    ()=>{
                        context.copies.push(context.sides.map(side=>side.copy()));
                        met.copies++;
                    },
                    ()=>{
                        // A command list played, where it was recorded or on the other context.
                        const list = context.copies.at(-1);
                        list && contexts[next(2)].sides.forEach((side, index)=>
                            side.restore(list[index]));
                        met.lists += list ? 1 : 0;
                    },
                    ()=>{
                        const list = context.copies.pop();
                        list && context.sides.forEach((side, index)=>side.dropCopy(list[index]));
                    },
                    ()=>next(4) === 0 && context.sides.forEach(side=>side.clear()),
                ];
                const [{ sides: [state, ours] }] = contexts;
                const note = (/** @type {any} */ draw)=>statistics.note(state.counted(), draw);
                /** @param {number} side @param {any} rest */
                const device = (side, rest)=>({ ...rest,
                    ClearRenderTargetView(){}, ClearDepthStencilView(){},
                    /** @type {(...args: any[]) => void} */
                    UpdateSubresource(buffer, subresource, box, data, row, slice){
                        const bytes = Array.from({ length: data.length }, (_, at)=>
                            data.source[data.from + at]);
                        told[side].push(`updated ${buffer?.number} ${subresource} ${box} ${row} ${
                            slice} ${bytes}`);
                    } });
                const played = device(0, { ...state.methods,
                    Draw: (/** @type {number} */ vertexCount)=>note({ vertexCount }),
                    DrawIndexed: (/** @type {number} */ indexCount)=>note({ vertexCount: 0,
                        indexCount }),
                    DrawInstanced: (/** @type {number} */ vertexCount,
                        /** @type {number} */ instanceCount)=>note({ vertexCount, instanceCount }),
                    DrawIndexedInstanced: (/** @type {number} */ indexCount,
                        /** @type {number} */ instanceCount)=>note({ vertexCount: 0, indexCount,
                        instanceCount }) });
                const walked = device(1, {});
                for (let round = 0; round < 60; round++)
                {
                    const where = `seed ${seed}, round ${round}`;
                    said.forEach(list=>list.splice(0));
                    told.forEach(list=>list.splice(0));
                    for (let step = next(12); step > 0; step--)
                    {
                        const all = host(contexts[next(2)]);
                        all[next(all.length)]();
                    }
                    end = 0;
                    for (let step = next(40); step > 0; step--)
                    {
                        steps[next(steps.length)]();
                    }
                    const bytes = new Uint8Array(words.buffer, words.byteOffset, end * 4);
                    const named = [0, 1].map(side=>[...D3D10_COMMANDS.commandObjects(bytes,
                        pointer=>byPointer.get(pointer)?.[side] ?? null)]);
                    const many = D3D10_COMMANDS.runCommands(played, bytes, named[0],
                        ()=>assert.fail(where));
                    // A run of a batch: its bytes begin past the batch's.
                    const before = seed % 4 < 2 ? 0 : 64;
                    const batch = new Uint8Array(words.buffer, words.byteOffset, ROOM);
                    before && batch.copyWithin(before, 0, end * 4);
                    assert.equal(ours.take(walked, before ? batch : bytes, named[1], before,
                        before + end * 4), many, where);
                    told.forEach(list=>list.sort());
                    assert.deepEqual(told[1], told[0], where);
                    met.gone += told[0].filter(one=>one.startsWith('gone')).length;
                    met.hosts += told[0].filter(one=>!one.startsWith('gone')).length;
                    const [first, second] = said.map(list=>[...new Set(list)].sort());
                    assert.deepEqual(second, first, where);
                    met.none += first.some(one=>one.includes('is set as none')) ? 1 : 0;
                    met.unbound += first.some(one=>one.includes('is unbound from')) ? 1 : 0;
                    met.past += first.some(one=>one.includes('past the')) ? 1 : 0;
                    for (const { sides } of contexts)
                    {
                        const [one, other] = sides.map(side=>answers(side.methods));
                        assert.deepEqual(other, one, where);
                    }
                    for (const [one, other] of objects)
                    {
                        assert.deepEqual([other.bound, other.refCount, other.destroyed,
                            other.hidden], [one.bound, one.refCount, one.destroyed, one.hidden],
                        `${where}, object ${one.number}`);
                    }
                    const { samples, ...totals } = statistics.snapshot();
                    assert.deepEqual(ours.totals(), { ...totals, samples }, where);
                    met.samples = Math.max(met.samples, samples);
                    for (let gone = next(9); gone > 0 && objects.length > 0; gone--)
                    {
                        const pair = objects[next(objects.length)];
                        const again = pair[0].refCount === 0 && next(5) === 0;
                        pair.forEach(one=>(again ? one.addRef() : one.release()));
                        next(4) === 0 ? byPointer.delete(pair[0].pointer)
                            : byPointer.set(pair[0].pointer, pair);
                    }
                }
                for (const { sides, kept, copies } of contexts)
                {
                    copies.forEach(list=>sides.forEach((side, at)=>side.dropCopy(list[at])));
                    kept.forEach(list=>sides.forEach((side, at)=>side.letGo(list[at])));
                    sides.forEach(side=>side.dispose());
                }
                assert.ok(objects.every(([one, other])=>one.bound === 0 && other.bound === 0
                    && one.refCount === other.refCount), `seed ${seed}: all let go of`);
                bound.dispose();
                assert.ok(objects.every(([, other])=>other.boundAs === 0 && !other.boundIn),
                    `seed ${seed}: no object is numbered by a device gone`);
            }
            assert.equal(calls.size, 32 + 24 + 14, 'every call a record is of, and every setter');
            for (const [what, times] of Object.entries(met))
            {
                assert.ok(times > 50, `${what}: met ${times} times`);
            }
        });
    }
}
