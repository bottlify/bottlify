/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the vertex streams a vertex stage reads itself
 * (`VertexPull` in `d3d10-core/fetch.rs`) beside the ones WebGPU fetches as
 * vertex buffers, on a real device through the engine's own Direct3D 11
 * device. Each seeded case draws one point a vertex and instance, an
 * attribute of a random format carried to an integer target bit for bit,
 * twice:
 *
 * - as the case lays it out: a stride WebGPU does not align, per-instance
 *   data stepping once every several instances or for all of them, a first
 *   instance, and some drawn indirectly - the streams the vertex stage reads;
 * - the same elements repacked at an aligned stride, one per instance, drawn
 *   directly from instance zero - the streams WebGPU fetches.
 *
 * A format WebGPU has no vertex spelling for (`PULLED_VERTEX_FORMAT`) is
 * always read by the vertex stage; its second arm is the same elements
 * decoded on the processor (`uavclear.js` `smallFloatOf`) and given as
 * R32G32B32A32_FLOAT, which WebGPU fetches. So is a normalised format: WebGPU
 * names no accuracy for its fetch, and cards differ in the last bit of half the
 * bytes, where Direct3D's value is the nearest float. A stream the stage does not
 * pull is the card's own fetch, up to that one unit off.
 *
 * Beside the seeded cases, one of every normalised format over its values:
 * all 256 of an 8-bit channel, the ends and a seeded spread of a wider one.
 *
 * Every pixel of the two targets must hold the same bits, and every one
 * must have been drawn.
 *
 * Then the normalised formats a shader reads elsewhere, through a typed buffer
 * (`bufferElement`) or a texture kept as words (`packedTexels`), in a compute
 * shader over the same kind of values: a compiler joins there what it leaves apart
 * in a vertex stage.
 *
 *   node tools/gates/vertex-pull-gate.mjs [--cases N] [--seed S] [--headed]
 *
 * Exits 1 on any difference.
 */

import { onGatePage } from './gate-page.mjs';
import {
    add, assemble, dclInput, dclInputPs, dclOutput, dclOutputSiv, mov, o, ret, v,
} from '../../modules/core/src/layers/graphics/d3d10/shader-fixtures.js';
import { COMPONENT_TYPE, SHADER_KIND, SYSTEM_VALUE } from
    '../../modules/core/src/layers/graphics/d3d10/dxbc.js';
import { PULLED_VERTEX_FORMAT, VERTEX_FORMAT, VERTEX_FORMAT_BYTES } from
    '../../modules/core/src/layers/graphics/d3d10/gpuformats.js';
// reference: the Rust translator's caller names a pipeline's parts by a list kept beside it.
import { BUFFER_ELEMENT, packedTexels } from './d3d10-passes.mjs';
import { DXGI_FORMAT } from '../../modules/core/src/layers/graphics/d3d10/constants.js';
import { smallFloatOf } from '../../modules/core/src/layers/graphics/d3d10/uavclear.js';
import { isMain } from '../lib/common.mjs';

/** DXGI_FORMAT_R32G32B32A32_FLOAT, the arm decoded on the processor. */
const RGBA32_FLOAT = 2;

/**
 * R11G11B10_FLOAT's three channels, as (shift, mantissa bits): what a
 * pulled-only element is decoded into on the processor.
 */
const SMALL_FLOATS = [[0, 6], [11, 6], [22, 5]];

/** Whether a WebGPU vertex format is a normalised one. @param {string} format */
const isNormalized = format=>/^[us]norm/.test(format);

/**
 * A normalised element's four floats, as Direct3D reads them.
 *
 * @param {string} format @param {number[]} bytes
 */
