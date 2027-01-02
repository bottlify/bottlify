/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { copyPipeline, createPipelineState } from './pipeline.js';
import { SLOT_CALLS, pastSlots } from './slot-calls.js';

test('a resource bound as a target is no stage\'s shader resource, as the runtime forces', ()=>{
    // WebGPU refuses a pass that samples what it renders into, and with it the
    // frame; Direct3D's runtime unbinds the resource from the stages instead.
    /** @type {string[]} */
    const said = [];
    // The stage methods are made by name, which the type does not follow.
    const methods = /** @type {any} */ (createPipelineState({
        diverge: detail=>said.push(detail) }).methods);
    const texture = {};
    const other = {};
    /** A view, alive and counted as the pipeline hands views out. @param {object} resource */
    const view = resource=>({ resource, refCount: 1, addRef(){}, release(){} });
    const shaderView = view(texture);
    const otherView = view(other);
    const targetView = view(texture);
    /** @type {any} */
    const out = {};
    methods.PSSetShaderResources(0, [shaderView, otherView]);
    methods.VSSetShaderResources(3, [shaderView]);
    methods.OMSetRenderTargets([targetView], null);
    methods.PSGetShaderResources(0, 2, out);
    assert.deepEqual(out.views, [null, otherView], 'the target\'s view unbound, the other kept');
    methods.VSGetShaderResources(3, 1, out);
    assert.deepEqual(out.views, [null]);
    methods.PSSetShaderResources(0, [shaderView]);
    methods.PSGetShaderResources(0, 1, out);
    assert.deepEqual(out.views, [null], 'set while it is a target, it is set as none');
    assert.ok(said.length >= 2);
    methods.OMSetRenderTargets([], null);
    methods.PSSetShaderResources(0, [shaderView]);
    methods.PSGetShaderResources(0, 1, out);
    assert.deepEqual(out.views, [shaderView], 'no longer a target, it binds');
});

/** @param {number} seed @returns {(below: number) => number} */
function random(seed){
    let state = seed;
    return below=>{
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        return (state >>> 8) % below;
    };
}

/** What a draw has to see, made afresh from the bindings: every slot, the dead as nothing. */
const fresh = (/** @type {any} */ bound)=>{
    /** @param {any} value @returns {any} */
    const live = value=>(Array.isArray(value) ? Array.from(value, live)
        : value && value.name ? (value.refCount > 0 || value.bound > 0 ? value : null)
            : value && typeof value === 'object'
                ? Object.fromEntries(Object.entries(value).map(([key, one])=>[key, live(one)]))
                : value);
    return live(bound);
};
/** The fields a snapshot is asked for. */
const FIELDS = ['stages', 'inputLayout', 'vertexBuffers', 'vertexStrides', 'vertexOffsets',
    'indexBuffer', 'indexFormat', 'indexOffset', 'topology', 'renderTargets', 'depthStencilView',
    'pixelViews', 'computeViews', 'blendState', 'blendFactor', 'sampleMask', 'depthStencilState',
    'stencilRef', 'rasterizerState', 'viewports', 'scissorRects', 'streamOutput'];

