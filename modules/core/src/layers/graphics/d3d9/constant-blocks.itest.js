/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A shader draw's constants, as a gate: whatever a program sets, and however the blocks are
 * kept and laid, each draw's shaders read what the program had set by then. Two answers are
 * compared for every register a shader reads, integers, booleans and indexed floats
 * included (`shader-reads.fixture.js`): against a model of the constant files kept here, and,
 * for the registers the renderer adds of its own (the viewport's scale, the fog, the alpha
 * reference, the clip planes), against a device whose draws take blocks of their own
 * (`keepConstantBlocks: false`).
 *
 * Programs are drawn from a seed: constants of both stages set over any registers, with
 * values whose bits are no number as a float (-1, a NaN with a payload) among them; four
 * shaders a stage switched between, some reading integers, booleans or an indexed register;
 * the states behind the renderer's own registers; a state block of everything captured and
 * applied, which writes the files without the setters; draws, frames presented between them
 * and a reset of the device, its constants set again after it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceRooms, testScratch } from '../../cache/testing.fixture.js';
import { D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3D_OK } from './constants.js';
import { D3DPT, D3DRS, D3DSBT } from '../d3d8/constants.js';
import { createDirect3D9 } from './device.js';
import { D3DDECLTYPE, D3DDECLUSAGE } from './declaration.js';
import { END_TOKEN, OPCODE, REGISTER, SHADER_KIND, versionToken } from './shader.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.js';
import { watchDraws } from '../webgpu/internal/shader-reads.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';

const RAM_BASE = 0x40000000;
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
            src(REGISTER.ADDR, 0), END_TOKEN], floats: 'all' },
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
            else if (roll < 45)
            {
                const count = 1 + below(3);
                calls.push({ name: `Set${stage}ShaderConstantF`, args: [below(SET_FLOATS),
                    Array.from({ length: count * 4 }, ()=>next() * 4 - 2), count] });
            }
            else if (roll < 60)
            {
                const count = 1 + below(2);
                const start = below(17 - count);
                calls.push({ name: `Set${stage}ShaderConstantI`, args: [start,
                    Array.from({ length: count * 4 }, word), count] });
            }
            else if (roll < 75)
            {
                const count = 1 + below(3);
                const start = below(17 - count);
                calls.push({ name: `Set${stage}ShaderConstantB`, args: [start,
                    Array.from({ length: count }, ()=>(below(3) === 0 ? word() : below(2))),
                    count] });
            }
            else if (roll < 83)
            {
                calls.push({ name: 'Shader', args: [stage, below(SHADERS[stage].length)] });
            }
            else if (roll < 88)
            {
                calls.push({ name: 'Capture', args: [] });
            }
            else if (roll < 94)
            {
                calls.push({ name: 'Apply', args: [] });
            }
            else if (roll < 97)
            {
                calls.push(below(4) === 0 ? { name: 'SetViewport', args: [{ X: 0, Y: 0,
                    Width: 1 + below(8), Height: 1 + below(8), MinZ: 0, MaxZ: 1 }] }
                    : { name: 'SetRenderState', args: [
                        [D3DRS.ALPHAREF, below(256)], [D3DRS.ALPHATESTENABLE, below(2)],
                        [D3DRS.FOGENABLE, below(2)], [D3DRS.FOGCOLOR, below(1 << 24)],
                        [D3DRS.CLIPPLANEENABLE, below(4)],
                    ][below(5)] });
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
            for (const stage of ['Vertex', 'Pixel'])
            {
                calls.push({ name: `Set${stage}ShaderConstantF`, args: [0,
                    Array.from({ length: SET_FLOATS * 4 }, ()=>next() * 4 - 2), SET_FLOATS] },
                { name: `Set${stage}ShaderConstantI`, args: [0, Array.from({ length: 64 }, word),
                    16] },
                { name: `Set${stage}ShaderConstantB`, args: [0, Array.from({ length: 16 },
                    ()=>below(2)), 16] });
            }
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

/**
 * What a stage's draw read, a line a register: a float's and an integer's bits, a boolean's
 * truth, which is all a shader reads of it.
 * @param {import('../webgpu/internal/shader-reads.fixture.js').StageDrawn} stage
 */
const readBy = ({ reads, bits })=>{
    /** @type {Record<string, string>} */
    const read = {};
    for (const file of /** @type {const} */ (['c', 'ci']))
    {
        for (const register of reads[file]?.registers ?? [])
        {
            read[`${file}${register}`] = hexOf(/** @type {Uint32Array} */ (bits[file]), register);
        }
    }
    for (const register of reads.cb?.registers ?? [])
    {
        // Four booleans a register, which names them all.
        for (let at = 0; at < 4; at++)
        {
            read[`cb${register * 4 + at}`] =
                String(/** @type {Uint32Array} */ (bits.cb)[register * 4 + at] !== 0);
        }
    }
    return read;
};

/**
 * Plays a program on a device drawing over the fake GPU, and answers what each draw's shaders
 * read in the order the GPU was given them, and what the program had set of it.
 *
 * @param {{ name: string, args: any[] }[]} calls @param {boolean} keep
 */
async function play(calls, keep){
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch,
        device: gpu.device, queue: gpu.queue, presentTo: ()=>{},
        now: ()=>0 });
    /** @type {{ Vertex: Record<string, string>, Pixel: Record<string, string> }[]} */
    const drawn = [];
    watchDraws(gpu, draw=>{
        drawn.push({ Vertex: readBy(draw.vertex), Pixel: readBy(draw.pixel) });
    });
    const ram = new Uint8Array(1 << 20);
    let next = RAM_BASE;
    const d3d = createDirect3D9({ ...deviceRooms(), backend,
        vertexShaderVersion: { major: 2, minor: 0 },
        pixelShaderVersion: { major: 2, minor: 0 },
        guest: portOver(ram, {}, 4, RAM_BASE),
        createSampler: descriptor=>({ kind: 'sampler', descriptor }),
        allocate: bytes=>{
            const address = next;
            next += bytes + 0x100;
            return address;
        },
        keepConstantBlocks: keep,
    });
    /** @type {{ device?: any }} */
    const out = {};
    const parameters = { swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8,
        enableAutoDepthStencil: false };
    assert.equal(d3d.CreateDevice(parameters, out), D3D_OK);
    const device = out.device;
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
    const shaders = { Vertex: shadersOf('Vertex'), Pixel: shadersOf('Pixel') };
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
        const { floats, ints = [], bools = [] } = SHADERS[stage][bound[stage]];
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
        }
        else if (name === 'Shader')
        {
            const [stage, index] = /** @type {['Vertex' | 'Pixel', number]} */ (args);
            bound[stage] = index;
            assert.equal(device[`Set${stage}Shader`](shaders[stage][index]), D3D_OK);
        }
        else if (name === 'Capture' || name === 'Apply')
        {
            assert.equal(block.block[name](), D3D_OK);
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
    return { drawn, set, laid: backend.diagnostics().uniforms.laid };
}

