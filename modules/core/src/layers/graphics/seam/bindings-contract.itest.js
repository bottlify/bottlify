/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of what is bound in the device's block: seeded programs of setters and draws go through
 * the command routines on the real processor, what they recorded is played, and the block as the
 * routines left it is held to what the host then writes of the device (`ringState`).
 *
 * It is compared as a whole run has been played and before the host writes: earlier the routines
 * are ahead of the device, later the host's writing hides a routine that forgot its word.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCorkHost } from '../../cpu/internal/cork-host.js';
import { runToHalt } from '../../cpu/internal/halt.fixture.js';
import { testAccount } from '../../cpu/testing.fixture.js';
import { deviceRooms } from '../../cache/testing.fixture.js';
import { portThrough } from '../../memory/pointers.fixture.js';
import * as cork from '../../../../../cork/src/index.js';
import { D3DDECLTYPE, D3DDECLUSAGE } from '../d3d9/declaration.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { createDirect3D8 } from '../d3d8/device.js';
import * as D3D9 from '../d3d9/commands.js';
import { D3D8_COMMANDS } from '../d3d8/commands.js';
import { BOUND, D3DDMAPSAMPLER, DRAW, SHADOW, SURFACE, TEXTURE } from './block.js';
import { COMMAND_MIRRORS as MIRRORS_9 } from './d3d9.js';
import { COMMAND_MIRRORS as MIRRORS_8 } from './d3d8.js';
import { callOf } from './routine-call.fixture.js';
import { I386, X64 } from './routines/assemble.js';
import { commandCode } from './routines/command.js';
import { createShadow } from './shadow.js';

const PROGRAM = 0x8000;
const TRAP = 0x8e00;
const DATA = 0x14000;
const DEVICE = 0x17000;
/** The interfaces the program holds, and the blocks and counts they name. */
const OBJECTS = 0x18000, OBJECT_BYTES = 0x200;
const ROUTINES = 0x40000, ROUTINE_BYTES = 0x1000;
const STACK = 0x80000;
const HEAP = 0x400000;
const RAM = 64 << 20;

const D3D_OK = 0;
const D3DFMT_X8R8G8B8 = 22, D3DFMT_A8R8G8B8 = 21, D3DFMT_D24S8 = 75, D3DFMT_D24X8 = 77;
const D3DFMT_INDEX16 = 101;
const D3DPOOL_MANAGED = 1;
const D3DUSAGE_RENDERTARGET = 1;
const D3DSWAPEFFECT_DISCARD = 1;
const FVF_XYZ = 0x002, FVF_XYZ_DIFFUSE = 0x042, FVF_NO_POSITION = 0x040;
/** D3DCREATE_MIXED_VERTEXPROCESSING: the one that may change what it processes vertices by. */
const MIXED = 0x80;

/** @param {number} value */
const u32 = value=>new Uint8Array(new Uint32Array([value]).buffer);

/** @param {number} seed @returns {(below: number) => number} */
const random = seed=>below=>{
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) % below;
};

/**
 * A version's device, what its programs bind, and its calls: each with its arguments, where a
 * string names one of the objects, and how often it comes.
 *
 * @typedef {(pick: (below: number) => number) => (number | string)[]} Arguments
 * @typedef {{ eight: boolean, api: any, mirrors: any, make: () => any,
 *     made: (device: any) => Record<string, any>, calls: [string, number, Arguments][] }} Version
 */

/** Shaders of their version alone, and Direct3D 8's declaration of a position in stream zero. */
const NO_VERTEX_CODE = [0xfffe0101, 0x0000ffff], NO_PIXEL_CODE = [0xffff0101, 0x0000ffff];
const DECLARATION_8 = [0x20000000, 0x40020000, 0xffffffff];

