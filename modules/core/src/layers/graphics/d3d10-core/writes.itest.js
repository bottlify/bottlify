/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of what shaders write: programs made at random from a seed - compute shaders over
 * buffers and textures of every shape, append counts, and draws, copies, clears and reads of what
 * they left - on the device in JavaScript and on the core in Rust. The recording GPU writes bytes
 * of its own where a shader would (`drawn.fixture.js`), so that what reads them after tells
 * whether each came in its turn.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { D3D10_SRV_DIMENSION, D3D11_RESOURCE_MISC, DXGI_FORMAT } from '../d3d10/constants.js';
import { COMPONENT_TYPE, SHADER_KIND, SYSTEM_VALUE } from '../d3d10/dxbc.js';
import {
    add, assemble, atomicIadd, cb, colouredVertexShader, dclConstantBuffer, dclGlobalFlags,
    dclGsInputPrimitive, dclGsOutputTopology, dclInput, dclInputPs, dclInputSiv,
    dclMaxOutputVertexCount, dclOutput, dclOutputSiv, dclResource, dclResourceRaw,
    dclResourceStructured, dclTemps, dclThreadGroup, dclUavRaw, dclUavStructured,
    dclUavTyped, emit, immAtomicAlloc, ld, ldRaw, ldStructured, ldUavTyped, lu, mov, o, r, ret,
    storeRaw, storeStructured, storeUavTyped, t, u, utof, v, vThreadID, vgs,
} from '../d3d10/shader-fixtures.js';
import { RESOURCE_DIMENSION, RETURN_TYPE } from '../d3d10/sm4.js';
import { clearsAsSeen } from './drawn.fixture.js';
import { diceOf } from './random-shaders.fixture.js';
import { rustLive } from './rust-shaders.fixture.js';
import { bits, inJavaScript, inRust, record } from './two-sides.fixture.js';

/** @typedef {import('./two-sides.fixture.js').Side} Side */

const ROUNDS = 200;
const [VERTICES, SAMPLED, TARGET, WRITTEN] = [1, 8, 0x20, 0x80];
const { FLOAT, UINT } = RETURN_TYPE;
const { BUFFER, TEXTURE2D, TEXTURE2DARRAY, TEXTURE3D } = RESOURCE_DIMENSION;
const F = DXGI_FORMAT;
const SIDE = 8, BYTES = 512;

/** @param {any[]} instructions */
const compute = instructions=>assemble({ kind: SHADER_KIND.COMPUTE, major: 5,
    instructions: [...instructions, ret()] });
const AT = vThreadID();
/** Each writes what it is given: as bytes, by structures, appended, by elements, and as texels. */
const COMPUTE = [
    [dclUavRaw(0), dclConstantBuffer(0, 1), dclTemps(1), dclThreadGroup(4, 1, 1),
        mov(r(0), cb(0, 0)), storeRaw(u(0), lu(8), r(0))],
    [dclResourceStructured(0, 16), dclUavStructured(1, 16, true), dclTemps(2),
        dclThreadGroup(1, 1, 1), ldStructured(r(0), lu(1), lu(0), t(0)),
        immAtomicAlloc(r(1, 'x'), u(1)), storeStructured(u(1), r(1, 'xxxx'), lu(0), r(0))],
    [dclResource(1, BUFFER, FLOAT), dclUavTyped(0, BUFFER, FLOAT), dclTemps(1),
        dclThreadGroup(8, 8, 1), ld(r(0), lu(1, 1, 1, 1), t(1)),
        storeUavTyped(u(0), lu(2, 2, 2, 2), r(0))],
    [dclResource(0, TEXTURE2D, FLOAT), dclUavTyped(0, TEXTURE2D, UINT), dclTemps(1),
        dclThreadGroup(4, 4, 1), ld(r(0), lu(0, 0, 0, 0), t(0)), storeUavTyped(u(0), AT, r(0))],
    [dclResourceRaw(1), dclUavTyped(2, TEXTURE2DARRAY, FLOAT), dclUavTyped(1, TEXTURE3D, FLOAT),
        dclTemps(1), dclThreadGroup(1, 1, 2), ldRaw(r(0), lu(4), t(1)),
        storeUavTyped(u(2), AT, r(0)), storeUavTyped(u(1), AT, r(0))],
    [dclUavTyped(0, TEXTURE2D, UINT), dclUavTyped(1, TEXTURE2D, FLOAT), dclTemps(1),
        dclThreadGroup(1, 1, 1), ldUavTyped(r(0), AT, u(0)), storeUavTyped(u(1), AT, r(0))],
    // As words: an atomic operation, and formats no GPU stores.
    [dclUavTyped(0, TEXTURE2D, UINT), dclUavTyped(1, TEXTURE2D, FLOAT),
        dclUavTyped(2, TEXTURE2DARRAY, FLOAT), dclTemps(1), dclThreadGroup(2, 2, 1),
        atomicIadd(u(0), AT, lu(3)), ldUavTyped(r(0), AT, u(1)), storeUavTyped(u(2), AT, r(0)),
        storeUavTyped(u(1), AT, r(0))],
].map(compute);

/** @param {number} Format @param {number} BindFlags @param {any} [more] */
const described = (Format, BindFlags, more = {})=>({ Width: SIDE, Height: SIDE, MipLevels: 1,
    ArraySize: 1, Format, SampleDesc: { Count: 1, Quality: 0 }, Usage: 0, BindFlags,
    CPUAccessFlags: 0, MiscFlags: 0, ...more });
