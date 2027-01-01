/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the table: commands made at random from a seed, given by the core in Rust and played
 * (`player.mjs`), call the GPU as the same commands called directly do; and every kind of object is
 * made of the description its words say. A command or a kind with no case here fails it.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { diceOf } from '../d3d10-core/random-shaders.fixture.js';
import { NAMES } from './names.mjs';
import { KIND, MADE_OUTSIDE } from './player.mjs';
import { probeOver } from './probe.fixture.js';

const MODULE = new WebAssembly.Module(readFileSync(new URL('./probe.wasm', import.meta.url)));

/** An object whose every method is written down, its arguments as they are at the call.
 * @param {string} name @param {any[][]} calls @returns {any} */
const recorder = (name, calls)=>new Proxy({ name }, { get: (target, method)=>{
    if (method === 'name' || typeof method === 'symbol' || method === 'then')
    {
        return Reflect.get(target, method);
    }
    return method === 'queue' ? recorder('queue', calls) : (/** @type {any[]} */ ...args)=>{
        calls.push([name, method, ...args.map(plain)]);
        return recorder(`${String(method)}#${calls.length}`, calls);
    };
} });
/** A value as it is now: an object of the GPU's by its name. @param {any} value @returns {any} */
function plain(value){
    return value === null || typeof value !== 'object' ? value
        : typeof value.name === 'string' ? `<${value.name}>`
            : value instanceof ArrayBuffer ? 'memory' : ArrayBuffer.isView(value)
                ? [.../** @type {any} */ (value)] : Array.isArray(value) ? value.map(plain)
                    : Object.fromEntries(Object.entries(value).filter(([, one])=>one !== undefined)
                        .map(([key, one])=>[key, plain(one)]));
}

const floatIn = new Float32Array(1);
/** @param {number} value */
const bits = value=>{
    floatIn[0] = value;
    return new Uint32Array(floatIn.buffer)[0];
};

/** The objects commands name: one made outside, under each number. */
const OBJECTS = 6;

/**
 * Every command, by its word: its words past that, and what it calls. `name`: an object's words.
 *
 * @param {import('../d3d10-core/random-shaders.fixture.js').Dice} dice
 */