test('every draw\'s shaders read what the program had set, however blocks are laid', async()=>{
    const laid = { kept: 0, own: 0 };
    /** Reads compared with the model, by file, and of the renderer's own registers. */
    const compared = { c: 0, ci: 0, cb: 0, added: 0, indexed: 0 };
    for (let seed = 1; seed <= SEEDS; seed++)
    {
        const calls = programOf(seed);
        const kept = await play(calls, true);
        const own = await play(calls, false);
        assert.equal(kept.drawn.length, kept.set.length, `seed ${seed}: every draw reached the GPU`);
        assert.deepEqual(kept.drawn, own.drawn, `seed ${seed}: as with blocks of its own`);
        for (const [draw, set] of kept.set.entries())
        {
            for (const stage of /** @type {const} */ (['Vertex', 'Pixel']))
            {
                const read = kept.drawn[draw][stage];
                for (const [register, value] of Object.entries(set[stage]))
                {
                    assert.equal(read[register], value,
                        `seed ${seed}, draw ${draw}: ${stage} ${register}`);
                    compared[/** @type {'c' | 'ci' | 'cb'} */ (register.replace(/\d+/, ''))]++;
                }
                const reads = Object.keys(read);
                compared.added += reads.filter(name=>/^c\d/.test(name)
                    && !(name in set[stage])).length;
                compared.indexed += reads.length > 200 ? 1 : 0;
            }
        }
        laid.kept += kept.laid;
        laid.own += own.laid;
    }
    // Or the gate compared nothing it was written for.
    assert.ok(Object.values(compared).every(count=>count > SEEDS), JSON.stringify(compared));
    assert.ok(laid.kept < laid.own * 0.9, `${laid.kept} bytes laid, ${laid.own} with blocks`
        + ' of their own');
});