const BOTH = SAMPLED | WRITTEN;
/** What is written and read: textures, by their names. */
const TEXTURES = [
    { name: 'whole', desc: described(F.R32_UINT, BOTH), bytes: 4 },
    { name: 'colour', desc: described(F.R8G8B8A8_UNORM, BOTH | TARGET, { MipLevels: 3 }),
        bytes: 4 },
    { name: 'layers', desc: described(F.R32_FLOAT, BOTH, { ArraySize: 3 }), bytes: 4 },
    { name: 'volume', desc: described(F.R16G16B16A16_FLOAT, BOTH, { Depth: 4 }), bytes: 8 },
    { name: 'cast', desc: described(F.R8G8B8A8_TYPELESS, BOTH | TARGET), bytes: 4 },
    { name: 'plain', desc: described(F.R8G8B8A8_UNORM, SAMPLED), bytes: 4 },
    { name: 'small', desc: described(F.R11G11B10_FLOAT, BOTH, { MipLevels: 2 }), bytes: 4 },
    { name: 'halves', desc: described(F.R16_FLOAT, BOTH, { ArraySize: 3 }), bytes: 2 },
];
/** D3D11_UAV_DIMENSION. */
const UAV = { BUFFER: 1, TEXTURE2D: 4, TEXTURE2DARRAY: 5, TEXTURE3D: 8 };
const WRITTEN_VIEWS = [
    { of: 'whole', desc: { Format: F.R32_UINT, ViewDimension: UAV.TEXTURE2D, MipSlice: 0 } },
    { of: 'colour', desc: { Format: F.R8G8B8A8_UNORM, ViewDimension: UAV.TEXTURE2D, MipSlice: 1 } },
    { of: 'colour', desc: { Format: F.R8G8B8A8_UNORM, ViewDimension: UAV.TEXTURE2D, MipSlice: 0 } },
    { of: 'layers', desc: { Format: F.R32_FLOAT, ViewDimension: UAV.TEXTURE2DARRAY, MipSlice: 0,
        FirstArraySlice: 1, ArraySize: 2 } },
    { of: 'volume', desc: { Format: F.R16G16B16A16_FLOAT, ViewDimension: UAV.TEXTURE3D, MipSlice: 0,
        FirstWSlice: 0, WSize: 4 } },
    { of: 'cast', desc: { Format: F.R8G8B8A8_UINT, ViewDimension: UAV.TEXTURE2D, MipSlice: 0 } },
    { of: 'cast', desc: { Format: F.R8G8B8A8_UNORM, ViewDimension: UAV.TEXTURE2D, MipSlice: 0 } },
    { of: 'small', desc: { Format: F.R11G11B10_FLOAT, ViewDimension: UAV.TEXTURE2D, MipSlice: 1 } },
    { of: 'halves', desc: { Format: F.R16_FLOAT, ViewDimension: UAV.TEXTURE2DARRAY, MipSlice: 0,
        FirstArraySlice: 1, ArraySize: 2 } },
];
/** The one of those that is of a texture kept in another format. */
const CAST = 5;
/** @param {number} Format @param {number} [MipLevels] */
const flat = (Format, MipLevels = 1)=>({ Format, ViewDimension: D3D10_SRV_DIMENSION.TEXTURE2D,
    MostDetailedMip: 0, MipLevels });
const READ_VIEWS = [{ of: 'whole', desc: null }, { of: 'colour', desc: null },
    { of: 'layers', desc: null }, { of: 'volume', desc: null },
    { of: 'cast', desc: flat(F.R8G8B8A8_UNORM) }, { of: 'cast', desc: flat(F.R8G8B8A8_UNORM_SRGB) },
    { of: 'plain', desc: null }, { of: 'small', desc: null }, { of: 'halves', desc: null }];
/** Buffers, by how they are read and written: by structures, by bytes, and by elements. */
const BUFFERS = [
    { misc: { MiscFlags11: D3D11_RESOURCE_MISC.BUFFER_STRUCTURED, StructureByteStride: 16 },
        format: 0, first: 2, count: 20, bytes: 16, flags: 4 },
    { misc: { MiscFlags11: D3D11_RESOURCE_MISC.BUFFER_STRUCTURED, StructureByteStride: 16 },
        format: 0, first: 0, count: 32, bytes: 16, flags: 2 },
    { misc: { MiscFlags11: D3D11_RESOURCE_MISC.BUFFER_ALLOW_RAW_VIEWS, StructureByteStride: 0 },
        format: F.R32_TYPELESS, first: 4, count: 100, bytes: 4, flags: 1 },
    { misc: { MiscFlags11: 0, StructureByteStride: 0 }, format: F.R32G32B32A32_FLOAT, first: 1,
        count: 30, bytes: 16, flags: 0, bind: VERTICES },
    { misc: { MiscFlags11: 0, StructureByteStride: 0 }, format: F.R8G8B8A8_UNORM, first: 0,
        count: 128, bytes: 4, flags: 0 },
    // Counts of draws and of runs, that shaders write and that the program does.
    { misc: { MiscFlags11: D3D11_RESOURCE_MISC.DRAWINDIRECT_ARGS, StructureByteStride: 0 },
        format: F.R32_UINT, first: 0, count: 64, bytes: 4, flags: 0 },
];
const COUNTS = 5;
/** What each compute shader has in its slots, by the places of the views: to read, and to write. */
const [READ_BUFFERS, WRITTEN_BUFFERS] = [READ_VIEWS.length, WRITTEN_VIEWS.length];
const SLOTS = [{ reads: [[], []], writes: [[WRITTEN_BUFFERS + 2], [], []] },
    { reads: [[READ_BUFFERS, READ_BUFFERS + 1], []], writes: [[], [WRITTEN_BUFFERS,
        WRITTEN_BUFFERS + 1], []], always: [1] },
    { reads: [[], [READ_BUFFERS + 3, READ_BUFFERS + 4]], writes: [[WRITTEN_BUFFERS + 3,
        WRITTEN_BUFFERS + 4, WRITTEN_BUFFERS + COUNTS], [], []] },
    { reads: [[1, 4, 5, 6, 7], []], writes: [[0, 5], [], []], always: [0] },
    { reads: [[], [READ_BUFFERS + 2]], writes: [[], [4], [3]], always: [1, 2] },
    { reads: [[], []], writes: [[0], [1, 2, 6], []], always: [0, 1] },
    { reads: [[], []], writes: [[0], [7], [8]], always: [0, 1, 2] }];

