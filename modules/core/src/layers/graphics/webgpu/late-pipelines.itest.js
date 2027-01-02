/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Pipelines that come late against pipelines made as they are asked for: seeded programs of a
 * device down both ways, and all that can be seen of them - the texels and the bytes read back, and
 * what they were as each picture was shown.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { seeded } from '../gpu-programs.fixture.js';
import { createFakeDevice } from './internal/checked-device.fixture.js';
import { bitmapMaker } from '../remote/pictures.js';
import { latePipelines } from './late-pipelines.js';

const WIDTH = 5, HEIGHT = 4;
const COPY_ANY = 0xc, UNIFORM = 0x40, READ_BACK = 0x9;
const LAYOUT = Symbol('layout');
const digest = (/** @type {Uint8Array} */ bytes)=>createHash('sha1').update(bytes).digest('hex');

/** A draw adds its pipeline's number and its buffer's bytes to every texel: any two draws, writes
 * or copies the other way round leave another picture. @param {any} draw */
const paint = ({ pipeline, target, bindings })=>{
    const own = pipeline.descriptor.fragment.constants.own;
    const { bytes } = bindings[0];
    for (let at = 0; at < target.bytes.length; at++)
    {
        target.bytes[at] = target.bytes[at] * 3 + own + bytes[at % bytes.length];
    }
};

/**
 * A device, and a program's objects on it.
 *
 * @param {(below: number) => number} late  how many turns until a pipeline comes; null for a device
 *     asked as ever @param {any} [options]
 */
function deviceOf(late, options = {}){
    const gpu = createFakeDevice({ programs: { paint }, workDone: true });
    /** @type {any} */
    const device = gpu.device;
    /** Those on their way: in how many turns, and how they come. */
    /** @type {{ turns: number, come: () => void }[]} */
    const coming = [];
    const made = device.createRenderPipeline;
    const later = late && latePipelines(device, { ...options,
        failed: why=>assert.fail(String(why)),
        soon: asked=>{
            const turns = late(6);
            return turns === 0 ? made(asked) : new Promise((resolve, reject)=>coming.push({ turns,
                come: ()=>(turns === 5 ? reject(new Error('refused')) : resolve(made(asked))) }));
        } });
    const turn = async()=>{
        for (const one of coming.splice(0))
        {
            --one.turns > 0 ? coming.push(one) : one.come();
        }
        await new Promise(done=>setImmediate(done));
    };
    return { gpu, device, later, turn, coming };
}

/**
 * A seeded program down one of the ways. What it does is by `dice` alone, so both do the same.
 *
 * @param {number} seed @param {any} way
 */
