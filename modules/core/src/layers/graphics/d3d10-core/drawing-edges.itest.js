/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the gate of ordinary drawing (`drawing.itest.js`) meets by no chance: objects that come and
 * go, a frame that waits for its pipelines, a frame drawn for long, and every stop at what the core
 * cannot draw yet.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { D3D10_COMMANDS } from '../d3d10/commands.js';
import { DXGI_FORMAT } from '../d3d10/constants.js';
import { textureStorage } from '../d3d10/gpuformats.js';
import { boundAtDraws } from '../webgpu/internal/bound-at-draws.fixture.js';
import { OBJECT } from './drawing.mjs';
import { clearsAsSeen, hash, shownOf } from './drawn.fixture.js';
import { diceOf } from './random-shaders.fixture.js';
import {
    add, assemble, cb, colouredPixelShader, colouredVertexShader, dclConstantBuffer,
    dclGsInputPrimitive, dclGsOutputTopology, dclInput, dclInputSiv, dclMaxOutputVertexCount,
    dclOutput, dclOutputSiv, dclResource, dclTemps, dclThreadGroup, dclUavTyped, emit, ld, lu, mov,
    o, passThroughVertexShader, quadDomainShader, quadHullShader, r, ret, solidPixelShader,
    storeUavTyped, t, u, v, vgs,
} from '../d3d10/shader-fixtures.js';
import { SHADER_KIND, SYSTEM_VALUE } from '../d3d10/dxbc.js';
import { RESOURCE_DIMENSION, RETURN_TYPE } from '../d3d10/sm4.js';
import { bits, inJavaScript, inRust, placeOf, record } from './two-sides.fixture.js';

/** @typedef {import('./two-sides.fixture.js').Side} Side */

const PLAIN = { features: [], unclips: false };
/** With this both keep sixteen bits in 32-bit floats; without it, the core in halves. */
const FILTERS = { features: ['float32-filterable'], unclips: false };
const SIDE = 8;
const [VERTEX, PIXEL, LAYOUT, STREAM, COLOUR, DEPTH, TESTS, OTHER, MAPPED, VIEW, IMAGE,
    DEPTH_IMAGE, SLICES] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];
const ELEMENTS = ['POSITION', 'COLOR'].map((SemanticName, at)=>({ SemanticName, SemanticIndex: 0,
    Format: DXGI_FORMAT.R32G32B32A32_FLOAT, InputSlot: 0, AlignedByteOffset: at * 16,
    InputSlotClass: 0, InstanceDataStepRate: 0 }));
/** @param {number} Format @param {number} BindFlags @param {number} [width]
 * @param {number} [ArraySize] */
const described = (Format, BindFlags, width = SIDE, ArraySize = 1)=>({ Width: width, Height: width,
    MipLevels: 1, ArraySize, Format, SampleDesc: { Count: 1, Quality: 0 }, Usage: 0, BindFlags,
    CPUAccessFlags: 0, MiscFlags: 0 });
const FACE = { StencilFailOp: 1, StencilDepthFailOp: 1, StencilPassOp: 1, StencilFunc: 8 };
/** @param {number} value */
const vertices = value=>new Uint8Array(new Float32Array(24).fill(value).buffer);
const TRIANGLE = record('Draw', 3, 0);

/** One that reads a constant. */
const constantVertexShader = ()=>assemble({ kind: SHADER_KIND.VERTEX,
    inputs: [{ name: 'POSITION', register: 0 }, { name: 'COLOR', register: 1 }],
    outputs: [{ name: 'SV_POSITION', systemValue: SYSTEM_VALUE.POSITION, register: 0 },
        { name: 'COLOR', register: 1 }],
    instructions: [dclConstantBuffer(0, 1), dclInput(v(0)), dclInput(v(1)),
        dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(1)), add(o(0), v(0), cb(0, 0)),
        add(o(1), v(1), cb(0, 0)), ret()] });

/** One that reads an element through a view. */
const elementVertexShader = ()=>assemble({ kind: SHADER_KIND.VERTEX,
    inputs: [{ name: 'POSITION', register: 0 }],
    outputs: [{ name: 'SV_POSITION', systemValue: SYSTEM_VALUE.POSITION, register: 0 },
        { name: 'COLOR', register: 1 }],
    instructions: [dclResource(0, RESOURCE_DIMENSION.BUFFER, RETURN_TYPE.FLOAT), dclInput(v(0)),
        dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(1)), mov(o(0), v(0)),
        ld(o(1), lu(0, 0, 0, 0), t(0)), ret()] });

/** One whose colour is a texel of a texture. */
const texelVertexShader = ()=>assemble({ kind: SHADER_KIND.VERTEX,
    inputs: [{ name: 'POSITION', register: 0 }, { name: 'COLOR', register: 1 }],
    outputs: [{ name: 'SV_POSITION', systemValue: SYSTEM_VALUE.POSITION, register: 0 },
        { name: 'COLOR', register: 1 }],
    instructions: [dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT), dclInput(v(0)),
        dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(1)), mov(o(0), v(0)),
        ld(o(1), lu(0, 0, 0, 0), t(0)), ret()] });

/** One that reads a texel of a texture. */
const texelPixelShader = ()=>assemble({ kind: SHADER_KIND.PIXEL,
    inputs: [{ name: 'SV_POSITION', systemValue: SYSTEM_VALUE.POSITION, register: 0 },
        { name: 'COLOR', register: 1 }],
    outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
    instructions: [dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.UNORM),
        dclOutput(o(0)), ld(o(0), lu(0, 0, 0, 0), t(0)), ret()] });

/** A coloured triangle over one target, all of it bound. @param {Side} side */
function scene(side){
    const images = { colour: described(DXGI_FORMAT.R8G8B8A8_UNORM, 32),
        depth: described(DXGI_FORMAT.D32_FLOAT, 64, 16) };
    side.texture(IMAGE, 'colour', images.colour);
    side.texture(DEPTH_IMAGE, 'depth', images.depth);
    side.shader(VERTEX, colouredVertexShader(), false);
    side.shader(PIXEL, colouredPixelShader(), true);
    side.layout(LAYOUT, ELEMENTS, colouredVertexShader());
    side.buffer(STREAM, vertices(0.5), 1);
    side.target(COLOUR, { of: IMAGE, depth: false, desc: null, whole: images.colour });
    side.target(DEPTH, { of: DEPTH_IMAGE, depth: true, desc: null, whole: images.depth });
    side.depth(TESTS, { DepthEnable: false, DepthWriteMask: 1, DepthFunc: 2, StencilEnable: false,
        StencilReadMask: 255, StencilWriteMask: 255, FrontFace: FACE, BackFace: FACE });
    play(side, record('VSSetShader', VERTEX), record('PSSetShader', PIXEL),
        record('IASetInputLayout', LAYOUT), record('IASetPrimitiveTopology', 4),
        record('IASetVertexBuffers', 0, 1, STREAM, 32, 0),
        record('OMSetRenderTargets', 1, 0, COLOUR),
        record('RSSetViewports', 1, 0, 0, SIDE, SIDE, bits(0), bits(1)));
}
/** @param {Side} side @param {...number[]} records */
const play = (side, ...records)=>side.play(Uint32Array.from(records.flat()));
/** @param {{ floors?: boolean, delay?: number }} [more] */
function ready(more){
    const side = inRust({ ...PLAIN, ...more });
    scene(side);
    return side;
}

test('every call of the ring is one the core has', ()=>{
    for (const name of Object.keys(D3D10_COMMANDS.COMMANDS))
    {
        const side = inRust(PLAIN);
        play(side, record(name, 0, 0, 0, 0, 0, 0, 0));
    }
    const refusing = inRust(PLAIN);
    assert.throws(()=>play(refusing, [97, 8]), /could not have written/);
    assert.ok(refusing.said.some((/** @type {any} */ line)=>
        String(line).includes('a record of slot 97 and 8 bytes, 8 on from it')),
    JSON.stringify(refusing.said));
    assert.throws(()=>play(inRust(PLAIN), [D3D10_COMMANDS.commandSlot('Draw'), 400]),
        /could not have written/);
});

test('an object made under the number of one let go of is the one drawn with', async()=>{
    const side = ready();
    const { drawing, gpu } = side;
    play(side, TRIANGLE);
    const [before] = await side.frame();
    play(side, TRIANGLE);
    // Of the frame that is being made as well: its draws still name what goes.
    for (const number of [STREAM, VERTEX, PIXEL, LAYOUT])
    {
        drawing.letGo(number);
    }
    side.buffer(STREAM, vertices(0.25), 1);
    side.shader(VERTEX, passThroughVertexShader(), false);
    side.shader(PIXEL, solidPixelShader([1, 0, 0, 1]), true);
    side.layout(LAYOUT, ELEMENTS.slice(0, 1), passThroughVertexShader());
    // What was bound is gone from where it was.
    play(side, record('IASetVertexBuffers', 0, 1, STREAM, 32, 0), record('VSSetShader', VERTEX),
        record('PSSetShader', PIXEL), record('IASetInputLayout', LAYOUT), TRIANGLE);
    const [same, other] = await side.frame();
    assert.deepEqual(same, before);
    assert.notEqual(other.pipeline.vertex, before.pipeline.vertex);
    assert.notDeepEqual(other.streams, before.streams);
    assert.deepEqual(gpu.errors, []);
    assert.equal(gpu.count('destroy'), 1, 'the buffer let go of is destroyed once');
});

test('a frame waits for its own pipelines, and what is called meanwhile is of the next', async()=>{
    const side = ready({ delay: 20 });
    const { drawing, gpu } = side;
    const drawn = [];
    play(side, TRIANGLE);
    const first = drawing.finish();
    assert.ok(first);
    // Written over while the first waits, which reads it as it was.
    side.update(STREAM, 0, vertices(0.25));
    play(side, TRIANGLE);
    drawing.letGo(STREAM);
    side.buffer(STREAM, vertices(0.75), 1);
    play(side, record('IASetVertexBuffers', 0, 1, STREAM, 32, 0), TRIANGLE);
    drawing.finish();
    assert.equal(gpu.count('submit'), 0);
    await first;
    assert.equal(gpu.count('submit'), 2, 'each in its turn');
    drawn.push(...side.drawn().filter((/** @type {any} */ one)=>one.draw));
    play(side, TRIANGLE);
    assert.equal(drawing.finish(), undefined, 'one that is there is not waited for');
    const streams = drawn.map(one=>one.streams[0]);
    assert.equal(new Set(streams).size, 3, 'each draw its own vertices');
    for (const [at, value] of [0.5, 0.25, 0.75].entries())
    {
        const alone = ready();
        alone.update(STREAM, 0, vertices(value));
        play(alone, TRIANGLE);
        const [one] = (await alone.frame()).filter((/** @type {any} */ each)=>each.draw);
        assert.equal(streams[at], one.streams[0], `draw ${at}`);
    }
    assert.deepEqual(gpu.errors, []);
});

test('constants given what the GPU has are read so by each draw, and the program\'s again once'
    + ' it gives them all', async()=>{
    const side = ready();
    const [CONSTANTS, FILLED] = [60, 61];
    side.shader(SLICES, assemble({ kind: SHADER_KIND.PIXEL, major: 5,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [dclConstantBuffer(0, 2), dclOutput(o(0)), mov(o(0), cb(0, 1)), ret()] }),
    true);
    const of = (/** @type {number} */ value, bytes = 16)=>new Uint8Array(bytes).fill(value);
    side.buffer(CONSTANTS, of(1), 4);
    side.buffer(FILLED, of(2, 32), 16);
    const box = (/** @type {number} */ left, /** @type {number} */ right)=>({ left, right, top: 0,
        bottom: 1, front: 0, back: 1 });
    play(side, record('PSSetShader', SLICES), record('PSSetConstantBuffers', 0, 1, CONSTANTS));
    /** All of them, then a part, then the program's own part, and all of them again. */
    const changes = [()=>{}, ()=>side.copy(CONSTANTS, 0, [0, 0, 0], FILLED, 0, box(0, 16)), ()=>{
        side.update(FILLED, 0, of(3, 32));
        side.copy(CONSTANTS, 0, [8, 0, 0], FILLED, 0, box(4, 8));
    }, ()=>side.update(CONSTANTS, 4, of(4, 4)), ()=>side.update(CONSTANTS, 0, of(5))];
    const seen = [];
    for (const change of changes)
    {
        change();
        play(side, TRIANGLE);
        await side.frame();
        const [range] = boundAtDraws(side.gpu.calls).at(-1)?.[1] ?? [];
        seen.push([...range.range].filter((_, at)=>at % 4 === 0));
    }
    assert.deepEqual(seen, [[1, 1, 1, 1], [2, 2, 2, 2], [2, 2, 3, 2], [2, 4, 3, 2], [5, 5, 5, 5]]
        .map(own=>[...own, 0, 0, 0, 0]));
    // In one frame each change is between the draws it was made between.
    side.gpu.calls.length = 0;
    changes.forEach(change=>{
        change();
        play(side, TRIANGLE);
    });
    await side.frame();
    const turns = side.gpu.calls.map(({ op })=>op).filter(op=>/^draw|^copyBufferToBuffer/.test(op))
        .map(op=>op[0]).join('');
    assert.match(turns, /^dc+dc+dc+dd$/);
    assert.deepEqual(side.gpu.errors, []);
});

