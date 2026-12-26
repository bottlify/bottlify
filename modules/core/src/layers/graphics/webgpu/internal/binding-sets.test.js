/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../../cache/testing.fixture.js';
import { createBackend } from '../backend.js';
import { createBindingSets } from './binding-sets.js';
import { UniformBlock } from './kept-block.js';
import { createFakeDevice } from './fake-device.fixture.js';

test('one set for one list of bindings, whatever the caller writes over it afterwards', ()=>{
    const sets = createBindingSets();
    const [view, other, sampler] = [{}, {}, {}];
    const entries = [{ binding: 1, resource: view }, { binding: 2, resource: sampler }];
    const set = sets.of(entries);
    entries[0].resource = other;
    const second = sets.of(entries);
    assert.notEqual(set, second);
    assert.equal(set.resources[0], view, 'the set keeps its own');
    entries[0].resource = view;
    assert.equal(sets.of(entries), set);
    assert.notEqual(sets.of(entries, 1), set, 'a shorter list is another');
    entries[1].binding = 3;
    assert.notEqual(sets.of(entries), set, 'and so is another place');
});

/** What the GPU was given, by a run of random draws bound by sets or entry by entry. */
const logOf = (/** @type {number} */ seed, /** @type {boolean} */ bySets)=>{
    let state = seed;
    const random = (/** @type {number} */ below)=>{
        state = state * 48271 % 0x7fffffff;
        return state % below;
    };
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device,
        queue: gpu.queue, presentTo: ()=>{} });
    const block = (/** @type {number} */ binding)=>({ binding, visibility: 1,
        buffer: { type: 'uniform', hasDynamicOffset: true } });
    const texture = (/** @type {number} */ k)=>[{ binding: 1 + k * 2, visibility: 2, texture: {} },
        { binding: 2 + k * 2, visibility: 2, sampler: {} }];
    /** By how many textures and blocks they have, two of each, the second's last block at another
     * binding. */
    const layouts = [[], [0], [0, 1]].map(textures=>[[], [0], [0, 20]].map(places=>
        [0, 1].map(more=>{
            const own = places.map(place=>(place ? place + more : 0));
            return { places: own, layout: gpu.device.createBindGroupLayout({
                entries: [...own.map(block), ...textures.flatMap(texture)] }) };
        })));
    const blockLayouts = [[0], [0, 1]].map(places=>[0, 1].map(()=>
        gpu.device.createBindGroupLayout({ entries: places.map(block) })));
    const views = Array.from({ length: 4 }, ()=>gpu.device.createTexture({ size: [1, 1],
        format: 'rgba8unorm', usage: 4 }).createView());
    const samplers = [{ kind: 'sampler' }, { kind: 'sampler' }];
    // As a frame's blocks lie: in one buffer mostly, and in another once it is full.
    const buffers = [0, 1].map(()=>gpu.device.createBuffer({ size: 4096, usage: 64 }));
    /** @type {string[]} */
    const log = [];
    const names = new Map();
    const nameOf = (/** @type {any} */ object)=>{
        names.has(object) || names.set(object, names.size);
        return names.get(object);
    };
    const createBindGroup = gpu.device.createBindGroup;
    const contents = new Map();
    gpu.device.createBindGroup = (/** @type {any} */ descriptor)=>{
        const group = createBindGroup.call(gpu.device, descriptor);
        contents.set(group, `${nameOf(descriptor.layout)}/${descriptor.entries
            .map((/** @type {any} */ { binding, resource })=>`${binding}:${resource.buffer
                ? `b${nameOf(resource.buffer)}+${resource.size}` : nameOf(resource)}`).join()}`);
        return group;
    };
    const targets = [0, 1].map(k=>backend.createSurface({ width: 4, height: 4,
        format: 'rgba8unorm', label: `target ${k}` }));
    const begin = (/** @type {any} */ pass)=>{
        const set = pass.raw.setBindGroup;
        pass.raw.setBindGroup = (/** @type {any[]} */ ...args)=>{
            log.push(`${args[0]} ${contents.get(args[1])} ${args[2] ?? ''}`);
            return set.apply(pass.raw, args);
        };
        log.push('pass');
        return pass;
    };
    for (let index = 0; index < 4; index++)
    {
        const frame = backend.beginFrame();
        let pass = begin(frame.beginPass({ target: targets[0] }));
        const kept = Array.from({ length: 4 }, (_, k)=>
            new UniformBlock(new Float32Array(64 << (k & 1))));
        for (let draw = 0; draw < 60; draw++)
        {
            if (draw === 30)
            {
                pass = begin(frame.beginPass({ target: targets[1] }));
            }
            const place = random(2);
            if (random(3) === 0)
            {
                // The same blocks as before mostly, and other groups bound there in between.
                const own = [0, 1].slice(random(2)).map((_, k)=>kept[random(4) === 0 ? k + 2 : k]);
                const layout = blockLayouts[own.length - 1][random(2)];
                // Now and then listed by both, blocks of the same sizes laid elsewhere.
                const listed = random(4) === 0;
                bySets && !listed ? pass.bindBlocks(place, layout, own)
                    : pass.setBindings(place, layout, own.map((one, binding)=>({ binding,
                        resource: pass.uniforms(listed ? one.floats.slice() : one) })));
                continue;
            }
            const count = random(3);
            const textures = Array.from({ length: count }, (_, k)=>[
                { binding: 1 + k * 2, resource: views[random(4)] },
                { binding: 2 + k * 2, resource: samplers[random(2)] }]).flat();
            const { places, layout } = layouts[count][random(3)][random(2)];
            const blocks = places.map(()=>({ buffer: buffers[random(2)], offset: 0,
                size: 256 << random(2), dynamicOffset: 256 * random(4) }));
            const secondAt = places[1];
            if (bySets)
            {
                pass.bindSet(place, layout, backend.bindingSet(textures), blocks[0], 0, blocks[1],
                    secondAt);
            }
            else
            {
                pass.setBindings(place, layout, [
                    ...blocks.slice(0, 1).map(resource=>({ binding: 0, resource })), ...textures,
                    ...blocks.slice(1).map(resource=>({ binding: secondAt, resource }))]);
            }
        }
        frame.end();
    }
    assert.deepEqual(gpu.errors, []);
    return log;
};