async function played(seed, { gpu, device, later, turn, coming }){
    const dice = seeded(seed), { queue } = device;
    /** @template T @param {T[]} all @returns {T} */
    const pick = all=>all[dice(all.length)];
    /** @type {any[]} */
    const seen = [];
    const group = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: 2,
        buffer: { type: 'uniform' } }] });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [group] });
    const module = device.createShaderModule({ label: 'paint', code: '' });
    const texture = ()=>device.createTexture({ size: [WIDTH, HEIGHT], format: 'rgba8unorm',
        usage: 0x17 });
    const buffer = ()=>{
        const one = device.createBuffer({ size: 256, usage: COPY_ANY | UNIFORM });
        one[LAYOUT] = device.createBindGroup({ layout: group,
            entries: [{ binding: 0, resource: { buffer: one } }] });
        return one;
    };
    const textures = [texture(), texture(), texture()], buffers = [buffer(), buffer()];
    /** @type {Map<number, any>} */
    const pipelines = new Map();
    /** As a renderer keeps them: one a number, and the real one once it is there. */
    const pipelineOf = (/** @type {number} */ own)=>{
        if (!pipelines.has(own))
        {
            const asked = { layout, vertex: { module, entryPoint: 'v' }, fragment: { module,
                entryPoint: 'f', constants: { own }, targets: [{ format: 'rgba8unorm' }] } };
            pipelines.set(own, later ? device.createRenderPipelineSoon(asked,
                (/** @type {any} */ real)=>pipelines.set(own, real))
                : device.createRenderPipeline(asked));
        }
        return pipelines.get(own);
    };
    const filled = (/** @type {number} */ length)=>Uint8Array.from({ length }, ()=>dice(256));
    const pass = { colorAttachments: [{ view: null, loadOp: 'load', storeOp: 'store' }] };
    const drawn = ()=>{
        // Gathered first and encoded as it is submitted, as the cores do.
        const passes = Array.from({ length: 1 + dice(2) }, ()=>({ on: pick(textures),
            draws: Array.from({ length: 1 + dice(3) }, ()=>({ own: dice(40),
                group: pick(buffers)[LAYOUT] })) }));
        passes.forEach(({ draws })=>draws.forEach(({ own })=>pipelineOf(own)));
        const encoder = device.createCommandEncoder();
        for (const { on, draws } of passes)
        {
            // Written over for every pass, as a renderer's.
            pass.colorAttachments[0].view = on.createView();
            const into = encoder.beginRenderPass(pass);
            for (const { own, group: bound } of draws)
            {
                into.setPipeline(pipelineOf(own));
                into.setBindGroup(0, bound);
                into.draw(3);
            }
            into.end();
        }
        const [from, to] = [pick(textures), pick(textures)];
        from !== to && encoder.copyTextureToTexture({ texture: from }, { texture: to },
            [WIDTH, HEIGHT]);
        return encoder.finish();
    };
    const list = [null];
    /** What is under way: the answers come as the device is let go on. @type {Promise<any>[]} */
    const asked = [];
    /** @type {any[]} */
    const readBacks = [];
    const steps = [
        ()=>{
            list[0] = drawn();
            queue.submit(list);
            list[0] = null;
        },
        ()=>{
            const bytes = filled(64), at = 4 * dice(8), from = 4 * dice(4);
            queue.writeBuffer(pick(buffers), at, bytes, from, 32);
            // The program's memory again, as soon as the call returns.
            bytes.fill(0);
        },
        ()=>{
            const x = dice(WIDTH), y = dice(HEIGHT), size = [WIDTH - x, HEIGHT - y];
            const pitch = WIDTH * 4 + 4 * dice(3), bytes = filled(8 + pitch * HEIGHT);
            const origin = pick([[x, y, 0], { x, y, z: 0 }]);
            queue.writeTexture({ texture: pick(textures), origin }, bytes,
                { offset: 8, bytesPerRow: pitch }, size);
            bytes.fill(0);
            Object.assign(origin, Array.isArray(origin) ? [0, 0] : { x: 0, y: 0 });
        },
        ()=>{
            // Its commands read it, and it goes as soon as they are submitted.
            const own = texture(), encoder = device.createCommandEncoder();
            encoder.copyTextureToTexture({ texture: pick(textures) }, { texture: own },
                [WIDTH, HEIGHT]);
            encoder.copyTextureToTexture({ texture: own }, { texture: pick(textures) },
                [WIDTH, HEIGHT]);
            queue.submit([encoder.finish()]);
            own.destroy();
        },
        ()=>{
            const number = readBacks.length;
            const into = device.createBuffer({ size: 256 * HEIGHT, usage: READ_BACK });
            readBacks.push(into);
            const encoder = device.createCommandEncoder();
            encoder.copyTextureToBuffer({ texture: pick(textures) },
                { buffer: into, bytesPerRow: 256 }, [WIDTH, HEIGHT]);
            queue.submit([encoder.finish()]);
            asked.push(into.mapAsync(1).then(()=>{
                seen.push([`read back ${number}`, digest(new Uint8Array(into.getMappedRange()))]);
                into.unmap();
                into.destroy();
            }));
        },
        ()=>{
            const one = pick(textures);
            const shown = ()=>seen.push(['shown', digest(one.bytes)]);
            later ? later.inOrder(shown) : shown();
        },
        ()=>void asked.push(queue.onSubmittedWorkDone().then(()=>seen.push(['done']))),
    ];
    for (let step = 0; step < 60; step++)
    {
        for (let full = later?.room(); full; full = later?.room())
        {
            // cold: its answer comes with the pipelines.
            await Promise.race([full, turn()]);
        }
        steps[pick([0, 0, 0, 1, 1, 2, 3, 4, 5, 6])]();
        // The device lives by its own clock: how long it takes is no part of the program.
        later && seeded(seed * 100 + step)(3) === 0 && await turn();
    }
    while (coming.length > 0)
    {
        await turn();
    }
    for (let rest = 0; rest < 3; rest++)
    {
        await turn();
        gpu.finish();
    }
    await Promise.all(asked);
    const named = seen.filter(([what])=>what !== 'done');
    return { errors: gpu.errors, shown: named.filter(([what])=>what === 'shown'),
        readBack: named.filter(([what])=>what !== 'shown').sort(),
        answers: seen.length, textures: textures.map(one=>digest(one.bytes)),
        buffers: buffers.map(one=>digest(one.bytes)) };
}

