/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A draw's constants, as a gate: whatever a program sets, and however the blocks are kept and
 * laid, each draw's shaders are given what the program had set by then. Two answers are compared:
 * every register a shader reads, integers, booleans and indexed floats included, against a model
 * of the constant files kept here; and each block whole - what the core adds of its own (the
 * viewport's scale, the fog, the alpha reference, the clip planes) and the fixed function's -
 * against the same program with every draw in a frame of its own, where none is given another's.
 * The calls are made one by one and as runs of the command ring, within which a block is kept.
 *
 * Programs are drawn from a seed: constants of both stages set over any registers, with
 * values whose bits are no number as a float (-1, a NaN with a payload) among them; four
 * shaders a stage switched between, some reading integers, booleans or an indexed register,
 * and none, the fixed function's stage in its place; the transforms it reads;
 * the states behind the core's own registers; a state block of everything captured and
 * applied, which writes the files without the setters; draws, frames presented between them
 * and a reset of the device, which clears them. Direct3D 8's own calls draw the
 * same way, through a shader and without.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3D_OK } from './constants.js';
import { D3DPT, D3DRS, D3DSBT, D3DTS } from '../d3d8/constants.js';
import { D3DDECLTYPE, D3DDECLUSAGE } from './declaration.js';
import { END_TOKEN, OPCODE, REGISTER, SHADER_KIND, versionToken } from './shader.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { ringed } from './ringed.fixture.js';
import { blocksDrawn } from '../d3d9-core/blocks-drawn.fixture.js';
import { machineHere } from '../remote/drawn-here.fixture.js';

const SEEDS = 24;

/** @param {number} type @param {number} index */
const dst = (type, index)=>(0x80000000 | ((type & 7) << 28) | ((type & 0x18) << 8)
    | (0xf << 16) | index) >>> 0;
/** @param {number} type @param {number} index */
const src = (type, index)=>(0x80000000 | ((type & 7) << 28) | ((type & 0x18) << 8)
    | (0xe4 << 16) | index) >>> 0;
/** @param {number} opcode @param {number} length */
const op = (opcode, length)=>((length << 24) | opcode) >>> 0;
/** @param {number} usage @param {number} register */
const dclInput = (usage, register)=>[op(OPCODE.DCL, 2), (0x80000000 | usage) >>> 0,
    dst(REGISTER.INPUT, register)];

/** The relative-addressing bit of a source token, the address register's token after it. */
const RELATIVE = 1 << 13;
/** a0.x: an address is one component. */
const ADDRESS = 0xb0000000;
const { CONST, CONSTBOOL, CONSTINT } = REGISTER;
const position = dclInput(D3DDECLUSAGE.POSITION, 0);
const color = dclInput(D3DDECLUSAGE.COLOR, 1);
/** @param {number} first */
const transformed = first=>[op(OPCODE.M4x4, 3), dst(REGISTER.RASTOUT, 0),
    src(REGISTER.INPUT, 0), src(CONST, first)];
/** @param {number} register */
const lit = register=>[op(OPCODE.MUL, 3), dst(REGISTER.ATTROUT, 0), src(REGISTER.INPUT, 1),
    src(CONST, register)];
/** Adds a constant to a temporary, `times` of an integer register over, if a boolean says so.
 * @param {number} int @param {number} bool @param {number} register */
const counted = (int, bool, register)=>[op(OPCODE.REP, 1), src(CONSTINT, int),
    op(OPCODE.IF, 1), src(CONSTBOOL, bool),
    op(OPCODE.ADD, 3), dst(REGISTER.TEMP, 0), src(REGISTER.TEMP, 0), src(CONST, register),
    op(OPCODE.ENDIF, 0), op(OPCODE.ENDREP, 0)];
/** @param {number} register */
const cleared = register=>[op(OPCODE.MOV, 2), dst(REGISTER.TEMP, 0), src(CONST, register)];

/**
 * The shaders of each stage and the registers of the program's each reads: four and nine
 * float registers' reach, integers and booleans, and floats by an address worked out from c1,
 * which may be any of the file.
 * @type {Record<'Vertex' | 'Pixel', { tokens: number[], floats: number[] | 'all',
 *     ints?: number[], bools?: number[] }[]>}
 */