function normalizedOf(format, bytes){
    const view = new DataView(Uint8Array.from(bytes).buffer);
    if (format === 'unorm10-10-10-2')
    {
        const word = view.getUint32(0, true);
        return [0, 10, 20].map(shift=>((word >>> shift) & 1023) / 1023).concat((word >>> 30) / 3);
    }
    const [, sign, bits] = /** @type {RegExpExecArray} */ (/^([us])norm(8|16)/.exec(format));
    const wide = bits === '16' ? 2 : 1;
    /** @param {number} at */
    const signed = at=>(wide === 2 ? view.getInt16(at, true) : view.getInt8(at));
    /** @param {number} at */
    const unsigned = at=>(wide === 2 ? view.getUint16(at, true) : view.getUint8(at));
    const read = Array.from({ length: bytes.length / wide }, (_, k)=>(sign === 'u'
        ? unsigned(k * wide) / (2 ** (8 * wide) - 1)
        : Math.max(signed(k * wide) / (2 ** (8 * wide - 1) - 1), -1)));
    const four = [...read, ...[0, 0, 0, 1].slice(read.length)];
    return format.endsWith('-bgra') ? [four[2], four[1], four[0], four[3]] : four;
}

/** @param {string} format a WebGPU vertex format @returns {number} a COMPONENT_TYPE */
const componentTypeOf = format=>(format.startsWith('uint') ? COMPONENT_TYPE.UINT
    : format.startsWith('sint') ? COMPONENT_TYPE.SINT : COMPONENT_TYPE.FLOAT);

/**
 * The vertex shader: SV_Position the sum of a per-vertex and a per-instance
 * position, the attribute under test passed on as it came; the pixel shader
 * writes it to an integer target, its bits unchanged.
 *
 * @param {number} componentType
 */
function shaders(componentType){
    const vs = assemble({
        kind: SHADER_KIND.VERTEX,
        inputs: [{ name: 'POSITION', register: 0 }, { name: 'PLACE', register: 1 },
            { name: 'ATTR', register: 2, componentType }],
        outputs: [{ name: 'SV_POSITION', systemValue: SYSTEM_VALUE.POSITION, register: 0 },
            { name: 'ATTR', register: 1, componentType }],
        instructions: [dclInput(v(0)), dclInput(v(1)), dclInput(v(2)),
            dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(1)),
            add(o(0), v(0), v(1)), mov(o(1), v(2)), ret()],
    });
    const ps = assemble({
        kind: SHADER_KIND.PIXEL,
        inputs: [{ name: 'SV_POSITION', systemValue: SYSTEM_VALUE.POSITION, register: 0 },
            { name: 'ATTR', register: 1, componentType }],
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0,
            componentType: COMPONENT_TYPE.UINT }],
        instructions: [dclInputPs(v(1), 1), dclOutput(o(0)), mov(o(0), v(1)), ret()],
    });
    return { vs: [...vs], ps: [...ps] };
}

/** @param {number} seed */
function random(seed){
    let state = seed >>> 0 || 1;
    return ()=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) / 0x100000000;
    };
}

/**
 * A seeded case: the attribute's format and layout, how it is drawn, its bytes.
 *
 * @param {number} seed
 */