function cases({ roll, once, pick, word }){
    /** @type {() => [number, string]} */
    const named = ()=>{
        const number = 1 + roll(OBJECTS);
        return [(number | MADE_OUTSIDE) >>> 0, `<object ${number}>`];
    };
    const some = (/** @type {number} */ count)=>Array.from({ length: count }, ()=>roll(1000));
    const floats = (/** @type {number} */ count)=>Array.from({ length: count },
        ()=>Math.fround(roll(1000) / 7));
    /** @type {() => [number[], any]} */
    const place = ()=>{
        const [number, texture] = named();
        const [mipLevel, x, y, z] = some(4);
        const aspect = roll(3);
        return [[number, mipLevel, x, y, z, aspect],
            { texture, mipLevel, origin: [x, y, z], aspect: NAMES.aspect[aspect] }];
    };
    /** @type {() => [number[], any]} */
    const rows = ()=>{
        const [offset, bytesPerRow, rowsPerImage] = some(3);
        return [[offset, bytesPerRow, rowsPerImage], { offset, bytesPerRow, rowsPerImage }];
    };
    /** Words as they are, and as arguments. @param {string} method @param {number} count */
    const plainly = (method, count)=>()=>{
        const words = some(count);
        return { words, call: [method, ...words] };
    };
    /** @param {string} method @param {number} count */
    const ofFloats = (method, count)=>()=>{
        const all = floats(count);
        return { words: all.map(bits), call: [method, ...all] };
    };
    /** An object, and then words. @param {string} method @param {number} count */
    const ofObject = (method, count = 0)=>()=>{
        const [number, object] = named();
        const words = some(count);
        return { words: [number, ...words], call: [method, object, ...words] };
    };
    const pass = ()=>{
        const [set, occlusionQuerySet] = once(2) ? [0, undefined] : named();
        /** @type {number[]} */
        const words = [set];
        const colours = Array.from({ length: roll(9) }, ()=>{
            if (once(4))
            {
                words.push(0, 0, 0, 0, 0, 0, 0, 0, 0);
                return null;
            }
            const [number, view] = named();
            const [other, resolveTarget] = once(2) ? [0, undefined] : named();
            const [load, store] = [roll(2), roll(2)];
            const [r, g, b, a] = floats(4);
            // A slice of a volume, one more than its number.
            const slice = roll(3);
            words.push(number, other, load, store, bits(r), bits(g), bits(b), bits(a), slice);
            return { view, ...resolveTarget ? { resolveTarget } : {},
                loadOp: ['load', 'clear'][load], storeOp: ['store', 'discard'][store],
                clearValue: { r, g, b, a }, ...slice ? { depthSlice: slice - 1 } : {} };
        });
        words.splice(1, 0, colours.length);
        const descriptor = { colorAttachments: colours,
            ...occlusionQuerySet ? { occlusionQuerySet } : {} };
        if (once(3))
        {
            words.push(0, 0, 0, 0, 0, 0, 0, 0, 0);
            return { words, call: ['beginRenderPass', descriptor] };
        }
        const [number, view] = named();
        /** An aspect not drawn into says no more than that. @param {string} aspect
         * @param {number} clear @param {number} sent  the same as its word */
        const part = (aspect, clear, sent)=>{
            const [is, load, store] = [roll(3), roll(2), roll(2)];
            words.push(is, ...is === 2 ? [load, store, sent] : [0, 0, 0]);
            return { [`${aspect}ReadOnly`]: is === 1, [`${aspect}ClearValue`]: is === 2 ? clear : 0,
                ...is === 2 ? { [`${aspect}LoadOp`]: ['load', 'clear'][load],
                    [`${aspect}StoreOp`]: ['store', 'discard'][store] } : {} };
        };
        words.push(number);
        const [depth] = floats(1);
        const stencil = roll(256);
        return { words, call: ['beginRenderPass', { ...descriptor, depthStencilAttachment: {
            view, ...part('depth', depth, bits(depth)), ...part('stencil', stencil, stencil) } }] };
    };
    const indexed = ()=>{
        const words = [...some(3), word(), roll(9)];
        return { words, call: ['drawIndexed', words[0], words[1], words[2], words[3] | 0,
            words[4]] };
    };
    const copies = ()=>{
        const [from, buffer] = named();
        const [lies, laid] = rows();
        const [at, placed] = place();
        const size = some(3);
        return { words: [from, ...lies, ...at, ...size], laid: { buffer, ...laid }, placed, size };
    };
    /** @type {Record<number, { on?: 'encoder', make: () => { words: number[], call: any[] } }>} */
    const all = {
        1: { on: 'encoder', make: pass },
        2: { make: plainly('end', 0) },
        3: { make: ofObject('setPipeline') },
        4: { make: ()=>{
            const [number, group] = named();
            const offsets = some(roll(5));
            const slot = roll(4);
            // The list is one of sixteen that is written over, and how many of it count.
            return { words: [slot, number, offsets.length, ...offsets],
                call: ['setBindGroup', slot, group, offsets, 0, offsets.length] };
        } },
        5: { make: ()=>{
            const [number, buffer] = named();
            const [slot, offset, bytes] = some(3);
            return { words: [slot, number, offset, bytes],
                call: ['setVertexBuffer', slot, buffer, offset, bytes] };
        } },
        6: { make: ()=>{
            const [number, buffer] = named();
            const [offset, bytes] = some(2);
            const format = 1 + roll(2);
            return { words: [number, format, offset, bytes],
                call: ['setIndexBuffer', buffer, NAMES.indexFormat[format], offset, bytes] };
        } },
        7: { make: ofFloats('setViewport', 6) },
        8: { make: plainly('setScissorRect', 4) },
        9: { make: ()=>{
            const [r, g, b, a] = floats(4);
            return { words: [r, g, b, a].map(bits), call: ['setBlendConstant', { r, g, b, a }] };
        } },
        10: { make: plainly('setStencilReference', 1) },
        11: { make: plainly('draw', 4) },
        12: { make: indexed },
        13: { make: ofObject('drawIndirect', 1) },
        14: { make: ofObject('drawIndexedIndirect', 1) },
        15: { make: plainly('beginOcclusionQuery', 1) },
        16: { make: plainly('endOcclusionQuery', 0) },
        17: { on: 'encoder', make: plainly('beginComputePass', 0) },
        18: { make: plainly('dispatchWorkgroups', 3) },
        19: { make: ofObject('dispatchWorkgroupsIndirect', 1) },
        20: { on: 'encoder', make: ()=>{
            const [from, source] = named();
            const [to, target] = named();
            const [start, at, bytes] = some(3);
            return { words: [from, start, to, at, bytes],
                call: ['copyBufferToBuffer', source, start, target, at, bytes] };
        } },
        21: { on: 'encoder', make: ()=>{
            const { words, laid, placed, size } = copies();
            return { words, call: ['copyBufferToTexture', laid, placed, size] };
        } },
        22: { on: 'encoder', make: ()=>{
            const { words, laid, placed, size } = copies();
            return { words, call: ['copyTextureToBuffer', placed, laid, size] };
        } },
        23: { on: 'encoder', make: ()=>{
            const [[from, source], [to, target]] = [place(), place()];
            const size = some(3);
            return { words: [...from, ...to, ...size],
                call: ['copyTextureToTexture', source, target, size] };
        } },
        24: { on: 'encoder', make: ()=>{
            const [[set, queries], [to, target]] = [named(), named()];
            const [first, count, at] = some(3);
            return { words: [set, first, count, to, at],
                call: ['resolveQuerySet', queries, first, count, target, at] };
        } },
        25: { on: 'encoder', make: ofObject('clearBuffer', 2) },
    };
    return { all, pick };
}