test('a frame drawn again and again makes nothing and takes no more memory', async()=>{
    const side = ready();
    const constants = new Uint8Array(64).fill(7);
    side.buffer(OTHER, constants, 4);
    side.mapped(MAPPED, 96, 1);
    // And what the GPU works out: levels, samples counted, and a target of another size.
    const levels = { ...described(DXGI_FORMAT.R8G8B8A8_UNORM, 40), MipLevels: 3, MiscFlags: 1 };
    side.texture(SLICES, 'levels', levels);
    side.view(VIEW, { of: SLICES, desc: null, whole: levels });
    const frame = async(/** @type {number} */ at)=>{
        side.mips(VIEW);
        side.drawing.countFrom(1);
        play(side, record('OMSetRenderTargets', 1, DEPTH, COLOUR), TRIANGLE,
            record('OMSetRenderTargets', 1, 0, COLOUR));
        side.drawing.countTo(1);
        for (let draw = 0; draw < 20; draw++)
        {
            constants[0] = at + draw;
            side.update(OTHER, 0, constants);
            side.update(STREAM, 0, vertices(at + draw));
            side.update(STREAM, 32, vertices(draw).subarray(0, 32));
            // Two places in turn, as the guest's map has them for a DISCARD.
            const place = 0x10000 * (1 + draw % 2);
            side.store(place, vertices(at + draw));
            play(side, record('VSSetConstantBuffers', 0, 1, OTHER), TRIANGLE,
                record('Buffer.Unmap', MAPPED, place, 4),
                record('IASetVertexBuffers', 0, 1, MAPPED, 32, 0), TRIANGLE,
                record('IASetVertexBuffers', 0, 1, STREAM, 32, 0));
        }
        assert.equal((await side.frame()).length, 43);
    };
    for (let at = 0; at < 5; at++)
    {
        await frame(at);
    }
    const made = ()=>side.gpu.calls.filter(({ op })=>/^create(?!CommandEncoder)/.test(op)).length;
    const [before, memory] = [made(), side.drawing.memory()];
    for (let at = 0; at < 100; at++)
    {
        await frame(at);
    }
    assert.deepEqual([made(), side.drawing.memory()], [before, memory]);
});

test('a buffer mapped between two draws is read by each as it was, and the pass goes on', async()=>{
    const PAGE = 4096;
    const [place, other] = [0x10000, 0x20000];
    /** @param {Side} side @param {number} first  a vertex */
    const draw = (side, first)=>play(side, record('Draw', 3, first));
    for (const viewed of [false, true])
    {
        const side = ready();
        side.mapped(MAPPED, PAGE * 3, viewed ? 8 : 1, [place, other]);
        if (viewed)
        {
            side.bufferView(VIEW, { of: MAPPED, format: 2, first: 0, count: 8, bytes: 16 });
            side.shader(OTHER, elementVertexShader(), false);
            play(side, record('VSSetShader', OTHER), record('VSSetShaderResources', 0, 1, VIEW));
        }
        else
        {
            play(side, record('IASetVertexBuffers', 0, 1, MAPPED, 32, 0));
        }
        const unmap = (/** @type {number} */ at, /** @type {number} */ how)=>
            play(side, record('Buffer.Unmap', MAPPED, at, how));
        side.store(place, new Uint8Array(PAGE * 3).fill(1));
        unmap(place, 4);
        draw(side, 0);
        // Two pages apart, written beside what was drawn with.
        side.store(place + PAGE, vertices(2));
        side.store(place + PAGE * 2, vertices(3));
        side.store(place + PAGE * 2 - 32, vertices(3).subarray(0, 32));
        unmap(place, 5);
        draw(side, PAGE / 32);
        draw(side, PAGE * 2 / 32);
        side.store(other, new Uint8Array(PAGE * 3).fill(4));
        unmap(other, 4);
        draw(side, 0);
        const drawn = await side.frame();
        const read = new Set(drawn.map((/** @type {any} */ one)=>(viewed ? one.groups[0]['16']
            : one.streams[0])));
        // A view's buffer is hashed whole: what overwrites nothing in use came before every draw.
        assert.equal(read.size, viewed ? 2 : 4);
        assert.deepEqual([side.gpu.count('beginRenderPass'), side.gpu.count('copyBufferToBuffer')],
            [1, 0]);
    }
    // And a write apart on two pages is both of them, and no page between.
    const side = ready();
    side.mapped(MAPPED, PAGE * 3, 1, [place]);
    side.store(place, new Uint8Array(PAGE * 3).fill(1));
    play(side, record('Buffer.Unmap', MAPPED, place, 4));
    await side.frame();
    const before = side.gpu.calls.length;
    side.store(place, vertices(2));
    side.store(place + PAGE * 2, vertices(3));
    play(side, record('Buffer.Unmap', MAPPED, place, 5));
    assert.deepEqual(side.gpu.calls.slice(before).map(({ op, bufferOffset, size })=>
        [op, bufferOffset, size]), [['writeBuffer', 0, PAGE], ['writeBuffer', PAGE * 2, PAGE]]);
});

test('a buffer filled at rising places between its draws sends the frame in no more parts than'
    + ' JavaScript\'s', async()=>{
    // A program's buffer of a frame's vertices, and one of indices: no overwrite, a part a draw.
    const [LENGTH, DRAWS, place, indices] = [3 * 32, 120, 0x10000, 0x20000];
    /** @type {number[][]} */
    const frames = [];
    for (const make of [inRust, inJavaScript])
    {
        const side = make(PLAIN);
        scene(side);
        side.mapped(MAPPED, LENGTH * DRAWS, 1, [place]);
        side.mapped(OTHER, 6 * DRAWS, 2, [indices]);
        play(side, record('IASetVertexBuffers', 0, 1, MAPPED, 32, 0),
            record('IASetIndexBuffer', OTHER, DXGI_FORMAT.R16_UINT, 0));
        const counted = [];
        for (let frame = 0; frame < 3; frame++)
        {
            const before = ['submit', 'beginRenderPass', 'copyBufferToBuffer']
                .map(op=>side.gpu.count(op));
            for (let at = 0; at < DRAWS; at++)
            {
                // The first of a frame takes the buffer anew, as programs do.
                side.store(place + at * LENGTH, vertices(at + frame).subarray(0, LENGTH));
                side.store(indices + at * 6,
                    new Uint8Array(Uint16Array.of(at * 3, at * 3 + 1, at * 3 + 2).buffer));
                play(side, record('Buffer.Unmap', MAPPED, place, at === 0 ? 4 : 5),
                    record('Buffer.Unmap', OTHER, indices, at === 0 ? 4 : 5),
                    record('DrawIndexed', 3, at * 3, 0));
            }
            const drawn = await side.frame();
            counted.push([drawn.length, ...['submit', 'beginRenderPass', 'copyBufferToBuffer']
                .map((op, n)=>side.gpu.count(op) - before[n])]);
        }
        assert.deepEqual(side.gpu.errors, []);
        frames.push(counted[2]);
    }
    const [core, reference] = frames;
    assert.ok(core.every((count, n)=>count <= reference[n]), `${core} and ${reference}`);
});

test('of a buffer written in many places no page between them is read', async()=>{
    // One that was not written may be on a disk, and read as zeros.
    const [PAGE, PLACES, place] = [4096, 40, 0x10000];
    const side = ready();
    side.mapped(MAPPED, PAGE * PLACES * 2, 1, [place]);
    side.store(place, new Uint8Array(PAGE * PLACES * 2).fill(1));
    play(side, record('Buffer.Unmap', MAPPED, place, 4));
    await side.frame();
    const before = side.gpu.calls.length;
    const pages = Array.from({ length: PLACES }, (_, at)=>at * 2 * PAGE);
    pages.forEach(at=>side.store(place + at, vertices(at)));
    play(side, record('Buffer.Unmap', MAPPED, place, 5));
    assert.deepEqual(side.gpu.calls.slice(before).map(({ op, bufferOffset, size })=>
        [op, bufferOffset, size]), pages.map(at=>['writeBuffer', at, PAGE]));
});

test('a depth image of another size than the targets is left out where nothing tests it',
    async()=>{
        const sides = [inJavaScript(PLAIN), inRust(PLAIN)];
        const drawn = [];
        for (const side of sides)
        {
            scene(side);
            play(side, record('OMSetRenderTargets', 1, DEPTH, COLOUR),
                record('OMSetDepthStencilState', TESTS, 0), TRIANGLE);
            drawn.push(await side.frame());
        }
        assert.deepEqual(drawn[1], drawn[0]);
        assert.equal(drawn[1][0].depth, null);
    });

test('a viewport of Direct3D 11 is of floats, its corner past the edge a whole pixel', async()=>{
    const side = ready({ floors: true });
    play(side, record('Context.RSSetViewports', 1,
        ...[-1.5, 0.25, 4.5, 6, 0, 1].map(bits)), TRIANGLE);
    const [{ viewport, scissor }] = await side.frame();
    assert.deepEqual([viewport, scissor], [[-2, 0.25, 4.5, 6, 0, 1], [0, 0, 3, 7]]);
});

/** R32G8X24's and R24G8's: the typeless, and the views of the depth and of the stencil. */
const DEPTHS = new Set([19, 21, 22, 44, 46, 47]);
/** The normalised formats of sixteen bits a channel. */
const SIXTEEN = new Set([11, 13, 35, 37, 56, 58]);
test('every format is kept in what the JavaScript keeps it in, or is refused by name', ()=>{
    const ALL = ['texture-compression-bc', 'depth32float-stencil8', 'texture-formats-tier1'];
    const numbers = [...new Set(Object.values(DXGI_FORMAT))].filter(one=>one > 0 && one < 100);
    let made = 0;
    const WIDE = 'float32-filterable';
    for (const features of [ALL, [...ALL, WIDE], []])
    {
        const has = (/** @type {string} */ name)=>features.includes(name);
        for (const bind of [8, 0x48])
        {
            const side = inRust({ features, unclips: false });
            for (const format of numbers)
            {
                const kept = textureStorage(format, bind, { compressed: has(ALL[0]),
                    depth32Stencil: has(ALL[1]), formatsTier1: has(ALL[2]),
                    sixteenBitStandIn: has(WIDE) })
                    // A depth's family is kept as one, where the JavaScript had nothing for it.
                    ?? (DEPTHS.has(format) && { viewFormats: [], format: format > 22 || !has(ALL[1])
                        ? 'depth24plus-stencil8' : 'depth32float-stencil8' });
                const make = ()=>side.drawing.make(OBJECT.TEXTURE, 1, 3, 4, 4, 1, 1, 1, format, 1,
                    bind);
                if (!kept)
                {
                    assert.throws(make, new RegExp(`a texture of format ${format},`));
                    continue;
                }
                make();
                made++;
                const { descriptor } = side.gpu.of('createTexture').at(-1);
                // The JavaScript names the twin of a typeless one alone; a back buffer has one too.
                if (SIXTEEN.has(format) && !has(WIDE))
                {
                    assert.match(descriptor.format, /^(r|rg|rgba)16float$/, `${format}`);
                    continue;
                }
                const [of, srgb] = kept.format.split(/-(?=srgb$)/);
                const twins = kept.viewFormats.length > 0 || /^(rgba8unorm|bgra8unorm|bc[1237].*)$/
                    .test(of) ? [srgb ? of : `${of}-srgb`] : [];
                assert.deepEqual([descriptor.format, descriptor.viewFormats], [kept.format, twins],
                    `${format} bound as ${bind}`);
                assert.ok(kept.viewFormats.every(one=>twins.includes(one)));
            }
        }
    }
    assert.ok(made > 180, `${made} made`);
});