const POSITION = { name: 'SV_POSITION', systemValue: SYSTEM_VALUE.POSITION, register: 0 };
const COLOR = { name: 'COLOR', register: 1 };
/** What draws write, past the one target: bytes, one appended, a texel, an atomic and a packed one;
 * and the views of each, by the slots from 1 on. */
const DRAWN = [
    { writes: [[WRITTEN_BUFFERS + 2]], code: [dclUavRaw(1), storeRaw(u(1), lu(4), v(1))] },
    { writes: [[WRITTEN_BUFFERS, WRITTEN_BUFFERS + 1]], code: [dclUavStructured(1, 16, true),
        dclTemps(1), immAtomicAlloc(r(0, 'x'), u(1)),
        storeStructured(u(1), r(0, 'xxxx'), lu(0), v(1))] },
    { writes: [[4], [3]], code: [dclUavTyped(1, TEXTURE3D, FLOAT),
        dclUavTyped(2, TEXTURE2DARRAY, FLOAT), storeUavTyped(u(1), lu(1, 1, 1, 1), v(1)),
        storeUavTyped(u(2), lu(1, 1, 1, 1), v(1))] },
    { writes: [[0], [7]], code: [dclUavTyped(1, TEXTURE2D, UINT), dclUavTyped(2, TEXTURE2D, FLOAT),
        atomicIadd(u(1), lu(2, 2, 2, 2), lu(1)), storeUavTyped(u(2), lu(1, 1, 1, 1), v(1))] },
    // The same as the first, tested before it runs.
    { writes: [[WRITTEN_BUFFERS + 2]], code: [dclGlobalFlags(1 | 4), dclUavRaw(1),
        storeRaw(u(1), lu(4), v(1))] }];
const DEPTH = described(F.D32_FLOAT, 0x40);
/** D3D10_DEPTH_STENCIL_DESC of each comparison, which writes the depth or does not. */
const TESTS = [2, 4, 5, 8].flatMap(DepthFunc=>[0, 1].map(DepthWriteMask=>({ DepthEnable: true,
    DepthWriteMask, DepthFunc, StencilEnable: false, StencilReadMask: 255, StencilWriteMask: 255,
    ...Object.fromEntries(['FrontFace', 'BackFace'].map(face=>[face, { StencilFailOp: 1,
        StencilDepthFailOp: 1, StencilPassOp: 1, StencilFunc: 8 }])) })));
/** What draws read: a texture's texel, or a buffer's bytes. */
const READ = [[dclResource(0, TEXTURE2D, FLOAT), dclInputPs(v(1)), dclOutput(o(0)),
    ld(o(0), lu(0, 0, 0, 0), t(0))], [dclResourceRaw(0), dclInputPs(v(1)), dclOutput(o(0)),
    dclTemps(1), ldRaw(r(0), lu(8), t(0)), mov(o(0), r(0))]];
const PIXEL = [...READ, ...DRAWN.map(({ code })=>[dclInputPs(v(1)), dclOutput(o(0)), ...code,
    mov(o(0), v(1))])].map(instructions=>assemble({ kind: SHADER_KIND.PIXEL, major: 5,
    inputs: [POSITION, { name: 'COLOR', register: 1 }],
    outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
    instructions: [...instructions, ret()] }));
const ELEMENTS = ['POSITION', 'COLOR'].map((SemanticName, at)=>({ SemanticName, SemanticIndex: 0,
    Format: F.R32G32B32A32_FLOAT, InputSlot: 0, AlignedByteOffset: at * 16, InputSlotClass: 0,
    InstanceDataStepRate: 0 }));

/** A vertex shader of the vertex's and the instance's numbers, and of a stream by instance. */
const COUNTING = assemble({ kind: SHADER_KIND.VERTEX, inputs: [
    { name: 'SV_VertexID', systemValue: SYSTEM_VALUE.VERTEX_ID, register: 0,
        componentType: COMPONENT_TYPE.UINT }, { name: 'POSITION', register: 1 },
    { name: 'COLOR', register: 2 }], outputs: [POSITION, { name: 'COLOR', register: 1 }],
instructions: [dclInputSiv(v(0, 'x'), SYSTEM_VALUE.VERTEX_ID), dclInput(v(1)), dclInput(v(2)),
    dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(1)), dclTemps(1),
    utof(r(0), v(0, 'xxxx')), add(o(0), r(0), v(1)), mov(o(1), v(2)), ret()] });
const STEPPED = ELEMENTS.map((one, at)=>({ ...one, InputSlot: at, AlignedByteOffset: 0,
    InputSlotClass: at, InstanceDataStepRate: at }));

/** Geometry shaders that hand on points, lines and triangles, and the topologies of each. */
const THROUGH = [{ taken: 1, primitive: 1, made: 1, topologies: [1] },
    { taken: 2, primitive: 2, made: 3, topologies: [2, 3] },
    { taken: 3, primitive: 3, made: 5, topologies: [4, 5] }].map(
    ({ taken, primitive, made, topologies })=>({ topologies,
        code: assemble({ kind: SHADER_KIND.GEOMETRY, inputs: [POSITION, COLOR],
            outputs: [POSITION, COLOR], instructions: [dclGsInputPrimitive(primitive),
                dclGsOutputTopology(made), dclMaxOutputVertexCount(taken),
                dclInputSiv(vgs(taken, 0), SYSTEM_VALUE.POSITION), dclInput(vgs(taken, 1)),
                dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(1)),
                ...Array.from({ length: taken }, (_, at)=>[
                    mov(o(0), vgs(at, 0)), mov(o(1), vgs(at, 1)), emit()]).flat(), ret()] }) }));

const came = { through: 0, indirect: 0, drawn: 0, early: 0, blind: 0, words: 0, runs: 0, clears: 0,
    draws: 0, texels: 0, counts: 0, found: 0 };

