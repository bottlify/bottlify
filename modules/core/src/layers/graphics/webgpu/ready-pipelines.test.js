/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createFakeDevice } from './internal/checked-device.fixture.js';
import { readyPipelines } from './ready-pipelines.js';

/** One run: a device, and what asks it for pipelines as a renderer does. @param {any} [options] */
function run({ device: own = null, ...options } = {}){
    const gpu = createFakeDevice();
    const device = own ?? gpu.device;
    const ready = readyPipelines(device, { now: ()=>0, turn: async()=>{}, ...options });
    const groups = device.createBindGroupLayout({ label: 'group', entries: [
        { binding: 0, visibility: 3, buffer: { hasDynamicOffset: true } }] });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [groups] });
    const asked = (/** @type {number} */ colour, /** @type {any} */ over = {})=>{
        const code = `@vertex fn v() -> @builtin(position) vec4f { return vec4f(0.0); }
            @fragment fn f() -> @location(0) vec4f { return vec4f(${colour}.0); }`;
        const module = device.createShaderModule({ label: `shader ${Math.random()}`, code });
        return { label: `pipeline ${Math.random()}`, layout,
            vertex: { module, entryPoint: 'v', buffers: [{ arrayStride: 16, attributes: [
                { shaderLocation: 0, offset: 0, format: 'float32x4' }] }], constants: undefined },
            fragment: { module, entryPoint: 'f', targets: [{ format: 'bgra8unorm' }] },
            primitive: { topology: 'triangle-list' }, ...over };
    };
    return { gpu, device, ready, asked, made: ()=>gpu.count('createRenderPipeline') };
}

/** What nobody holds any more is gone. */
async function collected(){
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc');
    for (let turn = 0; turn < 4; turn++)
    {
        await new Promise(done=>setImmediate(done));
        gc();
    }
}

test('a pipeline the last run asked for is made while this one loads, and handed over', async()=>{
    const first = run();
    for (const colour of [1, 2, 3])
    {
        first.device.createRenderPipeline(first.asked(colour));
    }
    const kept = first.ready.kept();
    assert.ok(kept);
    assert.equal(first.ready.kept(), null, 'nothing new to keep');

    const second = run();
    await second.ready.begin(kept);
    const before = second.made();
    assert.equal(before, 3);
    const [one, again] = [2, 2].map(colour=>
        second.device.createRenderPipeline(second.asked(colour)));
    assert.equal(one, again);
    assert.equal(await second.device.createRenderPipelineAsync(second.asked(3)),
        second.device.createRenderPipeline(second.asked(3)));
    assert.equal(second.made(), before, 'none was made in the asking');
    // And another is made as ever: by another state, and by another text.
    second.device.createRenderPipeline(second.asked(2, { primitive: { topology: 'line-list' } }));
    second.device.createRenderPipeline(second.asked(7));
    assert.equal(second.made(), before + 2);
    const { asked, ready } = second.ready.figures();
    assert.deepEqual([asked, ready], [6, 4]);
    assert.deepEqual([...first.gpu.errors, ...second.gpu.errors], []);
});

test('a pipeline asked for before its turn is not waited for, and its recipe is kept', async()=>{
    const first = run();
    [1, 2, 3].forEach(colour=>first.device.createRenderPipeline(first.asked(colour)));
    const second = run();
    second.device.createRenderPipeline(second.asked(1));
    const all = second.ready.begin(first.ready.kept());
    second.device.createRenderPipeline(second.asked(3));
    await all;
    const third = run();
    await third.ready.begin(second.ready.kept());
    [1, 2, 3].forEach(colour=>third.device.createRenderPipeline(third.asked(colour)));
    assert.equal(third.ready.figures().ready, 3);
});

test('what is kept has a limit, and goes after two runs that did not ask for it', async()=>{
    const first = run({ most: { pipelines: 2, text: 1 << 20 } });
    [1, 2, 3, 1].forEach(colour=>first.device.createRenderPipeline(first.asked(colour)));
    const second = run();
    await second.ready.begin(first.ready.kept());
    [3, 1, 2].forEach(colour=>second.device.createRenderPipeline(second.asked(colour)));
    assert.equal(second.ready.figures().ready, 2);
    // Runs of another level of the program: what is not asked for is made for one of them more.
    let kept = second.ready.kept();
    for (const made of [4, 4, 1, 1])
    {
        const next = run();
        await next.ready.begin(kept);
        next.device.createRenderPipeline(next.asked(9));
        assert.equal(next.made(), made);
        kept = next.ready.kept();
    }
    const little = run({ most: { pipelines: 9, text: 300 } });
    [1, 2, 3].forEach(colour=>little.device.createRenderPipeline(little.asked(colour)));
    little.ready.kept();
    assert.equal(little.ready.figures().kept, 1);
});