test('a volume is written a slice at a time, and read whole', async()=>{
    const side = ready();
    const { drawing, gpu } = side;
    drawing.make(OBJECT.TEXTURE, OTHER, 4, 4, 2, 4, 2, 1, DXGI_FORMAT.R8G8B8A8_UNORM, 1, 8);
    // D3D10_SRV_DIMENSION_TEXTURE3D, all its levels.
    drawing.make(OBJECT.TEXTURE_VIEW, VIEW, OTHER, DXGI_FORMAT.R8G8B8A8_UNORM, 8, 0, 0xffffffff, 0,
        0xffffffff);
    const before = gpu.calls.length;
    const bytes = Uint8Array.from({ length: 200 }, (_, at)=>at);
    drawing.updateTexture(OTHER, 0, { left: 1, top: 0, front: 1, right: 3, bottom: 2, back: 3 },
        bytes, 16, 48);
    drawing.updateTexture(OTHER, 1, null, bytes, 8, 8);
    const written = gpu.calls.slice(before).map((/** @type {any} */ { op, destination, size,
        bytes: sent })=>[op, destination.mipLevel, Object.values(destination.origin), size,
        sent[0]]);
    assert.deepEqual(written, [['writeTexture', 0, [1, 0, 1], [2, 2, 1], 0],
        ['writeTexture', 0, [1, 0, 2], [2, 2, 1], 48], ['writeTexture', 1, [0, 0, 0], [2, 1, 1], 0],
        ['writeTexture', 1, [0, 0, 1], [2, 1, 1], 8]]);
    assert.deepEqual(gpu.errors, []);
});

test('a slice of a volume is drawn into, cleared and given levels on both alike', async()=>{
    const drawn = [];
    for (const side of [inJavaScript(PLAIN), inRust(PLAIN)])
    {
        scene(side);
        const volume = { Width: SIDE, Height: SIDE, Depth: 4, MipLevels: 2, Usage: 0,
            Format: DXGI_FORMAT.R8G8B8A8_UNORM, BindFlags: 40, CPUAccessFlags: 0, MiscFlags: 1 };
        side.texture(OTHER, 'volume', volume);
        side.view(VIEW, { of: OTHER, desc: null, whole: volume });
        // D3D10_RTV_DIMENSION_TEXTURE3D: two slices from the second on.
        side.target(SLICES, { of: OTHER, depth: false, whole: volume, desc: {
            Format: volume.Format, ViewDimension: 8, MipSlice: 0, FirstWSlice: 1, WSize: 2 } });
        play(side, record('ClearRenderTargetView', SLICES, ...[1, 0, 0.5, 1].map(bits)),
            record('OMSetRenderTargets', 1, 0, SLICES), TRIANGLE);
        side.mips(VIEW);
        drawn.push(clearsAsSeen()(await side.frame()));
        assert.deepEqual(side.gpu.errors, []);
    }
    assert.deepEqual(drawn[1], drawn[0]);
    assert.deepEqual(drawn[1].map((/** @type {any} */ one)=>one.clear ?? one.targets[0])
        .map((/** @type {string} */ name)=>name.replace(/^.*:3d:(\d).*?( slice .*)?$/, '$1$2')),
    ['0 slice 1', '0 slice 1', '0 slice 2', '1', '1 slice 1']);
});

test('a depth image of several layers is cleared in each', async()=>{
    for (const side of [inJavaScript(PLAIN), inRust(PLAIN)])
    {
        scene(side);
        const layers = described(DXGI_FORMAT.D32_FLOAT, 64, SIDE, 3);
        side.texture(OTHER, 'layers', layers);
        /** @param {number} number @param {number} first @param {number} count */
        const target = (number, first, count)=>side.target(number, { of: OTHER, depth: true,
            whole: layers, desc: { Format: layers.Format, ViewDimension: 4, MipSlice: 0,
                FirstArraySlice: first, ArraySize: count } });
        target(SLICES, 0, 3);
        [0, 1, 2].forEach(layer=>target(SLICES + 1 + layer, layer, 1));
        play(side, record('ClearDepthStencilView', SLICES, 1, bits(0.5), 0),
            ...[0, 1, 2].flatMap(layer=>[record('OMSetRenderTargets', 0, SLICES + 1 + layer),
                TRIANGLE]));
        const cleared = (await side.frame()).filter((/** @type {any} */ one)=>one.clear);
        assert.equal(cleared.length, 3);
    }
});

test('texels of another format, and blocks, are copied as the bytes they are', async()=>{
    const side = ready();
    const { drawing, gpu } = side;
    /** @param {number} number @param {number} format @param {number} width */
    const texture = (number, format, width)=>drawing.make(OBJECT.TEXTURE, number, 3, width, width,
        1, 1, 1, format, 1, 8);
    const WORDS = SLICES, BLOCKS = SLICES + 1;
    texture(OTHER, DXGI_FORMAT.R8G8B8A8_UNORM, 4);
    texture(WORDS, DXGI_FORMAT.R32_FLOAT, 4);
    drawing.updateTexture(OTHER, 0, null, Uint8Array.from({ length: 64 }, (_, at)=>at), 16, 0);
    drawing.copyAll(WORDS, OTHER);
    await side.frame();
    const floats = gpu.of('createTexture').find((/** @type {any} */ { texture: one })=>
        one.format === 'r32float').texture;
    assert.deepEqual([...floats.bytes], Array.from({ length: 64 }, (_, at)=>at));
    // Two by two texels of sixteen bytes are as many blocks.
    const compressed = inRust({ features: ['texture-compression-bc'], unclips: false });
    compressed.drawing.make(OBJECT.TEXTURE, OTHER, 3, 2, 2, 1, 1, 1,
        DXGI_FORMAT.R32G32B32A32_UINT, 1, 8);
    compressed.drawing.make(OBJECT.TEXTURE, BLOCKS, 3, 8, 8, 1, 1, 1, DXGI_FORMAT.BC3_UNORM, 1, 8);
    compressed.drawing.copyAll(BLOCKS, OTHER);
    await compressed.frame();
    assert.deepEqual([compressed.gpu.of('copyTextureToBuffer')[0].size,
        compressed.gpu.of('copyBufferToTexture')[0].size], [[2, 2, 1], [8, 8, 1]]);
    assert.deepEqual([...gpu.errors, ...compressed.gpu.errors], []);
});

test('a query begun again counts anew, and one that lost its draw says no number', async()=>{
    const side = inRust({ ...PLAIN, samples: 5 });
    scene(side);
    const { drawing } = side;
    drawing.countFrom(1);
    play(side, TRIANGLE, TRIANGLE);
    drawing.countTo(1);
    assert.equal(drawing.counted(1), null, 'its draws are on their way');
    const going = side.frame();
    drawing.countFrom(1);
    drawing.countTo(1);
    await going;
    assert.equal(drawing.counted(1), 0);
    drawing.countFrom(1);
    play(side, TRIANGLE);
    drawing.countTo(1);
    const { createBuffer } = side.gpu.device;
    side.gpu.device.createBuffer = (/** @type {any} */ descriptor)=>Object.assign(
        createBuffer(descriptor), { mapAsync: async()=>{
            throw new Error('gone');
        } });
    // Another frame's answers come by a buffer of their own.
    drawing.countFrom(2);
    Array.from({ length: 300 }, ()=>play(side, TRIANGLE));
    drawing.countTo(2);
    await side.frame();
    assert.ok(Number.isNaN(drawing.counted(2)));
    assert.match(side.said.join(), /what the GPU was to send back is lost: gone/);
});

test('draws that share their stand-ins share a pass, copied into before and back after', async()=>{
    const side = ready();
    const second = described(DXGI_FORMAT.R8G8B8A8_UNORM, 32);
    side.texture(OTHER, 'second', second);
    side.target(SLICES, { of: OTHER, depth: false, desc: null, whole: second });
    play(side, record('OMSetRenderTargets', 2, DEPTH, COLOUR, SLICES), TRIANGLE, TRIANGLE);
    await side.frame();
    const named = (/** @type {any} */ { texture })=>(texture.width === SIDE ? 'target' : 'stand-in');
    const made = side.gpu.calls.filter(({ op })=>/^(begin|draw|end|copy)/.test(op));
    assert.deepEqual(made.map(({ op, source, destination })=>(source
        ? `${named(source)} to ${named(destination)}` : op)), ['target to stand-in',
        'target to stand-in', 'beginRenderPass', 'draw', 'draw', 'endPass', 'stand-in to target',
        'stand-in to target']);
    assert.equal(new Set(made.map(({ source })=>source?.texture)).size, 5, 'two of each, and none');
});

test('more draws are counted than a set of counts has places for', async()=>{
    const side = inRust({ ...PLAIN, samples: 5 });
    scene(side);
    side.drawing.countFrom(1);
    play(side, ...Array.from({ length: 300 }, ()=>TRIANGLE));
    side.drawing.countTo(1);
    await side.frame();
    assert.equal(side.drawing.counted(1), 1500);
});

test('indices a draw has read are copied into as another buffer', async()=>{
    const side = ready();
    side.buffer(OTHER, new Uint8Array(64), 2);
    play(side, record('IASetIndexBuffer', OTHER, DXGI_FORMAT.R16_UINT, 0),
        record('DrawIndexed', 3, 0, 0));
    // The recording GPU throws where they are written in their own submit.
    side.copy(OTHER, 0, [0, 0, 0], STREAM, 0, { left: 0, right: 16, top: 0, bottom: 1, front: 0,
        back: 1 });
    play(side, record('DrawIndexed', 3, 0, 0));
    assert.equal((await side.frame()).length, 2);
});

test('texels written into what was drawn into come after the draw', async()=>{
    const side = ready();
    play(side, TRIANGLE);
    side.drawing.updateTexture(IMAGE, 0, null, new Uint8Array(SIDE * SIDE * 4), SIDE * 4, 0);
    await side.frame();
    assert.deepEqual(side.gpu.calls.map(({ op })=>op)
        .filter(op=>/^draw|writeTexture|ToTexture/.test(op)), ['draw', 'copyBufferToTexture']);
});

test('texels fewer than their rows are lost, and said', ()=>{
    const side = ready();
    side.drawing.updateTexture(IMAGE, 0, null, new Uint8Array(100), SIDE * 4, 0);
    assert.deepEqual(side.said, ['lost: UpdateSubresource of fewer bytes than its rows have']);
    assert.equal(side.gpu.count('writeTexture'), 0);
});

/** Bytes that tell their places apart. @param {number} length @param {number} [from] */
const counted = (length, from = 1)=>Uint8Array.from({ length }, (_, at)=>(at * 7 + from) % 251);
/** @param {number} left @param {number} top @param {number} right @param {number} bottom */
const boxOf = (left, top, right, bottom)=>({ left, top, front: 0, right, bottom, back: 1 });
/** Two sides with one world, each told what the first answered. */
/** @param {any} [can] */
function pair(can = PLAIN){
    const sides = [inJavaScript(can), inRust(can)];
    return { sides,
        /** @param {number} number @param {any} desc @param {string} [name] */
        placed(number, desc, name){
            const place = sides[0].placed(number, desc, name);
            sides[1].placed(number, desc, name, place);
            return place;
        },
        /** The bytes both find alike. @param {number} number @param {number} at
         * @param {number} address @param {number} length */
        async found(number, at, address, length){
            const [asked, own] = [await sides[0].found(number, at, address, length),
                await sides[1].found(number, at, address, length)];
            assert.deepEqual(own, asked);
            return own;
        } };
}

