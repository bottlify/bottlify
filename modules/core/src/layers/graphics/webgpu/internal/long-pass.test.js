/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../../cache/testing.fixture.js';
import { bytesPerCall } from '../../../../../../../tools/fixtures/allocation.mjs';
import { createBackend } from '../backend.js';
import { createDeviceAnswers } from './device-answers.js';
import { createFakeDevice } from './fake-device.fixture.js';
import { keepsLongPass } from './long-pass.js';

/** @param {number} seed */
const chance = seed=>(/** @type {number} */ most)=>{
    seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0;
    return ((seed ^ seed >>> 13) >>> 0) % most;
};

/** @param {number} shortPass @param {any} [fake] */
function rig(shortPass, fake){
    const gpu = createFakeDevice(fake);
    return { gpu, backend: createBackend({ scratches: testScratch, device: gpu.device,
        queue: gpu.queue, presentTo(){}, shortPass }) };
}

/** What a frame of random passes needs, each by a name of its own. @param {any} r */
async function kitOf({ gpu, backend }){
    const { device } = gpu;
    const face = { compare: 'equal' };
    const layouts = [0, 1].map(at=>device.createBindGroupLayout({ label: `layout ${at}`,
        entries: [{ binding: 0, buffer: { hasDynamicOffset: at === 0 } }] }));
    return { layouts,
        targets: [0, 1].map(k=>backend.createSurface({ width: 64, height: 64, label: `target ${k}`,
            format: 'bgra8unorm' })),
        depth: backend.createSurface({ width: 64, height: 64, label: 'depth',
            format: 'depth24plus-stencil8' }),
        pipelines: await Promise.all([0, 1, 2].map(k=>backend.createRenderPipelineAsync({
            label: `pipeline ${k}`, layout: device.createPipelineLayout({}),
            vertex: { buffers: [] }, depthStencil: { format: 'depth24plus-stencil8',
                stencilFront: face, stencilBack: face } }))),
        buffers: [0, 1, 2].map(k=>device.createBuffer({ label: `buffer ${k}`, size: 4096,
            usage: 0x1fc })) };
}

/** Notes what is called of a pass's own setters, once for all passes: there is one object.
 * @param {any} pass */
function watched(pass){
    for (const name of Object.getOwnPropertyNames(Object.getPrototypeOf(pass)))
    {
        if (/^set/.test(name) && !Object.hasOwn(pass, name))
        {
            const plain = pass[name];
            pass[name] = (/** @type {any[]} */ ...args)=>{
                called.add(name);
                return plain.apply(pass, args);
            };
            setters.add(name);
        }
    }
}
/** @type {Set<string>} */
const setters = new Set();

/** Every setter of a pass that the gate has called. @type {Set<string>} */
const called = new Set();

/** @param {any} r @param {any} kit @param {(most: number) => number} next */
function frameOf({ backend }, kit, next){
    const of = (/** @type {any[]} */ list)=>list[next(list.length)];
    const frame = backend.beginFrame();
    const results = frame.occlusionResults();
    /** The slot each query was given. @type {(number | null)[]} */
    const slots = [];
    for (let passes = 1 + next(3); passes > 0; passes--)
    {
        const occlusion = next(3) === 0;
        const op = of(['load', 'clear']);
        const depth = of([undefined, { view: kit.depth.view, depthReadOnly: true,
            stencilLoadOp: op, stencilStoreOp: 'store' }, { view: kit.depth.view, depthLoadOp: op,
            depthClearValue: 1, depthStoreOp: of(['store', 'discard']), stencilLoadOp: op,
            stencilStoreOp: 'store' }]);
        const pass = frame.beginPass({ target: of(kit.targets), clear: next(2) === 0, occlusion,
            depthStencilAttachment: depth });
        watched(pass);
        pass.setPipeline(kit.pipelines[0]);
        pass.setIndexBuffer(kit.buffers[0], 'uint16', 0);
        let asking = false;
        for (let step = 0; step < 60; step++)
        {
            of([()=>pass.setPipeline(of(kit.pipelines)),
                ()=>pass.setBindings(0, kit.layouts[0], [{ binding: 0,
                    resource: pass.uniforms(new Float32Array(4).fill(step)) }]),
                ()=>pass.setBindings(1, kit.layouts[1], [{ binding: 0, resource: {
                    buffer: of(kit.buffers), offset: 256 * next(3), size: 256 } }]),
                ()=>pass.setVertexBuffer(next(3), of(kit.buffers), 4 * next(3)),
                ()=>pass.setIndexBuffer(of(kit.buffers), of(['uint16', 'uint32']), 4 * next(3)),
                ()=>pass.setViewport({ x: next(9), y: next(9), width: 32, height: 1 + next(32),
                    minDepth: 0, maxDepth: of([1, 0.5]) }),
                ()=>pass.setScissor({ x: next(40), y: next(40), width: 40, height: 40 }),
                ()=>pass.setStencilReference(of([0, 1, 1, 128])),
                ()=>pass.setBlendConstant({ r: next(2), g: 0.25, b: 0, a: 1 }),
                ()=>pass.draw(3 + next(3)),
                ()=>pass.drawIndirect(kit.buffers[2], 20 * next(3), next(2) === 0),
                ...occlusion ? [()=>{
                    asking ? pass.endOcclusionQuery() : slots.push(pass.beginOcclusionQuery());
                    asking = !asking;
                }] : []])();
            pass.drawIndexed(3 * (1 + next(4)), 1, next(8), next(2), 0);
        }
        asking && pass.endOcclusionQuery();
    }
    frame.end();
    return async()=>{
        const counts = await results();
        return slots.map(slot=>slot !== null && counts[slot]);
    };
}