test('a body of no use and a pipeline the device refuses are nothing to the program', async()=>{
    const first = run();
    first.device.createRenderPipeline(first.asked(1));
    const kept = first.ready.kept() ?? new Uint8Array();
    for (const bad of [null, new Uint8Array(3), kept.subarray(0, 90),
        new TextEncoder().encode('{"format":99}')])
    {
        await run().ready.begin(bad);
    }
    const text = new TextDecoder().decode(kept).replace('bgra8unorm', 'no-such-format');
    const second = run();
    await second.ready.begin(new TextEncoder().encode(text));
    assert.equal(second.ready.figures().refused, 1);
    second.device.createRenderPipeline(second.asked(1));
    assert.equal(second.ready.figures().ready, 0);
});

test('with nowhere to keep them for the next run none is written down, and it is said', ()=>{
    /** @type {Uint8Array[]} */
    const kept = [];
    const only = run({ keep: (/** @type {Uint8Array} */ bytes)=>void kept.push(bytes) });
    only.ready.close('no store');
    only.device.createRenderPipeline(only.asked(1));
    only.ready.keep();
    assert.equal(only.ready.kept(), null);
    assert.deepEqual(kept, []);
    const { asked, kept: recipes, store } = only.ready.figures();
    assert.deepEqual([asked, recipes, store], [1, 0, 'no store']);
    assert.equal(only.made(), 1, 'it is made as ever');
});

test('pipelines are kept in a pause of the asking, and ten seconds after the first at the'
+ ' latest', t=>{
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let at = 0;
    /** @type {number[]} */
    const kept = [];
    const only = run({ now: ()=>at, keep: async()=>{
        kept.push(at);
        return true;
    } });
    /** @param {number} ms */
    const pass = ms=>{
        for (const end = at + ms; at < end;)
        {
            at += 100;
            t.mock.timers.tick(100);
        }
    };
    // A battle that asks for some as it begins, and for no more.
    for (let n = 0; n < 190; n++)
    {
        only.device.createRenderPipeline(only.asked(n));
    }
    pass(8000);
    assert.equal(kept.length, 1);
    assert.ok(kept[0] >= 2500 && kept[0] <= 5000, String(kept[0]));
    // And one that never ends asking.
    const from = at;
    for (let n = 200; n < 245; n++)
    {
        only.device.createRenderPipeline(only.asked(n));
        pass(1000);
    }
    const late = kept.slice(1).map(when=>when - from);
    assert.ok(late[0] <= 10_000 && late.length >= 4, late.join());
});

test('what comes after the first body is kept as parts of it, and the last of all is one again',
    async t=>{
        t.mock.timers.enable({ apis: ['setTimeout'] });
        let at = 0;
        /** @type {Map<number, Uint8Array>} */
        const kept = new Map();
        /** @param {Uint8Array} bytes @param {number} part */
        const keep = async(bytes, part)=>{
            kept.set(part, bytes);
            return true;
        };
        const first = run({ now: ()=>at, keep });
        for (const colours of [[1, 2, 3], [4], [5, 1]])
        {
            colours.forEach(colour=>first.device.createRenderPipeline(first.asked(colour)));
            at += 20_000;
            t.mock.timers.tick(20_000);
        }
        assert.deepEqual([...kept.keys()], [0, 1, 2]);
        const length = (/** @type {number} */ part)=>kept.get(part)?.length ?? 0;
        assert.ok(length(1) < length(0) && length(2) < length(0), 'a part has what came alone');
        t.mock.timers.reset();
        /** As the worker takes them. @param {any} next */
        const taken = next=>{
            let part = 0;
            while (next.ready.take(kept.get(part) ?? null, part))
            {
                part++;
            }
            return part;
        };
        const second = run();
        assert.equal(taken(second), 3);
        await second.ready.begin();
        [1, 2, 3, 4, 5].forEach(colour=>second.device.createRenderPipeline(second.asked(colour)));
        assert.equal(second.ready.figures().ready, 5);
        // As the device goes all of it is one body, and what is left of the parts is not its.
        first.device.createRenderPipeline(first.asked(6));
        await first.ready.keep();
        const third = run();
        assert.equal(taken(third), 1);
        await third.ready.begin();
        [1, 2, 3, 4, 5, 6].forEach(colour=>third.device.createRenderPipeline(third.asked(colour)));
        assert.equal(third.ready.figures().ready, 6);
    });