test('texels come back where the program reads them, a box beside what was there', async()=>{
    const { sides, placed, found } = pair();
    const RGBA = { ...described(DXGI_FORMAT.R8G8B8A8_UNORM, 8), MipLevels: 2, ArraySize: 2 };
    const texel = { bytes: 4 };
    const place = placed(OTHER, RGBA);
    for (const side of sides)
    {
        side.texture(IMAGE, 'from', RGBA, [0, 1, 2, 3].map(at=>{
            const width = at % 2 ? 4 : 8;
            return { bytes: counted(width * width * 4, at * 50), pitch: width * 4 };
        }));
        side.copyAll(OTHER, IMAGE);
        side.copy(OTHER, 2, [3, 5, 0], IMAGE, 0, boxOf(1, 2, 4, 4));
    }
    for (let at = 0; at < 4; at++)
    {
        const { at: from, length } = placeOf(RGBA, at, texel);
        const got = await found(OTHER, at, place + from, length);
        const wanted = counted(length, at * 50);
        if (at === 2)
        {
            const source = counted(256, 0);
            [0, 1].forEach(row=>wanted.set(source.subarray((2 + row) * 32 + 4, (2 + row) * 32 + 16),
                (5 + row) * 32 + 12));
        }
        assert.deepEqual(got, wanted);
    }
    sides.forEach(side=>assert.deepEqual(side.gpu.errors, []));
});

test('a buffer comes back, its part at any byte, and goes out again', async()=>{
    const { sides, placed, found } = pair();
    const place = placed(OTHER, { ByteWidth: 64, BindFlags: 0 });
    for (const side of sides)
    {
        side.buffer(STREAM, counted(48), 1);
        side.buffer(MAPPED, counted(64, 100), 1);
        side.copy(OTHER, 0, [5, 0, 0], STREAM, 0, boxOf(3, 0, 14, 1));
        side.buffer(VIEW, counted(32, 30), 4);
        side.copy(OTHER, 0, [40, 0, 0], VIEW, 0, boxOf(8, 0, 24, 1));
    }
    const wanted = new Uint8Array(64);
    wanted.set(counted(48).subarray(3, 14), 5);
    wanted.set(counted(32, 30).subarray(8, 24), 40);
    assert.deepEqual(await found(OTHER, 0, place, 64), wanted);
    for (const side of sides)
    {
        await side.written(OTHER, 0, place, 16, counted(48, 9));
        side.copyAll(MAPPED, OTHER);
        side.copyAll(OTHER, MAPPED);
    }
    wanted.set(counted(48, 9), 16);
    assert.deepEqual(await found(OTHER, 0, place, 64), wanted);
});

test('what is written after a copy into it stays, and a copy of it has what came', async()=>{
    const { sides, placed, found } = pair();
    const RGBA = described(DXGI_FORMAT.R8G8B8A8_UNORM, 8);
    const [place, second, third] = [OTHER, VIEW, MAPPED].map(number=>placed(number, RGBA));
    for (const side of sides)
    {
        await side.written(MAPPED, 0, third, 0, new Uint8Array(8).fill(255));
        side.texture(IMAGE, 'from', RGBA, [{ bytes: counted(256), pitch: 32 }]);
        side.copyAll(OTHER, IMAGE);
        side.copy(OTHER, 0, [2, 2, 0], MAPPED, 0, boxOf(0, 0, 2, 1));
        side.copyAll(VIEW, OTHER);
        side.copy(OTHER, 0, [0, 0, 0], MAPPED, 0, boxOf(5, 5, 6, 6));
    }
    const wanted = counted(256).fill(255, 72, 80);
    assert.deepEqual(await found(VIEW, 0, second, 256), wanted);
    assert.deepEqual(await found(OTHER, 0, place, 256), wanted.fill(0, 0, 4));
});

test('a back buffer is shown as a canvas takes it, the same on both', async()=>{
    const { sides } = pair();
    const FOUR = { SampleDesc: { Count: 4, Quality: 0 } };
    const F = DXGI_FORMAT;
    for (const format of [F.R8G8B8A8_UNORM, F.B8G8R8A8_UNORM, F.R16G16B16A16_FLOAT,
        F.R8G8B8A8_UNORM_SRGB, F.B8G8R8A8_UNORM_SRGB, F.R8G8B8A8_TYPELESS, F.R10G10B10A2_UNORM])
    {
        for (const samples of [{}, FOUR])
        {
            // Twice: what stands for it is made once.
            const shown = [];
            for (const side of sides)
            {
                side.texture(IMAGE, 'back', { ...described(format, 8 | 32), ...samples });
                samples === FOUR || side.updateTexture(IMAGE, 0, null, { bytes: counted(512),
                    pitch: 64 });
                shown.push([await side.present(IMAGE), await side.present(IMAGE)]);
                assert.deepEqual(side.gpu.errors, []);
            }
            assert.deepEqual(shown[1], shown[0], `format ${format}, ${JSON.stringify(samples)}`);
        }
    }
});

test('a back buffer only cleared is shown as it was cleared', async()=>{
    const { sides } = pair();
    const whole = described(DXGI_FORMAT.R8G8B8A8_UNORM_SRGB, 32);
    const shown = [];
    for (const side of sides)
    {
        side.texture(IMAGE, 'back', whole);
        side.target(COLOUR, { of: IMAGE, depth: false, desc: null, whole });
        play(side, record('ClearRenderTargetView', COLOUR, bits(1), bits(0), bits(1), bits(1)));
        shown.push((await side.present(IMAGE)).shown);
    }
    assert.equal(shown[1], shown[0]);
    assert.match(shown[1], /^rgba8unorm 8x8 0:0=/);
});

test('a back buffer presented each frame makes nothing new, and lets go of what it was shown by',
    async()=>{
        const side = inRust(PLAIN);
        side.texture(IMAGE, 'back', described(DXGI_FORMAT.R10G10B10A2_UNORM, 32));
        const made = ()=>['createTexture', 'createBindGroup', 'createBuffer']
            .map(name=>side.gpu.count(name));
        await side.present(IMAGE);
        const first = made();
        await side.present(IMAGE);
        assert.deepEqual(made(), first);
        side.drawing.letGo(IMAGE);
        await side.frame();
        assert.equal(side.gpu.count('destroyTexture'), 2, 'the back buffer, and what stood for it');
    });

test('what is on its way back goes out again as it came', async()=>{
    const { sides, placed } = pair();
    sides.forEach(scene);
    const RGBA = described(DXGI_FORMAT.R8G8B8A8_UNORM, 8 | 32);
    const place = placed(OTHER, RGBA);
    placed(SLICES, { ByteWidth: 96, BindFlags: 0 });
    const seen = [];
    for (const side of sides)
    {
        side.texture(DEPTH_IMAGE, 'from', RGBA, [{ bytes: counted(256), pitch: 32 }]);
        side.texture(MAPPED, 'to', RGBA);
        side.view(VIEW, { of: MAPPED, desc: null, whole: RGBA });
        side.shader(PIXEL, texelPixelShader(), true);
        play(side, record('PSSetShader', PIXEL), record('PSSetShaderResources', 0, 1, VIEW),
            TRIANGLE);
        // The first texels there are the program's own, and the rest the GPU's.
        await side.copyAll(OTHER, DEPTH_IMAGE);
        await side.copy(MAPPED, 0, [0, 0, 0], OTHER, 0, boxOf(2, 2, 8, 8));
        play(side, TRIANGLE);
        await side.copyAll(SLICES, STREAM);
        side.update(STREAM, 0, vertices(0.125));
        await side.copyAll(STREAM, SLICES);
        play(side, TRIANGLE);
        seen.push(await side.frame());
        assert.deepEqual(side.gpu.errors, []);
    }
    void place;
    assert.deepEqual(seen[1], seen[0]);
    assert.equal(seen[1].filter((/** @type {any} */ one)=>one.draw).length, 3);
    assert.deepEqual(seen[1].at(-1).streams, seen[1].at(-2).streams, 'what it was before');
});

test('a format a GPU has in something wider is kept in that, and comes back as it was', async()=>{
    const F = DXGI_FORMAT;
    /** @type {[number, number][]} */
    const formats = [[F.A8_UNORM, 1], [F.B8G8R8X8_UNORM, 4], [F.B8G8R8X8_UNORM_SRGB, 4],
        [F.R16_UNORM, 2], [F.R16_SNORM, 2], [F.R16G16_UNORM, 4], [F.R16G16_SNORM, 4],
        [F.R16G16B16A16_UNORM, 8], [F.R16G16B16A16_SNORM, 8], [F.R32G32B32_FLOAT, 12],
        [F.R32G32B32_UINT, 12], [F.R32G32B32_SINT, 12]];
    for (const [format, bytes] of formats)
    {
        const { sides, placed } = pair(FILTERS);
        const whole = { ...described(format, 8), MipLevels: 2 };
        const place = placed(OTHER, whole);
        // Every code of sixteen bits there is a place for: the ends and the middle among them.
        const first = Uint8Array.from({ length: 64 * bytes }, (_, at)=>[0, 0, 255, 255, 0, 128, 1,
            128, 255, 127][at % 10] ^ (at > 20 ? at * 31 & 255 : 0));
        for (const side of sides)
        {
            // What was never written holds nothing that is said.
            const images = [{ bytes: first, pitch: 8 * bytes },
                { bytes: counted(16 * bytes), pitch: 4 * bytes }];
            side.texture(IMAGE, 'from', whole, images);
            side.texture(DEPTH_IMAGE, 'to', whole, images);
            side.updateTexture(IMAGE, 0, boxOf(1, 2, 4, 4), { bytes: counted(2 * 40, 9),
                pitch: 40 });
            await side.copy(DEPTH_IMAGE, 0, [2, 1, 0], IMAGE, 0, boxOf(0, 2, 5, 6));
            await side.copyAll(OTHER, IMAGE);
            await side.written(OTHER, 1, place + 64 * bytes, bytes, counted(bytes * 2, 99));
            await side.copy(DEPTH_IMAGE, 1, [0, 1, 0], OTHER, 1, boxOf(0, 0, 3, 1));
            await side.frame();
            assert.deepEqual(side.gpu.errors, []);
        }
        const [asked, own] = sides.map(({ gpu })=>gpu.of('createTexture')
            .map((/** @type {any} */ call)=>shownOf(call.texture)));
        assert.deepEqual(own, asked, `format ${format}`);
        assert.ok(own.every((/** @type {string} */ one)=>/ 0:0=\w+ 1:0=/.test(one)), own.join());
        // But for what says nothing (A382): the fourth byte of B8G8R8X8, and the other code of -1.
        const signed = new Set([F.R16_SNORM, F.R16G16_SNORM, F.R16G16B16A16_SNORM]).has(
            /** @type {any} */ (format));
        const used = (/** @type {Uint8Array} */ all)=>(signed
            ? [...new Int16Array(all.slice().buffer)].map(code=>Math.max(code, -32767))
            : [...all].filter((_, at)=>format < F.B8G8R8X8_UNORM || at % 4 !== 3));
        for (const [at, from, length] of [[0, place, 64 * bytes], [1, place + 64 * bytes,
            16 * bytes]])
        {
            const [theirs, ours] = [await sides[0].found(OTHER, at, from, length),
                await sides[1].found(OTHER, at, from, length)];
            assert.deepEqual(used(ours), used(theirs), `format ${format}, level ${at}`);
        }
    }
});

test('what is drawn into one of sixteen bits comes back in its range, and that is said', async()=>{
    const { sides, placed, found } = pair(FILTERS);
    for (const [at, format] of [DXGI_FORMAT.R16_UNORM, DXGI_FORMAT.R16G16B16A16_SNORM,
        DXGI_FORMAT.A8_UNORM].entries())
    {
        const whole = described(format, 32);
        const [image, staged] = [30 + at, 40 + at];
        const place = placed(staged, whole);
        for (const side of sides)
        {
            side.texture(image, `target ${at}`, whole);
            side.target(50 + at, { of: image, depth: false, desc: null, whole });
            play(side, record('ClearRenderTargetView', 50 + at, bits(0.3), bits(-2), bits(7),
                bits(0.7)));
            await side.copyAll(staged, image);
        }
        await found(staged, 0, place, [2, 8, 1][at] * 64);
    }
    assert.deepEqual(sides[1].said, sides[0].said);
    assert.equal(sides[1].said.length, 2);
});

