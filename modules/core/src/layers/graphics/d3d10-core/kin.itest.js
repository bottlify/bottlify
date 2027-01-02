/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of one memory seen in several formats (`kin.rs`): programs made at random from a seed
 * write a typeless texture by bytes, copies, clears and draws, each through a view of another
 * format of its family, on the device in JavaScript and on the core. The two keep the formats in
 * their own ways, so what each asked of its GPU is played over memory here, where a draw writes
 * bytes made of all it read: what every draw reads and every read back brings is to be the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D3D10_BIND, DXGI_FORMAT } from '../d3d10/constants.js';
import { MIPS_GENERATED, textureStorage } from '../d3d10/gpuformats.js';
import { COMPONENT_TYPE, SHADER_KIND, SYSTEM_VALUE } from '../d3d10/dxbc.js';
import {
    assemble, colouredVertexShader, dclOutput, dclResource, dclTemps, l, ld, mov, o, r, ret, t,
} from '../d3d10/shader-fixtures.js';
import { RESOURCE_DIMENSION, RETURN_TYPE } from '../d3d10/sm4.js';
import { hash } from './drawn.fixture.js';
import { diceOf } from './random-shaders.fixture.js';
import { bits, inJavaScript, inRust, record } from './two-sides.fixture.js';

/** @typedef {import('./two-sides.fixture.js').Side} Side */

const ROUNDS = 150;
const SIDE = 16;
const F = DXGI_FORMAT;
const [FLOAT, UINT, SINT] = [0, 1, 2];
/** Families of one size of texel: the typeless one, and what each view of it holds. */
const FAMILIES = [
    { typeless: F.R8G8B8A8_TYPELESS, bytes: 4, views: [[F.R8G8B8A8_UNORM, FLOAT],
        [F.R8G8B8A8_UNORM_SRGB, FLOAT], [F.R8G8B8A8_UINT, UINT], [F.R8G8B8A8_SINT, SINT]] },
    { typeless: F.R32_TYPELESS, bytes: 4, views: [[F.R32_FLOAT, FLOAT], [F.R32_UINT, UINT],
        [F.R32_SINT, SINT]] },
    { typeless: F.R16G16_TYPELESS, bytes: 4, views: [[F.R16G16_FLOAT, FLOAT],
        [F.R16G16_UINT, UINT], [F.R16G16_SINT, SINT]] },
    { typeless: F.R16G16B16A16_TYPELESS, bytes: 8, views: [[F.R16G16B16A16_FLOAT, FLOAT],
        [F.R16G16B16A16_UINT, UINT], [F.R16G16B16A16_SINT, SINT]] },
];
const KINDS = [[RETURN_TYPE.FLOAT, COMPONENT_TYPE.FLOAT], [RETURN_TYPE.UINT, COMPONENT_TYPE.UINT],
    [RETURN_TYPE.SINT, COMPONENT_TYPE.SINT]];
/** What reads a texture of one kind and writes another, by both, and by whether it has layers or depth. */
const PIXELS = KINDS.flatMap(([from])=>KINDS.flatMap(([, to])=>[RESOURCE_DIMENSION.TEXTURE2D,
    RESOURCE_DIMENSION.TEXTURE2DARRAY, RESOURCE_DIMENSION.TEXTURE3D].map(shape=>assemble({
    kind: SHADER_KIND.PIXEL, inputs: [],
    outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0,
        componentType: to }],
    instructions: [dclResource(0, shape, from), dclOutput(o(0)), dclTemps(1),
        mov(r(0), l(0, 0, 0, 0)), ld(r(0), r(0), t(0)), mov(o(0), r(0)), ret()] }))));

const ELEMENTS = ['POSITION', 'COLOR'].map((SemanticName, at)=>({ SemanticName, SemanticIndex: 0,
    Format: F.R32G32B32A32_FLOAT, InputSlot: 0, AlignedByteOffset: at * 16, InputSlotClass: 0,
    InstanceDataStepRate: 0 }));
