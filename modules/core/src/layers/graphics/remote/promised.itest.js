/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a Direct3D 10 or 11 device says it supports is drawn: each format, asked of by
 * CheckFormatSupport, is used for everything it was promised for, as the product has it - recorded,
 * and played by the core in Rust - and nothing is lost, refused by the GPU or drawn by nobody.
 * Held to what Direct3D promises and not to another renderer, which may lack the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { DXGI_FORMAT, FORMAT_INFO, FORMAT_KIND, S_OK } from '../d3d10/constants.js';
import { SHADER_KIND } from '../d3d10/dxbc.js';
import { assemble, dclThreadGroup, dclUavTyped, lu, ret, storeUavTyped, u } from
    '../d3d10/shader-fixtures.js';
import { RESOURCE_DIMENSION, RETURN_TYPE } from '../d3d10/sm4.js';
import { compileShader4 } from '../d3dcompiler/compile.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { machineHere } from './drawn-here.fixture.js';

/** D3D10_FORMAT_SUPPORT's. */
const CAN = { BUFFER: 1, VERTEX: 2, INDEX: 4, TEXTURE1D: 0x10, TEXTURE2D: 0x20, TEXTURE3D: 0x40,
    CUBE: 0x80, LOAD: 0x100, SAMPLE: 0x200, COMPARED: 0x400, LEVELS: 0x2000, TARGET: 0x4000,
    BLENDED: 0x8000, DEPTH: 0x10000, RESOLVED: 0x40000, SAMPLES: 0x200000 };
const [SHADER, TARGET, DEPTH] = [8, 0x20, 0x40];
const [GENERATE_MIPS, CUBE_MISC, STAGING, CPU_READ] = [1, 4, 3, 0x20000];
const SIDE = 8;
/** The features of a desktop's GPU, and a phone's that has none. @type {[string, string[]][]} */
const GPUS = [['a desktop', ['texture-compression-bc', 'float32-filterable', 'float32-blendable',
    'rg11b10ufloat-renderable', 'texture-formats-tier1', 'depth32float-stencil8',
    'dual-source-blending']], ['a phone', []]];
/** A depth's family, and the view that reads the depth out of it. @type {[number, number][]} */
const DEPTH_READ = [[DXGI_FORMAT.R32_TYPELESS, DXGI_FORMAT.R32_FLOAT],
    [DXGI_FORMAT.R24G8_TYPELESS, DXGI_FORMAT.R24_UNORM_X8_TYPELESS],
    [DXGI_FORMAT.R16_TYPELESS, DXGI_FORMAT.R16_UNORM],
    [DXGI_FORMAT.R32G8X24_TYPELESS, DXGI_FORMAT.R32_FLOAT_X8X24_TYPELESS]];
/** @type {Map<number, string>} */
const names = new Map(Object.entries(DXGI_FORMAT).map(([name, value])=>[value, name]));
const nameOf = (/** @type {number} */ format)=>names.get(format) ?? `${format}`;
const typeOf = (/** @type {number} */ format)=>(/_UINT$/.test(nameOf(format)) ? 'uint4'
    : /_SINT$/.test(nameOf(format)) ? 'int4' : 'float4');

/** @type {Map<string, Uint8Array>} */
const compiled = new Map();
/** @param {string} source @param {string} profile */
async function shaderOf(source, profile){
    const key = `${profile} ${source}`;
    if (!compiled.has(key))
    {
        const { bytes, messages } = await compileShader4(source, { profile });
        assert.ok(bytes, messages);
        compiled.set(key, bytes);
    }
    return /** @type {Uint8Array} */ (compiled.get(key));
}

/**
 * A device, and a way to try one thing on it at a time.
 *
 * @param {string[]} features @param {boolean} eleven
 * @param {Record<string, number>} [limits]
 */