test('sixteen bits are kept in the nearest halves where a GPU filters no 32-bit floats', async()=>{
    const halfOf = (/** @type {number} */ value)=>{
        // Each half there is, and the nearest: of two as near the even one.
        const all = Array.from({ length: 0x3c01 }, (_, half)=>(half < 0x400 ? half / 2 ** 24
            : (1 + (half & 1023) / 1024) * 2 ** ((half >> 10) - 15)));
        const near = all.reduce((best, one, at)=>{
            const [was, is] = [Math.abs(all[best] - value), Math.abs(one - value)];
            return is < was || is === was && at % 2 === 0 ? at : best;
        }, 0);
        return near;
    };
    const codes = [0, 1, 2, 3, 15, 16, 127, 4095, 4097, 21845, 32767, 32768, 49153, 65503, 65534,
        65535];
    const side = inRust(PLAIN);
    side.texture(IMAGE, 'codes', { ...described(DXGI_FORMAT.R16_UNORM, 8), Width: 16, Height: 1 },
        [{ bytes: new Uint8Array(Uint16Array.from(codes).buffer), pitch: 32 }]);
    await side.frame();
    const { texture } = side.gpu.of('createTexture').at(-1);
    assert.equal(texture.format, 'r16float');
    assert.deepEqual([...new Uint16Array(texture.levels.get('0:0').slice().buffer)],
        codes.map(code=>halfOf(Math.fround(code / 65535))));
    assert.deepEqual(side.gpu.errors, []);
});

/** Two sides, the core's with pipelines that take their time, and a scene of both. */
function slowPair(){
    const both = { sides: [inJavaScript(PLAIN), inRust({ ...PLAIN, delay: 20 })] };
    both.sides.forEach(scene);
    return both;
}
/** One that is not there yet, of a colour of its own. @param {Side} side @param {number} at */
const another = (side, at)=>{
    side.shader(60 + at, solidPixelShader([at / 99, 0, 0, 1]), true);
    play(side, record('PSSetShader', 60 + at), TRIANGLE);
};

test('a buffer written whole for frame after frame is read by each as it was', async()=>{
    const { sides } = slowPair();
    const seen = [];
    for (const side of sides)
    {
        side.texture(OTHER, 'read', described(DXGI_FORMAT.R8G8B8A8_UNORM, 8));
        side.view(VIEW, { of: OTHER, desc: null,
            whole: described(DXGI_FORMAT.R8G8B8A8_UNORM, 8) });
        side.shader(SLICES, texelPixelShader(), true);
        // More of them than a group unused is kept for: the second has one of its own.
        for (let at = 0; at < 70; at++)
        {
            at < 3 && another(side, at);
            at === 1 && play(side, record('PSSetShader', SLICES),
                record('PSSetShaderResources', 0, 1, VIEW), TRIANGLE, record('PSSetShader', 61));
            side.update(STREAM, 0, vertices(at / 70));
            play(side, TRIANGLE);
            side.flush();
        }
        seen.push((await side.frame()).filter((/** @type {any} */ one)=>one.draw));
        assert.deepEqual(side.gpu.errors, []);
    }
    assert.deepEqual(seen[1], seen[0]);
    assert.equal(new Set(seen[1].map((/** @type {any} */ one)=>one.streams[0])).size, 70);
    assert.equal(seen[1].length, 74);
});

test('a frame that waits reads what came back as it was, whatever is written there after',
    async()=>{
        const { sides } = slowPair();
        const F = DXGI_FORMAT;
        const seen = [];
        for (const [format, bytes, after] of /** @type {const} */ ([[F.R8G8B8A8_UNORM, 4, true],
            [F.A8_UNORM, 1, true], [F.R8G8B8A8_UNORM, 4, false]]))
        {
            const [from, to, into, first, second] = [20, 21, 22, 23, 24].map(at=>at * 4 + bytes
                + Number(after));
            const whole = described(format, 8 | 32);
            const length = 64 * bytes;
            const places = [first, second].map(number=>{
                const place = sides[0].placed(number, whole);
                sides[1].placed(number, whole, undefined, place);
                return place;
            });
            for (const side of sides)
            {
                side.texture(from, 'from', whole, [{ bytes: counted(length), pitch: 8 * bytes }]);
                side.texture(to, `to ${format}`, whole);
                side.target(into, { of: to, depth: false, desc: null, whole });
                await side.written(second, 0, places[1], 0, counted(length, 200));
                await side.copyAll(first, from);
                play(side, record('ClearRenderTargetView', into, ...[1, 1, 1, 1].map(bits)));
                // Before what it copies is there: of a frame that waits for a pipeline too.
                await side.copy(to, 0, [1, 0, 0], first, 0, boxOf(0, 0, 6, 7));
                another(side, bytes + 4 * Number(after));
                // Of the same frame, after the copy.
                after && await side.copyAll(first, second);
                side.flush();
                // And by the program, which waits for the copy to be made.
                await side.written(first, 0, places[0], 0, counted(length, 77));
                await side.frame();
                assert.deepEqual(side.gpu.errors, []);
            }
            const shown = sides.map(({ gpu })=>gpu.of('createTexture').slice(-2)
                .map((/** @type {any} */ call)=>shownOf(call.texture)));
            assert.deepEqual(shown[1], shown[0], `format ${format}`);
            seen.push(shown[1]);
        }
        assert.ok(seen.flat().every(one=>/0:0=/.test(one)), seen.join());
    });

test('what is let go of while it is held goes as it is held no more, and its number again',
    async()=>{
        const side = inRust({ ...PLAIN, keeps: true });
        scene(side);
        const { drawing, gpu } = side;
        const live = ()=>gpu.count('createBuffer') + gpu.count('createTexture')
            - gpu.count('destroy') - gpu.count('destroyTexture');
        /** @type {Set<number>} */
        const numbers = new Set();
        /** @type {number[]} */
        const held = [];
        for (let at = 0; at < 100; at++)
        {
            const [stream, image, seen] = [drawing.name(), drawing.name(), drawing.name()];
            side.buffer(stream, vertices(at / 100), 1);
            side.texture(image, 'brief', described(DXGI_FORMAT.R8G8B8A8_UNORM, 8));
            side.view(seen, { of: image, desc: null,
                whole: described(DXGI_FORMAT.R8G8B8A8_UNORM, 8) });
            play(side, record('IASetVertexBuffers', 0, 1, stream, 32, 0),
                record('PSSetShaderResources', 0, 1, seen));
            [stream, image, seen].forEach(number=>{
                numbers.add(number);
                drawing.letGo(number);
            });
            play(side, TRIANGLE);
            const [drawn] = (await side.frame()).filter((/** @type {any} */ one)=>one.draw);
            assert.ok(drawn.streams[0] !== 'zeros' || at === 0, 'bound, it is drawn from');
            held.push(live());
        }
        assert.ok(numbers.size <= 12, `${numbers.size} numbers`);
        assert.equal(held.at(-1), held[10], 'nothing is left behind');
        assert.deepEqual(gpu.errors, []);
    });

test('a texture is there while a view sees it, and a number given again is not bound', async()=>{
    const side = ready();
    const { drawing, gpu } = side;
    const whole = described(DXGI_FORMAT.R8G8B8A8_UNORM, 32);
    const [image, seen, stream] = [drawing.name(), drawing.name(), drawing.name()];
    side.texture(image, 'seen', whole);
    side.target(seen, { of: image, depth: false, desc: null, whole });
    drawing.letGo(image);
    play(side, record('OMSetRenderTargets', 1, 0, seen), TRIANGLE);
    await side.frame();
    assert.equal(gpu.count('destroyTexture'), 0);
    drawing.letGo(seen);
    await side.frame();
    await side.frame();
    assert.equal(gpu.count('destroyTexture'), 1);
    // By Direct3D 10 what is gone is bound no more, whatever its number is given to.
    side.buffer(stream, vertices(0.25), 1);
    play(side, record('OMSetRenderTargets', 1, 0, COLOUR),
        record('IASetVertexBuffers', 0, 1, stream, 32, 0));
    drawing.letGo(stream);
    assert.equal(drawing.name(), stream);
    side.buffer(stream, vertices(0.75), 1);
    play(side, TRIANGLE);
    const [drawn] = (await side.frame()).filter((/** @type {any} */ one)=>one.draw);
    play(side, record('IASetVertexBuffers', 0, 1, 0, 32, 0), TRIANGLE);
    const [none] = (await side.frame()).filter((/** @type {any} */ one)=>one.draw);
    assert.deepEqual(drawn.streams, none.streams);
});

test('a texture named in sRGB is seen without it, and the other way, as a back buffer', async()=>{
    for (const [Format, other, name] of /** @type {const} */ ([
        [DXGI_FORMAT.R8G8B8A8_UNORM_SRGB, DXGI_FORMAT.R8G8B8A8_UNORM, 'rgba8unorm'],
        [DXGI_FORMAT.R8G8B8A8_UNORM, DXGI_FORMAT.R8G8B8A8_UNORM_SRGB, 'rgba8unorm-srgb'],
        [DXGI_FORMAT.B8G8R8A8_UNORM_SRGB, DXGI_FORMAT.B8G8R8A8_UNORM, 'bgra8unorm']]))
    {
        const side = ready();
        const whole = described(Format, 0x28);
        const before = side.gpu.count('createTexture');
        side.texture(OTHER, 'back', whole);
        side.target(SLICES, { of: OTHER, depth: false, whole, desc: { Format: other,
            ViewDimension: 4, MipSlice: 0 } });
        play(side, record('OMSetRenderTargets', 1, 0, SLICES), TRIANGLE);
        const drawn = (await side.frame()).find((/** @type {any} */ one)=>one.draw);
        assert.ok(JSON.stringify(drawn.targets).includes(`${name}"`)
            || JSON.stringify(drawn.targets).includes(`${name}:`), JSON.stringify(drawn.targets));
        // One texture, and no copies between two.
        assert.equal(side.gpu.count('createTexture'), before + 1);
        assert.equal(side.gpu.count('copyTextureToBuffer'), 0);
        assert.deepEqual(side.gpu.errors, []);
    }
});

test('a texture first seen as another format than it was guessed is made in that, and no second',
    async()=>{
        const side = ready();
        const { drawing, gpu } = side;
        const whole = described(DXGI_FORMAT.R32_TYPELESS, 0x28, 32);
        const [image, uint, float] = [drawing.name(), drawing.name(), drawing.name()];
        const from = gpu.calls.length;
        const made = ()=>gpu.calls.slice(from).filter((/** @type {any} */ { op })=>
            op === 'createTexture').map((/** @type {any} */ { descriptor })=>descriptor.format);
        const gone = ()=>gpu.count('destroyTexture');
        const seen = (/** @type {number} */ number, /** @type {number} */ Format)=>
            side.target(number, { of: image, depth: false, whole, desc: { Format, ViewDimension: 4,
                MipSlice: 0 } });
        side.texture(image, 'cast', whole);
        seen(uint, DXGI_FORMAT.R32_UINT);
        const clear = (/** @type {number} */ view)=>play(side, record('ClearRenderTargetView',
            view, bits(1), bits(0), bits(0), bits(0)));
        clear(uint);
        await side.frame();
        await side.frame();
        assert.deepEqual([made(), gone()], [['r32float', 'r32uint'], 1]);
        // Written, it is as it is: another format is beside it. Cleared whole, nothing is carried.
        seen(float, DXGI_FORMAT.R32_FLOAT);
        clear(float);
        await side.frame();
        assert.deepEqual(made(), ['r32float', 'r32uint', 'r32float']);
        assert.equal(gpu.count('copyTextureToBuffer'), 0);
        // Let go of, both are there while a view sees either, and go with the last.
        [image, uint].forEach(drawing.letGo);
        clear(float);
        await side.frame();
        await side.frame();
        assert.equal(gone(), 1);
        drawing.letGo(float);
        await side.frame();
        await side.frame();
        assert.equal(gone(), 3);
        assert.deepEqual(gpu.errors, []);
    });