/** A probe whose device writes its calls down, and the objects its commands name. */
function opened(){
    /** @type {any[][]} */
    const calls = [];
    const over = probeOver(MODULE, recorder('device', calls));
    for (let number = 1; number <= OBJECTS; number++)
    {
        over.player.adopt(number, recorder(`object ${number}`, calls));
    }
    return { ...over, calls };
}

test('commands given by the core call the GPU as the same commands called directly', ()=>{
    const { give, calls } = opened();
    for (let seed = 1; seed <= 400; seed++)
    {
        const dice = diceOf(seed);
        const { all, pick } = cases(dice);
        const kinds = Object.keys(all).map(Number);
        // Every command once, in an order of the seed's, and some again.
        const order = [...kinds].sort(()=>dice.roll(3) - 1)
            .concat(Array.from({ length: dice.roll(30) }, ()=>pick(kinds)));
        /** @type {number[]} */
        const words = [];
        /** @type {any[][]} */
        const asked = [];
        // What is of a pass is asked of the last one begun.
        for (const command of [1, ...order])
        {
            const { on, make } = all[command];
            const made = make();
            words.push(command, ...made.words);
            asked.push([on ?? 'pass', ...made.call]);
        }
        calls.length = 0;
        give(words);
        const [begun, ...rest] = calls;
        assert.deepEqual(begun, ['device', 'createCommandEncoder']);
        assert.deepEqual(rest.splice(-2).map(([, method])=>method), ['finish', 'submit']);
        assert.deepEqual(rest.map(([on, method, ...args])=>[on.startsWith('createCommandEncoder')
            ? 'encoder' : 'pass', method, ...method === 'setBindGroup'
            ? [args[0], args[1], args[2].slice(0, args[4]), 0, args[4]] : args]), asked,
        `seed ${seed}`);
    }
});

test('a command there is none of is refused, naming it', ()=>{
    const { player, probe } = opened();
    const at = probe.reserve(1);
    new Uint32Array(probe.memory.buffer, at, 1)[0] = 26;
    assert.throws(()=>player.table.run(at, 1), /no command 26 at word/);
});