/**
 * Every draw with all it is given, and the passes as the program made them.
 *
 * @param {any[]} calls
 */
function givenIn(calls){
    /** @type {any[]} */
    const draws = [];
    /** Each pass begun, and what its attachments are begun and ended as. @type {any[]} */
    const passes = [];
    const named = (/** @type {any} */ one)=>one?.descriptor?.label ?? null;
    /** @type {any} */
    let now = {};
    for (const call of calls)
    {
        const { op } = call;
        if (op === 'beginRenderPass')
        {
            const { colorAttachments, depthStencilAttachment: depth, occlusionQuerySet }
                = call.descriptor;
            const views = [...colorAttachments.map((/** @type {any} */ one)=>one.view),
                depth?.view].map(view=>named(view?.texture));
            now = { views, query: false, readOnly: !!depth?.depthReadOnly, reference: 0,
                groups: {}, vertex: {},
                counts: !!occlusionQuerySet };
            passes.push({ views, loads: [colorAttachments[0].loadOp, depth?.depthLoadOp,
                depth?.stencilLoadOp], stores: [colorAttachments[0].storeOp, depth?.depthStoreOp,
                depth?.stencilStoreOp], draws: 0 });
            continue;
        }
        /** @type {Record<string, () => void>} */
        const notes = {
            setPipeline: ()=>now.pipeline = named(call.pipeline),
            setBindGroup: ()=>now.groups[call.index] = call.resolved.map((/** @type {any} */ one)=>
                [named(one.buffer), one.offset, one.size]),
            setVertexBuffer: ()=>now.vertex[call.slot] = [named(call.buffer), call.offset],
            setIndexBuffer: ()=>now.index = [named(call.buffer), call.format, call.offset],
            setViewport: ()=>now.viewport = call.rect ?? call.args,
            setScissorRect: ()=>now.scissor = call.rect,
            setStencilReference: ()=>now.reference = call.reference,
            setBlendConstant: ()=>now.blend = { ...call.color },
            beginOcclusionQuery: ()=>now.query = true,
            endOcclusionQuery: ()=>now.query = false,
        };
        notes[op]?.();
        if (op.startsWith('draw'))
        {
            passes.at(-1).draws++;
            draws.push(structuredClone({ ...now, op, args: call.args ?? [named(call.buffer),
                call.offset] }));
        }
    }
    return { draws, passes };
}

const STORED = { depthLoadOp: 'load', depthStoreOp: 'store', stencilLoadOp: 'load',
    stencilStoreOp: 'store' };

/** @param {any} r @param {any} kit @param {number} draws @param {number} reference
 * @param {any} [ops] */
function longPassOf({ backend }, kit, draws, reference, ops = STORED){
    const frame = backend.beginFrame();
    const pass = frame.beginPass({ target: kit.targets[0],
        depthStencilAttachment: { view: kit.depth.view, ...ops } });
    pass.setPipeline(kit.pipelines[0]);
    pass.setIndexBuffer(kit.buffers[0], 'uint16', 0);
    pass.setStencilReference(reference);
    for (let k = 0; k < draws; k++)
    {
        pass.drawIndexed(3, 1, 0);
    }
    frame.end();
}