test('a depth texture comes back as the words of its format, read as the JavaScript reads it',
    async()=>{
        const F = DXGI_FORMAT;
        const can = { ...PLAIN, features: ['depth32float-stencil8'] };
        for (const [format, bytes, staging] of /** @type {const} */ ([[F.D32_FLOAT, 4, F.D32_FLOAT],
            [F.D16_UNORM, 2, F.R16_TYPELESS], [F.D24_UNORM_S8_UINT, 4, F.R24G8_TYPELESS],
            [F.R24G8_TYPELESS, 4, F.R24G8_TYPELESS], [F.R32_TYPELESS, 4, F.R32_TYPELESS],
            [F.D32_FLOAT_S8X24_UINT, 8, F.D32_FLOAT_S8X24_UINT]]))
        {
            const sides = [inJavaScript(can), inRust(can)];
            const whole = described(format, 64, 10, 2);
            const place = sides[0].placed(OTHER, described(staging, 0, 10, 2));
            sides[1].placed(OTHER, described(staging, 0, 10, 2), undefined, place);
            const said = [];
            for (const side of sides)
            {
                side.texture(IMAGE, 'depth', whole);
                await side.copyAll(OTHER, IMAGE);
                await side.found(OTHER, 1, place + 100 * bytes, 100 * bytes);
                const modules = side.gpu.of('createShaderModule').map((/** @type {any} */ call)=>
                    call.descriptor.code);
                said.push({ modules, grids: side.gpu.of('dispatchWorkgroups')
                    .map((/** @type {any} */ call)=>call.grid),
                copied: side.gpu.of('copyBufferToBuffer').map((/** @type {any} */ call)=>
                    call.size), layers: side.gpu.of('dispatchWorkgroups').map(
                    (/** @type {any} */ call)=>call.groups[0].entries.filter(
                        (/** @type {any} */ { resource })=>resource.texture).map(
                        (/** @type {any} */ { resource })=>[resource.viewDescriptor.aspect,
                            resource.viewDescriptor.baseArrayLayer])) });
                assert.deepEqual(side.gpu.errors, []);
            }
            assert.deepEqual(said[1], said[0], `format ${format}`);
            assert.equal(said[1].grids.length, 2, 'a layer each');
            const { drawing, gpu } = /** @type {ReturnType<typeof inRust>} */ (sides[1]);
            const buffers = [];
            for (let at = 0; at < 8; at++)
            {
                drawing.copyAll(OTHER, IMAGE);
                await sides[1].frame();
                await drawing.landed(OTHER);
                buffers.push(gpu.count('createBuffer'));
            }
            assert.equal(buffers.at(-1), buffers[3], 'the same buffers again');
        }
    });

test('a depth texture is read after what was drawn into it, and before what is drawn next',
    async()=>{
        const side = ready();
        const { drawing, gpu } = side;
        side.placed(OTHER, described(DXGI_FORMAT.R32_TYPELESS, 0, 16), undefined, 0x20000);
        play(side, record('OMSetRenderTargets', 1, DEPTH, COLOUR), TRIANGLE);
        const from = gpu.calls.length;
        drawing.copyAll(OTHER, DEPTH_IMAGE);
        play(side, TRIANGLE);
        await side.frame();
        const ops = gpu.calls.slice(from).map((/** @type {any} */ { op })=>op).filter(
            (/** @type {string} */ op)=>['draw', 'dispatchWorkgroups', 'copyBufferToBuffer']
                .includes(op));
        assert.deepEqual(ops, ['draw', 'dispatchWorkgroups', 'copyBufferToBuffer', 'draw']);
        assert.deepEqual(gpu.errors, []);
    });

test('a depth texture is copied into one of colours and back as its words, whatever its rows take',
    async()=>{
        // A row of ten texels is no whole number of a copy's 256 bytes, one of sixty-four is.
        for (const side of [10, 64])
        {
            const world = ready();
            const { gpu } = world;
            const copied = (/** @type {number} */ to, /** @type {number} */ from)=>{
                const at = gpu.calls.length;
                world.copyAll(to, from);
                return ()=>gpu.calls.slice(at).filter((/** @type {any} */ { op })=>
                    ['draw', 'dispatchWorkgroups', 'copyBufferToTexture', 'copyTextureToBuffer']
                        .includes(op));
            };
            world.texture(IMAGE, 'plain', described(DXGI_FORMAT.R32_FLOAT, 8, side));
            world.texture(OTHER, 'depth', described(DXGI_FORMAT.D32_FLOAT, 64, side));
            const out = copied(IMAGE, OTHER);
            await world.frame();
            const [read, written, ...more] = out();
            assert.deepEqual([read.op, written.op, more.length],
                ['dispatchWorkgroups', 'copyBufferToTexture', 0]);
            assert.equal(written.source.bytesPerRow, 256);
            assert.equal(read.grid[0], side, 'a group for each row of sixty-four words');
            const back = copied(OTHER, IMAGE);
            await world.frame();
            assert.deepEqual(back().map((/** @type {any} */ { op })=>op),
                ['copyTextureToBuffer', 'draw']);
            assert.deepEqual(gpu.errors, []);
        }
    });