async function bench(features, eleven, limits = {}){
    const gpu = createFakeDevice({ features, limits });
    /** @type {string[]} */
    let lost = [];
    /** @param {string} _api @param {string} detail @param {string} [kind] */
    const divergence = (_api, detail, kind)=>{
        // What reads zeros in place of the program's bytes is no less a loss.
        (kind === 'loss' || /zeros|empty texture/.test(detail)) && lost.push(detail);
    };
    const has = (/** @type {string} */ name)=>features.includes(name);
    const options = { compressedTextures: true, formatsTier1: has('texture-formats-tier1'),
        rg11b10Renderable: has('rg11b10ufloat-renderable') };
    const here = machineHere({ gpu, divergence });
    const root = here.createDirect3D10({ ...options, divergence, backend: createBackend({
        scratches: testScratch, device: gpu.device, queue: gpu.queue, presentTo: ()=>{},
        now: ()=>0, ...options }) });
    /** @type {any} */
    const out = { wantDevice: true, wantContext: true };
    assert.equal(eleven ? root.CreateDevice11(null, 1, null, 0, null, out)
        : root.CreateDevice(null, 0, null, 0, 29, out), S_OK);
    const { device, context = device } = out;
    /** @param {string} method @param {any[]} args  what it is given before its out-structure */
    const make = (method, ...args)=>{
        /** @type {Record<string, any>} */
        const made = {};
        assert.equal(device[method](...args, made), S_OK, method);
        return Object.values(made)[0];
    };
    /** @param {any} [over] */
    const texture = (over = {}, data = null)=>make('CreateTexture2D', { Width: SIDE, Height: SIDE,
        MipLevels: 1, ArraySize: 1, Format: DXGI_FORMAT.R8G8B8A8_UNORM,
        SampleDesc: { Count: 1, Quality: 0 }, Usage: 0, BindFlags: SHADER, CPUAccessFlags: 0,
        MiscFlags: 0, ...over }, data);
    const screen = make('CreateRenderTargetView', texture({ BindFlags: TARGET }), null);
    const vertex = make('CreateVertexShader', await shaderOf(`float4 main(uint i : SV_VertexID)
        : SV_Position { return float4(float(i & 1) * 4.0 - 1.0, float(i >> 1) * 4.0 - 1.0, 0.5,
            1.0); }`, 'vs_4_0'));
    const samplers = [0, 0x80].map(Filter=>make('CreateSamplerState', { Filter, AddressU: 3,
        AddressV: 3, AddressW: 3, MipLODBias: 0, MaxAnisotropy: 1, ComparisonFunc: 4,
        BorderColor: [0, 0, 0, 0], MinLOD: 0, MaxLOD: 100 }));
    const pixel = async(/** @type {string} */ source)=>
        make('CreatePixelShader', await shaderOf(source, 'ps_4_0'));
    /** All a draw is made with but what is tried. @param {any} [into] @param {any} [depth] */
    const ready = (into = screen, depth = null)=>{
        context.VSSetShader(vertex);
        context.IASetInputLayout(null);
        context.IASetPrimitiveTopology(4);
        context.OMSetRenderTargets(into ? [into] : [], depth);
        context.OMSetBlendState(null, [1, 1, 1, 1], 0xffffffff);
        context.RSSetViewports([{ TopLeftX: 0, TopLeftY: 0, Width: SIDE, Height: SIDE, MinDepth: 0,
            MaxDepth: 1 }]);
        context.PSSetSamplers(0, samplers);
    };
    /** @type {string[]} */
    const broken = [];
    /**
     * One thing done: what of it was lost, and what the GPU refused.
     *
     * @param {string} what @param {() => Promise<void> | void} run
     * @param {boolean} [draws]  whether it is to draw
     */
    const tried = async(what, run, draws = true)=>{
        lost = [];
        gpu.errors.length = 0;
        const before = gpu.stats.draws;
        try
        {
            await run();
            context.Flush();
            await new Promise(done=>setImmediate(done));
        }
        catch (e){
            lost.push(String(/** @type {Error} */ (e).message));
        }
        draws && gpu.stats.draws === before && lost.push('nothing is drawn');
        broken.push(...[...lost, ...gpu.errors].map(why=>`${what}: ${why}`));
        gpu.errors.length = 0;
    };
    const supportOf = (/** @type {number} */ format)=>{
        /** @type {{ support?: number }} */
        const held = {};
        device.CheckFormatSupport(format, held);
        return held.support ?? 0;
    };
    return { gpu, device, context, make, texture, pixel, ready, tried, supportOf, broken };
}

/** How a shader reads each shape of texture, whole numbers and the others.
 * @type {[number, string, any, string | null, string][]} */