const PRESENT = { swapEffect: D3DSWAPEFFECT_DISCARD, backBufferCount: 1, backBufferWidth: 64,
    backBufferHeight: 64, backBufferFormat: D3DFMT_X8R8G8B8, enableAutoDepthStencil: true,
    autoDepthStencilFormat: D3DFMT_D24S8 };

/** What a call handed out, its answer D3D_OK. @param {(out: any) => number} call */
const given = call=>{
    /** @type {Record<string, any>} */
    const out = {};
    assert.equal(call(out), D3D_OK);
    return Object.values(out)[0];
};

/** What both versions have. @param {any} device */
const common = device=>({
    texture: given(out=>device.CreateTexture(16, 16, 1, 0, D3DFMT_A8R8G8B8, D3DPOOL_MANAGED, out)),
    other: given(out=>device.CreateTexture(8, 8, 1, 0, D3DFMT_A8R8G8B8, D3DPOOL_MANAGED, out)),
    drawn: given(out=>device.CreateTexture(16, 16, 1, D3DUSAGE_RENDERTARGET, D3DFMT_X8R8G8B8, 0,
        out)),
    vertices: given(out=>device.CreateVertexBuffer(1024, 0, FVF_XYZ_DIFFUSE, D3DPOOL_MANAGED,
        out)),
    vertices2: given(out=>device.CreateVertexBuffer(512, 0, 0, D3DPOOL_MANAGED, out)),
    indices: given(out=>device.CreateIndexBuffer(64, 0, D3DFMT_INDEX16, D3DPOOL_MANAGED, out)),
    indices2: given(out=>device.CreateIndexBuffer(32, 0, D3DFMT_INDEX16, D3DPOOL_MANAGED, out)),
    target: given(out=>device.CreateRenderTarget(16, 16, D3DFMT_X8R8G8B8, 0, out)),
    target2: given(out=>device.CreateRenderTarget(32, 32, D3DFMT_X8R8G8B8, 0, out)),
    depth: given(out=>device.CreateDepthStencilSurface(32, 32, D3DFMT_D24X8, out)),
    stencil: given(out=>device.CreateDepthStencilSurface(32, 32, D3DFMT_D24S8, out)),
});

/** One of them. @template T @param {(below: number) => number} pick @param {T[]} list */
const oneOf = (pick, list)=>list[pick(list.length)];

/** An object argument with none is `'none'`: a null pointer, and null to the device. */
const TEXTURES = ['none', 'texture', 'other', 'drawn'];
const VERTICES = ['none', 'vertices', 'vertices', 'vertices2'];
const INDICES = ['none', 'indices', 'indices', 'indices2'];
const DEPTHS = ['none', 'depth', 'stencil'];

/** A declaration of a position in each of `streams`. @param {any} device @param {number[]} streams */
const declares = (device, ...streams)=>given(out=>device.CreateVertexDeclaration(
    streams.map((stream, index)=>({ Stream: stream, Offset: 0, Type: D3DDECLTYPE.FLOAT3, Method: 0,
        Usage: index ? D3DDECLUSAGE.TEXCOORD : D3DDECLUSAGE.POSITION, UsageIndex: 0 })), out));