function caseOf(seed){
    const next = random(seed * 2654435761);
    /** @param {number} n */
    const below = n=>Math.floor(next() * n);
    // A quarter of the cases a format only the vertex stage reads.
    const formats = next() < 0.25 ? Object.entries(PULLED_VERTEX_FORMAT)
        : Object.entries(VERTEX_FORMAT);
    const [dxgi, format] = formats[below(formats.length)];
    const pulledOnly = Object.values(PULLED_VERTEX_FORMAT).includes(format);
    const size = VERTEX_FORMAT_BYTES[format];
    const vertices = 1 + below(5);
    const instances = 1 + below(6);
    const perInstance = next() < 0.6;
    const rate = perInstance ? [0, 1, 2, 3][below(4)] : 1;
    const startInstance = below(4);
    const startVertex = below(3);
    const indirect = next() < 0.3;
    // The case's own stride: often one WebGPU does not align.
    const elementOffset = below(3) * Math.min(4, size);
    const stride = elementOffset + size + below(6);
    const bufferOffset = below(3) * 4;
    /** The case's elements as the program reads them, by element index. */
    const elements = perInstance
        ? startInstance + (rate === 0 ? 1 : Math.floor((instances - 1) / rate) + 1)
        : startVertex + vertices;
    const bytes = Array.from({ length: bufferOffset + elements * stride + 4 }, ()=>below(256));
    // A half of exponent 31 is an infinity or NaN, which Direct3D and the
    // vertex stage widen as such and SwiftShader's vertex fetch widens as a
    // number: the case keeps its halves finite.
    if (format.startsWith('float16'))
    {
        for (let element = 0; element < elements; element++)
        {
            for (let half = 0; half < size; half += 2)
            {
                const high = bufferOffset + element * stride + elementOffset + half + 1;
                bytes[high] = (bytes[high] & 0x7c) === 0x7c ? bytes[high] & ~0x40 : bytes[high];
            }
        }
    }
    // An unsigned small float of exponent 31 is an infinity or NaN, whose
    // payload the interstage need not keep: the case keeps them finite.
    if (pulledOnly)
    {
        for (let element = 0; element < elements; element++)
        {
            const at = bufferOffset + element * stride + elementOffset;
            let word = (bytes[at] | bytes[at + 1] << 8 | bytes[at + 2] << 16
                | bytes[at + 3] << 24) >>> 0;
            for (const [shift, mantissa] of SMALL_FLOATS)
            {
                const exponent = shift + mantissa;
                if (((word >>> exponent) & 0x1f) === 0x1f)
                {
                    word = (word & ~(1 << exponent)) >>> 0;
                }
                // Denormals, a quarter of the channels.
                if (next() < 0.25)
                {
                    word = (word & ~(0x1f << exponent)) >>> 0;
                }
            }
            bytes.splice(at, 4, word & 0xff, (word >>> 8) & 0xff, (word >>> 16) & 0xff,
                word >>> 24);
        }
    }
    return armsOf({ name: `seed ${seed}`, format, dxgi: Number(dxgi), size, vertices, instances,
        perInstance, rate, startInstance, startVertex, indirect, stride, elementOffset,
        bufferOffset, bytes });
}

/** How many vertices a case of `valuesOf` draws at most: a row of its target. */
const ROW = 256;

/**
 * The normalised vertex formats, each once: a point a vertex, at a stride the vertex stage
 * reads, whose channels go through every value of 8 bits, or through the ends and a seeded
 * spread of 10 and 16.
 */
function valuesOf(){
    return Object.entries(VERTEX_FORMAT).filter(([, format])=>isNormalized(format))
        .map(([dxgi, format], index)=>{
            const size = VERTEX_FORMAT_BYTES[format];
            const eight = format.includes('norm8');
            const vertices = eight ? ROW / size : ROW;
            const next = random((index + 1) * 2654435761);
            // Little-endian words of all zeros and ones, the signed ends, then what comes.
            const ends = [0x00, 0xff, 0x7f, 0x80, 0x01, 0xfe].flatMap(high=>
                [0x00, 0xff, 0x01].map(low=>[low, high]));
            const values = eight ? Array.from({ length: ROW }, (_, value)=>value)
                : [...ends.flatMap(([low, high])=>Array(size / 2).fill([low, high]).flat()),
                    ...Array.from({ length: ROW * size }, ()=>Math.floor(next() * 256))];
            const stride = size + 1;
            const bytes = Array.from({ length: vertices * stride + 4 }, (_, at)=>(
                at % stride < size ? values[Math.floor(at / stride) * size + at % stride] ?? 0
                    : 0));
            return armsOf({ name: 'every value', format, dxgi: Number(dxgi), size, vertices,
                instances: 1, perInstance: false, rate: 1, startInstance: 0, startVertex: 0,
                indirect: false, stride, elementOffset: 0, bufferOffset: 0, bytes });
        });
}

