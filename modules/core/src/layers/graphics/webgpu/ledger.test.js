/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { GPU_HOLDERS, describeHeld, holderOf, textureBytes, trackDevice, uploadKindOf }
    from './ledger.js';

/** Buffers and textures that keep nothing but how they were made. */
const bare = ()=>/** @type {any} */ ({
    createBuffer: (/** @type {any} */ descriptor)=>({ descriptor, destroy(){} }),
    createTexture: (/** @type {any} */ descriptor)=>({ descriptor, destroy(){} }),
});

test('a texture weighs its texels at every level, a compressed one by whole blocks', ()=>{
    /** @param {any} descriptor @param {number} bytes @param {string} [why] */
    const weighs = (descriptor, bytes, why)=>assert.equal(textureBytes(descriptor), bytes, why);
    weighs({ size: [256, 256], format: 'rgba8unorm' }, 256 * 256 * 4);
    // 256 + 64 + 16 + 4 + 1 texels: every level.
    weighs({ size: { width: 16, height: 16 }, format: 'rgba8unorm', mipLevelCount: 5 },
        (256 + 64 + 16 + 4 + 1) * 4);
    weighs({ size: [4, 4], format: 'bc1-rgba-unorm', mipLevelCount: 3 }, 3 * 8,
        'a 1x1 level is still a whole block');
    weighs({ size: [8, 8], format: 'astc-4x4-unorm' }, 64);
    weighs({ size: [13, 10], format: 'astc-6x5-unorm-srgb' }, 3 * 2 * 16, 'by its own footprint');
    weighs({ size: [8, 8, 6], format: 'r8unorm' }, 8 * 8 * 6, 'six layers');
    weighs({ size: [8, 8], format: 'depth24plus', sampleCount: 4 }, 8 * 8 * 4 * 4);
    weighs({ size: [8], format: 'r8unorm' }, 8, 'a sequence may stop at the width');
    weighs({ size: [8, 8, 8], dimension: '3d', format: 'r8unorm', mipLevelCount: 4 },
        512 + 64 + 8 + 1, 'a volume halves in depth too');
});

test('every texture format WebGPU has is weighed, and an unknown one is an error', ()=>{
    const formats = ['r8unorm', 'r8snorm', 'r8uint', 'r8sint', 'r16unorm', 'r16snorm', 'r16uint',
        'r16sint', 'r16float', 'rg8unorm', 'rg8snorm', 'rg8uint', 'rg8sint', 'r32uint', 'r32sint',
        'r32float', 'rg16unorm', 'rg16snorm', 'rg16uint', 'rg16sint', 'rg16float', 'rgba8unorm',
        'rgba8unorm-srgb', 'rgba8snorm', 'rgba8uint', 'rgba8sint', 'bgra8unorm', 'bgra8unorm-srgb',
        'rgb9e5ufloat', 'rgb10a2uint', 'rgb10a2unorm', 'rg11b10ufloat', 'rg32uint', 'rg32sint',
        'rg32float', 'rgba16unorm', 'rgba16snorm', 'rgba16uint', 'rgba16sint', 'rgba16float',
        'rgba32uint', 'rgba32sint', 'rgba32float', 'stencil8', 'depth16unorm', 'depth24plus',
        'depth24plus-stencil8', 'depth32float', 'depth32float-stencil8', 'bc1-rgba-unorm',
        'bc1-rgba-unorm-srgb', 'bc2-rgba-unorm', 'bc2-rgba-unorm-srgb', 'bc3-rgba-unorm',
        'bc3-rgba-unorm-srgb', 'bc4-r-unorm', 'bc4-r-snorm', 'bc5-rg-unorm', 'bc5-rg-snorm',
        'bc6h-rgb-ufloat', 'bc6h-rgb-float', 'bc7-rgba-unorm', 'bc7-rgba-unorm-srgb',
        'etc2-rgb8unorm', 'etc2-rgb8unorm-srgb', 'etc2-rgb8a1unorm', 'etc2-rgb8a1unorm-srgb',
        'etc2-rgba8unorm', 'etc2-rgba8unorm-srgb', 'eac-r11unorm', 'eac-r11snorm', 'eac-rg11unorm',
        'eac-rg11snorm', ...['4x4', '5x4', '5x5', '6x5', '6x6', '8x5', '8x6', '8x8', '10x5', '10x6',
            '10x8', '10x10', '12x10', '12x12'].flatMap(block=>
            [`astc-${block}-unorm`, `astc-${block}-unorm-srgb`])];
    for (const format of formats)
    {
        assert.ok(textureBytes({ size: [1, 1], format }) > 0, format);
    }
    assert.throws(()=>textureBytes({ size: [2, 2], format: 'r8-something' }), /r8-something/);
    const device = bare();
    trackDevice(device);
    assert.throws(()=>device.createTexture({ size: [2, 2], format: 'r8-something' }),
        /r8-something/);
});