test('a depth nobody wants after its pass is thrown away until a pass is long, and stored then',
    async()=>{
        const r = rig(5);
        const kit = await kitOf(r);
        const ops = { ...STORED, depthStoreOp: 'discard', stencilStoreOp: 'discard' };
        const parts = (/** @type {number} */ draws)=>{
            r.gpu.calls.length = 0;
            longPassOf(r, kit, draws, 1, ops);
            return givenIn(r.gpu.calls).passes.map(({ stores })=>stores[1]);
        };
        assert.deepEqual(parts(5), ['discard']);
        // This one is left whole: what is thrown away cannot be drawn over again.
        assert.deepEqual(parts(12), ['discard']);
        assert.deepEqual(parts(12), ['store', 'store', 'store']);
    });

test('a pass begun again gives each draw what one pass does, over what the part before left',
    async()=>{
        let again = 0;
        let queried = 0;
        for (let seed = 1; seed <= 60; seed++)
        {
            const [whole, cut] = await Promise.all([Infinity, 5].map(async shortPass=>{
                // A query counts its own draws.
                const r = rig(shortPass, { occlusionSamples: (/** @type {number} */ slot)=>{
                    let open = -1;
                    return r.gpu.calls.reduce((sum, { op, index })=>{
                        open = op === 'beginOcclusionQuery' ? index
                            : op === 'endOcclusionQuery' ? -1 : open;
                        return sum + (open === slot && op.startsWith('draw') ? 1 : 0);
                    }, 0);
                } });
                const kit = await kitOf(r);
                // One long pass before, as the first of a run is where it learns to store.
                longPassOf(r, kit, 6, 1);
                r.gpu.calls.length = 0;
                const counts = frameOf(r, kit, chance(seed));
                assert.deepEqual(r.gpu.errors, [], `seed ${seed}`);
                const given = givenIn(r.gpu.calls);
                return { ...given, counts: await counts() };
            }));
            assert.equal(cut.draws.length, whole.draws.length);
            cut.draws.forEach((one, k)=>assert.deepEqual(one, whole.draws[k],
                `seed ${seed}, draw ${k}`));
            assert.deepEqual(cut.counts, whole.counts, `seed ${seed}, what the queries counted`);
            queried += cut.counts.reduce((sum, one)=>sum + Number(one), 0);
            // Its parts, put together again, are the pass the program made.
            let at = 0;
            for (const pass of whole.passes)
            {
                let left = pass.draws;
                for (let part = 0; left > 0 || part === 0; part++, at++)
                {
                    const one = cut.passes[at];
                    assert.deepEqual(one.views, pass.views);
                    assert.deepEqual(one.loads, part === 0 ? pass.loads
                        : pass.loads.map((/** @type {any} */ op)=>op && 'load'));
                    assert.deepEqual(one.stores, pass.stores.map((/** @type {any} */ op)=>
                        op && 'store'));
                    left -= one.draws;
                    again += part > 0 ? 1 : 0;
                }
                assert.equal(left, 0);
            }
            assert.equal(at, cut.passes.length);
        }
        assert.ok(again > 500 && queried > 500, `${again} begun again, ${queried} draws counted`);
        assert.deepEqual([...setters].filter(name=>!called.has(name)), [],
            'a setter the gate does not call: `beginAgain` may not carry what it sets');
    });

test('a pass is begun again only where it has a reference to lose, and makes nothing', async()=>{
    const r = rig(480, { quiet: true, empty: true });
    const kit = await kitOf(r);
    const frame = (/** @type {number} */ draws, /** @type {number} */ reference)=>
        longPassOf(r, kit, draws, reference);
    const begun = ()=>Number(/, (\d+) passes begun again$/.exec(r.backend.longPasses())?.[1]);
    for (const [draws, reference, times] of [[480, 128, 0], [481, 128, 1], [1500, 128, 3],
        [1500, 0, 0]])
    {
        const before = begun();
        frame(draws, reference);
        assert.equal(begun() - before, times, `${draws} draws with ${reference}`);
    }
    assert.deepEqual(r.gpu.errors, []);
    const [one, four] = [await bytesPerCall(()=>frame(470, 128), { calls: 1500 }),
        await bytesPerCall(()=>frame(1500, 128), { calls: 1500 })];
    assert.ok(four - one < 40, `${one} bytes a frame in one pass, ${four} in four`);
});