for (const keepsBound of [true, false])
{
    test(`a snapshot is the bindings alive at the draw, ${keepsBound ? 'held' : 'not held'} by the`
        + ' context, over random binds, releases, clears and lists', ()=>{
        for (let seed = 1; seed <= 40; seed++)
        {
            const next = random(seed);
            const state = createPipelineState({ diverge: ()=>{}, keepsBound,
                keepsRasterizer: true });
            const methods = /** @type {any} */ (state.methods);
            /** @type {any[]} */
            const objects = [];
            const make = ()=>{
                const object = { name: `${objects.length}`, refCount: 1, resource: {},
                    addRef(){
                        this.refCount++;
                    } };
                objects.push(object);
                return object;
            };
            /** An object, none, or one a program has let go of but the context may hold. */
            const some = ()=>(next(5) === 0 ? null
                : objects.length > 0 && next(3) > 0 ? objects[next(objects.length)] : make());
            const several = (/** @type {number} */ most)=>Array.from({ length: next(most + 1) },
                some).map(object=>(object && object.refCount > 0 ? object : null));
            /** @type {any[]} */
            const kept = [];
            const prefix = ()=>['VS', 'HS', 'DS', 'GS', 'PS', 'CS'][next(6)];
            const steps = [
                ()=>methods[`${prefix()}SetShader`](several(1)[0]),
                ()=>methods[`${prefix()}SetConstantBuffers`](next(12), several(4)),
                ()=>methods[`${prefix()}SetShaderResources`](next(126), several(4)),
                ()=>methods[`${prefix()}SetSamplers`](next(14), several(3)),
                ()=>methods.IASetInputLayout(several(1)[0]),
                ()=>methods.IASetVertexBuffers(next(30), several(3), [16, 20, 24], [0, 4, 8]),
                ()=>methods.IASetIndexBuffer(several(1)[0], next(60), next(9)),
                ()=>methods.IASetPrimitiveTopology(next(40)),
                ()=>methods.RSSetState(several(1)[0]),
                ()=>methods.RSSetViewports([{ Width: next(9) }]),
                ()=>methods.OMSetRenderTargets(several(8), several(1)[0]),
                ()=>methods.OMSetBlendState(several(1)[0], [next(2), 0, 0, 1], next(99)),
                ()=>methods.OMSetDepthStencilState(several(1)[0], next(9)),
                ()=>methods.CSSetUnorderedAccessViews(next(6), several(2), []),
                ()=>methods.SOSetTargets(several(4), []),
                ()=>{
                    const object = objects[next(objects.length)];
                    if (object?.refCount > 0)
                    {
                        object.refCount--;
                    }
                },
                ()=>next(6) === 0 && state.clear(),
                // A command list: the bindings put away, others in their place, and back.
                ()=>next(3) === 0 && kept.push(state.exchange(next(2) === 0 || kept.length === 0
                    ? null : kept.pop())),
                ()=>next(3) === 0 && state.restore(copyPipeline(state.capture())),
            ];
            for (let step = 0; step < 300; step++)
            {
                steps[next(steps.length)]();
                const seen = /** @type {any} */ (state.snapshot());
                const wanted = fresh(state.pipeline);
                for (const field of FIELDS)
                {
                    assert.deepEqual(plain(seen[field]), plain(wanted[field]),
                        `seed ${seed} ${field}`);
                }
                const { stages, renderTargets, depthStencilView, topology, viewports } = wanted;
                assert.deepEqual(plain({ ...state.counted() }), plain({ topology,
                    shades: stages.vs.shader !== null, colours: stages.ps.shader !== null,
                    viewport: viewports[0], target: renderTargets.find(Boolean)
                        ?? depthStencilView }), `seed ${seed}, what a draw is counted by`);
            }
        }
    });
}

/** A field with its objects by name, whatever they count. @param {any} value @returns {any} */
function plain(value){
    return Array.isArray(value) ? Array.from(value, plain) : value && value.name ? value.name
        : value && typeof value === 'object'
            ? Object.fromEntries(Object.entries(value).map(([key, one])=>[key, plain(one)]))
            : value;
}

for (const keepsBound of [true, false])
{
    test(`a draw's look at the bindings makes nothing, ${keepsBound ? 'held' : 'not held'} by the`
        + ' context', async()=>{
        // Every slot of six stages was copied at every draw: 13 KB each.
        const state = createPipelineState({ diverge: ()=>{}, keepsBound });
        const methods = /** @type {any} */ (state.methods);
        const view = { refCount: 1, resource: {} };
        methods.PSSetShaderResources(0, [view, view, view]);
        methods.VSSetConstantBuffers(0, [view]);
        assert.ok(await bytesPerCall(()=>{
            state.snapshot();
        }) < 8);
    });
}

test('a setter\'s run past its slots changes nothing, whichever way the call came', ()=>{
    // A command ring's record comes here without the seam's look at its count.
    for (const [name, [{ start, slots }, views]] of SLOT_CALLS)
    {
        if (name.includes('Get') || name.endsWith('1'))
        {
            continue;
        }
        /** @type {string[]} */
        const said = [];
        const state = createPipelineState({ diverge: detail=>said.push(detail),
            keepsBound: true, uavSlots: 64 });
        const methods = /** @type {any} */ (state.methods);
        const object = { name: 'bound', refCount: 1, resource: {}, Width: 1 };
        /** @param {number} from @param {number} count */
        const call = (from, count)=>{
            const list = new Array(count).fill(object);
            const numbers = new Array(count).fill(16);
            methods[name](...views ? [count, list, null, 0, 0, [], []]
                : start === undefined ? [list, numbers] : [from, list, numbers, numbers]);
        };
        call(0, 1);
        const before = JSON.stringify(plain(state.pipeline));
        assert.ok(before.includes('"bound"'), name);
        assert.equal(said.length, 0, name);
        call(0, slots + 1);
        if (start !== undefined)
        {
            call(slots - 1, 2);
        }
        assert.equal(JSON.stringify(plain(state.pipeline)), before, name);
        assert.ok(said.length > 0 && said.every(line=>line === pastSlots(name)
            || line.startsWith(name)), `${name}: ${said}`);
        call(start === undefined ? 0 : slots - 1, 1);
        assert.notEqual(JSON.stringify(plain(state.pipeline)), start === undefined ? '' : before);
    }
});