/** @type {Version} */
const NINE = {
    eight: false, api: D3D9, mirrors: MIRRORS_9,
    make: ()=>given(out=>createDirect3D9(deviceRooms()).CreateDevice({ ...PRESENT }, out, MIXED)),
    made: device=>({ ...common(device),
        declaration: declares(device, 0), declaration1: declares(device, 1),
        declaration01: declares(device, 0, 1),
        vertexShader: given(out=>device.CreateVertexShader(NO_VERTEX_CODE, out)),
        pixelShader: given(out=>device.CreatePixelShader(NO_PIXEL_CODE, out)) }),
    calls: [
        ['BeginScene', 2, ()=>[]],
        ['EndScene', 1, ()=>[]],
        ['SetTexture', 6, pick=>[pick(8) ? pick(16) : D3DDMAPSAMPLER + pick(5),
            oneOf(pick, TEXTURES)]],
        ['SetStreamSource', 6, pick=>[pick(3) ? pick(2) : pick(16), oneOf(pick, VERTICES),
            oneOf(pick, [0, 0, 6, 16, 32]), oneOf(pick, [0, 12, 16, 16])]],
        ['SetIndices', 3, pick=>[oneOf(pick, INDICES)]],
        ['SetFVF', 4, pick=>[oneOf(pick, [0, FVF_XYZ, FVF_XYZ_DIFFUSE, FVF_NO_POSITION])]],
        ['SetVertexDeclaration', 2, pick=>[oneOf(pick, ['none', 'declaration',
            'declaration1', 'declaration01'])]],
        ['SetVertexShader', 2, pick=>[oneOf(pick, ['none', 'vertexShader'])]],
        ['SetPixelShader', 2, pick=>[oneOf(pick, ['none', 'pixelShader'])]],
        ['SetRenderTarget', 2, pick=>[0, oneOf(pick, ['target', 'target2'])]],
        ['SetDepthStencilSurface', 2, pick=>[oneOf(pick, DEPTHS)]],
        ['SetSoftwareVertexProcessing', 1, pick=>[pick(2)]],
        ['DrawPrimitive', 3, ()=>[4, 0, 1]],
        ['DrawIndexedPrimitive', 3, ()=>[4, 0, 0, 3, 0, 1]],
        ['DrawPrimitiveUP', 1, ()=>[4, 1, 'data', 16]],
        ['DrawIndexedPrimitiveUP', 1, ()=>[4, 0, 3, 1, 'data', D3DFMT_INDEX16, 'data', 16]],
    ],
};
/** @type {Version} */
const EIGHT = {
    eight: true, api: D3D8_COMMANDS, mirrors: MIRRORS_8,
    make: ()=>given(out=>createDirect3D8(deviceRooms()).CreateDevice({ ...PRESENT }, out, 0x40)),
    made: device=>({ ...common(device),
        // Handles, no objects: the program holds the number itself.
        vertexShader: given(out=>device.CreateVertexShader(DECLARATION_8, NO_VERTEX_CODE, out)),
        pixelShader: given(out=>device.CreatePixelShader(NO_PIXEL_CODE, out)) }),
    calls: [
        ['BeginScene', 2, ()=>[]],
        ['EndScene', 1, ()=>[]],
        ['SetTexture', 6, pick=>[pick(8), oneOf(pick, TEXTURES)]],
        ['SetStreamSource', 6, pick=>[pick(3) ? pick(2) : pick(16), oneOf(pick, VERTICES),
            oneOf(pick, [0, 12, 16, 16])]],
        ['SetIndices', 3, pick=>[oneOf(pick, INDICES), pick(3)]],
        ['SetVertexShader', 4, pick=>[oneOf(pick, [0, FVF_XYZ, FVF_XYZ_DIFFUSE,
            FVF_NO_POSITION, 'vertexShader', 'vertexShader'])]],
        ['SetPixelShader', 2, pick=>[oneOf(pick, [0, 'pixelShader'])]],
        ['SetRenderTarget', 2, pick=>[oneOf(pick, ['none', 'target', 'target2']),
            oneOf(pick, DEPTHS)]],
        ['DrawPrimitive', 3, ()=>[4, 0, 1]],
        ['DrawIndexedPrimitive', 3, ()=>[4, 0, 3, 0, 1]],
        ['DrawPrimitiveUP', 1, ()=>[4, 1, 'data', 16]],
        ['DrawIndexedPrimitiveUP', 1, ()=>[4, 0, 3, 1, 'data', D3DFMT_INDEX16, 'data', 16]],
    ],
};
/** The bytes a draw by pointer has, for the device. */
const NOTHING_DRAWN = new Uint8Array(64);