test('draws bound by kept sets give the GPU what draws that list their entries do', ()=>{
    for (let seed = 1; seed <= 40; seed++)
    {
        const listed = logOf(seed, false);
        assert.ok(listed.length > 100);
        assert.deepEqual(logOf(seed, true), listed, `seed ${seed}`);
    }
});

test('the groups and sets of destroyed textures go, and those of the living are neither lost nor'
    + ' made again', ()=>{
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device,
        queue: gpu.queue, presentTo: ()=>{} });
    const layout = gpu.device.createBindGroupLayout({ entries: [
        { binding: 0, visibility: 1, buffer: { type: 'uniform', hasDynamicOffset: true } },
        { binding: 1, visibility: 2, texture: {} }, { binding: 2, visibility: 2, texture: {} }] });
    let state = 11;
    const random = (/** @type {number} */ below)=>{
        state = state * 48271 % 0x7fffffff;
        return state % below;
    };
    const made = ()=>{
        const texture = backend.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: 4 });
        // One view of a texture or three, each bound.
        return { texture, views: Array.from({ length: 1 + random(3) }, ()=>texture.createView()) };
    };
    const living = Array.from({ length: 30 }, made);
    const block = new Uint8Array(64);
    const target = backend.createSurface({ width: 4, height: 4, format: 'rgba8unorm' });
    const held = ()=>backend.diagnostics().bindGroups.held;
    /** @type {any[]} */
    const wanted = [];
    let most = 0;
    for (let frame = 0; frame < 100; frame++)
    {
        const frames = backend.beginFrame();
        const pass = frames.beginPass({ target });
        const draw = (/** @type {any} */ first, /** @type {any} */ second)=>{
            const own = pass.uniforms(block);
            const textures = [{ binding: 1, resource: first }, { binding: 2, resource: second }];
            random(2) ? pass.bindSet(0, layout, backend.bindingSet(textures, 2), own)
                : pass.setBindings(0, layout, [{ binding: 0, resource: own }, ...textures]);
            wanted.push([first, second]);
            pass.draw(3);
        };
        living.forEach((one, k)=>one.views.forEach(view=>
            draw(view, living[(k + 1) % 30].views[0])));
        const passing = Array.from({ length: 20 }, made);
        passing.forEach(one=>one.views.forEach(view=>draw(view, living[0].views[0])));
        frames.end();
        passing.forEach(({ texture })=>backend.destroyTexture(texture));
        most = Math.max(most, held());
    }
    const views = living.reduce((sum, one)=>sum + one.views.length, 0);
    assert.ok(most <= views + 3 * 64 + 20 * 3, `${most} groups at once, ${views} of the living`);
    const groups = gpu.of('createBindGroup').map(
        (/** @type {any} */ call)=>call.descriptor.entries);
    const ofLiving = groups.filter((/** @type {any[]} */ entries)=>living.some(one=>
        one.views.includes(entries[1].resource)));
    assert.equal(ofLiving.length, views, 'each once, in the first frame');
    const bound = [];
    /** @type {any} */
    let group = null;
    for (const call of gpu.calls)
    {
        group = call.op === 'setBindGroup' ? call.group : group;
        call.op === 'draw' && bound.push([1, 2].map(k=>group.descriptor.entries[k].resource));
    }
    assert.equal(bound.length, wanted.length);
    assert.ok(bound.every((pair, k)=>pair[0] === wanted[k][0] && pair[1] === wanted[k][1]));
    assert.deepEqual(gpu.errors, []);
});