/**
 * A case with its shaders and the two arms' streams.
 *
 * @param {{ name: string, format: string, dxgi: number, size: number, vertices: number,
 *     instances: number, perInstance: boolean, rate: number, startInstance: number,
 *     startVertex: number, indirect: boolean, stride: number, elementOffset: number,
 *     bufferOffset: number, bytes: number[] }} laid
 */
function armsOf(laid){
    const { format, size, vertices, instances, perInstance, rate, startInstance, startVertex,
        indirect, stride, elementOffset, bufferOffset, bytes } = laid;
    const pulledOnly = Object.values(PULLED_VERTEX_FORMAT).includes(format);
    const normal = isNormalized(format);
    /** @param {number} element @returns {number[]} its bytes */
    const elementBytes = element=>bytes.slice(bufferOffset + element * stride + elementOffset,
        bufferOffset + element * stride + elementOffset + size);
    /** @param {number[]} one an element's bytes @returns {number[]} as the reference arm gives it */
    const decoded = one=>{
        if (normal)
        {
            return [...new Uint8Array(Float32Array.from(normalizedOf(format, one)).buffer)];
        }
        if (!pulledOnly)
        {
            return [...one, ...new Array(Math.ceil(size / 4) * 4 - size).fill(0)];
        }
        const word = (one[0] | one[1] << 8 | one[2] << 16 | one[3] << 24) >>> 0;
        const channels = SMALL_FLOATS.map(([shift, mantissa])=>
            smallFloatOf((word >>> shift) & ((1 << (mantissa + 5)) - 1), mantissa));
        return [...new Uint8Array(Float32Array.from([...channels, 1]).buffer)];
    };
    // The repacked arm: one element a vertex, or a instance from instance zero.
    const packedStride = pulledOnly || normal ? 16 : Math.ceil(size / 4) * 4;
    const packed = (perInstance
        ? Array.from({ length: instances }, (_, i)=>elementBytes(rate === 0 ? startInstance
            : startInstance + Math.floor(i / rate)))
        : Array.from({ length: startVertex + vertices }, (_, e)=>elementBytes(e)))
        .flatMap(decoded);
    /** @param {number} first @returns {number[]} the per-instance places from `first` */
    const places = first=>Array.from({ length: first + instances }, (_, e)=>[0,
        -2 * (Math.max(0, e - first) + 0.5) / instances, 0, 0]).flat();
    const positions = Array.from({ length: startVertex + vertices }, (_, e)=>[
        -1 + 2 * (Math.max(0, e - startVertex) + 0.5) / vertices, 1, 0, 1]).flat();
    return {
        ...laid, pulledOnly,
        ...shaders(componentTypeOf(format)),
        positions,
        arms: [
            { bytes, stride, elementOffset, bufferOffset, rate, startInstance, indirect,
                places: places(startInstance) },
            { bytes: packed, stride: packedStride, elementOffset: 0, bufferOffset: 0,
                rate: perInstance ? 1 : 0, startInstance: 0, indirect: false,
                places: places(0), ...(pulledOnly || normal ? { dxgi: RGBA32_FLOAT } : {}) },
        ],
    };
}

/**
 * The normalised readings of a typed buffer and of packed texels: the WGSL that reads the two
 * words `w`, and the four floats it must make of them.
 *
 * @returns {{ name: string, helpers: string, value: string,
 *     of: (words: number[]) => number[] }[]}
 */