test('every kind of object is made of what its words say', ()=>{
    const { make, calls, player } = opened();
    /** @param {keyof typeof NAMES} list @param {string} name */
    const word = (list, name)=>{
        const at = /** @type {readonly string[]} */ (NAMES[list]).indexOf(name);
        assert.ok(at >= 0, `${list} has no ${name}`);
        return at;
    };
    const outside = (/** @type {number} */ number)=>(number | MADE_OUTSIDE) >>> 0;
    const face = ['less', 'zero', 'invert', 'keep'].map((name, at)=>
        word(at === 0 ? 'compare' : 'stencilOp', name));
    const faceMade = { compare: 'less', failOp: 'zero', depthFailOp: 'invert', passOp: 'keep' };
    /** @type {[number, number[], string, any][]} */
    const made = [
        [KIND.BUFFER, [64, 0x28], 'createBuffer', { size: 64, usage: 0x28 }],
        [KIND.TEXTURE, [word('format', 'bc7-rgba-unorm'), 2, 64, 32, 6, 3, 1, 6, 1,
            word('format', 'bc7-rgba-unorm-srgb')], 'createTexture', { format: 'bc7-rgba-unorm',
            dimension: '2d', size: [64, 32, 6], mipLevelCount: 3, sampleCount: 1, usage: 6,
            viewFormats: ['bc7-rgba-unorm-srgb'] }],
        [KIND.VIEW, [outside(1), 0, word('viewDimension', 'cube'), 1, 2, 6, 6,
            word('aspect', 'depth-only')], 'createView', { dimension: 'cube', baseMipLevel: 1,
            mipLevelCount: 2, baseArrayLayer: 6, arrayLayerCount: 6, aspect: 'depth-only' }],
        [KIND.SAMPLER, [1, 0, 2, 1, 0, 1, bits(0.5), bits(8), word('compare', 'less'), 4],
            'createSampler', { addressModeU: 'repeat', addressModeV: 'clamp-to-edge',
                addressModeW: 'mirror-repeat', magFilter: 'linear', minFilter: 'nearest',
                mipmapFilter: 'linear', lodMinClamp: 0.5, lodMaxClamp: 8, compare: 'less',
                maxAnisotropy: 4 }],
        [KIND.LAYOUT, [4, 0, 1, 0, 0, 16, 1, 1, 2, 1, 2, 1, word('format', 'r32uint'), 2, 2, 2, 2,
            1, 1, 3, 2, 3, 2, 0, 0], 'createBindGroupLayout', { entries: [
            { binding: 0, visibility: 1, buffer: { type: 'uniform', minBindingSize: 16,
                hasDynamicOffset: true } },
            { binding: 1, visibility: 2, storageTexture: { access: 'read-write',
                viewDimension: '2d', format: 'r32uint' } },
            { binding: 2, visibility: 2, texture: { sampleType: 'depth', viewDimension: '2d',
                multisampled: true } },
            { binding: 3, visibility: 2, sampler: { type: 'comparison' } }] }],
        [KIND.PIPELINE, [1, outside(1), outside(2), outside(3), 1, 20, 1, 1, 4, 8,
            word('vertexFormat', 'unorm8x4-bgra'), 2, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            word('format', 'rgba8unorm'), 7, 1, 4, 1, 1, 0, 4, 5,
            word('topology', 'triangle-strip'), 1, word('cull', 'back'), 1, 1,
            word('format', 'depth24plus-stencil8'), 1, word('compare', 'less-equal'), ...face,
            ...face, 255, 15, -3 >>> 0, bits(1.5), bits(0.25), 4, 0xffff, 1],
        'createRenderPipeline', { vertex: { module: '<object 2>', buffers: [{ arrayStride: 20,
            stepMode: 'instance', attributes: [{ shaderLocation: 4, offset: 8,
                format: 'unorm8x4-bgra' }] }] },
        fragment: { module: '<object 3>', targets: [null, { format: 'rgba8unorm', writeMask: 7,
            blend: { color: { operation: 'max', srcFactor: 'one', dstFactor: 'one' },
                alpha: { operation: 'add', srcFactor: 'src-alpha',
                    dstFactor: 'one-minus-src-alpha' } } }] },
        primitive: { topology: 'triangle-strip', stripIndexFormat: 'uint16', cullMode: 'back',
            frontFace: 'ccw', unclippedDepth: true },
        depthStencil: { format: 'depth24plus-stencil8', depthWriteEnabled: true,
            depthCompare: 'less-equal', stencilFront: faceMade, stencilBack: faceMade,
            stencilReadMask: 255, stencilWriteMask: 15, depthBias: -3, depthBiasSlopeScale: 1.5,
            depthBiasClamp: 0.25 },
        multisample: { count: 4, mask: 0xffff, alphaToCoverageEnabled: true } }],
        [KIND.COMPUTE, [1, outside(1), outside(2)], 'createComputePipeline',
            { compute: { module: '<object 2>' } }],
        [KIND.GROUP, [outside(1), 3, 0, 1, outside(2), 256, 16, 1, 1, outside(3), 0, 0, 2, 0,
            outside(4), 0, 0], 'createBindGroup', { layout: '<object 1>', entries: [
            { binding: 0, resource: { buffer: '<object 2>', offset: 256, size: 16 } },
            { binding: 1, resource: { buffer: '<object 3>', offset: 0 } },
            { binding: 2, resource: '<object 4>' }] }],
        [KIND.COUNTS, [32], 'createQuerySet', { type: 'occlusion', count: 32 }],
    ];
    made.forEach(([kind, words, method, descriptor], at)=>{
        make(kind, 10 + at, words);
        const [, asked, { layout, ...said }] = /** @type {any[]} */ (calls.at(-1));
        assert.equal(asked, method);
        // A pipeline's layout is made just before it, of the groups' it names.
        assert.deepEqual(method.endsWith('Pipeline') ? said
            : { ...layout ? { layout } : {}, ...said }, descriptor, method);
        assert.ok(player.named(10 + at), `${method} is kept by its number`);
    });
    // A shader is a text where it lies: the triangle makes one.
    assert.deepEqual([...made.map(([kind])=>kind), KIND.SHADER].sort((a, b)=>a - b),
        Object.values(KIND));
});