test('a shader\'s module is one for its text while it lives, and nobody holds it', async()=>{
    const codes = [1, 2, 3].map(k=>`@vertex fn v() -> @builtin(position) vec4f {
        return vec4f(${k}.0); }`);
    /** @type {string[]} */
    const made = [];
    /** A device that keeps nothing of its own, as a browser's. */
    const device = /** @type {any} */ ({
        createShaderModule: (/** @type {any} */ { code })=>{
            made.push(code);
            return { of: code };
        },
        createRenderPipeline: ()=>({}), createRenderPipelineAsync: async()=>({}),
        createBindGroupLayout: ()=>({}), createPipelineLayout: ()=>({}) });
    const ready = readyPipelines(device);
    const round = ()=>{
        // As a renderer that makes one for each pipeline, whatever it calls it.
        for (let k = 0; k < 30; k++)
        {
            const code = codes[k % 3];
            assert.equal(device.createShaderModule({ code, label: `pipeline ${k}` }).of, code);
        }
    };
    round();
    assert.deepEqual(made, codes);
    const { modules, shared } = ready.figures();
    assert.deepEqual([modules, shared], [3, 27]);
    const weak = new WeakRef(device.createShaderModule({ code: codes[0] }));
    await collected();
    assert.equal(weak.deref() === undefined, true, 'collected once nobody builds from it');
    round();
    assert.deepEqual(made, [...codes, ...codes], 'and made again');
});

test('a shader the last run kept is not built again for a pipeline that is ready', async()=>{
    const first = run();
    [1, 2, 3].forEach(colour=>first.device.createRenderPipeline(first.asked(colour)));
    let built = 0;
    /** Of what a pipeline is made of it holds nothing, as a browser's. @param {any} asked */
    const pipeline = asked=>{
        assert.ok(asked.vertex.module.built && asked.fragment.module.built, 'of its own modules');
        return {};
    };
    const device = /** @type {any} */ ({
        createShaderModule: ()=>({ built: ++built }),
        createRenderPipeline: pipeline,
        createRenderPipelineAsync: async(/** @type {any} */ asked)=>pipeline(asked),
        createBindGroupLayout: ()=>({}), createPipelineLayout: ()=>({}) });
    const second = run({ device });
    await second.ready.begin(first.ready.kept());
    assert.equal(built, 3, 'for the pipelines made ahead');
    await collected();
    const asked = [1, 2, 3].map(colour=>second.asked(colour));
    asked.forEach(one=>device.createRenderPipeline(one));
    await device.createRenderPipelineAsync(second.asked(2));
    assert.equal(second.ready.figures().ready, 4);
    assert.equal(built, 3, 'none in the asking');
    // A pipeline of another state is of a module after all, one for both ways of asking.
    device.createRenderPipeline({ ...asked[1], primitive: { topology: 'line-list' } });
    await device.createRenderPipelineAsync({ ...asked[1], primitive: { topology: 'line-strip' } });
    assert.equal(built, 4);
    // And a text the last run did not have is built as it is asked for.
    second.asked(8);
    assert.equal(built, 5);
});

test('a shader not built yet is, for who asks for its messages or computes with it', async()=>{
    const first = run();
    [1, 2, 3].forEach(colour=>first.device.createRenderPipeline(first.asked(colour)));
    const second = run();
    second.ready.take(first.ready.kept());
    const { device, gpu } = second;
    const [one, two, three] = [1, 2, 3].map(colour=>second.asked(colour).vertex.module);
    assert.equal(gpu.count('createShaderModule'), 0);
    assert.deepEqual(await one.getCompilationInfo(), { messages: [] });
    assert.equal(gpu.count('createShaderModule'), 1);
    device.createComputePipeline({ layout: 'auto', compute: { module: two, entryPoint: 'v' } });
    await device.createComputePipelineAsync({ layout: 'auto',
        compute: { module: three, entryPoint: 'v' } });
    assert.equal(gpu.count('createShaderModule'), 3);
    for (const { descriptor } of gpu.calls.filter((/** @type {any} */ call)=>
        call.op === 'createComputePipeline'))
    {
        assert.equal(typeof descriptor.compute.module.descriptor.code, 'string',
            'the device is given a module of its own');
    }
});

test('a recipe kept as the last run\'s and asked for after is one of those kept, not two', t=>{
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const first = run();
    [1, 2, 3, 4].forEach(colour=>first.device.createRenderPipeline(first.asked(colour)));
    let at = 0;
    /** @type {Map<number, Uint8Array>} */
    const kept = new Map();
    const second = run({ now: ()=>at, most: { pipelines: 5, text: 1 << 20 },
        keep: async(/** @type {Uint8Array} */ bytes, /** @type {number} */ part)=>{
            kept.set(part, bytes);
            return true;
        } });
    second.ready.take(first.ready.kept());
    for (const colours of [[1], [2, 3, 4], [5]])
    {
        colours.forEach(colour=>second.device.createRenderPipeline(second.asked(colour)));
        at += 20_000;
        t.mock.timers.tick(20_000);
    }
    assert.equal(second.ready.figures().kept, 5);
    assert.equal(kept.size, 3);
    const last = new TextDecoder().decode(kept.get(2));
    assert.match(last, /5\.0/, 'the fifth has its place under the limit');
});