function readings(){
    /** @param {string} format as a vertex format is named @param {number} size */
    const reader = (format, size)=>(/** @type {number[]} */ words)=>normalizedOf(format,
        [...new Uint8Array(Uint32Array.from(words).buffer)].slice(0, size));
    /** @param {string} name with `norm` in it: its kind, its channels' bits and their count */
    const shape = name=>{
        if (/10.*2/.test(name))
        {
            return { format: 'unorm10-10-10-2', size: 4 };
        }
        const bits = name.includes('16') ? 16 : 8;
        const count = /** @type {RegExpMatchArray} */ (name.match(/^[rgba]+|[RGBA](?=\d)/gi)
        ).join('').length;
        return { format: `${/snorm/i.test(name) ? 's' : 'u'}norm${bits}x${count}`
            + (/^b/i.test(name) ? '-bgra' : ''), size: bits * count / 8 };
    };
    const typed = Object.entries(DXGI_FORMAT).filter(([name])=>/^[RGBA\d]+_[US]NORM$/.test(name)
        && BUFFER_ELEMENT.split('\n').some(line=>
            new RegExp(`case [^:]*\\b${/** @type {any} */ (DXGI_FORMAT)[name]}u\\b`).test(line)));
    return [
        ...typed.map(([name, format])=>({ name: `buffer ${name}`,
            helpers: BUFFER_ELEMENT,
            value: `bufferElement(${format}u, vec4<u32>(w, 0u, 0u), 0u)`,
            of: reader(shape(name).format, shape(name).size) })),
        ...packedTexels().map(([name, unpack])=>{
            const { format, size } = shape(name);
            return { name: `texel ${name}`,
                helpers: `fn unpacked(b: u32) -> vec4<u32> { return ${unpack}; }`,
                value: `unpacked(w.x & ${size === 4 ? '0xffffffff' : 2 ** (size * 8) - 1}u)`,
                of: reader(format, size) };
        }),
    ];
}

/** What runs in the page for a reading: its floats' bits, for each pair of words. */
function readingRunner(){
    const page = /** @type {any} */ (globalThis);
    /** @param {{ helpers: string, value: string, words: number[] }} reading */
    page.readRun = async({ helpers, value, words })=>{
        const { device, error } = await page.pullDevice;
        if (!device)
        {
            return { error };
        }
        const module = device.createShaderModule({ code: `${helpers}
            @group(0) @binding(0) var<storage, read> given: array<vec2<u32>>;
            @group(0) @binding(1) var<storage, read_write> made: array<vec4<u32>>;
            @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) at: vec3<u32>) {
                if (at.x >= arrayLength(&given)) { return; }
                let w = given[at.x];
                made[at.x] = ${value};
            }` });
        const refused = (await module.getCompilationInfo()).messages.filter(
            (/** @type {any} */ message)=>message.type === 'error');
        if (refused.length > 0)
        {
            return { error: refused[0].message };
        }
        const { STORAGE, COPY_DST, COPY_SRC, MAP_READ } = page.GPUBufferUsage;
        const count = words.length / 2;
        const given = device.createBuffer({ size: count * 8, usage: STORAGE | COPY_DST });
        const made = device.createBuffer({ size: count * 16, usage: STORAGE | COPY_SRC });
        const read = device.createBuffer({ size: count * 16, usage: MAP_READ | COPY_DST });
        device.queue.writeBuffer(given, 0, Uint32Array.from(words));
        const pipeline = device.createComputePipeline({ layout: 'auto', compute: { module } });
        const commands = device.createCommandEncoder();
        const pass = commands.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
            entries: [given, made].map((buffer, binding)=>({ binding, resource: { buffer } })) }));
        pass.dispatchWorkgroups(Math.ceil(count / 64));
        pass.end();
        commands.copyBufferToBuffer(made, 0, read, 0, count * 16);
        device.queue.submit([commands.finish()]);
        await read.mapAsync(page.GPUMapMode.READ);
        return { bits: [...new Uint32Array(read.getMappedRange())] };
    };
}