test('the ledger says what is alive, what it came to at most and what was made', ()=>{
    const device = bare();
    const ledger = trackDevice(device);
    const vertices = device.createBuffer({ label: 'vertices', size: 1 << 20, usage: 0x20 });
    device.createBuffer({ label: 'vertices', size: 1 << 20, usage: 0x20 });
    device.createBuffer({ size: 64, usage: 0x40 });
    const target = device.createTexture({ label: 'target', size: [1024, 1024], usage: 0x10,
        format: 'rgba8unorm' });
    let held = ledger.diagnostics();
    assert.deepEqual(held.buffers, { count: 3, bytes: 2 * (1 << 20) + 64 });
    assert.deepEqual(held.textures, { count: 1, bytes: 4 << 20 });
    assert.deepEqual(held.live, { count: 4, bytes: 6 * (1 << 20) + 64 });
    assert.equal(held.heaviestBuffers[0], 'vertices: 2 2.0 MB');
    assert.equal(held.heaviestBuffers[1], 'usage 0x40: 1 0.0 MB', 'an unlabelled one by its usage');

    vertices.destroy();
    vertices.destroy();
    target.destroy();
    held = ledger.diagnostics();
    assert.deepEqual(held.live, { count: 2, bytes: (1 << 20) + 64 },
        'destroyed once, counted once');
    assert.deepEqual(held.textures, { count: 0, bytes: 0 });
    assert.equal(held.peakBytes, 6 * (1 << 20) + 64);
    assert.deepEqual(held.made, { buffers: 3, bufferBytes: 2 * (1 << 20) + 64, textures: 1,
        textureBytes: 4 << 20 });
    assert.deepEqual(held.holders.buffer, { count: 2, bytes: (1 << 20) + 64,
        peakBytes: 2 * (1 << 20) + 64 });
    assert.deepEqual(held.holders['render target'], { count: 0, bytes: 0, peakBytes: 4 << 20 },
        'one that is gone keeps what it came to');
});

test('a device has one ledger, however many machines of a run ask for it', ()=>{
    const device = bare();
    const ledger = trackDevice(device);
    assert.equal(trackDevice(device), ledger);
    device.createBuffer({ size: 64, usage: 0x40 });
    assert.equal(ledger.diagnostics().live.bytes, 64, 'and counts each object once');
});

test('what holds an object is told by its label, else by what it is used for', ()=>{
    const cases = /** @type {[typeof GPU_HOLDERS[number], any][]} */ ([
        ['guest texture', { label: 'texture', format: 'rgba8unorm', usage: 0x07 }],
        ['guest texture', { label: 'gl-texture:7', format: 'rgba8unorm', usage: 0x17 }],
        ['guest texture', { label: 'd3d10:texture2d:rgba8unorm', format: 'rgba8unorm',
            usage: 0x07 }],
        ['render target', { label: 'd3d10:texture2d:rgba8unorm', format: 'rgba8unorm',
            usage: 0x17 }],
        ['render target', { label: 'depth', format: 'depth24plus', usage: 0x10 }],
        ['swap chain', { label: 'swapchain[1]', format: 'bgra8unorm', usage: 0x10 }],
        ['swap chain', { label: 'gl-window-second', format: 'rgba8unorm', usage: 0x15 }],
        ['swap chain', { label: 'gl-shown[0]', format: 'bgra8unorm', usage: 0x15 }],
        ['swap chain', { label: 'd3d10:back-buffer', format: 'bgra8unorm', usage: 0x15 }],
        ['swap chain', { label: 'layer of process 3', format: 'bgra8unorm', usage: 0x07 }],
        ['stand-in', { label: 'placeholder:cube', format: 'rgba8unorm', usage: 0x06 }],
        ['stand-in', { label: 'depth-stand-in', format: 'depth24plus', usage: 0x10 }],
        ['stand-in', { label: 'd3d10:blind:4x4', format: 'r8unorm', usage: 0x10 }],
        ['stand-in', { label: 'd3d10:unbound-constants#0', size: 16, usage: 0x48 }],
        ['uniform ring', { label: 'uniforms#2', size: 16, usage: 0x4c }],
        ['staging', { label: 'staging:bc1', size: 16, usage: 0x0c }],
        ['staging', { label: 'snapshot', size: 16, usage: 0x09 }],
        ['buffer', { label: 'vertices#0', size: 16, usage: 0x28 }],
    ]);
    for (const [holder, descriptor] of cases)
    {
        assert.equal(holderOf(descriptor), holder, descriptor.label);
        assert.ok(GPU_HOLDERS.includes(holder));
    }
});