/** The objects of a program, made alike on both sides.
 * @param {ReturnType<typeof diceOf>} dice @param {readonly Side[]} sides
 * @param {() => number} numbered  a number the core gives: it has objects of its own beside
 *     these */
function worldOf(dice, sides, numbered){
    /** @param {(side: Side, number: number) => void} make */
    const both = make=>{
        const number = numbered();
        sides.forEach(side=>make(side, number));
        return number;
    };
    const bytes = (/** @type {number} */ length)=>Uint8Array.from({ length }, ()=>dice.roll(256));
    const textures = new Map(TEXTURES.map(({ name, desc, bytes: texel })=>{
        // Of no first bytes a typeless one is made anew as what it is first seen as, and has no
        // name.
        const images = (name !== 'cast' && dice.once(3)) || desc.Depth ? null : Array.from(
            { length: desc.MipLevels * desc.ArraySize }, (_, at)=>{
                const side = SIDE >> at % desc.MipLevels;
                return { bytes: bytes(side * side * texel), pitch: side * texel };
            });
        return [name, { desc, number: both((side, at)=>side.texture(at, name, desc, images)) }];
    }));
    const of = (/** @type {{ of: string, desc: any }} */ spec)=>{
        const { number, desc } = /** @type {any} */ (textures.get(spec.of));
        return { of: number, desc: spec.desc, whole: desc };
    };
    const buffers = BUFFERS.map(({ misc, bind = 0 })=>{
        const first = bytes(BYTES);
        return both((side, at)=>side.buffer(at, first, BOTH | bind, misc));
    });
    /** Views by what each is of: none is bound to be read where it is written. */
    const written = [...WRITTEN_VIEWS.map(spec=>({ of: of(spec).of, number: both((side, at)=>
        side.writtenView(at, of(spec))) })), ...BUFFERS.map((one, at)=>({ of: buffers[at],
        counts: (one.flags & 6) !== 0, number: both((side, number)=>side.writtenView(number, {
            of: buffers[at], bytes: one.bytes, desc: { Format: one.format,
                ViewDimension: UAV.BUFFER, FirstElement: one.first, NumElements: one.count,
                Flags: one.flags } })) }))];
    const read = [...READ_VIEWS.map(spec=>({ of: of(spec).of, number: both((side, at)=>
        side.view(at, of(spec))) })), ...BUFFERS.map((one, at)=>({ of: buffers[at],
        number: both((side, number)=>side.bufferView(number, { ...one, of: buffers[at],
            raw: one.flags === 1 })) }))];
    const constants = bytes(64);
    /** The program's own, small ones. */
    const counts = new Uint8Array(Uint32Array.from({ length: 32 }, ()=>dice.roll(4)).buffer);
    const known = both((side, at)=>side.buffer(at, counts, 0, { ...BUFFERS[COUNTS].misc }));
    /** Of draws whose count, and some of whose instances, are how much a view has appended. */
    const gathered = new Uint8Array(Uint32Array.from({ length: 5 }, ()=>1 + dice.roll(3)).buffer);
    const indices = new Uint8Array(Uint16Array.from({ length: 64 }, ()=>dice.roll(6)).buffer);
    const depth = both((side, at)=>side.texture(at, 'depth', DEPTH));
    const staged = [{ of: buffers, desc: { ByteWidth: BYTES, BindFlags: 0 }, bytes: BYTES },
        ...['whole', 'cast', 'layers'].map(name=>({ of: [of({ of: name, desc: null }).of],
            desc: { ...of({ of: name, desc: null }).whole, BindFlags: 0 },
            bytes: SIDE * SIDE * 4 }))].map(one=>{
        let place = 0;
        const number = both((side, at)=>{
            place = side.placed(at, one.desc, undefined, place);
        });
        return { ...one, number, place };
    });
    return { buffers, written, read, staged, bytes,
        compute: COMPUTE.map(code=>both((side, at)=>side.computeShader(at, code))),
        pixel: PIXEL.map(code=>both((side, at)=>side.shader(at, code, true))),
        tests: TESTS.map(desc=>both((side, at)=>side.depth(at, desc))),
        over: [depth].map(of_=>both((side, at)=>side.target(at, { of: of_, depth: true,
            desc: null, whole: DEPTH })))[0],
        vertex: both((side, at)=>side.shader(at, colouredVertexShader(), false)),
        layout: both((side, at)=>side.layout(at, ELEMENTS, colouredVertexShader())),
        constants: both((side, at)=>side.buffer(at, constants, 4)), known,
        indices: both((side, at)=>side.buffer(at, indices, 2)),
        gathered: both((side, at)=>side.buffer(at, gathered, 0, { ...BUFFERS[COUNTS].misc })),
        through: THROUGH.map(({ code })=>both((side, at)=>side.geometry(at, code))),
        // One that reads what draw it is of, and a stream by instance.
        counting: both((side, at)=>side.shader(at, COUNTING, false)),
        stepped: both((side, at)=>side.layout(at, STEPPED, COUNTING)),
        targets: ['colour', 'cast'].map(name=>both((side, at)=>side.target(at, { ...of({ of: name,
            desc: { Format: F.R8G8B8A8_UNORM, ViewDimension: 4, MipSlice: 0 } }), depth: false }))),
        textureOf: (/** @type {string} */ name)=>of({ of: name, desc: null }).of };
}

/** What a program does next, one of these at random.
 * @param {ReturnType<typeof diceOf>} dice @param {ReturnType<typeof worldOf>} world
 * @param {(make: (side: Side) => void) => void} both */