const [VERTEX, STREAM, LAYOUT, STAGED, PIXEL, TEXTURES, VIEWS] = [1, 2, 3, 4, 10, 50, 60];
/** The numbers the core gives to its own are past these. */
const NUMBERS = 400;

/**
 * What a GPU's memory holds as the calls are played, and what was read of it.
 *
 * @param {any[]} calls @returns {{ reads: any[], carries: number }}
 */
function playedOver(calls){
    /** @type {Map<any, Map<string, Uint8Array>>} */
    const textures = new Map();
    /** @type {Map<any, Uint8Array>} */
    const buffers = new Map();
    const texel = (/** @type {any} */ { format })=>(format.startsWith('rgba16') ? 8 : 4);
    const cornerOf = (/** @type {any} */ origin)=>(Array.isArray(origin) ? origin
        : Object.values(origin ?? {}));
    /** @param {any} texture @param {number} level */
    const sides = (texture, level)=>[texture.width >> level || 1, texture.height >> level || 1];
    /** @param {any} texture @param {number} level @param {number} layer */
    const levelOf = (texture, level, layer)=>{
        const held = textures.get(texture) ?? new Map();
        textures.set(texture, held);
        const key = `${level}:${layer}`;
        const [width, height] = sides(texture, level);
        held.has(key) || held.set(key, new Uint8Array(width * height * texel(texture)));
        return /** @type {Uint8Array} */ (held.get(key));
    };
    /** @param {any} buffer */
    const bytesOf = buffer=>{
        buffers.has(buffer) || buffers.set(buffer, new Uint8Array(buffer.size
            ?? buffer.descriptor.size));
        return /** @type {Uint8Array} */ (buffers.get(buffer));
    };
    /** Every slice a view sees, or one. @param {any} view @param {number} [slice] */
    const seenOf = ({ texture, viewDescriptor: of }, slice)=>{
        const { baseMipLevel: level = 0, mipLevelCount: levels = 1,
            baseArrayLayer: first = 0 } = of;
        const deep = of.dimension === '3d';
        return Array.from({ length: levels }, (_, mip)=>Array.from({ length: deep
            && slice === undefined ? texture.extent.layers >> level + mip || 1 : 1 }, (__, z)=>
            levelOf(texture, level + mip, slice ?? (deep ? z : first)))).flat();
    };
    /** A side of a copy: where its row begins, in what. @param {any} side @param {number} z
     * @param {number} row @param {number} rows */
    const rowOf = (side, z, row, rows)=>{
        if (!side.texture)
        {
            return { bytes: side.bytes ?? bytesOf(side.buffer), at: (side.offset ?? 0)
                + (z * (side.rowsPerImage ?? rows) + row) * side.bytesPerRow };
        }
        const [x = 0, y = 0, first = 0] = cornerOf(side.origin);
        const level = side.mipLevel ?? 0;
        return { bytes: levelOf(side.texture, level, first + z),
            at: ((y + row) * sides(side.texture, level)[0] + x) * texel(side.texture) };
    };
    /** @param {any} from @param {any} to @param {any} size */
    const copy = (from, to, size)=>{
        const [width, height, layers] = Array.isArray(size) ? [...size, 1, 1]
            : [size.width, size.height ?? 1, size.depthOrArrayLayers ?? 1];
        const length = width * texel(from.texture ?? to.texture);
        for (let z = 0; z < layers; z++)
        {
            for (let row = 0; row < height; row++)
            {
                const [source, into] = [rowOf(from, z, row, height), rowOf(to, z, row, height)];
                into.bytes.set(source.bytes.slice(source.at, source.at + length), into.at);
            }
        }
    };
    /** Bytes that are of what they are made of alone. @param {Uint8Array} into
     * @param {string} seed */
    const fill = (into, seed)=>{
        let word = parseInt(hash(new TextEncoder().encode(seed)).slice(0, 8), 16);
        for (let at = 0; at < into.length; at++)
        {
            word = Math.imul(word ^ word >>> 13, 0x5bd1e995) + at >>> 0;
            into[at] = word >>> 24;
        }
    };
    /** @type {any[]} */
    const reads = [];
    let carries = 0;
    /** @type {any} */
    let now = {};
    for (const call of calls)
    {
        switch (call.op)
        {
            case 'writeTexture':
                copy({ ...call.layout, bytes: call.bytes }, call.destination, call.size);
                break;
            case 'writeBuffer':
                bytesOf(call.buffer).set(new Uint8Array(call.bytes.buffer ?? call.bytes,
                    call.bytes.byteOffset ?? 0, call.size), call.bufferOffset);
                break;
            case 'copyBufferToBuffer':
                bytesOf(call.destination).set(bytesOf(call.source).slice(call.sourceOffset,
                    call.sourceOffset + call.size), call.destinationOffset);
                break;
            case 'copyBufferToTexture':
            case 'copyTextureToTexture':
                copy(call.source, call.destination, call.size);
                break;
            case 'copyTextureToBuffer': {
                copy(call.source, call.destination, call.size);
                // GPUBufferUsage.MAP_READ: on its way to the program.
                if (call.destination.buffer.descriptor.usage & 1)
                {
                    const { texture, mipLevel = 0, origin } = call.source;
                    const first = cornerOf(origin)[2] ?? 0;
                    const slices = call.size.depthOrArrayLayers ?? call.size[2] ?? 1;
                    for (let slice = first; slice < first + slices; slice++)
                    {
                        reads.push(`read ${hash(levelOf(texture, mipLevel, slice))}`);
                    }
                }
                else
                {
                    carries++;
                }
                break;
            }
            case 'beginRenderPass': {
                const [{ view, loadOp, clearValue, depthSlice }] = call.descriptor.colorAttachments;
                const [into] = seenOf(view, depthSlice);
                now = { into, format: view.viewDescriptor.format ?? view.texture.format,
                    groups: [], slice: depthSlice };
                loadOp === 'clear' && fill(into, `${now.format} ${Object.values(clearValue)
                    .map(Math.fround)}`);
                break;
            }
            case 'setPipeline':
                now.whole = !call.pipeline.descriptor.vertex.buffers?.length;
                break;
            case 'setBindGroup':
                now.groups[call.index] = call.group;
                break;
            case 'draw': {
                const seen = now.groups.flatMap((/** @type {any} */ group)=>group.entries)
                    .map((/** @type {any} */ { resource })=>resource).filter(
                        (/** @type {any} */ one)=>one.texture).map((/** @type {any} */ view)=>{
                        const { format = view.texture.format } = view.viewDescriptor;
                        return `${format} ${seenOf(view).map(hash)}`;
                    });
                // A level made of the one above is all written, whatever was there.
                const drawn = now.whole ? `level ${now.slice ?? 0} in ${now.format} of ${seen}`
                    : `draw into ${now.format} ${hash(now.into)} of ${seen}`;
                reads.push(drawn);
                fill(now.into, drawn);
                break;
            }
            default:
        }
    }
    return { reads, carries };
}