test('an object let go of without destroy is named once it is collected', async()=>{
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc');
    const device = bare();
    const ledger = trackDevice(device);
    (()=>{
        device.createTexture({ label: 'forgotten#1', size: [512, 512], format: 'rgba8unorm' });
        device.createBuffer({ label: 'kept', size: 64, usage: 0x20 }).destroy();
    })();
    for (let turn = 0; turn < 50 && ledger.diagnostics().live.count > 0; turn++)
    {
        await new Promise(resolve=>setTimeout(resolve, 0));
        collect();
    }
    const held = ledger.diagnostics();
    assert.deepEqual(held.live, { count: 0, bytes: 0 });
    assert.deepEqual(held.droppedWithoutDestroy, { count: 1, bytes: 1 << 20,
        kinds: ['forgotten#N: 1 1.0 MB'] });
});

test('the ledger weighs labels by kind, their numbers taken out', ()=>{
    const device = bare();
    const ledger = trackDevice(device);
    for (const size of [1 << 20, 3 << 19, 1 << 21])
    {
        device.createBuffer({ label: `d3d10:buffer#${size}#0`, size, usage: 0x20 });
    }
    device.createBuffer({ label: 'd3d10:buffer#65536#1', size: 65536, usage: 0x20 });
    device.createBuffer({ label: 'uniforms#0', size: 1 << 22, usage: 0x40 });
    const held = ledger.diagnostics();
    assert.deepEqual(held.heaviestBufferKinds, ['d3d10:buffer#N#N: 4 4.6 MB',
        'uniforms#N: 1 4.0 MB']);
    assert.equal(held.heaviestBuffers[0], 'uniforms#0: 1 4.0 MB', 'by label as before');
});

test('textures are weighed by the format asked for beside the one they lie in, and by shape', ()=>{
    const device = bare();
    const ledger = trackDevice(device);
    const make = (/** @type {string | undefined} */ asked, /** @type {string} */ format,
        /** @type {number} */ side, levels = 1)=>device.createTexture({ label: `t:${side}`, asked,
        format, size: { width: side, height: side, depthOrArrayLayers: 1 },
        mipLevelCount: levels, usage: 4 });
    make('gl 0x83f1', 'rgba8unorm', 512);
    const gone = make('gl 0x83f1', 'rgba8unorm', 256);
    make('gl 0x83f1 in blocks', 'bc1-rgba-unorm', 512);
    make(undefined, 'rgba8unorm', 512);
    assert.deepEqual(ledger.diagnostics().textureFormats, ['gl 0x83f1 > rgba8unorm: 2 1.3 MB',
        ' > rgba8unorm: 1 1.0 MB', 'gl 0x83f1 in blocks > bc1-rgba-unorm: 1 0.1 MB']);
    gone.destroy();
    const { textureFormats, heaviestShapes } = ledger.diagnostics();
    assert.equal(textureFormats[0], 'gl 0x83f1 > rgba8unorm: 1 1.0 MB');
    assert.ok(heaviestShapes.includes('gl 0x83f1 > rgba8unorm 512x512m1: 1 1.0 MB'));
});