test('the names of both sides are the same, by their places', ()=>{
    const { probe } = opened();
    const at = probe.names();
    const [text, bytes] = new Uint32Array(probe.memory.buffer, at, 2);
    const lists = new TextDecoder().decode(new Uint8Array(probe.memory.buffer, text, bytes))
        .trimEnd().split('\n').map(line=>line.split(' '));
    assert.deepEqual(Object.fromEntries(lists.map(([list, ...names])=>
        [list[0].toLowerCase() + list.slice(1), names])), NAMES);
});

test('a triangle is drawn from the table alone, and what is let go of is destroyed', ()=>{
    const { probe, calls, player } = opened();
    probe.triangle(MADE_OUTSIDE + 1, MADE_OUTSIDE + 2, MADE_OUTSIDE + 3, 64);
    assert.deepEqual(calls.map(([, method])=>method), ['createBuffer', 'createBuffer',
        'writeBuffer', 'writeBuffer', 'createShaderModule', 'createBindGroupLayout',
        'createPipelineLayout', 'createRenderPipeline', 'createBindGroup', 'createCommandEncoder',
        'beginRenderPass', 'setPipeline', 'setBindGroup', 'setVertexBuffer', 'setViewport', 'draw',
        'end', 'copyTextureToBuffer', 'finish', 'submit']);
    const said = (/** @type {string} */ method)=>calls.find(one=>one[1] === method)?.[2];
    const { layout, ...pipeline } = said('createRenderPipeline');
    assert.match(layout, /^<createPipelineLayout/);
    assert.deepEqual(pipeline, {
        vertex: { module: pipeline.vertex.module, buffers: [{ arrayStride: 24, stepMode: 'vertex',
            attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' },
                { shaderLocation: 1, offset: 8, format: 'float32x4' }] }] },
        fragment: { module: pipeline.vertex.module,
            targets: [{ format: 'rgba8unorm', writeMask: 15 }] },
        primitive: { topology: 'triangle-list', cullMode: 'none', frontFace: 'cw',
            unclippedDepth: false },
        multisample: { count: 1, mask: 0xffffffff, alphaToCoverageEnabled: false } });
    assert.deepEqual(said('createBindGroupLayout').entries, [{ binding: 0, visibility: 1,
        buffer: { type: 'uniform', minBindingSize: 16, hasDynamicOffset: true } }]);
    assert.deepEqual(said('createBindGroup').entries.map((/** @type {any} */ one)=>
        [one.binding, one.resource.offset, one.resource.size]), [[0, 0, 16]]);
    probe.let_go(1);
    assert.equal(calls.at(-1)?.[1], 'destroy');
    assert.equal(player.named(1), undefined);
});