/** @param {any} desc */
const described = desc=>({ Width: SIDE, Height: SIDE, SampleDesc: { Count: 1, Quality: 0 },
    Usage: 0, BindFlags: 0x28, CPUAccessFlags: 0, MiscFlags: 1, ...desc });

/**
 * A program made from a seed, on both sides.
 *
 * @param {number} seed
 */
async function program(seed){
    const sides = /** @type {Side[]} */ ([inJavaScript({ features: [], unclips: false }),
        inRust({ features: [], unclips: false })]);
    const [, core] = /** @type {any[]} */ (sides);
    Array.from({ length: NUMBERS }, ()=>core.drawing.name());
    const { once, pick, roll, word } = diceOf(seed);
    const bytes = (/** @type {number} */ length)=>new Uint8Array(Uint32Array.from(
        { length: length / 4 }, word).buffer);
    /** @param {(side: any) => void} call */
    const both = call=>sides.forEach(call);
    /** @param {...number[]} records */
    const play = (...records)=>both(side=>side.play(Uint32Array.from(records.flat())));
    const family = pick(FAMILIES);
    const volume = once(4);
    /** @type {{ MipLevels: number, Format: number, Depth?: number, ArraySize?: number }} */
    const shape = { MipLevels: 1 + roll(3), ...volume ? { Depth: 4 } : { ArraySize: 1 + roll(2) },
        Format: family.typeless };
    const { Depth = 1, ArraySize = 1 } = shape;
    const layered = ArraySize > 1;
    const kindOfView = volume ? 2 : Number(layered);
    /** D3D10_SRV_DIMENSION and D3D10_RTV_DIMENSION. */
    const [VIEW, TARGET] = [[4, 5, 8], [4, 5, 8]].map(all=>all[kindOfView]);
    const depthOf = (/** @type {number} */ level)=>Depth >> level || 1;
    both(side=>{
        side.shader(VERTEX, colouredVertexShader(), false);
        side.layout(LAYOUT, ELEMENTS, colouredVertexShader());
        side.buffer(STREAM, new Uint8Array(96), 1);
        PIXELS.forEach((code, at)=>side.shader(PIXEL + at, code, true));
    });
    /** @param {number} level */
    const imageOf = level=>{
        const side = SIDE >> level;
        return { bytes: bytes(side * side * family.bytes * depthOf(level)),
            pitch: side * family.bytes, slice: side * side * family.bytes };
    };
    const count = shape.MipLevels * ArraySize;
    const textures = [0, 1].map(at=>{
        const first = once(2) ? Array.from({ length: count }, (_, sub)=>
            imageOf(sub % shape.MipLevels)) : null;
        both(side=>side.texture(TEXTURES + at, `texture ${at}`, described(shape), first));
        return TEXTURES + at;
    });
    const place = sides[0].placed(STAGED, described({ ...shape, BindFlags: 0, MiscFlags: 0 }));
    sides[1].placed(STAGED, described({ ...shape, BindFlags: 0, MiscFlags: 0 }), undefined, place);
    play(record('VSSetShader', VERTEX), record('IASetInputLayout', LAYOUT),
        record('IASetPrimitiveTopology', 4),
        record('IASetVertexBuffers', 0, 1, STREAM, 32, 0),
        record('RSSetViewports', 1, 0, 0, SIDE, SIDE, bits(0), bits(1)));
    let next = VIEWS;
    /** @type {Map<string, number>} */
    const made = new Map();
    /** A view, made as it is first asked for. @param {boolean} drawn @param {number} of
     * @param {number} Format @param {number} level @param {number} layer
     * @param {boolean} [all]  every level */
    const view = (drawn, of, Format, level, layer, all = false)=>{
        const key = [drawn, of, Format, level, layer, all].join();
        if (!made.has(key))
        {
            made.set(key, next++);
            const slices = layered ? { FirstArraySlice: layer, ArraySize: 1 }
                : volume && drawn ? { FirstWSlice: layer, WSize: 1 } : {};
            const whole = described(shape);
            both(side=>(drawn ? side.target(made.get(key), { of, depth: false, whole,
                desc: { Format, ViewDimension: TARGET, MipSlice: level, ...slices } })
                : side.view(made.get(key), { of, whole, desc: { Format,
                    ViewDimension: VIEW, MostDetailedMip: level,
                    MipLevels: all ? shape.MipLevels : 1, ...slices } })));
        }
        return /** @type {number} */ (made.get(key));
    };
    /** A level, and a layer of it or a slice. @returns {[number, number]} */
    const at = ()=>{
        const level = roll(shape.MipLevels);
        return [level, roll(volume ? depthOf(level) : ArraySize)];
    };
    const subresource = (/** @type {[number, number]} */ [level, layer])=>
        (volume ? 0 : layer) * shape.MipLevels + level;
    const steps = {
        draw(){
            const [from, into] = once(2) ? textures : [...textures].reverse();
            const [[format, kind], [target, written]] = [pick(family.views), pick(family.views)];
            play(record('PSSetShader', PIXEL + (kind * 3 + written) * 3 + kindOfView),
                record('OMSetRenderTargets', 1, 0, view(true, into, target, ...at())),
                record('PSSetShaderResources', 0, 1, view(false, from, format, ...at())),
                ...Array.from({ length: 1 + roll(3) }, ()=>record('Draw', 3, 0)));
        },
        clear(){
            const [format] = pick(family.views);
            play(record('ClearRenderTargetView', view(true, pick(textures), format, ...at()),
                ...[0, 0, 0, 0].map(()=>bits(roll(2)))));
        },
        update(){
            const [level, layer] = at();
            const side = SIDE >> level;
            const box = once(2) && side > 2 ? { left: 1, top: 0, front: 0, right: side - 1,
                bottom: 2, back: volume ? depthOf(level) : 1 } : null;
            const image = imageOf(level);
            const to = pick(textures);
            both(one=>one.updateTexture(to, subresource([level, layer]), box, image));
        },
        copy(){
            const [to, from] = once(2) ? textures : [...textures].reverse();
            const [[level, layer], other] = [at(), roll(ArraySize)];
            const box = once(2) && SIDE >> level > 2 ? { left: 0, top: 1, front: 0, right: 2,
                bottom: 2, back: 1 } : null;
            both(one=>one.copy(to, subresource([level, layer]), [box ? 1 : 0, 0, 0], from,
                subresource([level, other]), box));
        },
        mips(){
            // Of the format the JavaScript keeps it in: it makes them as that whatever the view is.
            const [[format]] = family.views;
            if (!MIPS_GENERATED.test(
                textureStorage(format, D3D10_BIND.SHADER_RESOURCE)?.format ?? ''))
            {
                // Of these it makes none: `promised.itest.js` is theirs.
                return;
            }
            const shown = view(false, pick(textures), format, 0, roll(ArraySize), true);
            both(one=>one.mips(shown));
        },
        whole(){
            both(one=>one.copyAll(textures[0], textures[1]));
        },
        read(){
            const of = subresource(at());
            const from = pick(textures);
            both(one=>one.copy(STAGED, of, [0, 0, 0], from, of, null));
        },
    };
    for (let step = 0; step < 24; step++)
    {
        pick([steps.draw, steps.draw, steps.draw, steps.clear, steps.update, steps.copy,
            steps.whole, steps.read, steps.mips])();
        if (once(8))
        {
            await Promise.all(sides.map(side=>side.frame()));
        }
    }
    both(one=>textures.forEach(from=>Array.from({ length: count }, (_, sub)=>
        one.copy(STAGED, sub, [0, 0, 0], from, sub, null))));
    await Promise.all(sides.map(side=>side.frame()));
    return sides.map(({ gpu, said })=>({ ...playedOver(gpu.calls), said, errors: gpu.errors }));
}

test('a texture seen in several formats holds what was last written through any', async()=>{
    let [draws, levels, most, carried] = [0, 0, 0, 0];
    for (let seed = 1; seed <= ROUNDS; seed++)
    {
        const [own, core] = await program(seed);
        assert.deepEqual(core.errors, [], `seed ${seed}`);
        assert.deepEqual(own.said.filter(one=>one.startsWith('lost')), [], `seed ${seed}`);
        assert.deepEqual([...core.said].sort(), [...own.said].sort(), `seed ${seed}`);
        assert.deepEqual(core.reads, own.reads, `seed ${seed}`);
        draws += core.reads.filter(one=>one.startsWith('draw')).length;
        levels += core.reads.filter(one=>one.startsWith('level')).length;
        most += own.carries;
        carried += core.carries;
    }
    assert.ok(draws > ROUNDS * 10 && levels > ROUNDS, `${draws} draws, ${levels} levels made`);
    assert.ok(carried > ROUNDS && carried < most, `${carried} carried, ${most} by the JavaScript`);
});