test('the ledger keeps the last things the device was asked to make, shaders among them', ()=>{
    /** @type {any} */
    const device = {
        ...bare(),
        createShaderModule: (/** @type {any} */ descriptor)=>({ descriptor }),
        createComputePipelineAsync: async(/** @type {any} */ descriptor)=>({ descriptor }),
    };
    const ledger = trackDevice(device);
    device.createShaderModule({ label: 'd3d10:gs#7', code: 'x'.repeat(1234) });
    device.createComputePipelineAsync({ label: 'gs#7' });
    device.createTexture({ label: 'target', size: [1024, 1024], format: 'rgba8unorm' });
    for (let i = 0; i < 20; i++)
    {
        device.createBuffer({ label: `frame-small#${i}`, size: 64 });
    }
    assert.deepEqual(ledger.recent(), ['ShaderModule d3d10:gs#7 (1234 chars)',
        'ComputePipelineAsync gs#7', 'texture target (rgba8unorm 4194304 bytes)'],
    'a frame\'s small buffers do not push them out');
    for (let i = 0; i < 20; i++)
    {
        device.createShaderModule({ label: `s${i}`, code: '' });
    }
    assert.equal(ledger.recent().filter(made=>made.startsWith('ShaderModule')).length, 12,
        'the last twelve of each kind');
});

test('the bytes held are kept as things come and go, the sums of the labels', ()=>{
    const device = bare();
    const ledger = trackDevice(device);
    const buffer = device.createBuffer({ size: 100, usage: 0x20, label: 'a' });
    device.createBuffer({ size: 28, usage: 0x20 });
    const texture = device.createTexture({ size: [8, 8], format: 'rgba8unorm', usage: 4 });
    const same = ()=>{
        const { buffers, textures } = ledger.diagnostics();
        assert.deepEqual([...ledger.held], [buffers.bytes, textures.bytes]);
    };
    assert.deepEqual([...ledger.held], [128, 256]);
    same();
    buffer.destroy();
    buffer.destroy();
    texture.destroy();
    assert.deepEqual([...ledger.held], [28, 0], 'once, though destroyed twice');
    same();
});