/** A probe over a device that answers when it is told to, and what the core was told. */
function answering(){
    /** @type {{ descriptor: any, made: (object: any) => void, refused: (why: Error) => void }[]} */
    const asked = [];
    const bytes = Uint8Array.from({ length: 32 }, (_, at)=>at);
    const map = { asked: /** @type {any[]} */ ([]), open: false, refuse: false };
    const device = { createPipelineLayout: ()=>({}),
        createRenderPipelineAsync: (/** @type {any} */ descriptor)=>new Promise((made, refused)=>
            void asked.push({ descriptor, made, refused })),
        createBuffer: ()=>({
            mapAsync: async(/** @type {any[]} */ ...args)=>{
                map.asked.push(args);
                if (map.refuse)
                {
                    throw new Error('lost');
                }
                map.open = true;
            },
            getMappedRange: (/** @type {number} */ from, /** @type {number} */ count)=>
                bytes.slice(from, from + count).buffer,
            unmap: ()=>{
                map.open = false;
            },
        }) };
    /** @type {any[]} */
    const shown = [];
    const over = probeOver(MODULE, device, image=>shown.push(image));
    return { ...over, asked, shown, map,
        /** What the core was told as done: kind, number, whether it was. */
        told: ()=>{
            const at = over.probe.told();
            const count = new Uint32Array(over.probe.memory.buffer, at, 1)[0];
            return [...new Uint32Array(over.probe.memory.buffer, at + 4, count * 3)];
        } };
}
/** A pipeline of nothing but its two shaders, in words. */
const BARE = [0, MADE_OUTSIDE + 1, 0, 0, 0, 3, 0, 0, 0, 0, ...Array(16).fill(0), 1, 15, 0];
const turn = ()=>new Promise(resolve=>setImmediate(resolve));

test('a pipeline compiled aside is there when the core is told, and a refused one never', async()=>{
    const { compile, asked, told, player } = answering();
    compile(KIND.PIPELINE, 5, BARE);
    compile(KIND.PIPELINE, 6, BARE);
    assert.equal(asked.length, 2, 'both are asked for before either is there');
    await turn();
    assert.deepEqual([told(), player.named(5)], [[], undefined]);
    asked[1].refused(new Error('no'));
    await turn();
    assert.deepEqual([told(), player.named(6)], [[KIND.PIPELINE, 6, 0], undefined]);
    asked[0].made('pipeline');
    await turn();
    assert.deepEqual([told().slice(3), player.named(5)], [[KIND.PIPELINE, 5, 1], 'pipeline']);
});

test('bytes read back lie where the core asked for them, and it is told', async()=>{
    const { make, probe, told, map } = answering();
    make(KIND.BUFFER, 3, [32, 9]);
    const at = probe.read_back(3, 8, 16);
    await turn();
    assert.deepEqual(map, { asked: [[1, 8, 16]], open: false, refuse: false });
    assert.deepEqual([...new Uint8Array(probe.memory.buffer, at, 16)],
        Array.from({ length: 16 }, (_, k)=>k + 8));
    assert.deepEqual(told(), [KIND.BUFFER, 3, 1]);
    map.refuse = true;
    probe.read_back(3, 0, 8);
    await turn();
    assert.deepEqual(told().slice(3), [KIND.BUFFER, 3, 0], 'a loss is told too');
});

test('a picture is shown as the core asks', ()=>{
    const { player, probe, shown } = answering();
    probe.show_picture(player.adopt(4, 'picture'));
    assert.deepEqual(shown, ['picture']);
});