function callsOf({ roll, once, pick }, world, both){
    const play = (/** @type {number[][]} */ ...all)=>both(side=>side.play(Uint32Array.from(
        all.flat())));
    /** A compute shader and all it has, no resource of it twice. */
    const bind = ()=>{
        const at = roll(world.compute.length);
        const { reads, writes, always = [] } = SLOTS[at];
        /** @type {number[]} */
        const taken = [];
        /** @param {readonly number[]} places @param {readonly any[]} views @param {boolean} never */
        const one = (places, views, never = false)=>{
            const left = places.map(place=>views[place]).filter(({ of })=>!taken.includes(of));
            const view = left.length === 0 || (!never && once(6)) ? { of: 0, number: 0 }
                : pick(left);
            taken.push(view.of);
            return view;
        };
        // With no view there of a texture, or of what counts, the JavaScript makes no run or a
        // frame the GPU refuses: the core does (below).
        const views = writes.map((places, slot)=>one(places, world.written,
            /** @type {readonly number[]} */ (always).includes(slot)));
        const read = reads.map(places=>one(places, world.read).number);
        const counts = views.map(view=>('counts' in view && once(2) ? roll(5) : 0xffffffff));
        both(side=>{
            side.setCompute('Shader', 0, [world.compute[at]]);
            side.setCompute('ShaderResources', 0, [0, 0]);
            side.setWritten(0, views.map(view=>view.number), counts);
            side.setCompute('ShaderResources', 0, read);
        });
    };
    const run = ()=>{
        both(side=>side.dispatch(1 + roll(1), 2, 1));
        came.runs++;
    };
    return [bind, bind, bind, bind, run, run, run, run, run, run,
        ()=>{
            const number = once(4) ? 0 : world.constants;
            both(side=>side.setCompute('ConstantBuffers', 0, [number]));
        },
        ()=>{
            // One in another format than the texture's own the JavaScript clears as that: not the
            // core, as its own test says.
            const view = pick(world.written.filter((_, at)=>at !== CAST));
            const float = once(2);
            const values = [0, 1, 2, 3].map(()=>(once(3) ? 0
                : float ? Math.fround(roll(9) / 4 - 0.5) : roll(70000)));
            both(side=>side.clearWritten(view.number, values, float));
            came.clears++;
        },
        ()=>{
            const view = pick(world.written.filter(one=>'counts' in one && one.counts));
            const offset = 4 * roll(8);
            const to = once(3) ? world.known : pick([...world.buffers, world.staged[0].number]);
            both(side=>side.copyCount(to, offset, view.number));
            came.counts++;
        },
        ()=>{
            const from = pick(world.staged);
            const to = pick(from.of);
            once(3) ? both(side=>side.copyAll(to, from.number))
                : both(side=>side.copyAll(from.number, to));
        },
        ()=>{
            const [from, to] = [roll(4), roll(4)];
            from !== to && both(side=>side.copy(world.buffers[to], 0, [16, 0, 0],
                world.buffers[from], 0, { left: 32, right: 96, top: 0, bottom: 1, front: 0,
                    back: 1 }));
        },
        ()=>{
            const to = pick(world.buffers);
            const [at, bytes] = [4 * roll(64), world.bytes(once(3) ? BYTES : 4 * (1 + roll(20)))];
            both(side=>side.update(to, bytes.length === BYTES ? 0 : at, bytes));
        },
        ()=>play(record('ClearRenderTargetView', pick(world.targets), ...[0, 0, 0, 0].map(()=>
            bits(roll(5) / 4)))),
        ...[0, 1].map(()=>()=>{
            const at = roll(DRAWN.length);
            /** @type {number[]} */
            const taken = [];
            const views = DRAWN[at].writes.map(places=>{
                const one = pick(places.map(place=>world.written[place]));
                taken.push(one.of);
                return one;
            });
            const counts = views.map(view=>('counts' in view && once(2) ? roll(5) : 0xffffffff));
            // Into a target, a depth image, both, or neither.
            const [target, over] = [once(2) ? pick(world.targets) : 0, once(2) ? world.over : 0];
            play(record('OMSetRenderTargets', target ? 1 : 0, over, ...target ? [target] : []),
                record('PSSetShaderResources', 0, 1, 0),
                record('OMSetDepthStencilState', pick(world.tests), 0),
                record('PSSetShader', world.pixel[2 + at]),
                record('IASetVertexBuffers', 0, 1, world.buffers[3], 32, 0));
            both(side=>side.setDrawnWritten(1, views.map(one=>one.number), counts));
            play(once(2) ? record('Draw', 3, 0) : record('DrawInstanced', 3, 2, 0, 0));
            both(side=>side.setDrawnWritten(1, [], []));
            // What is written in a pass the JavaScript may have the same one read.
            play(record('OMSetRenderTargets', 0, 0));
            both(side=>side.copy(world.buffers[3], 0, [0, 0, 0], world.buffers[4], 0, { left: 0,
                right: 16, top: 0, bottom: 1, front: 0, back: 1 }));
            came.drawn++;
        }),
        ...[0, 1, 2].map(()=>()=>{
            // Counts known here, or what a shader or a copy left.
            const from = once(2) ? world.known : world.buffers[COUNTS];
            const at = 4 * roll(20);
            came.indirect++;
            if (once(3))
            {
                both(side=>side.dispatchIndirect(from, at));
                return;
            }
            const [indexed, counting] = [once(2), once(2)];
            play(record('OMSetRenderTargets', 1, 0, world.targets[0]),
                record('PSSetShaderResources', 0, 1, 0), record('PSSetShader', world.pixel[0]),
                record('VSSetShader', counting ? world.counting : world.vertex),
                record('IASetInputLayout', counting ? world.stepped : world.layout),
                record('IASetIndexBuffer', world.indices, F.R16_UINT, 0),
                record('IASetVertexBuffers', 0, 2, world.buffers[3], world.buffers[3], 32, 16, 0,
                    8));
            both(side=>side.drawIndirect(indexed, from, at));
            play(record('VSSetShader', world.vertex), record('IASetInputLayout', world.layout));
        }),
        ()=>{
            // Through a geometry shader, which is sized by the most there may be.
            const at = roll(THROUGH.length);
            const appended = world.written.filter(one=>'counts' in one && one.counts);
            const [view, other, twice] = [pick(appended), pick(appended), once(4)];
            both(side=>side.copyCount(world.gathered, 0, view.number));
            twice && both(side=>side.copyCount(world.gathered, 4, other.number));
            play(record('OMSetRenderTargets', 1, 0, world.targets[0]),
                record('PSSetShaderResources', 0, 1, 0), record('PSSetShader', world.pixel[0]),
                record('GSSetShader', world.through[at]),
                record('IASetPrimitiveTopology', pick(THROUGH[at].topologies)),
                record('IASetIndexBuffer', world.indices, F.R16_UINT, 0),
                record('IASetVertexBuffers', 0, 1, world.buffers[3], 32, 0));
            const indexed = once(2);
            once(3) && play(record('Draw', 6, 0));
            both(side=>side.drawIndirect(indexed, world.gathered, 0));
            play(record('GSSetShader', 0), record('IASetPrimitiveTopology', 4));
            came.through++;
        },
        ()=>{
            const at = 4 * (2 + roll(3));
            const word = new Uint8Array(Uint32Array.of(1 + roll(3)).buffer);
            both(side=>side.update(world.gathered, at, word));
        },
        ()=>{
            const at = 4 * roll(16);
            const counts = new Uint8Array(Uint32Array.of(3, 1, 0, 0).buffer);
            both(side=>side.update(world.known, at, counts));
        },
        // From here the program does not know them.
        ()=>once(2) && both(side=>side.copy(world.known, 0, [16, 0, 0], world.buffers[2], 0, {
            left: 0, right: 64, top: 0, bottom: 1, front: 0, back: 1 })),
        ()=>play(record('ClearDepthStencilView', world.over, 1, bits(roll(3) / 2), 0)),
        ()=>{
            const at = roll(2);
            const target = roll(2);
            // What is drawn into is not read.
            const views = at === 0 ? [world.read[6 - 5 * target], world.read[6]]
                : [world.read[READ_VIEWS.length + 2]];
            play(record('PSSetShader', world.pixel[at]), record('PSSetShaderResources', 0, 1, 0),
                record('OMSetRenderTargets', 1, 0, world.targets[1 - (1 - target)]),
                record('PSSetShaderResources', 0, 1, pick(views).number),
                record('IASetVertexBuffers', 0, 1, world.buffers[3], 32, 0),
                record('Draw', 3, 0));
        }];
}