/** What runs in the page: one case's two arms drawn through the engine's device. */
function pageRunner(){
    const page = /** @type {any} */ (globalThis);
    page.pullDevice = (async()=>{
        const adapter = await /** @type {any} */ (navigator).gpu?.requestAdapter();
        return adapter ? { device: await adapter.requestDevice() } : { error: 'no adapter' };
    })();
    /** @param {any} scene */
    page.pullRun = async scene=>{
        const opened = await page.pullDevice;
        if (!opened.device)
        {
            return { error: opened.error };
        }
        const device = opened.device;
        const { openDrawingDevice } = await import('/sandbox/drawing-device.mjs');
        const { d3d, context, said, check, texelsOf, failure } = openDrawingDevice(device);
        /** @type {any} */
        const made = {};
        /** @param {Uint8Array} bytes @param {number} [misc] */
        const buffer = (bytes, misc = 0)=>{
            check('CreateBuffer', d3d.CreateBuffer({ ByteWidth: bytes.length, Usage: 0,
                BindFlags: misc ? 0 : 1, CPUAccessFlags: 0, MiscFlags: 0, MiscFlags11: misc },
            { pSysMem: bytes }, made));
            return made.resource;
        };
        const floats = (/** @type {number[]} */ values)=>new Uint8Array(
            Float32Array.from(values).buffer);
        const width = scene.vertices;
        const height = scene.instances;
        check('CreateVertexShader', d3d.CreateVertexShader(new Uint8Array(scene.vs), made));
        context.VSSetShader(made.shader);
        const vs = new Uint8Array(scene.vs);
        check('CreatePixelShader', d3d.CreatePixelShader(new Uint8Array(scene.ps), made));
        context.PSSetShader(made.shader);
        context.IASetPrimitiveTopology(1);
        context.RSSetViewports([{ TopLeftX: 0, TopLeftY: 0, Width: width, Height: height,
            MinDepth: 0, MaxDepth: 1 }]);
        /** @type {number[][]} */
        const results = [];
        for (const arm of scene.arms)
        {
            check('CreateTexture2D', d3d.CreateTexture2D({ Width: width, Height: height,
                MipLevels: 1, ArraySize: 1, Format: 3, SampleDesc: { Count: 1, Quality: 0 },
                Usage: 0, BindFlags: 0x20, CPUAccessFlags: 0, MiscFlags: 0 }, null, made));
            const target = made.resource;
            check('CreateRenderTargetView', d3d.CreateRenderTargetView(target, null, made));
            const view = made.view;
            context.ClearRenderTargetView(view, [0xdead, 0xdead, 0xdead, 0xdead]);
            context.OMSetRenderTargets([view], null);
            const perInstance = scene.perInstance;
            check('CreateInputLayout', d3d.CreateInputLayout([
                { SemanticName: 'POSITION', SemanticIndex: 0, Format: 2, InputSlot: 0,
                    AlignedByteOffset: 0, InputSlotClass: 0, InstanceDataStepRate: 0 },
                { SemanticName: 'PLACE', SemanticIndex: 0, Format: 2, InputSlot: 1,
                    AlignedByteOffset: 0, InputSlotClass: 1, InstanceDataStepRate: 1 },
                { SemanticName: 'ATTR', SemanticIndex: 0, Format: arm.dxgi ?? scene.dxgi,
                    InputSlot: 2,
                    AlignedByteOffset: arm.elementOffset, InputSlotClass: perInstance ? 1 : 0,
                    InstanceDataStepRate: perInstance ? arm.rate : 0 },
            ], vs, made));
            context.IASetInputLayout(made.layout);
            context.IASetVertexBuffers(0, [buffer(floats(scene.positions)),
                buffer(floats(arm.places)), buffer(new Uint8Array(arm.bytes))],
            [16, 16, arm.stride], [0, 0, arm.bufferOffset]);
            if (arm.indirect)
            {
                const args = buffer(new Uint8Array(Uint32Array.of(width, height,
                    scene.startVertex, arm.startInstance).buffer), 0x10);
                context.DrawInstancedIndirect(args, 0);
            }
            else
            {
                context.DrawInstanced(width, height, scene.startVertex, arm.startInstance);
            }
            results.push(await texelsOf(target, width, height, 3, 4));
        }
        const refused = await failure();
        return { results, said, error: refused };
    };
}