/**
 * A device that draws the cells of `keepsLongPass`, its pass forgetting the reference at the
 * draw by index `turns`.
 *
 * @param {number} turns @param {boolean} [blind]  every cell lit, whatever is compared
 */
function askedDevice(turns, blind = false){
    const gpu = createFakeDevice();
    const create = gpu.device.createCommandEncoder;
    gpu.device.createCommandEncoder = (/** @type {any} */ descriptor)=>{
        const encoder = create(descriptor);
        /** @type {number[]} */
        const lit = [];
        const begin = encoder.beginRenderPass;
        encoder.beginRenderPass = (/** @type {any} */ given)=>{
            const pass = begin(given);
            const stencil = given.depthStencilAttachment.stencilClearValue;
            let reference = 0;
            let drawn = 0;
            pass.setStencilReference = (/** @type {number} */ one)=>void (reference = one);
            pass.drawIndexed = (/** @type {number} */ _count, /** @type {number} */ _instances,
                /** @type {number} */ first)=>
            {
                reference = ++drawn === turns ? 0 : reference;
                (blind || reference === stencil) && lit.push(first / 6);
            };
            return pass;
        };
        encoder.copyTextureToBuffer = (/** @type {any} */ from, /** @type {any} */ to)=>{
            const cell = from.texture.descriptor.size.width / 32;
            for (const k of lit)
            {
                for (let y = 0; y < cell; y++)
                {
                    const at = (Math.floor(k / 32) * cell + y) * to.bytesPerRow + k % 32 * cell * 4;
                    to.buffer.bytes.fill(255, at, at + cell * 4);
                }
            }
        };
        return encoder;
    };
    return gpu;
}

test('a device is asked whether it keeps a long pass, and is believed only if it can answer',
    async()=>{
        for (const [turns, blind, keeps] of /** @type {[number, boolean, RegExp][]} */ ([
            [0, false, /^kept$/], [511, false, /^forgotten$/], [601, false, /^forgotten$/],
            [0, true, /^not measured: a draw was seen/]]))
        {
            const { device, queue } = askedDevice(turns, blind);
            assert.match(await keepsLongPass(device, queue, createDeviceAnswers({ device })), keeps,
                `turns at ${turns}`);
        }
        const { device, queue } = askedDevice(0);
        device.createRenderPipelineAsync = async()=>{
            throw new Error('lost');
        };
        assert.match(await keepsLongPass(device, queue, createDeviceAnswers({ device })),
            /^not measured: Error: lost/);
    });

test('a device that refuses the question is not believed, and no frame is said lost by it',
    async()=>{
        // The strict device takes no such pass.
        const { device, queue } = createFakeDevice();
        /** @type {string[]} */
        const heard = [];
        device.addEventListener('uncapturederror', ({ error })=>heard.push(error.message));
        assert.match(await keepsLongPass(device, queue, createDeviceAnswers({ device })),
            /^not measured: refused: More than 510 draws/);
        assert.deepEqual(heard, []);
    });

test('passes are short until the device has answered, and as long as they come after', async()=>{
    for (const turns of [0, 511])
    {
        const gpu = askedDevice(turns);
        const backend = createBackend({ scratches: testScratch, device: gpu.device,
            queue: gpu.queue, presentTo(){}, shortPass: 5 });
        const kit = await kitOf({ gpu, backend });
        const parts = (draws = 12)=>{
            const before = gpu.count('beginRenderPass');
            longPassOf({ backend }, kit, draws, 1);
            return gpu.count('beginRenderPass') - before;
        };
        assert.equal(parts(5), 1);
        assert.equal(gpu.count('createShaderModule'), 0, 'not asked while no pass is long');
        const first = parts();
        await new Promise(resolve=>setTimeout(resolve, 50));
        assert.deepEqual([first, parts()], [3, turns === 0 ? 1 : 3], `turns at ${turns}`);
        const said = `${turns === 0 ? 'kept, 2' : 'forgotten, 4'} passes begun again`;
        assert.equal(backend.longPasses(), said);
        assert.equal(backend.diagnostics().longPass, said);
        assert.equal(gpu.count('createShaderModule'), 1, 'and once');
        assert.ok(gpu.calls.filter(({ op, buffer })=>op === 'destroy'
            && buffer.descriptor.label === 'long-pass').length === 3, 'its buffers go');
    }
});