/**
 * The words the two are held to: a name, its place in the block, and the byte that says the word
 * is the device's, where it has one.
 *
 * @param {boolean} eight @returns {{ name: string, at: number, valid?: number }[]}
 */
const wordsOf = eight=>{
    /** @param {string} name @param {number} at @param {number} count @param {number} [valid] */
    const run = (name, at, count, valid)=>Array.from({ length: count }, (_, index)=>({
        name: `${name} ${index}`, at: at + 4 * index,
        ...valid === undefined ? {} : { valid: SHADOW.BOUND_VALID + valid + index } }));
    return [
        { name: 'what a draw has', at: SHADOW.DRAWABLE },
        { name: 'the target\'s width', at: SHADOW.TARGET_WIDTH },
        { name: 'the target\'s height', at: SHADOW.TARGET_HEIGHT },
        ...run('a target\'s word', SHADOW.TARGETS, 5),
        ...run('a texture', SHADOW.BOUND, BOUND.STREAMS, 0),
        ...run('a stream', SHADOW.BOUND + 4 * BOUND.STREAMS, BOUND.STREAM_COUNT, BOUND.STREAMS),
        ...run('a stream\'s place', SHADOW.STREAM_PLACES, 2 * BOUND.STREAM_COUNT),
        ...run('the indices', SHADOW.BOUND + 4 * BOUND.INDICES, 1, BOUND.INDICES),
        ...eight ? [
            { name: 'the base vertex', at: SHADOW.BASE_VERTEX },
            ...run('a shader', SHADOW.SHADERS, 2),
        ] : [
            ...run('the declaration and the shaders', SHADOW.BOUND + 4 * BOUND.DECLARATION, 3,
                BOUND.DECLARATION),
            { name: 'the vertex format', at: SHADOW.VERTEX_FORMAT,
                valid: SHADOW.BOUND_VALID + BOUND.FORMAT },
            { name: 'software processing', at: SHADOW.SOFTWARE },
        ],
    ];
};

/**
 * A device of `version` on a processor of `bits`, its block the product's (`createShadow`).
 *
 * @param {Version} version @param {32 | 64} bits
 */