const SHAPES = [
    [CAN.TEXTURE1D, 'Texture1D', { create: 'CreateTexture1D', Height: undefined },
        't.Load(int2(1, 0))', 't.Sample(s, 0.5)'],
    [CAN.TEXTURE2D, 'Texture2D', { create: 'CreateTexture2D' },
        't.Load(int3(1, 1, 0))', 't.Sample(s, float2(0.5, 0.5))'],
    [CAN.TEXTURE3D, 'Texture3D', { create: 'CreateTexture3D', Depth: 2 },
        't.Load(int4(1, 1, 0, 0))', 't.Sample(s, float3(0.5, 0.5, 0.5))'],
    [CAN.CUBE, 'TextureCube', { create: 'CreateTexture2D', ArraySize: 6, MiscFlags: CUBE_MISC },
        null, 't.Sample(s, float3(1, 0.5, 0.5))'],
];

for (const [gpu, features] of GPUS)
{
    for (const eleven of [false, true])
    {
        test(`Direct3D ${eleven ? 11 : 10} on ${gpu}'s GPU: what it says of each format is so`,
            async()=>{
                const on = await bench(features, eleven);
                const { context, make, texture, pixel, ready, tried, supportOf } = on;
                let trials = 0;
                for (const format of Object.keys(FORMAT_INFO).map(Number))
                {
                    const support = supportOf(format), info = FORMAT_INFO[format];
                    const can = (/** @type {number[]} */ ...bits)=>
                        bits.every(bit=>(support & bit) !== 0);
                    const name = nameOf(format), type = typeOf(format);
                    const coloured = info.kind === FORMAT_KIND.COLOUR;
                    const across = SIDE / info.blockEdge * info.bytesPerPixel;
                    const bytes = new Uint8Array(1 << 14).fill(7);
                    const data = { pSysMem: bytes, SysMemPitch: across,
                        SysMemSlicePitch: across * SIDE };
                    /** @param {string} what @param {() => Promise<void>} run */
                    const trial = (what, run)=>{
                        trials++;
                        return tried(`${name}, ${what}`, run);
                    };
                    for (const [shape, kind, { create, ...over }, load, sample] of SHAPES)
                    {
                        for (const [how, read] of [[CAN.LOAD, load], [CAN.SAMPLE, sample]])
                        {
                            coloured && read && can(shape, Number(how)) && await trial(
                                `read by ${kind} ${read}`, async()=>{
                                    const all = make(create, { Width: SIDE, Height: SIDE,
                                        MipLevels: 1, ArraySize: 1, Format: format,
                                        SampleDesc: { Count: 1, Quality: 0 }, Usage: 0,
                                        BindFlags: SHADER, CPUAccessFlags: 0, MiscFlags: 0,
                                        ...over }, Array(over.ArraySize ?? 1).fill(data));
                                    ready();
                                    context.PSSetShader(await pixel(`${kind}<${type}> t;
                                        SamplerState s; float4 main() : SV_Target
                                        { return float4(${read}); }`));
                                    context.PSSetShaderResources(0,
                                        [make('CreateShaderResourceView', all, null)]);
                                    context.Draw(3, 0);
                                });
                        }
                    }
                    /** @param {number} BindFlags */
                    const buffer = BindFlags=>make('CreateBuffer', { ByteWidth: 960, Usage: 0,
                        BindFlags, CPUAccessFlags: 0, MiscFlags: 0, StructureByteStride: 0 },
                    { pSysMem: bytes, SysMemPitch: 0, SysMemSlicePitch: 0 });
                    /** A target of it, cleared and drawn into. @param {any} [over] */
                    const drawn = async over=>{
                        const one = texture({ Format: format, BindFlags: TARGET | SHADER,
                            ...over });
                        const view = make('CreateRenderTargetView', one, null);
                        ready(view);
                        context.ClearRenderTargetView(view, [0.5, 0.25, 1, 1]);
                        context.PSSetShader(await pixel(`${type} main() : SV_Target
                            { return ${type}(1, 0, 1, 1); }`));
                        return one;
                    };
                    can(CAN.TARGET) && await trial('drawn into', async()=>{
                        await drawn();
                        context.Draw(3, 0);
                    });
                    can(CAN.BLENDED) && await trial('blended into', async()=>{
                        await drawn();
                        const one = { BlendEnable: true, SrcBlend: 5, DestBlend: 6, BlendOp: 1,
                            SrcBlendAlpha: 2, DestBlendAlpha: 1, BlendOpAlpha: 1,
                            RenderTargetWriteMask: 15 };
                        context.OMSetBlendState(make('CreateBlendState', eleven
                            ? { AlphaToCoverageEnable: false, IndependentBlendEnable: false,
                                RenderTarget: Array(8).fill(one) }
                            : { ...one, AlphaToCoverageEnable: false,
                                BlendEnable: Array(8).fill(true),
                                RenderTargetWriteMask: Array(8).fill(15) }), [1, 1, 1, 1],
                        0xffffffff);
                        context.Draw(3, 0);
                    });
                    can(CAN.LEVELS) && await trial('its levels made', async()=>{
                        const one = await drawn({ MipLevels: 0, MiscFlags: GENERATE_MIPS });
                        context.Draw(3, 0);
                        context.GenerateMips(make('CreateShaderResourceView', one, null));
                    });
                    can(CAN.TARGET, CAN.RESOLVED) && await trial('its samples made one', async()=>{
                        const samples = await drawn({ BindFlags: TARGET,
                            SampleDesc: { Count: 4, Quality: 0 } });
                        context.Draw(3, 0);
                        // Into one only read, and into a level of a slice of one drawn into.
                        context.ResolveSubresource(texture({ Format: format }), 0, samples, 0,
                            format);
                        context.ResolveSubresource(texture({ Format: format, Width: SIDE * 2,
                            Height: SIDE * 2, MipLevels: 2, ArraySize: 2, BindFlags: TARGET }), 3,
                        samples, 0, format);
                    });
                    for (const Count of can(CAN.SAMPLES) ? [1, 4] : [1])
                    {
                        can(CAN.DEPTH) && await trial(`a depth of ${Count} samples`, async()=>{
                            const view = make('CreateDepthStencilView', texture({ Format: format,
                                BindFlags: DEPTH, SampleDesc: { Count, Quality: 0 } }), null);
                            ready(null, view);
                            context.ClearDepthStencilView(view, 3, 1, 0);
                            context.PSSetShader(null);
                            context.Draw(3, 0);
                        });
                    }
                    can(CAN.VERTEX) && await trial('a vertex element', async()=>{
                        const code = await shaderOf(`float4 main(${type} a : A) : SV_Position
                            { return float4(a); }`, 'vs_4_0');
                        ready();
                        context.VSSetShader(make('CreateVertexShader', code));
                        context.IASetInputLayout(make('CreateInputLayout', [{ SemanticName: 'A',
                            SemanticIndex: 0, Format: format, InputSlot: 0, AlignedByteOffset: 0,
                            InputSlotClass: 0, InstanceDataStepRate: 0 }], code));
                        context.IASetVertexBuffers(0, [buffer(1)], [16], [0]);
                        context.PSSetShader(await pixel('float4 main() : SV_Target { return 1; }'));
                        context.Draw(3, 0);
                    });
                    can(CAN.INDEX) && await trial('indices', async()=>{
                        ready();
                        context.IASetIndexBuffer(buffer(2), format, 0);
                        context.PSSetShader(await pixel('float4 main() : SV_Target { return 1; }'));
                        context.DrawIndexed(3, 0, 0);
                    });
                    coloured && can(CAN.BUFFER) && await trial('a buffer\'s elements', async()=>{
                        ready();
                        context.PSSetShader(await pixel(`Buffer<${type}> t; float4 main()
                            : SV_Target { return float4(t.Load(1)); }`));
                        context.PSSetShaderResources(0, [make('CreateShaderResourceView',
                            buffer(SHADER), { Format: format, ViewDimension: 1, ElementOffset: 0,
                                ElementWidth: 8, FirstElement: 0, NumElements: 8 })]);
                        context.Draw(3, 0);
                    });
                }
                assert.deepEqual(on.broken, []);
                assert.ok(trials > 250, `${trials} tried`);
            });

        test(`Direct3D ${eleven ? 11 : 10} on ${gpu}'s GPU: a copy of a depth buffer is read by a`
            + ' shader', async()=>{
            const on = await bench(features, eleven);
            const { context, make, texture, pixel, ready, tried, supportOf } = on;
            for (const [typeless, read] of DEPTH_READ)
            {
                assert.ok(supportOf(read) & CAN.COMPARED, nameOf(read));
                const view = (/** @type {any} */ of)=>make('CreateShaderResourceView', of,
                    { Format: read, ViewDimension: 4, MostDetailedMip: 0, MipLevels: 1 });
                const expressions = { loaded: 't.Load(int3(1, 1, 0)).xxxx',
                    // A GPU filters no 32-bit floats but by a feature, and a copy that is one of
                    // those, its own depth not among them, is compared with by none (README.md).
                    ...typeless !== DXGI_FORMAT.R32_TYPELESS
                        && { sampled: 't.Sample(s, float2(0.5, 0.5)).xxxx' },
                    ...read !== DXGI_FORMAT.R32_FLOAT && read !== DXGI_FORMAT.R16_UNORM
                        && { compared: 't.SampleCmpLevelZero(c, float2(0.5, 0.5), 0.5)' } };
                for (const [how, expression] of Object.entries(expressions))
                {
                    // Programs make the view as the texture, or once it is filled.
                    for (const first of [true, false])
                    {
                        await tried(`${nameOf(typeless)} ${how}, its view ${first ? 'first'
                            : 'last'}`,
                        async()=>{
                            const depth = texture({ Format: typeless,
                                BindFlags: DEPTH | SHADER });
                            const copy = texture({ Format: typeless });
                            const early = first && view(copy);
                            context.CopyResource(copy, depth);
                            context.CopyResource(texture({ Format: typeless, BindFlags: 0,
                                Usage: STAGING, CPUAccessFlags: CPU_READ }), depth);
                            ready();
                            context.PSSetShader(await pixel(`Texture2D t; SamplerState s;
                                    SamplerComparisonState c : register(s1);
                                    float4 main() : SV_Target { return ${expression}; }`));
                            context.PSSetShaderResources(0, [early || view(copy)]);
                            context.Draw(3, 0);
                        });
                    }
                }
            }
            assert.deepEqual(on.broken, []);
        });
    }
}