const SHADERS = {
    Vertex: [
        { tokens: [versionToken(SHADER_KIND.VERTEX, 2, 0), ...position, ...transformed(0),
            END_TOKEN], floats: [0, 1, 2, 3] },
        { tokens: [versionToken(SHADER_KIND.VERTEX, 2, 0), ...position, ...color,
            ...transformed(4), ...lit(8), END_TOKEN], floats: [4, 5, 6, 7, 8] },
        { tokens: [versionToken(SHADER_KIND.VERTEX, 2, 0), ...position, ...transformed(0),
            ...cleared(9), ...counted(3, 6, 10), op(OPCODE.MOV, 2), dst(REGISTER.ATTROUT, 0),
            src(REGISTER.TEMP, 0), END_TOKEN], floats: [0, 1, 2, 3, 9, 10], ints: [3], bools: [6] },
        { tokens: [versionToken(SHADER_KIND.VERTEX, 2, 0), ...position, ...transformed(0),
            op(OPCODE.MOVA, 2), dst(REGISTER.ADDR, 0), src(CONST, 1),
            op(OPCODE.MOV, 3), dst(REGISTER.ATTROUT, 0), (src(CONST, 4) | RELATIVE) >>> 0,
            ADDRESS, END_TOKEN], floats: 'all' },
    ],
    Pixel: [
        ...[2, 5].map(register=>({ tokens: [versionToken(SHADER_KIND.PIXEL, 2, 0),
            op(OPCODE.DCL, 2), 0x80000000, dst(REGISTER.INPUT, 0),
            op(OPCODE.ADD, 3), dst(REGISTER.TEMP, 0), src(REGISTER.INPUT, 0),
            src(CONST, register), op(OPCODE.MOV, 2), dst(REGISTER.COLOROUT, 0),
            src(REGISTER.TEMP, 0), END_TOKEN], floats: [register] })),
        { tokens: [versionToken(SHADER_KIND.PIXEL, 2, 1), ...cleared(3), ...counted(15, 0, 4),
            op(OPCODE.MOV, 2), dst(REGISTER.COLOROUT, 0), src(REGISTER.TEMP, 0), END_TOKEN],
        floats: [3, 4], ints: [15], bools: [0] },
        { tokens: [versionToken(SHADER_KIND.PIXEL, 2, 1), ...cleared(0),
            op(OPCODE.IF, 1), src(CONSTBOOL, 13), ...cleared(11), op(OPCODE.ENDIF, 0),
            op(OPCODE.MOV, 2), dst(REGISTER.COLOROUT, 0), src(REGISTER.TEMP, 0), END_TOKEN],
        floats: [0, 11], bools: [13] },
    ],
};
/** The registers the programs set, which the shaders' reads by number lie within. */
const SET_FLOATS = 12;

const ELEMENTS = [
    { Stream: 0, Offset: 0, Type: D3DDECLTYPE.FLOAT3, Method: 0, Usage: D3DDECLUSAGE.POSITION,
        UsageIndex: 0 },
    { Stream: 0, Offset: 12, Type: D3DDECLTYPE.D3DCOLOR, Method: 0, Usage: D3DDECLUSAGE.COLOR,
        UsageIndex: 0 },
];

/**
 * A matrix that moves by `step`, and one that is no affine one, which a fog's range is told.
 * @param {number} step @param {number} [w]
 */
const matrixOf = (step, w = 0)=>[1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, w, step, 0, 0, 1];