test('what shaders write is there for what reads it, alike on both', async()=>{
    for (let seed = 1; seed <= ROUNDS; seed++)
    {
        const dice = diceOf(seed);
        const can = { features: [], unclips: false, eleven: true,
            delay: seed % 3 === 0 ? 1 : undefined };
        // By the core itself, or as it stands in a device (`live.mjs`).
        const own = seed % 2 === 0 ? inRust(can) : null;
        const sides = [inJavaScript(can), own ?? inJavaScript({ ...can, live: rustLive })];
        let last = 0;
        const seen = sides.map(()=>clearsAsSeen());
        const world = worldOf(dice, sides, own ? own.drawing.name : ()=>++last);
        const calls = callsOf(dice, world, make=>sides.forEach(make));
        sides.forEach(side=>side.play(Uint32Array.from([...record('VSSetShader', world.vertex),
            ...record('IASetInputLayout', world.layout), ...record('IASetPrimitiveTopology', 4),
            ...record('RSSetViewports', 1, 0, 0, SIDE, SIDE, bits(0), bits(1))])));
        calls[0]();
        for (let frame = 0; frame < 3; frame++)
        {
            for (let at = 0; at < 30; at++)
            {
                dice.pick(calls)();
            }
            const [asked, drawn] = [seen[0](await sides[0].frame()),
                seen[1](await sides[1].frame())];
            const when = `seed ${seed}, frame ${frame}`;
            drawn.forEach((one, at)=>assert.deepEqual(one, asked[at],
                `${when}, ${at} of ${asked.length}`));
            assert.equal(drawn.length, asked.length, when);
            came.draws += drawn.filter(one=>one.draw).length;
            // Tested by its own shader, into no target of the program's, and by way of words.
            came.early += drawn.filter(one=>one.groups?.[1]?.['544']).length;
            came.blind += drawn.filter(one=>one.targets?.[0]?.startsWith('own r8unorm')).length;
            came.words += drawn.filter(one=>one.groups?.some((/** @type {any} */ group)=>
                ['288', '289'].some(at=>/^whole.* 0 0$/.test(group[at])))).length;
            came.texels += drawn.filter(one=>one.texels?.length > 0).length;
            for (const { number, place, bytes } of world.staged)
            {
                const found = await sides[0].found(number, 0, place, bytes);
                assert.deepEqual(await sides[1].found(number, 0, place, bytes), found,
                    `${when}: staged ${number}`);
                came.found += found.some(Boolean) ? 1 : 0;
            }
        }
        const [lines, told] = sides.map(({ said })=>[...new Set(said)].sort());
        sides.forEach(side=>assert.deepEqual(side.gpu.errors, [], `seed ${seed}`));
        assert.deepEqual(told, lines, `seed ${seed}: what is said`);
    }
});

test('the programs wrote, and what they wrote was read', ()=>{
    for (const [what, times] of Object.entries(came))
    {
        assert.ok(times > ROUNDS / 5, `${what}: ${times}`);
    }
});

/** A device drawn by the core, and the runs that came to its GPU. */
function alone(){
    const side = inJavaScript({ features: [], unclips: false, eleven: true, live: rustLive });
    const { device, context } = side;
    return { ...side, context,
        /** @param {string} method @param {any[]} args */
        made: (method, ...args)=>{
            const held = /** @type {any} */ ({});
            assert.equal(device[method](...args, held), 0, method);
            return held.shader ?? held.view ?? held.resource;
        },
        runs: async()=>(await side.frame()).filter((/** @type {any} */ one)=>one.dispatch) };
}