test('what has no destroy() is counted as made, and as alive until the collector takes it',
    async()=>{
        setFlagsFromString('--expose-gc');
        const collect = runInNewContext('gc');
        const device = Object.assign(bare(), {
            createTexture: ()=>({ destroy(){}, createView: ()=>({}) }),
            createBindGroup: ()=>({}),
            createRenderPipelineAsync: async()=>({}),
        });
        const ledger = trackDevice(device);
        /** @type {any[]} */
        const kept = [];
        const texture = device.createTexture({ size: [4, 4], format: 'rgba8unorm', usage: 4 });
        // Made apart, so that no frame of this function's still holds them.
        (()=>{
            for (let k = 0; k < 50; k++)
            {
                const made = [device.createBindGroup({ layout: {}, entries: [] }),
                    texture.createView()];
                if (k < 5)
                {
                    kept.push(made);
                }
            }
        })();
        await device.createRenderPipelineAsync({ layout: {}, vertex: { module: {}, buffers: [] } });
        const now = ()=>ledger.diagnostics().byCollector;
        assert.deepEqual([now()['bind group'].made, now().view.made, now().pipeline.made],
            [50, 50, 1]);
        for (let look = 0; look < 50 && now()['bind group'].alive > 5; look++)
        {
            collect();
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        assert.equal(now()['bind group'].alive, 5);
        assert.equal(now().view.alive, 5);
        assert.equal(kept.length, 5);
    });

for (const named of [true, false])
{
    test('what is large and alive is destroyed at once, the largest first,'
        + ` ${named ? 'named' : 'unnamed'}`, ()=>{
        /** @type {string[]} */
        const gone = [];
        const made = (/** @type {any} */ { label })=>({ destroy: ()=>void gone.push(label) });
        const { device, held, destroyAll } = trackDevice({ createBuffer: made,
            createTexture: made }, named);
        const texture = (/** @type {number} */ side, /** @type {string} */ label)=>
            device.createTexture({ size: [side, side], format: 'rgba8unorm', usage: 4, label });
        const buffer = (/** @type {number} */ size, /** @type {string} */ label)=>
            device.createBuffer({ size, usage: 8, label });
        const before = texture(128, 'let go of before');
        const kept = [buffer(1 << 14, 'small'), texture(512, 'large'), buffer(1 << 18, 'middle'),
            buffer(64, 'a frame\'s')];
        before.destroy();
        // Its place is another's now.
        kept.push(texture(100, 'later'));
        gone.length = 0;
        assert.equal(destroyAll(), 4);
        assert.deepEqual(gone.slice(0, 1), ['large']);
        assert.deepEqual(gone.slice().sort(), ['large', 'later', 'middle', 'small']);
        assert.equal(gone.at(-1), 'small');
        assert.deepEqual([...held], [64, 0], 'the small goes with the device');
        assert.equal(destroyAll(), 0);
    });
}

test('one let go of without destroy() is the collector\'s, whatever the list of those alive',
    async()=>{
        setFlagsFromString('--expose-gc');
        const collect = runInNewContext('gc');
        const { device, destroyAll } = trackDevice({ createBuffer: ()=>({ destroy(){} }),
            createTexture: ()=>({ destroy(){} }) }, false);
        for (let k = 0; k < 3000; k++)
        {
            device.createBuffer({ size: 1 << 16, usage: 8 });
        }
        for (let look = 0; look < 50; look++)
        {
            collect();
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        const kept = device.createBuffer({ size: 1 << 16, usage: 8 });
        assert.ok(destroyAll() < 100, 'they were taken');
        assert.ok(kept);
    });

test('a ledger that names nothing keeps the bytes and the counts, and makes nothing for an object',
    async()=>{
        const shared = { size: 64, usage: 0x8, label: 'one' };
        const fake = { createBuffer: ()=>({ destroy(){} }), createTexture: ()=>({ destroy(){} }) };
        const { device, held, diagnostics } = trackDevice(fake, false);
        const buffer = device.createBuffer(shared);
        const texture = device.createTexture({ size: [4, 4], format: 'rgba8unorm', usage: 4 });
        assert.deepEqual([...held], [64, 64]);
        buffer.destroy();
        buffer.destroy();
        assert.deepEqual([...held], [0, 64], 'destroyed twice, taken off once');
        texture.destroy();
        assert.deepEqual([...held], [0, 0]);
        const said = diagnostics();
        assert.match(said.names, /not measured/);
        assert.deepEqual([said.buffers, said.textures, said.made.buffers],
            [{ count: 0, bytes: 0 }, { count: 0, bytes: 0 }, 1]);
        const plain = { createBuffer: ()=>({ destroy(){} }), createTexture: ()=>({}) };
        const own = await bytesPerCall(()=>plain.createBuffer().destroy());
        const counted = await bytesPerCall(()=>device.createBuffer(shared).destroy());
        assert.ok(counted - own < 80, `${counted - own} bytes an object beside its own`);
    });

test('what goes to the queue is counted by its buffer\'s use, in bytes whatever the array', ()=>{
    /** @type {any[][]} */
    const passed = [];
    const queue = /** @type {any} */ ({ submit: ()=>{},
        writeBuffer: (/** @type {any[]} */ ...args)=>passed.push(args.slice(1)),
        writeTexture: (/** @type {any[]} */ ...args)=>passed.push(args.slice(1)) });
    const device = Object.assign(bare(), { queue });
    const ledger = trackDevice(device, true);
    const [COPY, INDEX, VERTEX, UNIFORM, STORAGE] = [0x8, 0x10, 0x20, 0x40, 0x80];
    const kinds = /** @type {[number, string][]} */ ([[UNIFORM, 'uniforms'], [STORAGE, 'uniforms'],
        [INDEX, 'indices'], [VERTEX, 'vertices'], [VERTEX | INDEX, 'buffer objects'],
        [VERTEX | INDEX | UNIFORM | STORAGE, 'buffer objects'],
        [VERTEX | INDEX | UNIFORM, 'shared'], [0, 'staging']]);
    for (const [usage, kind] of kinds)
    {
        assert.equal(uploadKindOf(usage | COPY), kind);
    }
    const buffer = device.createBuffer({ size: 64, usage: INDEX | COPY });
    const words = new Uint32Array(8);
    queue.writeBuffer(buffer, 4, words);
    queue.writeBuffer(buffer, 4, words, 2);
    queue.writeBuffer(buffer, 4, words, 2, 3);
    queue.writeBuffer(buffer, 4, words.buffer, 8, 12);
    assert.deepEqual(passed.map(args=>args.slice(2)), [[0], [2], [2, 3], [8, 12]],
        'each passed on as it came');
    device.createBuffer({ size: 256, usage: 0x4, mappedAtCreation: true });
    queue.writeTexture({ texture: { format: 'bc1-rgba-unorm' } }, words, {}, [8, 8]);
    queue.submit([]);
    const { sentByKind: uploads } = ledger.diagnostics();
    assert.deepEqual([uploads.indices, uploads.mapped, uploads.textures, uploads.submits],
        [{ calls: 4, bytes: 32 + 24 + 12 + 12 }, { calls: 1, bytes: 256 },
            { calls: 1, bytes: 32 }, 1]);
    assert.equal(uploads.uniforms.calls, 0);

    const shipped = Object.assign(bare(), { queue: { writeBuffer: queue.writeBuffer } });
    const { writeBuffer } = shipped.queue;
    trackDevice(shipped, false);
    assert.equal(shipped.queue.writeBuffer, writeBuffer, 'a shipped bundle counts none');
});

test('a shipped bundle\'s sums are the named ones to the byte, by holder, format, shape and kind of'
    + ' buffer, whatever was destroyed since', ()=>{
    let seed = 7;
    const next = (/** @type {number} */ below)=>{
        seed = Math.imul(seed, 1103515245) + 12345 >>> 0;
        return (seed >>> 8) % below;
    };
    const ledgers = [true, false].map(named=>trackDevice({
        createBuffer: ()=>({ destroy(){} }), createTexture: ()=>({ destroy(){} }) }, named));
    /** @type {{ made: any[], bytes: number }[]} */
    const live = [];
    for (let step = 0; step < 600; step++)
    {
        if (live.length > 0 && next(3) === 0)
        {
            const [gone] = live.splice(next(live.length), 1);
            // Twice, as WebGPU allows.
            gone.made.forEach(one=>[one, one].forEach(each=>each.destroy()));
            continue;
        }
        const texture = next(2) === 0;
        const size = [1 << next(6), 1 << next(6)];
        const descriptor = texture ? { size, mipLevelCount: 1 + next(2),
            format: ['rgba8unorm', 'bgra8unorm', 'depth24plus-stencil8'][next(3)],
            asked: ['DXT1', 'A8R8G8B8', undefined][next(3)], usage: next(2) ? 0x14 : 0x4,
            label: [undefined, `gl-texture:${step}`, 'back-buffer'][next(3)] }
            : { size: 4 * (1 + next(500)), usage: [0x28, 0x8, 0x48][next(3)],
                label: [undefined, `uniforms#${step}`, 'gl-kept-client-range'][next(3)] };
        live.push({ made: ledgers.map(({ device })=>(texture ? device.createTexture(descriptor)
            : device.createBuffer(descriptor))),
        bytes: texture ? textureBytes(descriptor) : /** @type {number} */ (descriptor.size) });
    }
    const [named, shipped] = ledgers.map(ledger=>ledger.diagnostics());
    for (const kind of ['buffers', 'textures', 'holders', 'peakBytes', 'made'])
    {
        assert.deepEqual(shipped[kind], named[kind], kind);
    }
    assert.equal(shipped.buffers.bytes + shipped.textures.bytes,
        live.reduce((sum, { bytes })=>sum + bytes, 0), 'what is alive, to the byte');
    for (const list of ['textureFormats', 'heaviestShapes'])
    {
        assert.deepEqual([...shipped[list]].sort(), [...named[list]].sort(), list);
    }
    assert.ok(shipped.heaviestBufferKinds.some((/** @type {string} */ line)=>
        line.startsWith('uniforms: ')), shipped.heaviestBufferKinds.join());
    const line = describeHeld(shipped) ?? '';
    assert.match(line, /^\d+ textures [\d.]+ MB, \d+ buffers [\d.]+ MB, at most [\d.]+ MB; held by: /);
    assert.match(line, /formats: .*DXT1 > rgba8unorm: \d+ \d+\.\d MB/);
    assert.equal(describeHeld(null), null);
});