test('a store through a typed view of a buffer is made in the format the view is of', async()=>{
    const on = await bench([], true);
    const { context, make, gpu } = on;
    const kinds = { UINT: RETURN_TYPE.UINT, SINT: RETURN_TYPE.SINT, UNORM: RETURN_TYPE.UNORM,
        SNORM: RETURN_TYPE.SNORM, FLOAT: RETURN_TYPE.FLOAT };
    /** @type {Record<string, number>} */
    const ways = {};
    for (const [name, Format] of Object.entries(DXGI_FORMAT))
    {
        const [, channels, kind] = /^((?:[RGBA]\d+)+)_(UINT|SINT|UNORM|SNORM|FLOAT)$/.exec(name)
            ?? [];
        if (!kind || /^(R1_|B|A8)/.test(name))
        {
            continue;
        }
        const bits = [...channels.matchAll(/\d+/g)].reduce((sum, [one])=>sum + Number(one), 0);
        await on.tried(name, ()=>{
            const buffer = make('CreateBuffer', { ByteWidth: 96, Usage: 0, BindFlags: 0x80,
                CPUAccessFlags: 0, MiscFlags: 0, StructureByteStride: 0 }, null);
            const view = make('CreateUnorderedAccessView', buffer, { Format, ViewDimension: 1,
                FirstElement: 1, NumElements: 4, Flags: 0 });
            context.CSSetShader(make('CreateComputeShader', assemble({ kind: SHADER_KIND.COMPUTE,
                major: 5, instructions: [dclUavTyped(0, RESOURCE_DIMENSION.BUFFER,
                    kinds[/** @type {keyof typeof kinds} */ (kind)]), dclThreadGroup(1, 1, 1),
                storeUavTyped(u(0), lu(1, 1, 1, 1), lu(1, 2, 3, 4)), ret()] })));
            context.CSSetUnorderedAccessViews(0, [view], [-1]);
            context.Dispatch(1, 1, 1);
        }, false);
        const { code } = gpu.of('createShaderModule').at(-1).descriptor;
        const way = /storeElement\(format/.test(code) ? 'whole' : /atomicOr/.test(code) ? 'part'
            : 'packed';
        assert.equal(way, bits < 32 ? 'part' : way === 'part' ? 'of whole words' : way, name);
        ways[way] = (ways[way] ?? 0) + 1;
    }
    assert.deepEqual(on.broken, []);
    assert.deepEqual(ways, { whole: 24, packed: 5, part: 13 });
});

test('a texture past the GPU\'s limits is lost and said, and the frames that use it are drawn',
    async()=>{
        for (const layers of [256, 2048])
        {
            const { gpu, context, make, texture, pixel, ready } = await bench([], true,
                { maxTextureArrayLayers: layers, maxTextureDimension2D: 16384 });
            const many = texture({ Width: 2, Height: 2, ArraySize: 768,
                BindFlags: SHADER | TARGET });
            const target = make('CreateRenderTargetView', many, null);
            context.ClearRenderTargetView(target, [1, 0, 0, 0]);
            ready();
            context.PSSetShader(await pixel(`Texture2DArray t;
                float4 main() : SV_Target { return t.Load(int4(0, 0, 0, 0)); }`));
            context.PSSetShaderResources(0, [make('CreateShaderResourceView', many, null)]);
            context.Draw(3, 0);
            context.Flush();
            await new Promise(done=>setTimeout(done, 5));
            assert.deepEqual(gpu.errors, [], `${layers} layers`);
            assert.equal(gpu.stats.draws, 1);
            assert.equal(gpu.of('createTexture').some((/** @type {any} */ { descriptor })=>
                descriptor.size.depthOrArrayLayers === 768 || descriptor.size[2] === 768),
            layers === 2048);
        }
    });

test('a volume of blocks is kept as blocks where the GPU has them in volumes', async()=>{
    for (const [more, kept] of /** @type {[string[], string][]} */ ([
        [['texture-compression-bc-sliced-3d'], 'bc1-rgba-unorm'], [[], 'rgba8unorm']]))
    {
        const { gpu, make } = await bench(['texture-compression-bc', ...more], true);
        make('CreateTexture3D', { Width: 8, Height: 8, Depth: 8, MipLevels: 1,
            Format: DXGI_FORMAT.BC1_UNORM, Usage: 0, BindFlags: SHADER, CPUAccessFlags: 0,
            MiscFlags: 0 }, null);
        assert.equal(gpu.of('createTexture').at(-1).descriptor.format, kept);
        assert.deepEqual(gpu.errors, []);
    }
});

test('a target of alpha alone is given nothing but alpha, by a clear or a draw', async()=>{
    const { gpu, context, make, texture, pixel, ready } = await bench([], true);
    const alpha = make('CreateRenderTargetView', texture({ Format: DXGI_FORMAT.A8_UNORM,
        BindFlags: SHADER | TARGET }), null);
    context.ClearRenderTargetView(alpha, [1, 0.5, 0.25, 0.75]);
    ready(alpha);
    context.PSSetShader(await pixel('float4 main() : SV_Target { return 1; }'));
    context.Draw(3, 0);
    context.Flush();
    await new Promise(done=>setTimeout(done, 5));
    const [{ clearValue }] = gpu.of('beginRenderPass').at(-1).descriptor.colorAttachments;
    assert.deepEqual(Object.values(clearValue), [0, 0, 0, 0.75]);
    const [{ writeMask }] = gpu.of('createRenderPipeline').at(-1).descriptor.fragment.targets;
    assert.equal(writeMask, 8);
});

test('textures let go of with no frame between are not held past sixty-four megabytes', async()=>{
    const { gpu, context, make, texture, pixel, ready } = await bench([], true);
    ready();
    context.PSSetShader(await pixel('float4 main() : SV_Target { return 1; }'));
    // Its pipeline is there: a frame that waits for one is sent after it.
    const sent = ()=>{
        context.Flush();
        return new Promise(done=>setTimeout(done, 5));
    };
    context.Draw(3, 0);
    await sent();
    // A level unloaded: each of sixteen megabytes, seen by a view that goes after it.
    const SIXTEEN = { Width: 2048, Height: 2048 };
    for (let at = 0; at < 20; at++)
    {
        const one = texture(SIXTEEN);
        const view = make('CreateShaderResourceView', one, null);
        // Something of the frame waits to be sent.
        context.Draw(3, 0);
        one.release();
        view.release();
    }
    await sent();
    // How many the GPU had at once: each is there from its making to its end.
    const ends = new Set(gpu.of('destroyTexture').map((/** @type {any} */ call)=>call.texture));
    let [alive, most, made] = [0, 0, 0];
    for (const { op, texture: of, descriptor } of gpu.calls)
    {
        const size = (op === 'createTexture' ? descriptor : of?.descriptor)?.size;
        if ((size?.width ?? size?.[0]) === 2048 && /^(create|destroy)Texture$/.test(op))
        {
            alive += op === 'createTexture' ? 1 : -1;
            made += op === 'createTexture' ? 1 : 0;
            most = Math.max(most, alive);
        }
    }
    assert.deepEqual([made, alive, gpu.errors, gpu.stats.draws], [20, 0, [], 21]);
    // Four wait, a fifth sends the frame, and its view is not yet let go of.
    assert.ok(ends.size >= 20 && most <= 6, `${most} at once`);
});