test('two hundred programs draw with pipelines that come late as with those made at once',
    async()=>{
        let late = 0, kept = 0;
        for (let seed = 1; seed <= 200; seed++)
        {
            const plain = await played(seed, deviceOf(/** @type {any} */ (null)));
            const way = deviceOf(seeded(seed + 7000));
            assert.deepEqual(await played(seed, way), plain, `seed ${seed}`);
            assert.equal(way.later?.behind(), false);
            const figures = /** @type {any} */ (way.later).figures();
            assert.equal(figures.waiting, 0);
            late += figures.late;
            kept += figures.kept;
        }
        assert.ok(late > 2000 && kept > 200, `${late} came late, ${kept} times something was kept`);
    });

test('the same where the program waits for room, and where all is settled in the middle', async()=>{
    let most = 0;
    for (let seed = 1; seed <= 60; seed++)
    {
        const plain = await played(seed, deviceOf(/** @type {any} */ (null)));
        const little = deviceOf(seeded(seed + 7000), { most: 100 });
        assert.deepEqual(await played(seed, little), plain, `seed ${seed}`);
        const { mostBytes, settled } = /** @type {any} */ (little.later).figures();
        most = Math.max(most, mostBytes);
        assert.equal(settled, 0, 'nothing is compiled there and then');
        const shut = deviceOf(seeded(seed + 7000));
        setImmediate(()=>shut.later?.close());
        assert.deepEqual(await played(seed, shut), plain, `seed ${seed}, closed`);
    }
    // One write past it at the most: asked before each, as the worker does between its batches.
    assert.ok(most > 100 && most <= 100 + 4 * 256, `${most} bytes`);
});

test('a picture taken off a canvas has its copy on the queue, whatever is kept', async()=>{
    const way = deviceOf(()=>3), { gpu, device } = way;
    const texture = device.createTexture({ size: [WIDTH, HEIGHT], format: 'rgba8unorm',
        usage: 0x17 });
    const module = device.createShaderModule({ label: 'paint', code: '' });
    const standIn = device.createRenderPipelineSoon({ layout: 'auto', vertex: { module },
        fragment: { module, constants: { own: 1 }, targets: [{ format: 'rgba8unorm' }] } }, ()=>{});
    const encoder = device.createCommandEncoder();
    const into = encoder.beginRenderPass({ colorAttachments: [{ view: texture.createView(),
        loadOp: 'load', storeOp: 'store' }] });
    into.setPipeline(standIn);
    into.end();
    device.queue.submit([encoder.finish()]);
    assert.equal(gpu.count('submit'), 0);
    const taken = bitmapMaker((width, height)=>Object.assign(gpu.canvas, { width, height,
        transferToImageBitmap: ()=>gpu.count('submit') }))(device,
        { texture, width: WIDTH, height: HEIGHT, format: 'rgba8unorm' });
    assert.equal(taken, 1, 'its own, ahead of what waits');
    while (way.coming.length > 0)
    {
        await way.turn();
    }
    assert.equal(gpu.count('submit'), 2);
});

test('a device a canvas keeps past its run holds nothing of the run once it is closed', async()=>{
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc');
    const { device } = createFakeDevice();
    const opened = ()=>{
        const run = { memory: new Uint8Array(1 << 20) };
        const later = latePipelines(device, { failed: ()=>run.memory.fill(0),
            soon: asked=>run.memory.length > 0 && device.createRenderPipelineAsync(asked) });
        later.close();
        return new WeakRef(run);
    };
    const run = opened();
    for (let turn = 0; turn < 4; turn++)
    {
        await new Promise(done=>setImmediate(done));
        gc();
    }
    assert.equal(run.deref() === undefined, true);
    assert.ok(device.createCommandEncoder(), 'and it is the device it was');
});