/** @param {number} seed */
function random(seed){
    let state = seed >>> 0;
    return ()=>{
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** A state behind what the renderer adds to a shader's constants, or the fixed function's.
 * @param {(n: number) => number} below */
const stateOf = below=>{
    const kind = below(10);
    if (kind > 5)
    {
        // Of the two planes a draw may be clipped by.
        return { name: 'SetClipPlane', args: [below(2), [below(5), 1, 0, 0.5]] };
    }
    if (kind < 2)
    {
        return { name: 'SetTransform',
            args: [[D3DTS.WORLD, D3DTS.VIEW, D3DTS.PROJECTION][below(3)],
                matrixOf(below(3), below(2))] };
    }
    if (kind === 2)
    {
        return { name: 'SetViewport', args: [{ X: 0, Y: 0, Width: 1 + below(8),
            Height: 1 + below(8), MinZ: 0, MaxZ: 1 }] };
    }
    return { name: 'SetRenderState', args: [
        [D3DRS.ALPHAREF, below(256)], [D3DRS.ALPHATESTENABLE, below(2)],
        [D3DRS.FOGENABLE, below(2)], [D3DRS.FOGCOLOR, below(1 << 24)],
        [D3DRS.CLIPPLANEENABLE, 3 - below(4)], [D3DRS.TEXTUREFACTOR, below(3)],
    ][below(6)] };
};

/**
 * The program a seed draws, as calls on a device: the same list for both
 * paths.
 *
 * @param {number} seed
 * @returns {{ name: string, args: any[] }[]}
 */
function programOf(seed){
    const next = random(seed);
    /** @param {number} n */
    const below = n=>Math.floor(next() * n);
    /** Bits that are no number as a float among them: -1 and a NaN with a payload. */
    const word = ()=>[0, 1, -1, 7, 0x7fc00001, -0x10000][below(6)]
        + (below(4) === 0 ? below(9) : 0);
    /** @type {{ name: string, args: any[] }[]} */
    const calls = [];
    const frames = 2 + below(3);
    for (let frame = 0; frame < frames; frame++)
    {
        calls.push({ name: 'BeginScene', args: [] });
        const steps = 20 + below(40);
        for (let step = 0; step < steps; step++)
        {
            const roll = below(100);
            const stage = below(2) === 0 ? 'Vertex' : 'Pixel';
            if (roll < 30)
            {
                calls.push({ name: 'Draw', args: [] });
            }
            else if (roll < 42)
            {
                const count = 1 + below(3);
                // Now and then far up the file, which only an indexed read reaches.
                calls.push({ name: `Set${stage}ShaderConstantF`, args: [
                    below(4) === 0 ? 200 + below(20) : below(SET_FLOATS),
                    Float32Array.from({ length: count * 4 }, ()=>next() * 4 - 2), count] });
            }
            else if (roll < 52)
            {
                const count = 1 + below(2);
                const start = below(17 - count);
                calls.push({ name: `Set${stage}ShaderConstantI`, args: [start,
                    Int32Array.from({ length: count * 4 }, word), count] });
            }
            else if (roll < 62)
            {
                const count = 1 + below(3);
                const start = below(17 - count);
                calls.push({ name: `Set${stage}ShaderConstantB`, args: [start,
                    Uint32Array.from({ length: count }, ()=>(below(3) === 0 ? word() : below(2))),
                    count] });
            }
            else if (roll < 69)
            {
                calls.push({ name: 'Shader', args: [stage, below(SHADERS[stage].length + 1)] });
            }
            else if (roll < 73)
            {
                calls.push({ name: 'Capture', args: [] });
            }
            else if (roll < 78)
            {
                calls.push({ name: 'Apply', args: [] });
            }
            else if (roll < 95)
            {
                calls.push(stateOf(below));
            }
            else
            {
                // The same values again: a set that changes nothing.
                calls.push({ name: 'Again', args: [stage] });
            }
        }
        calls.push({ name: 'Draw', args: [] });
        calls.push({ name: 'EndScene', args: [] });
        calls.push({ name: 'Present', args: [] });
        if (below(4) === 0)
        {
            calls.push({ name: 'Reset', args: [] });
        }
    }
    return calls;
}

/** A stage's constant files as a program that set them knows them. */
const emptyFiles = ()=>({ F: new Float32Array(256 * 4), I: new Int32Array(64),
    B: new Uint32Array(16) });
/** @param {ReturnType<typeof emptyFiles>} into @param {ReturnType<typeof emptyFiles>} from */
const copyFiles = (into, from)=>{
    into.F.set(from.F);
    into.I.set(from.I);
    into.B.set(from.B);
};

/** @param {ArrayLike<number>} words @param {number} register */
const hexOf = (words, register)=>[0, 1, 2, 3]
    .map(at=>(words[register * 4 + at] >>> 0).toString(16)).join('.');

/** @typedef {import('../d3d9-core/blocks-drawn.fixture.js').StageBlocks} StageBlocks */

/**
 * What a stage's draw was given of a program's register, as the model writes it.
 *
 * @param {StageBlocks} stage @param {string} name  `c7`, `ci3`, `cb6`
 */
const given = ({ blocks, fields }, name)=>{
    const [, file, number] = /** @type {RegExpExecArray} */ (/^(c[ib]?)(\d+)$/.exec(name));
    const field = fields.bank[{ c: 'c', ci: 'ints', cb: 'bools' }[file] ?? ''];
    const at = Number(number) * (file === 'cb' ? 1 : 4);
    // The last register of the floats is the core's own.
    if (!field || (at + 1) * 4 > field.size)
    {
        return `no ${name} in the block`;
    }
    const words = blocks.bank.subarray(field.at / 4, (field.at + field.size) / 4);
    return file === 'cb' ? String(words[at] !== 0) : hexOf(words, Number(number));
};
/** Whether the fixed function's stage drew. @param {StageBlocks} stage */
const isFixed = ({ blocks })=>!('bank' in blocks);

/** How a program's calls are made: one by one, as runs of the command ring, or one by one with
 * each draw in a frame of its own. @typedef {'calls' | 'runs' | 'alone'} How */
/** @type {readonly How[]} */
const TOGETHER = ['calls', 'runs'];

/** A machine whose GPU keeps the blocks of every draw. */
function rig(){
    const gpu = createFakeDevice();
    const drawn = blocksDrawn(gpu);
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    return { gpu, drawn, machine: machineHere({ gpu }), services: { ...deviceRooms(), backend } };
}
/**
 * The first field two plays of a program gave a draw unlike, or null: a whole diff of every
 * block is megabytes.
 *
 * @param {ReturnType<typeof rig>['drawn']} mine @param {ReturnType<typeof rig>['drawn']} other
 */
const firstUnlike = (mine, other)=>{
    for (const [draw, stages] of mine.entries())
    {
        for (const stage of /** @type {const} */ (['vertex', 'pixel']))
        {
            const { code, blocks, fields } = stages[stage], second = other[draw]?.[stage];
            if (code !== second?.code)
            {
                return `draw ${draw}: another ${stage} shader`;
            }
            for (const [name, words] of Object.entries(blocks))
            {
                for (const [field, { at, size }] of Object.entries(fields[name]))
                {
                    const from = at / 4, to = (at + size) / 4;
                    const unlike = words.subarray(from, to)
                        .findIndex((word, k)=>word !== second.blocks[name][from + k]);
                    // No program here sets a light, and a shader reads none past those there are.
                    if (unlike >= 0 && field !== 'lights')
                    {
                        return `draw ${draw}, ${stage}: ${name}.${field} at word ${unlike}: ${
                            words[from + unlike].toString(16)} for ${
                            second.blocks[name][from + unlike].toString(16)}`;
                    }
                }
            }
        }
    }
    return mine.length === other.length ? null : `${mine.length} draws for ${other.length}`;
};
/** @param {ReturnType<typeof rig>['drawn']} drawn */
const sharedBy = drawn=>drawn.filter(({ vertex })=>vertex.shared).length;

/**
 * Plays a program on a device drawing over the fake GPU, and answers what each draw's shaders
 * were given in the order the GPU was given them, and what the program had set of it.
 *
 * @param {{ name: string, args: any[] }[]} calls @param {How} how
 */
async function play(calls, how){
    const { gpu, drawn, machine, services } = rig();
    const d3d = machine.createDirect3D9({ ...services,
        vertexShaderVersion: { major: 2, minor: 0 }, pixelShaderVersion: { major: 2, minor: 0 } });
    /** @type {{ device?: any }} */
    const out = {};
    const parameters = { swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8,
        enableAutoDepthStencil: false };
    assert.equal(d3d.CreateDevice(parameters, out), D3D_OK);
    const device = how === 'runs' ? ringed(out.device, 9) : out.device;
    /** @type {{ buffer?: any }} */
    const vb = {};
    assert.equal(device.CreateVertexBuffer(16 * 3, 0, 0, D3DPOOL.MANAGED, vb), D3D_OK);
    /** @type {{ declaration?: any }} */
    const declaration = {};
    assert.equal(device.CreateVertexDeclaration(ELEMENTS, declaration), D3D_OK);
    /** @param {'Vertex' | 'Pixel'} stage */
    const shadersOf = stage=>SHADERS[stage].map(({ tokens })=>{
        /** @type {{ shader?: any }} */
        const made = {};
        assert.equal(device[`Create${stage}Shader`](tokens, made), D3D_OK);
        return made.shader;
    });
    // The last is none: the fixed function's stage.
    const shaders = { Vertex: [...shadersOf('Vertex'), null],
        Pixel: [...shadersOf('Pixel'), null] };
    const files = { Vertex: emptyFiles(), Pixel: emptyFiles() };
    const captured = { Vertex: emptyFiles(), Pixel: emptyFiles() };
    const bound = { Vertex: 0, Pixel: 0 };
    const blockBound = { ...bound };
    /** What a draw binds that a reset takes away. */
    const bindAll = ()=>{
        assert.equal(device.SetStreamSource(0, vb.buffer, 0, 16), D3D_OK);
        assert.equal(device.SetVertexDeclaration(declaration.declaration), D3D_OK);
        assert.equal(device.SetVertexShader(shaders.Vertex[bound.Vertex]), D3D_OK);
        assert.equal(device.SetPixelShader(shaders.Pixel[bound.Pixel]), D3D_OK);
    };
    bindAll();
    /**
     * What each stage's shader is to read of the program's constants at each draw.
     * @type {{ Vertex: Record<string, string>, Pixel: Record<string, string> }[]}
     */
    const set = [];
    /** @param {'Vertex' | 'Pixel'} stage */
    const setFor = stage=>{
        const { floats, ints = [], bools = [] } = SHADERS[stage][bound[stage]]
            ?? { floats: [] };
        const file = files[stage];
        const bits = new Uint32Array(file.F.buffer);
        /** @type {Record<string, string>} */
        const read = {};
        for (const register of floats === 'all' ? Array.from({ length: 256 }, (_, k)=>k) : floats)
        {
            read[`c${register}`] = hexOf(bits, register);
        }
        for (const register of ints)
        {
            read[`ci${register}`] = hexOf(file.I, register);
        }
        for (const register of bools)
        {
            read[`cb${register}`] = String(file.B[register] !== 0);
        }
        return read;
    };
    /** @type {{ block?: any }} */
    const block = {};
    assert.equal(device.CreateStateBlock(D3DSBT.ALL, block), D3D_OK);
    for (const { name, args } of calls)
    {
        if (name === 'Draw')
        {
            set.push({ Vertex: setFor('Vertex'), Pixel: setFor('Pixel') });
            assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK);
            if (how === 'alone')
            {
                assert.equal(device.EndScene(), D3D_OK);
                assert.equal(device.Present(), D3D_OK);
                assert.equal(device.BeginScene(), D3D_OK);
            }
        }
        else if (name === 'Shader')
        {
            const [stage, index] = /** @type {['Vertex' | 'Pixel', number]} */ (args);
            bound[stage] = index;
            assert.equal(device[`Set${stage}Shader`](shaders[stage][index]), D3D_OK);
        }
        else if (name === 'Capture' || name === 'Apply')
        {
            assert.equal(how === 'runs' ? device[`StateBlock.${name}`](block.block)
                : block.block[name](), D3D_OK);
            for (const stage of /** @type {const} */ (['Vertex', 'Pixel']))
            {
                if (name === 'Capture')
                {
                    copyFiles(captured[stage], files[stage]);
                    blockBound[stage] = bound[stage];
                }
                else
                {
                    copyFiles(files[stage], captured[stage]);
                    bound[stage] = blockBound[stage];
                }
            }
        }
        else if (name === 'Again')
        {
            const stage = /** @type {'Vertex' | 'Pixel'} */ (args[0]);
            const { F, I, B } = files[stage];
            assert.equal(device[`Set${stage}ShaderConstantF`](0, F.subarray(0, SET_FLOATS * 4),
                SET_FLOATS), D3D_OK);
            assert.equal(device[`Set${stage}ShaderConstantI`](0, I, 16), D3D_OK);
            assert.equal(device[`Set${stage}ShaderConstantB`](0, B, 16), D3D_OK);
        }
        else if (name === 'Reset')
        {
            assert.equal(device.Reset(parameters), D3D_OK);
            bindAll();
            // The constants are lost with the rest of the state.
            files.Vertex = emptyFiles();
            files.Pixel = emptyFiles();
        }
        else if (name === 'Present')
        {
            assert.equal(device.Present(), D3D_OK);
            await device.idle();
        }
        else
        {
            assert.equal(device[name](...args), D3D_OK, name);
            const setter = /^Set(Vertex|Pixel)ShaderConstant([FIB])$/.exec(name);
            if (setter)
            {
                const [, stage, kind] = setter;
                files[/** @type {'Vertex' | 'Pixel'} */ (stage)][/** @type {'F' | 'I' | 'B'} */ (
                    kind)].set(args[1], args[0] * (kind === 'B' ? 1 : 4));
            }
        }
    }
    await device.idle();
    assert.deepEqual(gpu.errors, [], 'the GPU refused nothing');
    return { drawn, set };
}

/** @returns {[number, How][]} */
const cases = ()=>Array.from({ length: SEEDS }, (_, k)=>k + 1).flatMap(seed=>
    TOGETHER.map(how=>/** @type {[number, How]} */ ([seed, how])));

/** Registers compared with the model, by file, and the draws of each kind. */
const compared = { c: 0, ci: 0, cb: 0, indexed: 0, fixed: 0, mixed: 0, shared: 0 };
for (const [seed, how] of cases())
{
    test(`seed ${seed}, by ${how}: every draw's shaders are given what the program had set, however`
        + ' blocks are laid', async()=>{
        const calls = programOf(seed);
        const { drawn, set } = await play(calls, how);
        const alone = await play(calls, 'alone');
        assert.equal(drawn.length, set.length, `seed ${seed}: every draw was played`);
        assert.equal(sharedBy(alone.drawn), 0, 'a frame of one draw shares nothing');
        assert.equal(firstUnlike(drawn, alone.drawn), null, 'as drawn alone');
        for (const [draw, { Vertex, Pixel }] of set.entries())
        {
            const { vertex, pixel } = drawn[draw];
            for (const [stage, registers] of /** @type {const} */ ([[vertex, Vertex],
                [pixel, Pixel]]))
            {
                for (const [register, value] of Object.entries(registers))
                {
                    assert.equal(given(stage, register), value,
                        `seed ${seed}, draw ${draw}: ${stage === vertex ? 'vertex' : 'pixel'} ${
                            register}`);
                    compared[/** @type {'c' | 'ci' | 'cb'} */ (register.replace(/\d+/, ''))]++;
                }
                compared.indexed += Object.keys(registers).length > 200 ? 1 : 0;
                compared.fixed += isFixed(stage) ? 1 : 0;
            }
            compared.mixed += isFixed(vertex) !== isFixed(pixel) ? 1 : 0;
        }
        compared.shared += sharedBy(drawn);
    });
}

test('those programs compared what the gate is for, and draws were given an earlier one\'s'
    + ' block', ()=>{
    assert.ok(Object.values(compared).every(count=>count > SEEDS), JSON.stringify(compared));
});

/** Direct3D 8's declaration of v0 and v5 in stream zero, c4 loaded with it, and its shader:
 * m4x4 oPos, v0, c0; mul oD0, v5, c4. */
const DECLARATION_8 = [0x20000000, 0x40020000, 0x40040005, 0x82000004, 0x3f000000, 0x3f000000,
    0x3f000000, 0x3f800000, 0xffffffff];
const SHADER_8 = [versionToken(SHADER_KIND.VERTEX, 1, 1), 0x00000014, 0xc00f0000, 0x90e40000,
    0xa0e40000, 0x00000005, 0xd00f0000, 0x90e40005, 0xa0e40004, END_TOKEN];
/** D3DFVF_XYZ | D3DFVF_DIFFUSE. */
const FVF_8 = 0x42;
/** ps_1_1: mul r0, v0, c0. */
const PIXEL_SHADER_8 = [versionToken(SHADER_KIND.PIXEL, 1, 1), 0x00000005, 0x800f0000, 0x90e40000,
    0xa0e40000, END_TOKEN];

/** @param {number} seed @param {How} how */
async function play8(seed, how){
    const { gpu, drawn, machine, services } = rig();
    const d3d = machine.createDirect3D8(services);
    /** @type {{ device?: any, buffer?: any, handle?: number }} */
    const out = {};
    /** @param {number} hr */
    const ok = hr=>assert.equal(hr, D3D_OK);
    ok(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1, backBufferWidth: 8,
        backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8,
        enableAutoDepthStencil: false }, out));
    const device = how === 'runs' ? ringed(out.device, 8) : out.device;
    ok(device.CreateVertexBuffer(16 * 3, 0, 0, D3DPOOL.MANAGED, out));
    ok(device.SetStreamSource(0, out.buffer, 16));
    ok(device.CreateVertexShader(DECLARATION_8, SHADER_8, out));
    /** @type {{ handle?: number }} */
    const pixel = {};
    ok(device.CreatePixelShader(PIXEL_SHADER_8, pixel));
    const next = random(seed);
    /** @param {number} n */
    const below = n=>Math.floor(next() * n);
    const file = new Float32Array(96 * 4);
    const bits = new Uint32Array(file.buffer);
    let through = false;
    const captured = new Float32Array(file.length);
    let capturedThrough = false;
    /** @type {{ handle?: number }} */
    const block = {};
    ok(device.SetVertexShader(FVF_8));
    ok(device.CreateStateBlock(D3DSBT.ALL, block));
    /** The registers the shader reads as set, or null for a draw without it. */
    const set = /** @type {(string[] | null)[]} */ ([]);
    for (let frame = 0; frame < 3; frame++)
    {
        ok(device.BeginScene());
        for (let step = 0; step < 80; step++)
        {
            const roll = below(16);
            if (step === 0 || roll === 0)
            {
                through = below(3) > 0;
                ok(device.SetVertexShader(through ? out.handle : FVF_8));
                if (through)
                {
                    // The declaration's own constant is loaded as the shader is set.
                    file.set([0.5, 0.5, 0.5, 1], 16);
                }
            }
            else if (roll < 4)
            {
                // Now and then the value already there, or a register it does not read.
                const values = [below(3), 0, -1, 1];
                const register = below(7);
                ok(device.SetVertexShaderConstant(register, values, 1));
                file.set(values, register * 4);
            }
            else if (roll === 4)
            {
                ok(device.SetTransform(D3DTS.WORLD, matrixOf(below(3))));
            }
            else if (roll === 10)
            {
                // A pixel shader or the fixed stage, behind either vertex stage.
                ok(device.SetPixelShader(below(3) > 0 ? pixel.handle : 0));
                ok(device.SetPixelShaderConstant(0, [below(2), 0, 1, 1], 1));
            }
            else if (roll > 10)
            {
                const { name, args } = stateOf(below);
                ok(device[name](...args));
            }
            else if (roll === 5)
            {
                if (below(3) === 0)
                {
                    ok(device.CaptureStateBlock(block.handle));
                    captured.set(file);
                    capturedThrough = through;
                }
                else
                {
                    ok(device.ApplyStateBlock(block.handle));
                    file.set(captured);
                    through = capturedThrough;
                }
            }
            else
            {
                set.push(through ? [0, 1, 2, 3, 4].map(register=>hexOf(bits, register)) : null);
                ok(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1));
                if (how === 'alone')
                {
                    [device.EndScene(), device.Present(), device.BeginScene()].forEach(ok);
                }
            }
        }
        ok(device.EndScene());
        ok(device.Present());
        await device.idle();
    }
    assert.deepEqual(gpu.errors, []);
    return { drawn, set };
}