test('a depth texture is drawn into by the words of its format, as the JavaScript reads them',
    async()=>{
        const F = DXGI_FORMAT;
        for (const [format, bytes] of /** @type {const} */ ([[F.D32_FLOAT, 4], [F.D16_UNORM, 2],
            [F.D24_UNORM_S8_UINT, 4], [F.D32_FLOAT_S8X24_UINT, 8]]))
        {
            const can = { ...PLAIN, features: ['depth32float-stencil8'] };
            const said = [];
            for (const side of [inJavaScript(can), inRust(can)])
            {
                side.texture(IMAGE, 'depth', described(format, 64));
                side.updateTexture(IMAGE, 0, null, { bytes: counted(64 * bytes),
                    pitch: 8 * bytes });
                const drawn = await side.frame();
                assert.equal(drawn.filter((/** @type {any} */ one)=>one.draw).length,
                    /S8/.test(Object.entries(F).find(([, one])=>one === format)?.[0] ?? '')
                        ? 9 : 1);
                const texts = side.gpu.of('createShaderModule').map((/** @type {any} */ call)=>
                    call.descriptor.code).filter((/** @type {string} */ code)=>
                    code.includes('texelOf'));
                said.push([...new Set(texts.flatMap((/** @type {string} */ code)=>
                    [.../return ([^;]*words\[1u[^;]*);|if \(\(\(([^&]*(?:& 0xffu)?)\) &/g[
                        Symbol.matchAll](code)].map(([, depth, stencil])=>
                        (depth ?? stencil).replace(/\s+/g, ' ').trim())))].sort());
                assert.deepEqual(side.gpu.errors, []);
            }
            assert.deepEqual(said[1], said[0].filter(one=>one !== '0u'), `format ${format}`);
            assert.ok(said[1].length > 0);
        }
    });

test('nothing lands in memory the program was given back', async()=>{
    const side = inRust(PLAIN);
    const RGBA = described(DXGI_FORMAT.R8G8B8A8_UNORM, 8);
    side.texture(IMAGE, 'from', RGBA, [{ bytes: counted(256), pitch: 32 }]);
    side.placed(OTHER, RGBA, undefined, 0x8000);
    side.copyAll(OTHER, IMAGE);
    side.drawing.letGo(OTHER);
    side.placed(OTHER, RGBA, undefined, 0x9000);
    await side.frame();
    for (const place of [0x8000, 0x9000])
    {
        assert.deepEqual(await side.found(OTHER, 0, place, 256), new Uint8Array(256));
    }
});

test('a texture the program maps is read as it was last unmapped', async()=>{
    // A page of the memory ends inside a row: of the rest of it nothing is read.
    for (const [format, size, bytes] of [[DXGI_FORMAT.R8G8B8A8_UNORM, 60, 60 * 60 * 4],
        [DXGI_FORMAT.R16G16B16A16_FLOAT, 60, 60 * 60 * 8],
        [DXGI_FORMAT.BC1_UNORM, 240, 60 * 60 * 8]])
    {
        const desc = described(format, 8, size);
        const { sides, placed } = pair({ ...PLAIN, features: ['texture-compression-bc'] });
        sides.forEach(scene);
        const place = placed(OTHER, desc, 'mapped');
        const seen = [];
        for (const side of sides)
        {
            side.view(VIEW, { of: OTHER, desc: null, whole: desc });
            side.shader(SLICES, texelPixelShader(), true);
            play(side, record('PSSetShader', SLICES), record('PSSetShaderResources', 0, 1, VIEW));
            // Of pages and more, the first time; then some of the second, between two draws.
            side.rewritten(OTHER, place, 0, counted(bytes));
            play(side, TRIANGLE);
            side.rewritten(OTHER, place, 5000, counted(300, 77));
            play(side, TRIANGLE);
            seen.push(await side.frame());
            assert.deepEqual(side.gpu.errors, []);
        }
        assert.deepEqual(seen[1], seen[0]);
        assert.notDeepEqual(seen[1][0].groups, seen[1][1].groups);
    }
});

test('blocks a GPU has none of are kept as the texels they make, in every format', async()=>{
    const { BC1_UNORM, BC1_UNORM_SRGB, BC2_UNORM, BC3_UNORM, BC4_UNORM, BC4_SNORM, BC5_UNORM,
        BC5_SNORM, BC6H_UF16, BC6H_SF16, BC7_UNORM, BC7_UNORM_SRGB } = DXGI_FORMAT;
    /** @type {number[]} */
    const SHORT = [BC1_UNORM, BC1_UNORM_SRGB, BC4_UNORM, BC4_SNORM];
    for (const [format, Depth, features] of [BC1_UNORM, BC1_UNORM_SRGB, BC2_UNORM, BC3_UNORM,
        BC4_UNORM, BC4_SNORM, BC5_UNORM, BC5_SNORM, BC6H_UF16, BC6H_SF16, BC7_UNORM,
        BC7_UNORM_SRGB].map(one=>/** @type {const} */ ([one, undefined, []])).concat(
        // A volume of them is a feature of its own.
        /** @type {any} */ ([[BC3_UNORM, 3, ['texture-compression-bc']]])))
    {
        const { sides } = pair({ features, unclips: false, blocks: false, eleven: true });
        sides.forEach(scene);
        // Its second level ends inside a block.
        const desc = { ...described(format, 8, 12), Height: 8, MipLevels: 2, ...Depth
            ? { Depth } : {} };
        const block = SHORT.includes(format) ? 8 : 16;
        const images = [6, 2].map((count, level)=>({ bytes: counted(count * block * 3, level * 50),
            pitch: [3, 2][level] * block, slice: count * block }));
        const seen = [];
        for (const side of sides)
        {
            side.texture(OTHER, 'blocks', desc, images);
            side.view(VIEW, { of: OTHER, desc: null, whole: desc });
            side.shader(SLICES, Depth ? solidPixelShader([1, 0, 0, 1]) : texelPixelShader(), true);
            play(side, record('PSSetShader', SLICES), record('PSSetShaderResources', 0, 1, VIEW),
                TRIANGLE);
            // And a part of it, on a block's edge.
            side.updateTexture(OTHER, 0, { left: 4, top: 4, front: 0, right: 12, bottom: 8,
                back: 1 }, { bytes: counted(2 * block, 9), pitch: 2 * block, slice: 0 });
            play(side, TRIANGLE);
            seen.push([await side.frame(), side.gpu.of('createTexture').map(
                (/** @type {any} */ one)=>one.texture).filter((/** @type {any} */ one)=>
                one.width === 12).map(shownOf)]);
            assert.deepEqual(side.gpu.errors, [], `DXGI format ${format}`);
        }
        assert.deepEqual(seen[1], seen[0], `DXGI format ${format}`);
        assert.equal(seen[0][1].length, 1);
        assert.match(seen[0][1][0], /0:0=.*1:0=/);
    }
});

test('what the core cannot draw stops it, by name', ()=>{
    /** @type {[RegExp, (side: ReturnType<typeof inRust>) => void][]} */
    const stops = [
        // A GPU carries no samples by way of a buffer.
        [new RegExp('a view as DXGI format 42 of a texture of DXGI format 39 kept in r32float, '
            + 'bound as 0x28, samples 4; 8x8x1, levels 1'), side=>{
            side.texture(OTHER, 'cast', { ...described(DXGI_FORMAT.R32_TYPELESS, 0x28, 8),
                SampleDesc: { Count: 4, Quality: 0 } });
            [DXGI_FORMAT.R32_FLOAT, DXGI_FORMAT.R32_UINT].forEach((Format, at)=>
                side.view(VIEW + at, { of: OTHER, whole: null, desc: { Format, ViewDimension: 6,
                    MostDetailedMip: 0, MipLevels: 1 } }));
        }],
        [new RegExp('a depth texture and another, or a part of one: from DXGI format 45 kept in '
            + 'depth24plus-stencil8, bound as 0x40, samples 1 to DXGI format 40 kept in '
            + 'depth32float, bound as 0x40, samples 1; of 8x8x1, levels 1 subresource 0 None to '
            + '16x16x1, levels 1 subresource 0 at 0,0,0'), side=>{
            side.texture(OTHER, 'plain', described(DXGI_FORMAT.D24_UNORM_S8_UINT, 64, 8));
            side.copyAll(DEPTH_IMAGE, OTHER);
        }],
        [/made for something else/, side=>play(side,
            record('VSSetConstantBuffers', 0, 1, STREAM), record('VSSetShader', OTHER), TRIANGLE)],
    ];
    for (const [why, what] of stops)
    {
        const side = ready();
        why.source.startsWith('made') && side.shader(OTHER, constantVertexShader(), false);
        assert.throws(()=>what(side), why);
    }
});

const COLOUR_OUT = { drawn: 0, strides: null, entries: [{ Stream: 0, SemanticName: 'COLOR',
    SemanticIndex: 0, StartComponent: 0, ComponentCount: 4, OutputSlot: 0 }] };
/** A point made a strip of four, each vertex of two registers. */
const pointGeometryShader = ()=>assemble({ kind: SHADER_KIND.GEOMETRY, inputs: GIVEN,
    outputs: GIVEN, instructions: [dclGsInputPrimitive(1), dclGsOutputTopology(5),
        dclMaxOutputVertexCount(4), dclInputSiv(vgs(1, 0), SYSTEM_VALUE.POSITION),
        dclInput(vgs(1, 1)),
        dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(1)),
        ...[0, 1, 2, 3].flatMap(()=>[mov(o(0), vgs(0, 0)), mov(o(1), vgs(0, 1)), emit()]),
        ret()] });
const GIVEN = [{ name: 'SV_POSITION', systemValue: SYSTEM_VALUE.POSITION, register: 0 },
    { name: 'COLOR', register: 1 }];

test('a draw whose passes would not fit is made in pieces that do, its primitives numbered on',
    async()=>{
        // Its instances apart; and where one is too many, its primitives.
        for (const [name, ...words] of /** @type {[string, ...number[]][]} */ ([
            ['DrawInstanced', 300000, 5, 7, 2], ['DrawInstanced', 2500000, 2, 5, 1],
            ['Draw', 2000000, 3]]))
        {
            const said = [];
            for (const side of [inJavaScript(PLAIN), inRust(PLAIN)])
            {
                scene(side);
                side.geometry(OTHER, pointGeometryShader());
                play(side, record('GSSetShader', OTHER),
                    record('IASetPrimitiveTopology', 1), record(name, ...words));
                said.push({ drawn: await side.frame(), lost: side.said,
                    pieces: side.gpu.count('drawIndexedIndirect') });
                assert.deepEqual(side.gpu.errors, []);
            }
            assert.deepEqual(said[1], said[0], `${name} ${words}`);
            assert.ok(said[1].pieces > 1, `${said[1].pieces} pieces`);
        }
    });

test('what the streams counted comes back as it was asked for, and then no more', async()=>{
    const side = ready();
    const { drawing, gpu } = side;
    side.geometry(OTHER, pointGeometryShader(), COLOUR_OUT);
    play(side, record('GSSetShader', OTHER), record('IASetPrimitiveTopology', 1));
    drawing.countStreams(1);
    side.streamTo([STREAM], [0]);
    play(side, TRIANGLE);
    drawing.countStreams(2);
    assert.equal(drawing.streamed(1), null, 'on its way');
    await side.frame();
    await side.frame();
    assert.deepEqual(drawing.streamed(1), new Array(8).fill(0));
    assert.deepEqual(drawing.streamed(2), new Array(8).fill(0));
    assert.equal(drawing.streamed(1), null, 'given once');
    // The pass that counts stands between the two that are read.
    const ops = gpu.calls.flatMap((/** @type {any} */ call)=>(call.op === 'dispatchWorkgroups'
        ? [call.pipeline.descriptor.compute.module.descriptor.code.includes('streamOutDone')
            ? 'done' : 'pass']
        : call.op === 'copyBufferToBuffer' && call.size === 32 ? ['read'] : []));
    assert.equal(ops.indexOf('read'), 0);
    assert.ok(ops.lastIndexOf('read') > ops.indexOf('done'), ops.join());
    // The counters as the GPU has them.
    const counters = gpu.of('createBuffer').find((/** @type {any} */ { descriptor })=>
        descriptor.size === 65536 && descriptor.usage & 0x80).createBuffer;
    counters.bytes.set(new Uint8Array(Uint32Array.of(3, 5, 0, 0, 0, 0, 7, 0xffffffff).buffer));
    drawing.countStreams(3);
    await side.frame();
    await side.frame();
    assert.deepEqual(drawing.streamed(3), [3, 5, 0, 0, 0, 0, 7, 0xffffffff]);
    assert.deepEqual(gpu.errors, []);
});

test('the passes of shaders let go of go with them', async()=>{
    const side = ready();
    const { drawing } = side;
    /** @type {number[]} */
    const held = [];
    for (let at = 0; at < 900; at++)
    {
        const shader = drawing.name();
        side.geometry(shader, pointGeometryShader());
        play(side, record('GSSetShader', shader), record('IASetPrimitiveTopology', 1), TRIANGLE,
            record('GSSetShader', 0));
        drawing.letGo(shader);
        // And a hull shader with its domain shader.
        const [hull, domain] = [drawing.name(), drawing.name()];
        side.hullShader(hull, quadHullShader());
        side.domainShader(domain, quadDomainShader());
        play(side, record('IASetPrimitiveTopology', 33));
        side.setStage('HS', 'Shader', 0, [hull]);
        side.setStage('DS', 'Shader', 0, [domain]);
        play(side, TRIANGLE);
        [hull, domain].forEach(drawing.letGo);
        side.setStage('HS', 'Shader', 0, [0]);
        side.setStage('DS', 'Shader', 0, [0]);
        await side.frame();
        held.push(drawing.memory());
    }
    assert.equal(held.at(-1), held[300], held.filter((one, at)=>one !== held[at - 1]).join());
    assert.deepEqual(side.gpu.errors, []);
});

test('what a geometry shader reads is cleared first, and what went is streamed into no more',
    async()=>{
        const side = ready();
        const { gpu } = side;
        const whole = described(DXGI_FORMAT.R8G8B8A8_UNORM, 0x28);
        side.texture(OTHER, 'read', whole);
        side.target(SLICES, { of: OTHER, depth: false, desc: null, whole });
        side.view(VIEW, { of: OTHER, desc: null, whole });
        side.geometry(MAPPED, assemble({ kind: SHADER_KIND.GEOMETRY, inputs: GIVEN, outputs: GIVEN,
            instructions: [dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT),
                dclGsInputPrimitive(1), dclGsOutputTopology(1), dclMaxOutputVertexCount(1),
                dclInputSiv(vgs(1, 0), SYSTEM_VALUE.POSITION), dclInput(vgs(1, 1)),
                dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(1)),
                mov(o(0), vgs(0, 0)), ld(o(1), lu(0, 0, 0, 0), t(0)), emit(),
                ret()] }), COLOUR_OUT);
        play(side, record('GSSetShader', MAPPED), record('IASetPrimitiveTopology', 1),
            record('GSSetShaderResources', 0, 1, VIEW),
            record('ClearRenderTargetView', SLICES, bits(1), bits(0), bits(0), bits(1)), TRIANGLE);
        const ops = (await side.frame()).map((/** @type {any} */ one)=>(one.dispatch ? 'pass'
            : one.clear ? `clear ${one.clear.split(':')[0]}` : 'draw'));
        assert.ok(ops.indexOf('clear read') >= 0 && ops.indexOf('clear read') < ops.indexOf('pass'),
            ops.join());

        const into = side.drawing.name();
        side.buffer(into, new Uint8Array(1024), 0x11);
        side.streamTo([into], [0]);
        play(side, TRIANGLE);
        await side.frame();
        const streamed = gpu.of('createBuffer').at(-1).createBuffer;
        side.drawing.letGo(into);
        // Another has its number, and is streamed into by none that was told of the first.
        assert.equal(side.drawing.name(), into);
        side.buffer(into, new Uint8Array(2048), 0x11);
        const before = gpu.calls.length;
        play(side, TRIANGLE);
        await side.frame();
        const outs = gpu.calls.slice(before).filter((/** @type {any} */ one)=>
            one.op === 'dispatchWorkgroups' && one.bound[0].resolved.length === 9);
        assert.ok(outs.length > 0);
        outs.forEach((/** @type {any} */ { bound: [{ resolved }] })=>{
            const words = new Uint32Array(resolved[4].range.slice(0, 16).buffer);
            assert.equal(words[3], 0, 'no buffer is bound');
            assert.ok(resolved.every((/** @type {any} */ one)=>one.buffer !== streamed));
        });
        assert.deepEqual(gpu.errors, []);
    });

for (const stage of /** @type {const} */ (['vertex', 'geometry', 'hull', 'domain', 'compute']))
{
    test(`depth bound where a ${stage} shader run as a pass reads a colour is read as depth`,
        async()=>{
            const side = ready();
            const { drawing, gpu } = side;
            const [colour, depth, colourView, depthView, shader] = Array.from({ length: 5 }, ()=>
                drawing.name());
            const wholes = [described(DXGI_FORMAT.R8G8B8A8_UNORM, 8),
                described(DXGI_FORMAT.R32_TYPELESS, 0x48)];
            side.texture(colour, 'colour read', wholes[0]);
            side.texture(depth, 'depth read', wholes[1]);
            side.view(colourView, { of: colour, desc: null, whole: wholes[0] });
            side.view(depthView, { of: depth, whole: wholes[1], desc: { MostDetailedMip: 0,
                Format: DXGI_FORMAT.R32_FLOAT, ViewDimension: 4, MipLevels: 1 } });
            const texel = [dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT)];
            const points = (/** @type {boolean} */ reads)=>assemble({ kind: SHADER_KIND.GEOMETRY,
                inputs: GIVEN, outputs: GIVEN, instructions: [...reads ? texel : [],
                    dclGsInputPrimitive(1), dclGsOutputTopology(1), dclMaxOutputVertexCount(1),
                    dclInputSiv(vgs(1, 0), SYSTEM_VALUE.POSITION), dclInput(vgs(1, 1)),
                    dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(1)),
                    mov(o(0), vgs(0, 0)),
                    reads ? ld(o(1), lu(0, 0, 0, 0), t(0)) : mov(o(1), vgs(0, 1)), emit(),
                    ret()] });
            const patches = stage === 'hull' || stage === 'domain';
            if (stage === 'compute')
            {
                const [into, written] = [drawing.name(), drawing.name()];
                side.buffer(into, new Uint8Array(16), 0x80);
                side.writtenView(written, { of: into, desc: { ViewDimension: 1,
                    Format: DXGI_FORMAT.R32_FLOAT, FirstElement: 0, NumElements: 4 }, bytes: 4 });
                side.computeShader(shader, assemble({ kind: SHADER_KIND.COMPUTE, major: 5,
                    inputs: [], outputs: [], instructions: [...texel,
                        dclUavTyped(0, RESOURCE_DIMENSION.BUFFER, RETURN_TYPE.FLOAT), dclTemps(1),
                        dclThreadGroup(1, 1, 1), ld(r(0), lu(0, 0, 0, 0), t(0)),
                        storeUavTyped(u(0), lu(0, 0, 0, 0), r(0)), ret()] }));
                side.setStage('CS', 'Shader', 0, [shader]);
                side.setWritten(0, [written], [-1]);
            }
            else
            {
                side.geometry(shader, points(stage === 'geometry'));
                play(side, record('GSSetShader', shader),
                    record('IASetPrimitiveTopology', patches ? 33 : 1));
            }
            if (stage === 'vertex')
            {
                const reading = drawing.name();
                side.shader(reading, texelVertexShader(), false);
                play(side, record('VSSetShader', reading));
            }
            if (patches)
            {
                const [hull, domain] = [drawing.name(), drawing.name()];
                side.hullShader(hull, quadHullShader({ output: 1,
                    reads: stage === 'hull' }));
                side.domainShader(domain, quadDomainShader({ reads: stage === 'domain' }));
                side.setStage('HS', 'Shader', 0, [hull]);
                side.setStage('DS', 'Shader', 0, [domain]);
            }
            /** @param {number} view */
            const run = async view=>{
                const before = gpu.calls.length;
                const ring = { vertex: 'VS', geometry: 'GS' }[String(stage)];
                ring ? play(side, record(`${ring}SetShaderResources`, 0, 1, view)) : side.setStage(
                    /** @type {const} */ ({ hull: 'HS', domain: 'DS', compute: 'CS' })[
                        /** @type {'hull'} */ (stage)], 'ShaderResources', 0, [view]);
                stage === 'compute' ? side.dispatch(1, 1, 1) : play(side, TRIANGLE);
                await side.frame();
                return gpu.calls.slice(before).filter((/** @type {any} */ one)=>
                    one.op === 'createShaderModule').map((/** @type {any} */ one)=>
                    one.descriptor.code).join('\n');
            };
            assert.doesNotMatch(await run(colourView), /texture_depth_2d/);
            assert.match(await run(depthView), /texture_depth_2d/);
            // Each was made once, and is there for the next.
            assert.equal(await run(colourView) + await run(depthView), '');
            assert.deepEqual([side.said, gpu.errors], [[], []]);
        });
}