test('what is written through no view goes nowhere, and the rest is written', async()=>{
    const { context, made, runs, gpu, said } = alone();
    const whole = made('CreateTexture2D', TEXTURES[0].desc, null);
    const view = made('CreateUnorderedAccessView', whole, WRITTEN_VIEWS[0].desc);
    // Two textures, of which one is bound; and a buffer that counts, which is not.
    context.CSSetUnorderedAccessViews(0, [view], [-1]);
    context.CSSetShader(made('CreateComputeShader', COMPUTE[5]));
    context.Dispatch(1, 1, 1);
    context.CSSetShader(made('CreateComputeShader', COMPUTE[1]));
    context.Dispatch(1, 1, 1);
    // None of nothing.
    context.Dispatch(0, 1, 1);
    context.CSSetShader(null);
    context.Dispatch(1, 1, 1);
    assert.equal((await runs()).length, 2);
    assert.deepEqual([gpu.errors, said], [[], []]);
});

test('a resource written by the compute stage is not read there, whichever is bound last',
    async()=>{
        const { context, made, runs, gpu, said } = alone();
        const colour = made('CreateTexture2D', TEXTURES[1].desc, null);
        const [first, second] = WRITTEN_VIEWS.filter(({ of })=>of === 'colour').map(({ desc })=>
            made('CreateUnorderedAccessView', colour, desc));
        const levels = made('CreateShaderResourceView', colour, { ...flat(F.R8G8B8A8_UNORM),
            MostDetailedMip: 1 });
        const whole = made('CreateTexture2D', TEXTURES[0].desc, null);
        const target = made('CreateUnorderedAccessView', whole, WRITTEN_VIEWS[0].desc);
        context.CSSetShader(made('CreateComputeShader', COMPUTE[3]));
        const read = async()=>{
            context.Dispatch(1, 1, 1);
            return (await runs())[0].groups[0][16].split(':')[0];
        };
        context.CSSetShaderResources(0, [levels]);
        context.CSSetUnorderedAccessViews(0, [target, second], [-1, -1]);
        assert.equal(await read(), 'own rgba8unorm 8x8', 'another level of it is read');
        context.CSSetUnorderedAccessViews(1, [first], [-1]);
        assert.equal(await read(), 'own rgba8unorm 1x1', 'the one written is not');
        context.CSSetShaderResources(0, [levels]);
        assert.equal(await read(), 'own rgba8unorm 1x1');
        context.CSSetUnorderedAccessViews(1, [null], [-1]);
        context.CSSetShaderResources(0, [levels]);
        assert.equal(await read(), 'own rgba8unorm 8x8');
        assert.deepEqual(gpu.errors, []);
        assert.equal(said.length, 2, said.join());
    });

/** What a clear gives each format: a buffer's bytes, or what a texture is asked to hold. */
const VALUES = [[0, 0, 0, 0], [1, 1, 1, 1], [0.5, 0.25, 0.1, 0.9], [-1, -0.5, -3, 2],
    [NaN, Infinity, -Infinity, 1e-7], [6.1e-5, 65520, 65504, 1e9],
    [5.96e-8, 2.98e-8, 8.9e-8, 1e-45],
    [0.49999997, 0.00196, 0.998, 3.05e-5]].map(values=>values.map(Math.fround));

test('a clear gives every format what the JavaScript gives it', async()=>{
    const dice = diceOf(7);
    const names = Object.entries(DXGI_FORMAT).filter(([name])=>
        /^[RGBA\d]+_(FLOAT|UNORM|SNORM|UINT|SINT)$/.test(name) && !/^R1_|^B\dG/.test(name));
    let [bytes, texels] = [0, 0];
    for (const [name, Format] of names)
    {
        const sides = [inJavaScript({ features: [], unclips: false, eleven: true }),
            inRust({ features: [], unclips: false, eleven: true })];
        const size = [...name.split('_')[0].matchAll(/[RGBA](\d+)/g)].reduce((all, one)=>
            all + Number(one[1]), 0) / 8;
        const [WORDS, TEXELS, VIEW, LEVEL, STAGED] = [1, 2, 3, 4, 5];
        const count = Math.floor(BYTES / size) - 2;
        let place = 0;
        /** Whether both have such a texture. */
        const kept = ![6, 7, 8].includes(Format);
        sides.forEach(side=>{
            side.buffer(WORDS, new Uint8Array(BYTES).fill(7), WRITTEN | SAMPLED);
            side.writtenView(VIEW, { of: WORDS, bytes: size, desc: { Format,
                ViewDimension: UAV.BUFFER, FirstElement: 1, NumElements: count, Flags: 0 } });
            place = side.placed(STAGED, { ByteWidth: BYTES, BindFlags: 0 }, undefined, place);
            if (kept)
            {
                side.texture(TEXELS, 'texels', described(Format, BOTH, { ArraySize: 2 }));
                side.writtenView(LEVEL, { of: TEXELS, desc: { Format, MipSlice: 0,
                    ViewDimension: UAV.TEXTURE2DARRAY, FirstArraySlice: 0, ArraySize: 2 } });
            }
        });
        for (const values of [...VALUES, ...VALUES.map(()=>[0, 0, 0, 0].map(()=>
            dice.roll(2 ** 31) * 2 + dice.roll(2)))])
        {
            const float = VALUES.includes(values);
            for (const side of sides)
            {
                side.clearWritten(VIEW, values, float);
                side.copyAll(STAGED, WORDS);
                kept && side.clearWritten(LEVEL, values, float);
            }
            const [asked, own] = [await sides[0].frame(), await sides[1].frame()];
            const what = `${name}, ${values}`;
            assert.deepEqual(own, asked, what);
            texels += own.length;
            const [held, found] = [await sides[0].found(STAGED, 0, place, BYTES),
                await sides[1].found(STAGED, 0, place, BYTES)];
            assert.deepEqual(found, held, what);
            bytes += held.some((/** @type {number} */ one)=>one !== 7) ? 1 : 0;
        }
        const [lines, told] = sides.map(({ said })=>[...new Set(said)].sort());
        assert.deepEqual(told, lines, name);
        sides.forEach(side=>assert.deepEqual(side.gpu.errors, [], name));
    }
    assert.ok(names.length > 30 && bytes > 400 && texels > 400,
        `${names.length}, ${bytes}, ${texels}`);
});