const count = { shader: 0, fixed: 0, both: 0, planes: 0, shared: 0 };
for (const [seed, how] of cases())
{
    test(`seed ${seed}, by ${how}: a Direct3D 8 draw is given what the program had set, through a`
        + ' shader and without', async()=>{
        const { drawn, set } = await play8(seed, how);
        const alone = await play8(seed, 'alone');
        assert.equal(drawn.length, set.length, `seed ${seed}: every draw was played`);
        assert.equal(firstUnlike(drawn, alone.drawn), null, 'as drawn alone');
        for (const [draw, registers] of set.entries())
        {
            const { vertex, pixel } = drawn[draw];
            count[registers ? 'shader' : 'fixed']++;
            assert.equal(isFixed(vertex), registers === null);
            const both = registers !== null && !isFixed(pixel);
            count.both += both ? 1 : 0;
            count.planes += both && 'planes' in vertex.fields.bank ? 1 : 0;
            registers?.forEach((value, register)=>assert.equal(given(vertex, `c${register}`), value,
                `seed ${seed}, draw ${draw}: c${register}`));
        }
        count.shared += sharedBy(drawn);
    });
}

test('those programs of Direct3D 8 drew in every way the gate is for', ()=>{
    assert.ok(count.shader > SEEDS * 10 && count.fixed > SEEDS * 5 && count.both > SEEDS * 5
        && count.planes > SEEDS * 2 && count.shared > SEEDS, JSON.stringify(count));
});