test('a view of what is not there stops with its kind and what it was to be of', ()=>{
    const { drawing } = ready();
    const none = drawing.name();
    assert.throws(()=>drawing.make(OBJECT.TEXTURE_TARGET, OTHER, none, 28, 0, 0, 1, 0),
        { message: `object ${OTHER}, a TEXTURE_TARGET, is of nothing the core has: [${none
        },28,0,0,1,0]` });
});

test('bytes the program gives do not stay in the core, however many a frame has', async()=>{
    const MB = 1 << 20;
    for (const flat of [true, false])
    {
        const side = inRust({ features: [], unclips: false });
        const [WIDE, BIG] = [1024, 8 * MB];
        const whole = { ...described(DXGI_FORMAT.R8G8B8A8_UNORM, 0x28), Width: WIDE,
            Height: WIDE, ...flat ? {} : { Depth: 4 } };
        const bytes = new Uint8Array(WIDE * WIDE * 4 * (flat ? 1 : 4));
        const image = { bytes, pitch: WIDE * 4, slice: WIDE * WIDE * 4 };
        const [AT, HELD] = [OTHER, MAPPED];
        side.texture(AT, 'large', whole, [image]);
        side.target(SLICES, { of: AT, depth: false, desc: null, whole });
        side.buffer(HELD, new Uint8Array(BIG), 1);
        for (let frame = 0; frame < 3; frame++)
        {
            for (let times = 0; times < 4; times++)
            {
                // Once drawn into, or read, it is written after that.
                play(side, record('ClearRenderTargetView', SLICES, bits(1), 0, 0, 0));
                side.updateTexture(AT, 0, null, image);
                side.copy(STREAM, 0, [0, 0, 0], HELD, 0,
                    { left: 0, top: 0, front: 0, right: 16, bottom: 1, back: 1 });
                side.update(HELD, 4, new Uint8Array(BIG - 4));
            }
            await side.frame();
        }
        const held = side.drawing.memory();
        assert.ok(held < 8 * MB, `${held / MB} MB held after ${flat ? 'flat' : 'a volume'}`);
        assert.deepEqual(side.gpu.errors, []);
    }
});

test('the bytes held are told by kind, and what was let go of is free', async()=>{
    const side = ready();
    const { drawing } = side;
    const before = drawing.held();
    const [ROOM, MANY] = [4096, 50];
    const numbers = Array.from({ length: MANY }, ()=>drawing.name());
    numbers.forEach(number=>side.buffer(number, new Uint8Array(ROOM), 4));
    const code = constantVertexShader();
    side.shader(OTHER, code, false);
    const after = drawing.held();
    assert.equal(after.constants - before.constants, MANY * ROOM);
    assert.equal(after.programs - before.programs, code.length);
    play(side, record('VSSetShader', OTHER), record('VSSetConstantBuffers', 0, 1, numbers[0]),
        TRIANGLE);
    await side.frame();
    assert.ok(drawing.held().commands > 0 && drawing.held().uniforms > 0);
    const { 'resting on the GPU': resting, memory, ...own } = drawing.held();
    const all = Object.values(own).reduce((sum, one)=>sum + one, 0);
    assert.ok(all <= memory, `${all} of ${memory}`);
    numbers.forEach(number=>drawing.letGo(number));
    assert.equal(drawing.held().constants, before.constants);
    assert.ok(drawing.held().free - own.free >= MANY * ROOM);
    // Bytes that follow a draw go through a buffer, which then rests.
    play(side, TRIANGLE);
    side.update(STREAM, 4, new Uint8Array(8));
    await side.frame();
    assert.ok(drawing.held()['resting on the GPU'] - resting >= 1 << 18);
});

test('vertices added to a buffer begun anew in the frame are there, whoever wrote their page first',
    async()=>{
        const [LENGTH, VERTICES, EACH] = [8192, 3, 32];
        /** @type {any[]} */
        const seen = [];
        /** @type {readonly number[]} */
        let places = [];
        for (const side of [inJavaScript(PLAIN), inRust(PLAIN)])
        {
            scene(side);
            places = side.mapped(MAPPED, LENGTH, 1, places);
            const [first, second] = places;
            /** @param {number} place @param {number} at @param {number} how @param {number} what */
            const mapped = (place, at, how, what)=>{
                side.store(place + at, new Uint8Array(VERTICES * EACH).fill(what));
                play(side, record('Buffer.Unmap', MAPPED, place, how));
            };
            const draw = (/** @type {number} */ at)=>play(side, record('IASetVertexBuffers', 0, 1,
                MAPPED, EACH, at), TRIANGLE);
            const [DISCARD, NO_OVERWRITE] = [4, 5];
            // Both places are known, and the buffer is drawn with: then it is begun anew.
            mapped(first, 0, DISCARD, 1);
            draw(0);
            mapped(second, 0, DISCARD, 2);
            draw(0);
            mapped(first, 0, DISCARD, 3);
            draw(0);
            for (let more = 1; more < 4; more++)
            {
                mapped(first, more * VERTICES * EACH, NO_OVERWRITE, 3 + more);
                draw(more * VERTICES * EACH);
            }
            seen.push((await side.frame()).map((/** @type {any} */ one)=>one.streams));
            assert.deepEqual(side.gpu.errors, []);
        }
        assert.equal(new Set(seen[0].map(String)).size, 6, 'each has vertices of its own');
        assert.deepEqual(seen[1], seen[0]);
    });

test('a draw has the vertices the program stored, begun anew or added, whatever frame', async()=>{
    const [LENGTH, EACH, ALL] = [6000, 32, 96];
    let drew = 0;
    for (let seed = 1; seed <= 120; seed++)
    {
        const { roll } = diceOf(seed);
        // Frames that stand behind one another, every other time.
        const side = ready(seed % 2 === 0 ? { delay: 1 } : {});
        const places = [0x10000, 0x20000];
        side.mapped(MAPPED, LENGTH, 1, places);
        const memory = places.map(()=>new Uint8Array(LENGTH));
        let [now, end, first] = [0, 0, 0];
        for (let frame = 0; frame < 3; frame++)
        {
            /** @type {string[]} */
            const stored = [];
            for (let call = 0; call < 14; call++)
            {
                const what = roll(8);
                if (what < 4)
                {
                    const anew = what === 0 || frame + call === 0;
                    if (anew)
                    {
                        now ^= roll(2);
                        end = first = EACH * roll(3);
                    }
                    const bytes = Uint8Array.from({ length: EACH * (1 + roll(6)) }, ()=>roll(256));
                    memory[now].set(bytes, end);
                    side.store(places[now] + end, bytes);
                    end += bytes.length;
                    play(side, record('Buffer.Unmap', MAPPED, places[now], anew ? 4 : 5));
                }
                else if (what === 7)
                {
                    side.flush();
                }
                else if (end - first >= ALL)
                {
                    const at = first + EACH * roll((end - first - ALL) / EACH + 1);
                    play(side, record('IASetVertexBuffers', 0, 1, MAPPED, EACH, at), TRIANGLE);
                    stored.push(hash([0, 1, 2].flatMap(row=>[...memory[now].subarray(
                        at + row * EACH, at + (row + 1) * EACH), 1])));
                }
            }
            const drawn = (await side.frame()).flatMap((/** @type {any} */ one)=>one.streams ?? []);
            assert.deepEqual(drawn, stored, `seed ${seed}, frame ${frame}`);
            drew += drawn.length;
        }
        assert.deepEqual(side.gpu.errors, []);
    }
    assert.ok(drew > 500, `${drew} draws`);
});

test('a texture written twice in a frame has the second, though what read it went between',
    async()=>{
        const side = ready({ delay: 5 });
        const whole = described(DXGI_FORMAT.R8G8B8A8_UNORM, 8, 4);
        const image = (/** @type {number} */ of)=>({ bytes: new Uint8Array(64).fill(of),
            pitch: 16 });
        side.texture(OTHER, 'plain', whole, [image(1)]);
        side.view(VIEW, { of: OTHER, desc: null, whole });
        side.shader(SLICES, texelPixelShader(), true);
        play(side, record('PSSetShader', SLICES), record('PSSetShaderResources', 0, 1, VIEW),
            TRIANGLE);
        // It waits for its pipeline, and the next frame's first write has its turn after it.
        side.flush();
        assert.ok(side.drawing.frameGone() < side.drawing.frame() - 1);
        side.updateTexture(OTHER, 0, null, image(2));
        await side.drawing.gone();
        side.updateTexture(OTHER, 0, null, image(3));
        play(side, TRIANGLE);
        const texels = (await side.frame()).map((/** @type {any} */ one)=>one.groups[1][16]);
        assert.deepEqual(texels.map((/** @type {string} */ one)=>one.split('=')[1]),
            [1, 3].map(of=>hash(image(of).bytes)));
        assert.deepEqual(side.gpu.errors, []);
    });

/**
 * So many draws in one pass over a depth image with a stencil, tested against a reference.
 *
 * @param {number} draws @param {number} reference @param {boolean} [indexed]
 */
async function longPass(draws, reference, indexed = true){
    const side = inRust(PLAIN);
    scene(side);
    const whole = { ...described(DXGI_FORMAT.D24_UNORM_S8_UINT, 64, 16), Width: 16, Height: 16 };
    side.texture(70, 'stencilled', whole);
    side.target(71, { of: 70, depth: true, desc: null, whole });
    side.depth(72, { DepthEnable: false, DepthWriteMask: 1, DepthFunc: 2, StencilEnable: true,
        StencilReadMask: 255, StencilWriteMask: 255, FrontFace: FACE, BackFace: FACE });
    side.buffer(73, new Uint8Array(Uint16Array.of(0, 1, 2).buffer), 2);
    play(side, record('OMSetRenderTargets', 1, 71, COLOUR), record('IASetIndexBuffer', 73, 57, 0),
        record('OMSetDepthStencilState', 72, reference));
    const draw = indexed ? record('DrawIndexed', 3, 0, 0) : record('Draw', 3, 0);
    for (let at = 0; at < draws; at++)
    {
        play(side, draw);
    }
    await side.frame();
    // The stand-in GPU refuses what Safari's forgets.
    assert.deepEqual(side.gpu.errors, []);
    /** The draws of each pass, and whether each was told the reference before its first. */
    const passes = [];
    for (const { op, reference: told } of side.gpu.calls)
    {
        op === 'beginRenderPass' && passes.push({ draws: 0, told: false });
        const last = passes.at(-1);
        if (last && op === 'setStencilReference')
        {
            last.told ||= last.draws === 0 && told === reference;
        }
        if (last && (op === 'draw' || op === 'drawIndexed'))
        {
            last.draws++;
        }
    }
    return passes.filter(one=>one.draws > 0);
}

test('a pass of more draws by index than Safari keeps a stencil reference for is made of several',
    async()=>{
        const long = await longPass(1300, 128);
        assert.deepEqual(long.map(one=>one.draws), [480, 480, 340]);
        assert.ok(long.every(one=>one.told), 'each is told the reference');
        // What a pass begun anew has is 0, and draws by no index begin none.
        assert.deepEqual((await longPass(1300, 0)).map(one=>one.draws), [1300]);
        assert.deepEqual((await longPass(1300, 128, false)).map(one=>one.draws), [1300]);
        assert.deepEqual((await longPass(480, 128)).map(one=>one.draws), [480]);
    });