async function main(){
    const argument = (/** @type {string} */ name, /** @type {number} */ fallback)=>{
        const at = process.argv.indexOf(name);
        return at >= 0 ? Number(process.argv[at + 1]) : fallback;
    };
    const cases = argument('--cases', 60);
    const firstSeed = argument('--seed', 1);
    let failed = 0;
    await onGatePage([pageRunner, readingRunner], async call=>{
        /** @type {Record<string, number>} */
        const kinds = { pulled: 0, indirect: 0, stepped: 0, everyInstance: 0, pulledOnly: 0,
            everyValue: 0 };
        const scenes = [...valuesOf(),
            ...Array.from({ length: cases }, (_, at)=>caseOf(firstSeed + at))];
        for (const scene of scenes)
        {
            kinds.everyValue += scene.name === 'every value' ? 1 : 0;
            kinds.pulled += scene.stride % 4 !== 0 ? 1 : 0;
            kinds.pulledOnly += scene.pulledOnly ? 1 : 0;
            kinds.indirect += scene.indirect ? 1 : 0;
            kinds.stepped += scene.perInstance && scene.rate > 1 ? 1 : 0;
            kinds.everyInstance += scene.perInstance && scene.rate === 0 ? 1 : 0;
            const got = await call('pullRun', scene);
            const [laid, packed] = got.results ?? [[], []];
            const drawn = laid.length > 0 && laid.every((/** @type {number} */ word,
                /** @type {number} */ at)=>word === packed[at])
                && !laid.some((/** @type {number} */ word, /** @type {number} */ at)=>
                    word === 0xdead && packed[at] === 0xdead && at % 4 === 3);
            const fine = !got.error && got.said.length === 0 && drawn;
            failed += fine ? 0 : 1;
            if (!fine)
            {
                console.log(`${scene.name} (${scene.format}, stride ${scene.stride},`
                    + ` ${scene.perInstance ? `per instance at rate ${scene.rate}` : 'per vertex'},`
                    + ` first instance ${scene.startInstance}${scene.indirect ? ', indirect' : ''})`
                    + ` differs: ${JSON.stringify({ laid, packed, said: got.said,
                        error: got.error })}`);
            }
        }
        console.log(`${scenes.length - failed} of ${scenes.length} cases drew the same bits both`
            + ` ways (${JSON.stringify(kinds)})`);
        // Every byte in every place, then a seeded spread for the wider channels.
        const next = random(firstSeed);
        const words = [...Array.from({ length: 256 }, (_, n)=>[0x01010101 * n, 0x01010101 * n]),
            ...Array.from({ length: 1024 }, ()=>[next() * 2 ** 32, next() * 2 ** 32])].flat()
            .map(word=>word >>> 0);
        const all = readings();
        let exact = 0;
        for (const { name, helpers, value, of } of all)
        {
            const { bits = [], error } = await call('readRun', { helpers, value, words });
            const wanted = new Uint32Array(Float32Array.from(Array.from(
                { length: words.length / 2 }, (_, at)=>of(words.slice(at * 2, at * 2 + 2)))
                .flat()).buffer);
            const off = wanted.findIndex((word, at)=>word !== bits[at]);
            exact += off < 0 ? 1 : 0;
            if (off >= 0)
            {
                console.log(`${name}: ${error ?? `channel ${off % 4} of 0x${
                    words[(off >> 2) * 2].toString(16)} is ${bits[off]}, not ${wanted[off]}`}`);
            }
        }
        failed += all.length - exact;
        console.log(`${exact} of ${all.length} normalised readings exact in a compute shader`);
    });
    process.exitCode = failed === 0 ? 0 : 1;
}

if (isMain(import.meta.url))
{
    await main();
}