function stage(version, bits){
    const long = bits === 64;
    const word = long ? 8 : 4;
    const host = createCorkHost({ memoryBudget: testAccount(), memorySize: RAM, trapPort: 0xb077,
        entryVector: 0x7000, initialStack: STACK, engine: cork, cork: { sliceMs: Infinity },
        ...long ? { bits: /** @type {64} */ (64) } : {} });
    host.writePhysical(TRAP, new Uint8Array([0xf4]));
    host.writePhysical(0x7000, u32(PROGRAM));
    const device = version.make();
    const made = version.made(device);
    const names = Object.keys(made);
    /** @param {string} name */
    const pointerOf = name=>(typeof made[name] === 'number' ? made[name]
        : OBJECTS + names.indexOf(name) * OBJECT_BYTES);
    /** @type {Map<any, number>} */
    const pointers = new Map(names.map(name=>[made[name], pointerOf(name)]));
    const guest = portThrough(host.readPhysical, host.writePhysical, {}, word);
    let heap = HEAP;
    /** @type {any[][]} */
    const lists = [];
    /** @type {string[]} */
    const refused = [];
    const shadow = createShadow({
        allocate: bytes=>(heap += bytes) - bytes,
        guest, device,
        divergence: (api, detail)=>void refused.push(`${api}: ${detail}`),
        boundPointer: (_place, object)=>pointers.get(object) ?? 0,
        surfacePointer: surface=>pointers.get(surface) ?? 0,
        countCell: surface=>(pointers.get(surface) ?? 0) + 3 * word,
        commands: { take: records=>device.commands(records, version.api.commandObjects(records,
            (/** @type {number} */ pointer)=>made[names[(pointer - OBJECTS) / OBJECT_BYTES]],
            null, lists)) },
    });
    const block = shadow.address();
    host.writePhysical(DEVICE + word, u32(block));
    for (const name of names.filter(each=>typeof made[each] === 'object'))
    {
        const at = pointerOf(name);
        const own = at + 0x40;
        const object = made[name];
        host.writePhysical(at + word, u32(own));
        host.writePhysical(at + 2 * word, u32(at + 3 * word));
        host.writePhysical(at + 3 * word, u32(1));
        if (typeof object.GetDesc === 'function' && typeof object.LockRect === 'function')
        {
            const { Format, Type, Usage, Pool, Width, Height } = given(out=>object.GetDesc(out));
            host.writePhysical(own, new Uint8Array(new Uint32Array([0, Format, Type, Usage, Pool, 0,
                0, Width, Height, 0, 0, block]).buffer));
            assert.ok(SURFACE.SIZE <= OBJECT_BYTES - 0x40);
        }
        else
        {
            host.writePhysical(own + TEXTURE.DEVICE, u32(block));
        }
    }
    const routines = new Map(version.calls.map(([name], index)=>{
        const at = ROUTINES + index * ROUTINE_BYTES;
        const code = commandCode(at, TRAP, { ...version.api.COMMANDS[name],
            slot: version.api.commandSlot(name), mirror: version.mirrors[name] },
        long ? X64 : I386);
        assert.ok(code.length <= ROUTINE_BYTES);
        host.writePhysical(at, code);
        return [name, at];
    }));
    const [pc, sp] = long ? ['rip', 'rsp'] : ['eip', 'esp'];
    /** @param {string} name */
    const read = name=>(long ? host.readReg64(/** @type {any} */ (name))
        : host.readReg32(/** @type {any} */ (name)));
    /** @param {string} name @param {any} value */
    const write = (name, value)=>(long ? host.writeReg64(/** @type {any} */ (name), BigInt(value))
        : host.writeReg32(/** @type {any} */ (name), value));
    /**
     * The routine run as thread `thread` of the program calls it: whether it took the call.
     * `between` is run with this thread stopped after `after` instructions, if it is not over.
     *
     * @param {string} name @param {(number | string)[]} args @param {number} [thread]
     * @param {number} [after] @param {() => void} [between]
     */
    const call = (name, args, thread = 0, after = 0, between = undefined)=>{
        const program = PROGRAM + thread * 0x400;
        const code = callOf(bits, program, /** @type {number} */ (routines.get(name)), [DEVICE,
            ...args.map(arg=>(typeof arg === 'number' ? arg : arg === 'data' ? DATA
                : arg === 'none' ? 0 : pointerOf(arg)))]);
        host.writePhysical(program, new Uint8Array(code));
        write(pc, program);
        write(sp, STACK - thread * 0x1000);
        between && host.runSlice(after, true);
        if (!between || !host.halted())
        {
            const kept = host.captureContext();
            between?.();
            host.restoreContext(kept);
            runToHalt(host, 10000);
        }
        const ended = Number(read(pc));
        if (ended === TRAP + 1)
        {
            return false;
        }
        assert.equal(ended, program + code.length, `${name} returned`);
        return true;
    };
    /** The call as the host makes it. @param {string} name @param {(number | string)[]} args */
    const cross = (name, args)=>device[name](...args.map(arg=>(arg === 'none' ? null
        : arg === 'data' ? NOTHING_DRAWN : typeof arg === 'string' ? made[arg] : arg)));
    return { shadow, call, cross, refused,
        read: ()=>host.readPhysical(block, SHADOW.SIZE).slice() };
}

/**
 * A seeded program on two threads, its runs played every few calls and at each the guest does not
 * take: what the block said otherwise than the device then, by word, with the calls before it.
 *
 * @param {Version} version @param {32 | 64} bits @param {number} seed @param {number} steps
 */