test('a typeless texture is cleared as the format of the view', async()=>{
    const { context, made, runs, gpu, said } = alone();
    const texture = made('CreateTexture2D', TEXTURES[4].desc, [{ pSysMem: new Uint8Array(256),
        SysMemPitch: 32, SysMemSlicePitch: 0 }]);
    const view = made('CreateUnorderedAccessView', texture, WRITTEN_VIEWS[CAST].desc);
    context.ClearUnorderedAccessViewUint(view, [1, 2, 3, 260]);
    assert.match((await runs())[0].groups[0][0], /rgba8uint/);
    assert.ok(gpu.of('createShaderModule').some((/** @type {any} */ { descriptor })=>
        /texture_storage_2d_array<rgba8uint, write>/.test(descriptor.code)
            && /bitcast<vec4<u32>>/.test(descriptor.code)));
    assert.deepEqual([gpu.errors, said], [[], []]);
});

test('what a draw wrote is read by the next in another pass, and written on in the same', async()=>{
    const { context, made, runs, gpu, said } = alone();
    const colour = made('CreateTexture2D', TEXTURES[1].desc, null);
    const raw = BUFFERS[2];
    const buffer = made('CreateBuffer', { ByteWidth: BYTES, Usage: 0, BindFlags: BOTH,
        CPUAccessFlags: 0, MiscFlags: 0, ...raw.misc }, null);
    const stream = made('CreateBuffer', { ByteWidth: 96, Usage: 0, BindFlags: VERTICES,
        CPUAccessFlags: 0, MiscFlags: 0 }, null);
    const write = made('CreateUnorderedAccessView', buffer, { Format: raw.format,
        ViewDimension: UAV.BUFFER, FirstElement: 0, NumElements: 64, Flags: 1 });
    const read = made('CreateShaderResourceView', buffer, { Format: raw.format, ViewDimension: 11,
        FirstElement: 0, NumElements: 64, Flags: 1 });
    const [writes, reads] = [PIXEL[2], PIXEL[1]].map(code=>made('CreatePixelShader', code));
    const layout = /** @type {any} */ ({});
    gpu.device && context.GetDevice(layout);
    const vertex = made('CreateVertexShader', colouredVertexShader());
    const held = /** @type {any} */ ({});
    layout.device.CreateInputLayout(ELEMENTS, colouredVertexShader(), held);
    context.VSSetShader(vertex);
    context.IASetInputLayout(held.layout);
    context.IASetPrimitiveTopology(4);
    context.IASetVertexBuffers(0, [stream], [32], [0]);
    context.RSSetViewports([{ TopLeftX: 0, TopLeftY: 0, Width: SIDE, Height: SIDE, MinDepth: 0,
        MaxDepth: 1 }]);
    const target = made('CreateRenderTargetView', colour, { Format: F.R8G8B8A8_UNORM,
        ViewDimension: 4, MipSlice: 0 });
    context.PSSetShaderResources(0, [read]);
    context.OMSetRenderTargetsAndUnorderedAccessViews(1, [target], null, 1, 1, [write], [-1]);
    context.PSSetShader(writes);
    context.Draw(3, 0);
    context.Draw(3, 0);
    context.OMSetRenderTargetsAndUnorderedAccessViews(1, [target], null, 1, 0, [], []);
    context.PSSetShaderResources(0, [read]);
    context.PSSetShader(reads);
    context.Draw(3, 0);
    await runs();
    const order = gpu.calls.filter((/** @type {any} */ { op })=>
        op === 'beginRenderPass' || op === 'draw').map((/** @type {any} */ { op })=>op);
    assert.deepEqual(order, ['beginRenderPass', 'draw', 'draw', 'beginRenderPass', 'draw']);
    assert.deepEqual(gpu.errors, []);
    assert.equal(said.length, 1, said.join());
});

test('a draw through a geometry shader by words no shader wrote is sized by them', async()=>{
    const { context, made, runs, gpu, said } = alone();
    const counts = made('CreateBuffer', { ByteWidth: 16, Usage: 0, BindFlags: BOTH,
        CPUAccessFlags: 0, MiscFlags: 0, ...BUFFERS[COUNTS].misc },
    [{ pSysMem: new Uint8Array(Uint32Array.of(600, 2, 0, 0).buffer) }]);
    const stream = made('CreateBuffer', { ByteWidth: 96, Usage: 0, BindFlags: VERTICES,
        CPUAccessFlags: 0, MiscFlags: 0 }, null);
    const out = /** @type {any} */ ({});
    context.GetDevice(out);
    out.device.CreateInputLayout(ELEMENTS, colouredVertexShader(), out);
    context.IASetInputLayout(out.layout);
    context.IASetPrimitiveTopology(4);
    context.IASetVertexBuffers(0, [stream], [32], [0]);
    context.VSSetShader(made('CreateVertexShader', colouredVertexShader()));
    context.GSSetShader(made('CreateGeometryShader', THROUGH[2].code));
    context.RSSetViewports([{ TopLeftX: 0, TopLeftY: 0, Width: SIDE, Height: SIDE, MinDepth: 0,
        MaxDepth: 1 }]);
    context.OMSetRenderTargets([made('CreateRenderTargetView', made('CreateTexture2D',
        TEXTURES[1].desc, null), null)], null);
    context.PSSetShader(made('CreatePixelShader', PIXEL[0]));
    context.DrawInstancedIndirect(counts, 0);
    await runs();
    // 1200 vertices, and 400 triangles, by 64.
    assert.deepEqual(gpu.calls.filter((/** @type {any} */ { op })=>op === 'dispatchWorkgroups')
        .map((/** @type {any} */ { grid })=>grid[0]), [19, 7, 1, 7]);
    assert.deepEqual([gpu.errors, said], [[], []]);
});