function play(version, bits, seed, steps){
    const pick = random(seed);
    const { shadow, call, cross, refused, read } = stage(version, bits);
    const words = wordsOf(version.eight);
    const list = version.calls.flatMap(entry=>new Array(entry[1]).fill(entry));
    /** @type {Map<string, string>} */
    const wrong = new Map();
    const seen = { taken: 0, crossed: 0, runs: 0, within: 0, less: 0 };
    /** @type {string[]} */
    let said = [];
    /** What the routines left, held to what the host writes once their run is played. */
    const settle = ()=>{
        const before = read();
        shadow.sync();
        shadow.settled();
        const after = read();
        const [was, is] = [before, after].map(bytes=>new DataView(bytes.buffer));
        for (const { name, at, valid } of words)
        {
            let had = was.getUint32(at, true);
            const has = is.getUint32(at, true);
            if (at === SHADOW.DRAWABLE && (has & ~had) === DRAW.STREAM)
            {
                // Of a declaration that reads nothing of stream zero the host alone knows: until
                // it says so a draw goes to it, which is slower and no less right.
                had |= DRAW.STREAM;
                seen.less++;
            }
            if ((valid === undefined || before[valid] === 1) && had !== has && !wrong.has(name))
            {
                wrong.set(name, `${name}: the block ${had.toString(16)}, the device`
                    + ` ${has.toString(16)} after ${said.join('; ')}`);
            }
        }
        seen.runs++;
        said = [];
    };
    const next = ()=>{
        const [name, , args] = list[pick(list.length)];
        return /** @type {const} */ ([name, args(pick)]);
    };
    /** @type {(readonly [string, (number | string)[]])[]} */
    const host = [];
    /** @param {boolean} took @param {readonly [string, (number | string)[]]} asked */
    const note = (took, asked)=>{
        if (took)
        {
            seen.taken++;
            said.push(`${asked[0]}(${asked[1].join(', ')})`);
        }
        else
        {
            host.push(asked);
        }
    };
    for (let step = 0; step < steps; step++)
    {
        const one = next();
        if (pick(4) === 0)
        {
            const other = next();
            const took = call(...one, 0, 1 + pick(60), ()=>{
                seen.within++;
                note(call(...other, 1), other);
            });
            note(took, one);
        }
        else
        {
            note(call(...one), one);
        }
        if (host.length || pick(12) === 0)
        {
            settle();
            for (const [name, args] of host.splice(0))
            {
                cross(name, args);
                shadow.settled();
                seen.crossed++;
            }
        }
    }
    settle();
    return { wrong: [...wrong.values()], refused, seen };
}

for (const [name, version] of /** @type {const} */ ([['8', EIGHT], ['9', NINE]]))
{
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        test(`Direct3D ${name}, ${bits} bits: what the routines keep of what is bound is what`
            + ' the device has, as their run ends', ()=>{
            /** @type {Set<string>} */
            const wrong = new Set();
            for (let seed = 1; seed <= 6; seed++)
            {
                const ended = play(version, bits, seed, 400);
                assert.deepEqual(ended.refused, []);
                ended.wrong.forEach(each=>wrong.add(each));
                // Runs were taken, calls crossed, and a thread stopped within the other's.
                assert.ok(Math.min(ended.seen.taken, ended.seen.crossed, ended.seen.runs,
                    ended.seen.within) > 50, JSON.stringify(ended.seen));
            }
            assert.deepEqual([...wrong], []);
        });
    }

    test(`Direct3D ${name}: a routine that keeps nothing of its call is told by it`, ()=>{
        for (const [forgets] of version.calls.filter(([call])=>version.mirrors[call]))
        {
            const mirrors = { ...version.mirrors, [forgets]: undefined };
            let told = 0;
            for (let seed = 1; seed <= 6 && told === 0; seed++)
            {
                told = play({ ...version, mirrors }, 32, seed, 400).wrong.length;
            }
            assert.ok(told > 0, forgets);
        }
    });
}
