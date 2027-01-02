/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Direct3D 10's command ring as a gate: whatever a program does in a frame,
 * the GPU is given what it would be given with every call a trap.
 *
 * The program runs on machines side by side (`call-machine.itest.js`), in a
 * 32-bit process and in a 64-bit one -- one with the guest code off,
 * where every call traps, and one with it on, where the setters and the draws
 * write the device's command ring (`d3d10-inguest.js`) and the host makes
 * them on its way into its next method (`d3d10-ring.js`); and one more with
 * the guest code on and the device recording for a twin that draws, as in a
 * graphics worker. The program is drawn from a seed out of what a frame is
 * made of: every call the ring carries, with arrays of every length a record
 * holds and past it, null objects and null arrays; buffers mapped and written
 * through the address a map hands out; getters that read what the ring set;
 * what binds past the device's own setters - an effect's pass, a state block, a command list,
 * another context state; and presents. What is compared is every call's answer and every out-
 * parameter, and every draw the GPU is given, as it would read it
 * (`gpuReads`). The guest code must have carried the calls, or the gate
 * would compare nothing.
 */

import '../../../../scripts/guest-code/loaded.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testSpanSets } from '../../../system/byte-spans.fixture.js';
import { testScratch } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { createHash } from 'node:crypto';
import { createGraphicsLibraries } from './exports.js';
import { TRAPS, callMachine, countedHeap } from './call-machine.itest.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { createDirect3D10 } from '../d3d10/root.js';
import { playedAtOnce } from '../remote/direct3d.js';
import { playedDirect3D10, recordedDirect3D10 } from '../remote/d3d10.js';
import { COMMAND_RING_BYTES, D3D10_RING_BYTES } from './block.js';
import { COMPILED } from './d3d10-inguest.x86.js';

/** @type {Record<string, any>} */
const IN_GUEST = COMPILED;
import { gpuReads, idle } from './frames-contract.itest.js';
import {
    CONTEXT_RING, ID3D10BUFFER_SLOTS, ID3D10DEVICE_SLOTS, ID3D10QUERY_SLOTS,
    ID3D10STATEBLOCK_SLOTS, ID3D10VIEW_SLOTS, IDXGISWAPCHAIN_SLOTS,
} from './d3d10.js';
import {
    ID3D11DEVICE1_SLOTS, ID3D11DEVICECONTEXT1_SLOTS, ID3D11DEVICECONTEXT_SLOTS,
    ID3D11DEVICE_SLOTS, ID3D11RESOURCEDESC_SLOTS,
} from './d3d11.js';
import { ID3D10EFFECTPASS_SLOTS, ID3D10EFFECTTECHNIQUE_SLOTS, ID3D10EFFECT_SLOTS } from
    './d3d10-effect.js';
import { CONSTANT_TYPE } from '../d3d10/effect.js';
import { PASS_STATE } from '../d3d10/effect-object.js';
import { FX_KIND, effectBinary } from '../d3d10/effect-fixtures.js';
import {
    D3D10_BIND, D3D10_CPU_ACCESS, D3D10_MAP, D3D10_PRIMITIVE_TOPOLOGY, D3D10_SDK_VERSION,
    D3D10_USAGE, DXGI_FORMAT, IID,
} from '../d3d10/constants.js';
import { SHADER_KIND, SYSTEM_VALUE } from '../d3d10/dxbc.js';
import {
    assemble, cb, colouredPixelShader, colouredVertexShader, dclConstantBuffer, dclOutput, mov, o,
    resourceDefinitions, ret, solidPixelShader, withChunks,
} from '../d3d10/shader-fixtures.js';
import { createMemory } from '@bottlify/cellar';
import { spaceLending } from '../remote/lending.fixture.js';
import { clearsAsSeen, watchDraws } from '../d3d10-core/drawn.fixture.js';
import { rustLive } from '../d3d10-core/rust-shaders.fixture.js';
import { videoCard } from '../../win32/devices.js';
import { bringDrawingApis } from '../api-code.fixture.js';

await bringDrawingApis();

/** D3D11_SDK_VERSION. */
const D3D11_SDK_VERSION = 7;

const STRINGS = 0x9000;
const OUT = 0x10000;
const STRUCTS = 0x10100;
const UNTOUCHED = 0xdeadbeef;
/** The processes a gate is run in. */
const WIDTHS = /** @type {const} */ ([32, 64]);
const HWND = 0x00010044;

/** The tables the program's calls go through, by the kind of object. */
const SLOTS = /** @type {Record<string, readonly [string, number, string?][]>} */ ({
    device: ID3D10DEVICE_SLOTS,
    buffer: ID3D10BUFFER_SLOTS,
    chain: IDXGISWAPCHAIN_SLOTS,
    view: ID3D10VIEW_SLOTS,
    query: ID3D10QUERY_SLOTS,
    // Its references alone are moved here.
    state: [],
    device11: ID3D11DEVICE_SLOTS,
    buffer11: ID3D11RESOURCEDESC_SLOTS,
    context: ID3D11DEVICECONTEXT_SLOTS,
    effect: ID3D10EFFECT_SLOTS,
    technique: ID3D10EFFECTTECHNIQUE_SLOTS,
    pass: ID3D10EFFECTPASS_SLOTS,
    block: ID3D10STATEBLOCK_SLOTS,
    device1: ID3D11DEVICE1_SLOTS,
    context1: ID3D11DEVICECONTEXT1_SLOTS,
    // One of its own, whose calls are the host's whatever the guest code does.
    deferred: ID3D11DEVICECONTEXT_SLOTS,
});

/** Whose tables have none of IUnknown's methods: an effect's parts live as long as it does. */
const BARE = new Set(['technique', 'pass']);

/** @param {number} seed */
const random = seed=>{
    let drawn = 0;
    const next = ()=>createHash('sha256').update(`${seed}:${drawn++}`).digest()
        .readUInt32LE(0) / 4294967296;
    return {
        /** @param {number} n */
        below: n=>Math.floor(next() * n),
        /** @template T @param {T[]} list @returns {T} */
        pick: list=>list[Math.floor(next() * list.length)],
        float: ()=>next() * 2 - 1,
    };
};

/** @param {number} value */
const floatWord = value=>new Uint32Array(new Float32Array([value]).buffer)[0];

/**
 * One call as the program makes it: through the pointer `on` names, the method of that kind, its
 * arguments. A number is a dword; a string names a pointer the program holds, 'out', 'out2' and
 * 'out3' the out-parameters, a pointer apart; `size` is a SIZE_T, `float` a FLOAT by value;
 * `words` and `pointers` are the address of a structure's fields and of an array of pointers.
 *
 * @typedef {number | string | { pointer: number }} Field  a dword, or a pointer by name or value
 * @typedef {number | string | { size: number } | { float: number } | { words: Field[] }
 *     | { pointers: (number | string)[] }} Given
 * @typedef {{ on: string, kind: string, method: string, args: Given[] }} Call
 */

/**
 * The processor with Direct3D 10's seam over it, and a device of 10's, or
 * of 11's with its immediate context.
 *
 * @param {boolean} guestCode @param {boolean} worker @param {MachineKind} [kind]
 */
export const machine = async(/** @type {boolean} */ guestCode, /** @type {boolean} */ worker,
    kind = {})=>machineOn(worker ? await createMemory({ memory: { hot: 256 << 20 } })
    : null, guestCode, kind);

/** @typedef {{ eleven?: boolean, bits?: 32 | 64, live?: typeof rustLive, ringBytes?: number,
 *     drained?: boolean }} MachineKind
 *     `eleven`: a device of 11's; `live`: what draws elsewhere in the JavaScript's place;
 *     `ringBytes`: a device's ring, as long as a program's unless given; `drained`: played between
 *     the program's calls too, as the engine does between its turns */

/**
 * `machine` over a run's memory already made, or none where nothing is drawn elsewhere.
 * Drawn elsewhere, the guest's RAM lies in the run's memory, the process in a space over
 * it, as a process's does: what the device is handed is lent there and read in place.
 *
 * @param {Awaited<ReturnType<typeof createMemory>> | null} space
 * @param {boolean} guestCode @param {MachineKind} [kind]
 */
function machineOn(space, guestCode, { eleven = false, bits = 32, live, ringBytes } = {}){
    const gpu = createFakeDevice();
    const reads = gpuReads(gpu);
    const drawn = watchDraws(gpu, ()=>undefined);
    const { host, memory, vtables, word, readBytes, writeBytes, readU32, writeU32,
        allocate: placeIn, allocateCode, call: callThrough } = callMachine({ bits, space });
    const heap = countedHeap(placeIn, { readBytes, writeBytes });
    const { allocate, free } = heap;
    /**
     * A write watch as the engine's says what was written: here by what
     * changed since the last look, a page at a time, since cork's stores
     * mark nothing in this machine.
     *
     * @param {number} base @param {number} length
     */
    const watchWrites = (base, length)=>{
        let seen = readBytes(base, length);
        return {
            sets: testSpanSets,
            take: (/** @type {number} */ address, /** @type {number} */ size)=>{
                const now = readBytes(base, length);
                /** @type {number[]} */
                const pages = [];
                for (let page = address >>> 12; page <= (address + size - 1) >>> 12; page++)
                {
                    const from = Math.max(0, page * 4096 - base);
                    const to = Math.min(length, (page + 1) * 4096 - base);
                    if (from < to
                        && now.subarray(from, to).some((/** @type {number} */ byte,
                            /** @type {number} */ i)=>byte !== seen[from + i]))
                    {
                        pages.push(page);
                        seen.set(now.subarray(from, to), from);
                    }
                }
                seen = seen.slice();
                return pages;
            },
        };
    };
    const guest = { allocate, free, memory: memory.guest, watchWrites };
    /** Storages the side that draws is said to have still to read, and how often it was waited for.
     * @type {Set<number> & { fenced: number }} */
    const unread = Object.assign(new Set(), { fenced: 0 });
    const drawing = {
        backend: createBackend({ scratches: testScratch,
            device: gpu.device, queue: gpu.queue, presentTo: ()=>{},
            now: ()=>0 }),
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler',
            id: `sampler-${JSON.stringify(descriptor)}`, descriptor }),
    };
    const libraries = createGraphicsLibraries({
        scratches: testScratch,
        graphics: {
            create: (/** @type {string} */ name, /** @type {any} */ caps)=>{
                if (name !== 'd3d10')
                {
                    return null;
                }
                if (!space)
                {
                    return createDirect3D10({ ...deviceRooms(), ...caps, ...drawing, guest });
                }
                const lent = spaceLending(space, host.framesAt(), writeBytes);
                const transport = playedAtOnce(playedDirect3D10(createDirect3D10, {
                    ...deviceRooms(),
                    ...caps, ...drawing, live, gpuDevice: Object.assign(gpu.device,
                        { queue: gpu.queue, createSampler: drawing.createSampler }),
                    writeBack: writeBytes, borrower: lent.borrower }),
                lent);
                const { fence } = transport;
                transport.fence = ()=>{
                    unread.fenced++;
                    return fence();
                };
                const reader = /** @type {NonNullable<typeof transport.lender>} */ (
                    transport.lender).reader;
                const read = reader.reads;
                reader.reads = (/** @type {number} */ address, /** @type {number} */ length)=>
                    (unread.has(address) ? 1 : read(address, length));
                return recordedDirect3D10(createDirect3D10, { ...deviceRooms(), ...caps, guest,
                    holdPages: lent.holdPages }, transport);
            },
            available: ()=>false,
            card: ()=>videoCard({ vendor: 'nvidia' }),
        },
        only: [eleven ? 'D3D11.dll' : 'D3D10.dll', 'DXGI.dll'],
        memory,
        publishInterface: (object, id)=>vtables.publish(object, id),
        unpublishInterface: (object, id)=>vtables.unpublish(object, id),
        screen: ()=>({ width: 640, height: 480, bitsPerPixel: 32 }),
        windowClientSize: ()=>({ width: 16, height: 16 }),
        allocate,
        free,
        allocateCode,
        guestCode,
        guestTraps: [],
        pointerSize: word,
        ringBytes,
        divergence: ()=>{},
        resolution: ()=>{},
        now: ()=>0,
    });

    /** @type {Map<number, string>} */
    const nameOf = new Map();
    /** @type {Map<string, number>} */
    const pointerOf = new Map();
    /** @param {number} pointer */
    const name = pointer=>{
        if (pointer === 0)
        {
            return null;
        }
        let known = nameOf.get(pointer);
        if (known === undefined)
        {
            known = `#${nameOf.size}`;
            nameOf.set(pointer, known);
            pointerOf.set(known, pointer);
        }
        return known;
    };
    let structs = STRUCTS;
    /**
     * Fields laid out as a C compiler does for the process: a pointer at a pointer's boundary,
     * and the whole a multiple of one where it has any.
     *
     * @param {Field[]} fields
     */
    const place = fields=>{
        /** @type {number[]} */
        const dwords = [];
        const align = ()=>dwords.push(...new Array(dwords.length * 4 % word / 4).fill(0));
        for (const field of fields)
        {
            if (typeof field === 'number')
            {
                dwords.push(field >>> 0);
                continue;
            }
            align();
            dwords.push(typeof field === 'object' ? field.pointer : pointerOf.get(field) ?? 0,
                ...new Array(word / 4 - 1).fill(0));
        }
        if (fields.some(field=>typeof field !== 'number'))
        {
            align();
        }
        const at = structs;
        structs += (dwords.length * 4 + 15) & -16;
        assert.ok(structs < TRAPS, 'the structures fit');
        writeBytes(at, new Uint8Array(new Uint32Array(dwords).buffer));
        return at;
    };

    /**
     * @param {Given} arg
     * @returns {import('./call-machine.itest.js').Argument}
     */
    const argument = arg=>{
        if (typeof arg === 'number')
        {
            return { value: arg >>> 0, kind: 'dword' };
        }
        if (typeof arg === 'object')
        {
            return 'float' in arg ? { value: floatWord(arg.float), kind: 'float' }
                : { value: 'size' in arg ? arg.size : place('words' in arg ? arg.words
                    : arg.pointers.map(one=>(typeof one === 'number' ? { pointer: one } : one))),
                kind: 'pointer' };
        }
        const out = ['out', 'out2', 'out3'].indexOf(arg);
        const value = out >= 0 ? OUT + word * out : pointerOf.get(arg);
        assert.ok(value !== undefined, `${arg} is a pointer this machine handed out`);
        return { value, kind: 'pointer' };
    };

    /**
     * Runs one call from a fresh stack until it returns. What it wrote at
     * 'out' is named when `naming` -- a call that hands out an object -- and
     * otherwise said by the name of a pointer the program holds, or as it is.
     *
     * @param {Call} call @param {boolean} [naming]
     */
    const run = (call, naming = false)=>{
        const self = pointerOf.get(call.on);
        assert.ok(self !== undefined, `${call.on} is a pointer this machine handed out`);
        for (let at = OUT; at < OUT + 3 * word; at += 4)
        {
            writeU32(at, UNTOUCHED);
        }
        structs = STRUCTS;
        const given = call.args.map(argument);
        // IUnknown's three come before every interface's own.
        const unknown = ['QueryInterface', 'AddRef', 'Release'].indexOf(call.method);
        const index = SLOTS[call.kind].findIndex(([entry])=>entry === call.method);
        assert.ok(unknown >= 0 || index >= 0, `${call.method} is a ${call.kind} slot`);
        const { eax, traps, threw } = callThrough(call.method, self,
            unknown >= 0 ? unknown : (BARE.has(call.kind) ? 0 : 3) + index, given);
        assert.equal(threw, null);
        const out = readU32(OUT);
        /**
         * What the call wrote in one out-parameter: a pointer the program holds by its name; at
         * 64 bits its upper half too, which a pointer has zero and a dword leaves alone.
         *
         * @param {number} at
         */
        const wrote = at=>{
            const value = readU32(at);
            const said = nameOf.get(value) ?? value;
            return word === 4 ? said : `${said}:${readU32(at + 4)}`;
        };
        return {
            eax,
            out: out === UNTOUCHED ? 'untouched' : naming ? name(out) : nameOf.get(out) ?? out,
            upper: word === 4 ? 0 : readU32(OUT + 4),
            out2: wrote(OUT + word),
            out3: wrote(OUT + 2 * word),
            traps,
        };
    };

    const before = heap.held();
    // A device and a swap chain, through the entry point the host answers.
    const descAt = place([16, 16, 60, 1, DXGI_FORMAT.R8G8B8A8_UNORM, 0, 0, 1, 0, 0x20, 1,
        { pointer: HWND }, 1, 0, 0]);
    assert.equal(eleven
        ? libraries.libraries['D3D11.dll'].D3D11CreateDeviceAndSwapChain.handler([0, 1, 0, 0, 0,
            0, D3D11_SDK_VERSION, descAt, OUT + word, OUT, 0, OUT + 2 * word]) >>> 0
        : libraries.libraries['D3D10.dll'].D3D10CreateDeviceAndSwapChain.handler([0, 1, 0,
            0, D3D10_SDK_VERSION, descAt, OUT + word, OUT]) >>> 0, 0);
    name(readU32(OUT));
    name(readU32(OUT + word));
    if (eleven)
    {
        name(readU32(OUT + 2 * word));
    }
    const strings = new TextEncoder().encode('POSITION\0COLOR\0');
    writeBytes(STRINGS, strings);
    return { run, name, place, gpu, reads, unread, drawn,
        writeBytes, readBytes, readU32, pointerOf, libraries, heap,
        /** The heap's bytes out before there was a device. */
        before };
}

/** A pixel shader whose colour is the first register of cb0. */
const constantPixelShader = ()=>assemble({
    kind: SHADER_KIND.PIXEL,
    outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
    instructions: [dclConstantBuffer(0, 1), dclOutput(o(0)), mov(o(0), cb(0, 0)), ret()],
});

/** @param {Uint8Array} bytes */
const words = bytes=>[...new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2)];

/**
 * Three slots of each array a program binds objects in, read back into the three
 * out-parameters, a pointer apart, and what there is one of, with the words beside it.
 *
 * @param {(method: string, args: Given[]) => any} call @param {number} start
 * @param {Given[]} [instances]  Direct3D 11's of a shader, and how many of them
 */
const boundAt = (call, start, instances = [])=>{
    for (const stage of ['VS', 'PS', 'GS'])
    {
        call(`${stage}GetConstantBuffers`, [start, 3, 'out']);
        call(`${stage}GetSamplers`, [start, 3, 'out']);
        call(`${stage}GetShaderResources`, [start, 3, 'out']);
    }
    for (const stage of ['VS', 'PS', 'GS'])
    {
        call(`${stage}GetShader`, ['out', ...instances]);
    }
    call('IAGetVertexBuffers', [start, 3, 'out', 0, 0]);
    call('IAGetVertexBuffers', [start, 1, 'out', 'out2', 'out3']);
    call('IAGetInputLayout', ['out']);
    call('IAGetPrimitiveTopology', ['out']);
    call('IAGetIndexBuffer', ['out', 'out2', 'out3']);
    call('OMGetRenderTargets', [2, 'out', 'out3']);
    call('OMGetRenderTargets', [1, 'out', 0]);
    call('OMGetBlendState', ['out', 0, 'out2']);
    call('OMGetDepthStencilState', ['out', 'out2']);
    call('RSGetState', ['out']);
    for (const method of ['RSGetViewports', 'RSGetScissorRects'])
    {
        call(method, ['out', 0]);
        call(method, [{ words: [1] }, 'out']);
    }
};

/** An interface's identifier as the program has it in memory. @param {string} guid */
const guidWords = guid=>{
    const [first, second, third, fourth, last] = guid.slice(1, -1).split('-');
    const tail = `${fourth}${last}`.match(/../g)?.map(one=>parseInt(one, 16)) ?? [];
    return { words: [parseInt(first, 16), parseInt(`${third}${second}`, 16),
        ...words(Uint8Array.from(tail))] };
};

/**
 * An effect whose passes bind what a device has of each kind, and take it away: its own shaders
 * with what they name - a buffer, a texture, a sampler -, and its own states.
 */
const passes = ()=>{
    const named = withChunks(solidPixelShader([1, 0, 0, 1]), [{ name: 'RDEF',
        bytes: resourceDefinitions({ target: 0xffff0400, flags: 0, bindings: [
            { name: 's', type: 3, bindPoint: 1 },
            { name: 'tex', type: 2, returnType: 5, dimension: 4, bindPoint: 2 },
            { name: 'cb', type: 0, bindPoint: 3 },
        ] }) }]);
    const none = [[CONSTANT_TYPE.INT, 0]];
    /** @param {string} name @param {number} object @param {any[]} [assignments] */
    const state = (name, object, assignments = [])=>({ name, type: { name, object },
        elements: [{ assignments }] });
    return effectBinary(/** @type {any} */ ({
        buffers: [{ name: 'cb', size: 16, variables: [{ name: 'colour', offset: 0,
            type: { name: 'float4', numeric: { layout: 'vector', base: 'float', columns: 4 } },
            defaultValue: [floatWord(1), 0, 0, floatWord(1)] }] }],
        objects: [
            { name: 'tex', type: { name: 'Texture2D', object: FX_KIND.TEXTURE2D } },
            state('s', FX_KIND.SAMPLER), state('rast', FX_KIND.RASTERIZER,
                [{ state: 0x0d, index: 0, constant: [[CONSTANT_TYPE.INT, 3]] }]),
            state('depth', FX_KIND.DEPTHSTENCIL,
                [{ state: 0x16, index: 0, constant: [[CONSTANT_TYPE.BOOL, 0]] }]),
            state('blend', FX_KIND.BLEND),
        ],
        techniques: [{ name: 'Render', passes: [
            { name: 'shaders', assignments: [
                { state: PASS_STATE.VERTEX_SHADER, shader: colouredVertexShader() },
                { state: PASS_STATE.PIXEL_SHADER, shader: named }] },
            { name: 'states', assignments: [
                { state: PASS_STATE.SAMPLE_MASK, constant: [[CONSTANT_TYPE.UINT, 0xffff]] },
                { state: PASS_STATE.BLEND, variable: 'blend' },
                { state: PASS_STATE.STENCIL_REF, constant: [[CONSTANT_TYPE.UINT, 7]] },
                { state: PASS_STATE.DEPTH_STENCIL, variable: 'depth' },
                { state: PASS_STATE.RASTERIZER, variable: 'rast' }] },
            { name: 'none', assignments: [
                { state: PASS_STATE.PIXEL_SHADER, constant: none },
                { state: PASS_STATE.DEPTH_STENCIL, constant: none },
                { state: PASS_STATE.BLEND, constant: none }] },
        ] }],
    }));
};

/** The draws the GPU makes of a program at least, or the gate compares little. */
const LEAST_DRAWS = 15;

/**
 * What a draw needs to be made at all, bound: state set at random seldom is.
 *
 * @param {(method: string, args: Given[]) => any} call
 * @param {{ vs: string, ps: string, layout: string, vertices: string, indices: string,
 *     target: string, viewport: number[] }} pipeline  @param {number[]} [classes]
 *     Direct3D 11's class instances of a shader
 */
const bindWhole = (call, { vs, ps, layout, vertices, indices, target, viewport }, classes = [])=>{
    call('VSSetShader', [vs, ...classes]);
    call('PSSetShader', [ps, ...classes]);
    call('GSSetShader', [0, ...classes]);
    call('IASetInputLayout', [layout]);
    call('IASetPrimitiveTopology', [D3D10_PRIMITIVE_TOPOLOGY.TRIANGLELIST]);
    call('IASetVertexBuffers', [0, 1, { pointers: [vertices] }, { words: [STRIDE] },
        { words: [0] }]);
    call('IASetIndexBuffer', [indices, DXGI_FORMAT.R16_UINT, 0]);
    call('OMSetRenderTargets', [1, { pointers: [target] }, 0]);
    call('RSSetViewports', [1, { words: viewport }]);
};

/**
 * What a program asks between its draws of what no record in the ring touches (`apartFromRings`):
 * data of its own kept on what the records name, descriptions, and things made, bound and let go.
 *
 * @param {(on: string, kind: string, method: string, args?: Call['args']) => any} call
 * @param {ReturnType<typeof random>} pick
 * @param {{ device: string, kept: string, setters: [string, string], named: string[],
 *     samplers: any[], samplerWords: number[], bufferWords: number[] }} program
 */
const askApart = (call, pick, program)=>{
    const { device, kept, setters, named, samplers, samplerWords, bufferWords } = program;
    const guid = { words: [pick.below(3), 1, 2, 3] };
    const one = pick.pick(named);
    call(one, kept, 'SetPrivateData', [guid, 4, { words: [pick.below(1000)] }]);
    call('#0', device, 'SetPrivateData', [guid, 4, { words: [pick.below(1000)] }]);
    call(pick.pick(named), kept, 'GetPrivateData', [guid, { words: [4] }, 'out']);
    call('#0', device, 'GetPrivateData', [guid, { words: [4] }, 'out']);
    call(one, kept, 'GetDesc', ['out']);
    call(one, kept, 'GetDevice', ['out']);
    call('#0', device, 'Release');
    call('#0', device, 'CheckFormatSupport', [DXGI_FORMAT.R8G8B8A8_UNORM, 'out']);
    // The same state handed out again, its count with the bindings the ring still holds.
    const state = call('#0', device, 'CreateSamplerState', [{ words: samplerWords }, 'out']).out;
    assert.equal(state, samplers[1]);
    call(...setters, 'PSSetSamplers', [0, 1, { pointers: [state] }]);
    call(state, 'state', 'Release');
    // A buffer that lives by its binding alone, until the next call of that slot.
    const { out: made } = call('#0', device, 'CreateBuffer', [{ words: bufferWords }, 0, 'out']);
    call(...setters, 'PSSetConstantBuffers', [2, 1, { pointers: [made] }]);
    call(made, kept, 'Release');
    // Nobody's but the binding's, and then, of Direct3D 10's device, nobody's at all.
    call(...setters, 'PSGetConstantBuffers', [2, 1, 'out']);
    call(...setters, 'PSSetConstantBuffers', [2, 1, { pointers: [0] }]);
    call(...setters, 'PSGetConstantBuffers', [2, 1, 'out']);
};

/**
 * What a seed may leave out, and a place of each stage's whose view is answered in the guest.
 *
 * @param {(method: string, args: Given[]) => any} call @param {string[]} queries
 * @param {{ sampled: string, updated: string }} made
 * @param {(method: 'Begin' | 'End', name: string) => void} bound
 */
const carryAll = (call, queries, { sampled, updated }, bound)=>{
    for (const method of /** @type {const} */ (['Begin', 'End']))
    {
        queries.forEach(name=>bound(method, name));
    }
    for (const stage of ['VS', 'PS', 'GS'])
    {
        call(`${stage}SetShaderResources`, [0, 3, { pointers: [sampled, 0, sampled] }]);
        call(`${stage}SetConstantBuffers`, [0, 3, { pointers: [updated, 0, updated] }]);
        call(`${stage}SetSamplers`, [0, 3, { pointers: [0, 0, 0] }]);
    }
    call('UpdateSubresource', [updated, 0, 0, { words: [1, 2, 3, 4] }, 0, 0]);
};
/** D3D10_QUERY's kinds a program of the gate asks, each with the bytes of its answer. */
const QUERIES = /** @type {const} */ ([['event', 0, 4], ['occlusion', 1, 8], ['timestamp', 2, 8],
    ['disjoint', 3, 16], ['statistics', 4, 64], ['predicate', 5, 4]]);
/**
 * Some of a program's queries begun, ended or asked of, in no order they have to be: twice begun,
 * ended and never begun, asked of before its end, with the work it waits for sent and not.
 *
 * @param {ReturnType<typeof random>} pick @param {{ name: string, bytes: number }[]} queries
 * @param {(method: 'Begin' | 'End', name: string) => void} bound
 * @param {(name: string, bytes: number, flags: number) => void} asked
 */
const askQueries = (pick, queries, bound, asked)=>{
    for (let left = 2; left > 0; left--)
    {
        const { name, bytes } = pick.pick(queries);
        const what = pick.below(7);
        what < 2 ? bound('Begin', name) : what < 5 ? bound('End', name)
            : asked(name, bytes, pick.below(2));
    }
};

const STRIDE = 32;
const VERTICES = 64;
/** The device's calls the ring carries: any of them that traps with guest code had to. */
/** The routines Direct3D 10's device and buffers run in the guest: not the 11 context's own. */
const CARRIED = new Set(Object.keys(IN_GUEST).filter(name=>/^[A-Z]/.test(name)
    && !name.startsWith('Context')));

/**
 * A program drawn from a seed, run on one machine: every call's answer and
 * what the GPU read.
 *
 * @param {number} seed @param {number} steps @param {boolean} guestCode
 * @param {boolean} worker @param {32 | 64} bits
 * @param {typeof rustLive} [live]  what draws elsewhere in the JavaScript's place
 * @param {MachineKind} [how]
 */
async function play(seed, steps, guestCode, worker, bits, live, how = {}){
    const m = await machine(guestCode, worker, { bits, live, ...how });
    let calls = 0;
    /** The program's timestamp query. */
    let stamp = '';
    const pick = random(seed);
    /** @type {string[]} */
    const answers = [];
    /** How many of the device's calls reached the host, and which. */
    let trapped = 0;
    /** Whether those are counted: a getter is the host's once after what binds behind the guest. */
    let counted = true;
    /** Shader resources bound within the stage's 128 slots that reached the host. */
    let resourcesTrapped = 0;
    /** @type {Map<string, number>} */
    const trappedBy = new Map();
    /** The ring's calls the program made, by the routine that carries each. @type {Set<string>} */
    const carried = new Set();
    /** Those the guest answered itself at least once. @type {Set<string>} */
    const inGuest = new Set();
    /** @param {string} on @param {string} kind @param {string} method @param {Call['args']} args */
    const call = (on, kind, method, args = [])=>{
        how.drained && ++calls % 5 === 0 && m.libraries.drainRings(1);
        const answer = m.run({ on, kind, method, args },
            method.startsWith('Create') || method === 'GetBuffer');
        const routine = kind === 'buffer' ? `Buffer${method}`
            : kind === 'query' ? `Query${method}` : method;
        const ours = kind === 'device' || kind === 'buffer' || kind === 'query';
        if (ours && CARRIED.has(routine))
        {
            carried.add(routine);
            if (answer.traps.length === 0)
            {
                inGuest.add(routine);
            }
        }
        if (counted && ours && CARRIED.has(routine) && answer.traps.includes(method))
        {
            trapped++;
            trappedBy.set(method, (trappedBy.get(method) ?? 0) + 1);
            if (method.endsWith('SetShaderResources') && Number(args[0]) + Number(args[1]) <= 128)
            {
                resourcesTrapped++;
            }
        }
        // Where a map puts the bytes is the device's to choose: that it put them somewhere is
        // what the program sees.
        // And when a timestamp was taken is the clock's.
        if (method === 'GetData' && [on, args[0]].includes(stamp))
        {
            answers.push(`GetData ${answer.eax}`);
            return answer;
        }
        answers.push(method === 'Map'
            ? `Map ${answer.eax.toString(16)} ${answer.out !== 0} ${answer.upper}`
            : `${method} ${answer.eax.toString(16)} ${answer.out} ${answer.upper} ${answer.out2} ${
                answer.out3}`);
        return answer;
    };
    /** @param {string} method @param {Call['args']} args */
    const device = (method, args = [])=>call('#0', 'device', method, args);
    /** @param {string} method @param {Call['args']} args @returns {string} */
    const make = (method, args)=>{
        const made = device(method, args);
        assert.ok(made.out && made.out !== 'untouched',
            `${method} made something: ${made.eax.toString(16)}`);
        return /** @type {string} */ (made.out);
    };

    // GetBuffer(0, IID_ID3D10Texture2D, out) and a view of it.
    const iidTexture2D = [0x9b7e4c04, 0x4106342c, 0x274f9fa1, 0xf089f604];
    const back = /** @type {string} */ (call('#1', 'chain', 'GetBuffer', [0,
        { words: iidTexture2D }, 'out']).out);
    const target = make('CreateRenderTargetView', [back, 0, 'out']);
    // One more, bound second, and what the stages' resources are.
    const drawn = make('CreateTexture2D', [{ words: [16, 16, 1, 1, DXGI_FORMAT.R8G8B8A8_UNORM, 1,
        0, D3D10_USAGE.DEFAULT, D3D10_BIND.RENDER_TARGET | D3D10_BIND.SHADER_RESOURCE, 0, 0] }, 0,
    'out']);
    const second = make('CreateRenderTargetView', [drawn, 0, 'out']);
    // Unbound from the stages while it is drawn into.
    const both = make('CreateShaderResourceView', [drawn, 0, 'out']);
    const texels = make('CreateTexture2D', [{ words: [4, 4, 1,
        1, DXGI_FORMAT.R8G8B8A8_UNORM, 1, 0, D3D10_USAGE.DEFAULT, D3D10_BIND.SHADER_RESOURCE, 0,
        0] }, 0, 'out']);
    const sampled = make('CreateShaderResourceView', [texels, 0, 'out']);
    const staging = make('CreateBuffer', [{ words: [VERTICES * STRIDE, D3D10_USAGE.STAGING, 0,
        D3D10_CPU_ACCESS.WRITE, 0, 0] }, 0, 'out']);
    const moved = make('CreateBuffer', [{ words: [VERTICES * STRIDE, D3D10_USAGE.DYNAMIC,
        D3D10_BIND.VERTEX_BUFFER, D3D10_CPU_ACCESS.WRITE, 0, 0] }, 0, 'out']);
    // A depth texture of the target's size and a view of it.
    const depthTexture = make('CreateTexture2D', [{ words: [16, 16, 1, 1,
        DXGI_FORMAT.D24_UNORM_S8_UINT, 1, 0, D3D10_USAGE.DEFAULT, D3D10_BIND.DEPTH_STENCIL, 0,
        0] }, 0, 'out']);
    const depthView = make('CreateDepthStencilView', [depthTexture, 0, 'out']);
    /** @param {number} usage @param {number} cpu @param {number} bind */
    const buffer = (usage, cpu, bind)=>make('CreateBuffer', [{ words: [VERTICES * STRIDE, usage,
        bind, cpu, 0] }, 0, 'out']);
    const dynamic = buffer(D3D10_USAGE.DYNAMIC, D3D10_CPU_ACCESS.WRITE, D3D10_BIND.VERTEX_BUFFER);
    const fixed = make('CreateBuffer', [{ words: [VERTICES * STRIDE, D3D10_USAGE.DEFAULT,
        D3D10_BIND.VERTEX_BUFFER, 0, 0] }, { words: [{ pointer: STRUCTS + 0x200 }, 0, 0] }, 'out']);
    const indices = make('CreateBuffer', [{ words: [256, D3D10_USAGE.DEFAULT,
        D3D10_BIND.INDEX_BUFFER, 0, 0] }, { words: [{ pointer: STRUCTS + 0x200 }, 0, 0] }, 'out']);
    const constants = make('CreateBuffer', [{ words: [16, D3D10_USAGE.DYNAMIC,
        D3D10_BIND.CONSTANT_BUFFER, D3D10_CPU_ACCESS.WRITE, 0] }, 0, 'out']);
    // Constants the program updates whole, as programs do every draw: the
    // first pixel shader's colour after the ring is played.
    const updated = make('CreateBuffer', [{ words: [16, D3D10_USAGE.DEFAULT,
        D3D10_BIND.CONSTANT_BUFFER, 0, 0] }, 0, 'out']);
    const queries = QUERIES.map(([, kind, bytes])=>({
        name: make('CreateQuery', [{ words: [kind, 0] }, 'out']), bytes: bytes }));
    stamp = queries[2].name;
    const vsCode = colouredVertexShader();
    const vs = make('CreateVertexShader', [{ words: words(vsCode) }, { size: vsCode.length },
        'out']);
    const pixel = [colouredPixelShader(), constantPixelShader()].map(bytes=>make(
        'CreatePixelShader', [{ words: words(bytes) }, { size: bytes.length }, 'out']));
    const layout = make('CreateInputLayout', [{ words: [
        { pointer: STRINGS }, 0, DXGI_FORMAT.R32G32B32A32_FLOAT, 0, 0, 0, 0,
        { pointer: STRINGS + 9 }, 0, DXGI_FORMAT.R32G32B32A32_FLOAT, 0, 16, 0, 0,
    ] }, 2, { words: words(vsCode) }, { size: vsCode.length }, 'out']);
    // Rasterizer: solid, no culling, depth clip; and none, the device's default.
    const rasterizers = [0, make('CreateRasterizerState', [{ words: [3, 1, 0, 0, 0, 0, 1, 0,
        0, 0] }, 'out'])];
    const depthStates = [0, make('CreateDepthStencilState', [{ words: [0, 1, 2, 0, 0xffff, 0, 0,
        0, 0, 0, 0, 0, 0] }, 'out'])];
    // One target blended ONE, ZERO, ADD; every target's write mask all four channels.
    const blends = [0, make('CreateBlendState', [{ words: [0, 1, 0, 0, 0, 0, 0, 0, 0, 2, 1, 1,
        2, 1, 1, 0x0f0f0f0f, 0x0f0f0f0f] }, 'out'])];
    const samplers = [0, make('CreateSamplerState', [{ words: [0x15, 1, 1, 1, 0, 1, 8, 0, 0, 0,
        0, 0, floatWord(1000)] }, 'out'])];
    const vertices = ()=>words(new Uint8Array(Float32Array.from({ length: VERTICES * STRIDE / 4 },
        ()=>pick.float()).buffer));
    /** What an entry point of the library makes. @param {string} entry @param {number[]} args */
    const from = (entry, args)=>{
        assert.equal(m.libraries.libraries['D3D10.dll'][entry].handler([...args, OUT]) >>> 0, 0);
        return /** @type {string} */ (m.name(m.readU32(OUT)));
    };
    const pointer = /** @type {number} */ (m.pointerOf.get('#0'));
    const block = from('D3D10CreateStateBlock', [pointer, m.place(new Array(19).fill(~0))]);
    const binary = passes();
    const effect = from('D3D10CreateEffectFromMemory', [m.place(words(binary)), binary.length, 0,
        pointer, 0]);
    /** @param {string} on @param {string} kind @param {string} method @param {Given[]} args */
    const part = (on, kind, method, args)=>/** @type {string} */ (
        m.name(m.run({ on, kind, method, args }).eax));
    const technique = part(effect, 'effect', 'GetTechniqueByIndex', [0]);
    const applied = [0, 1, 2].map(k=>{
        const pass = part(technique, 'technique', 'GetPassByIndex', [k]);
        call(pass, 'pass', 'Apply', [0]);
        // What is the effect's own is named as it is first handed out, on every machine alike.
        for (const [method, ...args] of /** @type {[string, ...Given[]][]} */ ([
            ['VSGetShader', 'out'], ['PSGetShader', 'out'], ['PSGetConstantBuffers', 3, 1, 'out'],
            ['PSGetSamplers', 1, 1, 'out'], ['RSGetState', 'out'], ['OMGetBlendState', 'out', 0, 0],
            ['OMGetDepthStencilState', 'out', 0]]))
        {
            const { out } = m.run({ on: '#0', kind: 'device', method, args }, true);
            answers.push(`${method} ${out}`);
        }
        return pass;
    });

    const actions = {
        behind: ()=>{
            // Known to the guest before, and asked of it after, with one of its own beside.
            counted = false;
            boundAt(device, 0);
            const what = pick.below(6);
            what < 3 ? call(applied[what], 'pass', 'Apply', [0])
                : what < 5 ? call(block, 'block', what === 3 ? 'Capture' : 'Apply')
                    : device('ClearState');
            pick.below(2) === 0 && device('PSSetSamplers', [0, 1, { pointers: [samplers[1]] }]);
            boundAt(device, pick.below(4));
            counted = true;
        },
        shaders: ()=>{
            device('VSSetShader', [pick.pick([vs, 0])]);
            device('PSSetShader', [pick.pick(pixel)]);
            device('GSSetShader', [0]);
            device('IASetInputLayout', [pick.pick([layout, layout, 0])]);
        },
        streams: ()=>{
            const count = pick.pick([0, 1, 2, 16, 17]);
            device('IASetVertexBuffers', [pick.below(2), count,
                pick.below(12) === 0 ? 0 : { pointers: Array.from({ length: count },
                    ()=>pick.pick([dynamic, fixed, 0])) },
                { words: Array.from({ length: count }, ()=>STRIDE) },
                { words: Array.from({ length: count }, ()=>STRIDE * pick.below(4)) }]);
            device('IASetVertexBuffers', [0, 1, { pointers: [pick.pick([dynamic, fixed])] },
                { words: [STRIDE] }, { words: [STRIDE * pick.below(4)] }]);
            device('IASetIndexBuffer', [pick.pick([indices, 0]),
                pick.pick([DXGI_FORMAT.R16_UINT, DXGI_FORMAT.R32_UINT]), 2 * pick.below(8)]);
            device('IASetPrimitiveTopology', [pick.pick([D3D10_PRIMITIVE_TOPOLOGY.TRIANGLELIST,
                D3D10_PRIMITIVE_TOPOLOGY.TRIANGLESTRIP, D3D10_PRIMITIVE_TOPOLOGY.LINELIST])]);
        },
        stages: ()=>{
            for (const stage of ['VS', 'PS', 'GS'])
            {
                const count = pick.pick([0, 1, 2, 17]);
                device(`${stage}SetConstantBuffers`, [pick.below(3), count, count > 0
                    && pick.below(10) === 0 ? 0 : { pointers: Array.from({ length: count },
                        ()=>pick.pick([constants, updated, 0])) }]);
                device(`${stage}SetSamplers`, [pick.below(3), Math.min(count, 2), { pointers:
                    Array.from({ length: Math.min(count, 2) }, ()=>pick.pick(samplers)) }]);
                // Every input resource slot a record copies (128), and one past it.
                const views = pick.pick([0, 1, 20, 128 - 2, 129]);
                device(`${stage}SetShaderResources`, [pick.below(3), views,
                    { pointers: Array.from({ length: views },
                        ()=>pick.pick([sampled, both, 0])) }]);
            }
        },
        states: ()=>{
            device('RSSetState', [pick.pick(rasterizers)]);
            device('OMSetDepthStencilState', [pick.pick(depthStates), pick.below(256)]);
            const factor = pick.below(3) === 0 ? 0 : { words: [0.5, 0.25, 1, 0].map(floatWord) };
            device('OMSetBlendState', [pick.pick(blends), factor, 0xffffffff]);
            const x = pick.below(4);
            const count = pick.pick([1, 1, 2, 17]);
            device('RSSetViewports', [count, { words: Array.from({ length: count }, ()=>[x, x,
                16 - x, 16 - x, floatWord(0), floatWord(1)]).flat() }]);
            device('RSSetScissorRects', [1, { words: [x, x, 16, 16] }]);
            const targets = pick.pick([1, 2, 2, 0, 9]);
            device('OMSetRenderTargets', [targets, { pointers: [target, second, ...Array.from(
                { length: Math.max(0, targets - 2) }, ()=>0)] }, pick.pick([0, depthView])]);
        },
        map: ()=>{
            // After a DISCARD what the buffer held is undefined, and the program
            // writes all of it; under NO_OVERWRITE it writes some vertices.
            const type = pick.pick([D3D10_MAP.WRITE_DISCARD, D3D10_MAP.WRITE_NO_OVERWRITE]);
            const answer = call(dynamic, 'buffer', 'Map', [type, 0, 'out']);
            const at = m.readU32(OUT);
            if (answer.eax === 0 && at !== 0)
            {
                const written = vertices();
                m.writeBytes(type === D3D10_MAP.WRITE_DISCARD ? at
                    : at + STRIDE * pick.below(VERTICES - 8), new Uint8Array(
                    new Uint32Array(type === D3D10_MAP.WRITE_DISCARD ? written
                        : written.slice(0, 64)).buffer));
            }
            call(dynamic, 'buffer', 'Unmap');
            call(constants, 'buffer', 'Map', [D3D10_MAP.WRITE_DISCARD, 0, 'out']);
            const cbAt = m.readU32(OUT);
            if (cbAt !== 0)
            {
                m.writeBytes(cbAt, new Uint8Array(Float32Array.from([pick.float(), pick.float(),
                    pick.float(), 1]).buffer));
            }
            call(constants, 'buffer', 'Unmap');
        },
        update: ()=>{
            // Whole and with no box, which the guest carries; a box, a second
            // subresource or a texture is the host's. The source is the
            // argument area the next call writes over, so a ring that copied
            // the bytes late would draw with that call's.
            const resource = pick.pick([updated, updated, updated, fixed, depthTexture]);
            const length = resource === fixed ? VERTICES * STRIDE / 4
                : resource === depthTexture ? 16 * 16 : 4;
            // Direct3D takes no part of a depth texture.
            const box = pick.below(5) === 0 && resource !== depthTexture
                ? { words: [0, 0, 0, 8, 1, 1] } : 0;
            device('UpdateSubresource', [resource, pick.below(6) === 0 ? 1 : 0, box,
                { words: Array.from({ length }, ()=>floatWord(pick.float())) },
                16 * pick.below(2), 0]);
        },
        draw: ()=>{
            if (pick.below(4) !== 0)
            {
                bindWhole(device, { vs, ps: pick.pick(pixel), layout,
                    vertices: pick.pick([dynamic, fixed]), indices, target,
                    viewport: [0, 0, 16, 16, floatWord(0), floatWord(1)] });
            }
            const count = 3 * (1 + pick.below(4));
            const start = pick.below(VERTICES - count);
            device('Draw', [count, start]);
            device('DrawIndexed', [count, pick.below(8), pick.below(8)]);
            device('DrawInstanced', [count, 1 + pick.below(2), start, 0]);
            device('DrawIndexedInstanced', [count, 1 + pick.below(2), pick.below(8),
                pick.below(8), 0]);
        },
        clear: ()=>{
            device('ClearRenderTargetView', [target, pick.below(10) === 0 ? 0
                : { words: [pick.float(), pick.float(), pick.float(), 1].map(floatWord) }]);
            device('ClearDepthStencilView', [depthView, 1 + pick.below(3), { float: pick.float() },
                pick.below(0x200)]);
        },
        read: ()=>{
            // Getters, which trap: what they answer is what the ring set.
            device('IAGetVertexBuffers', [0, 1, 'out', 'out2', 'out3']);
            // Past the first of each array too, which no draw here reads.
            for (const start of [0, 3])
            {
                boundAt(device, start);
            }
            device('IAGetIndexBuffer', ['out', 'out2', 'out3']);
            device('PSGetShader', ['out']);
            device('RSGetViewports', [{ words: [1] }, 'out']);
            device('OMGetRenderTargets', [2, 'out', 'out3']);
            device('IAGetPrimitiveTopology', ['out']);
        },
        apart: ()=>askApart(call, pick, { device: 'device', kept: 'buffer',
            setters: ['#0', 'device'],
            named: [dynamic, fixed, constants, updated], samplers,
            samplerWords: [0x15, 1, 1, 1, 0, 1, 8, 0, 0, 0, 0, 0, floatWord(1000)],
            bufferWords: [16, D3D10_USAGE.DEFAULT, D3D10_BIND.CONSTANT_BUFFER, 0, 0] }),
        copies: ()=>copies(device, pick, { moved, fixed, staging, drawn, texels },
            (on, type, write)=>{
                call(on, 'buffer', 'Map', [type, 0, 'out']);
                write(m);
                call(on, 'buffer', 'Unmap');
            }),
        queries: ()=>askQueries(pick, queries, (method, name)=>call(name, 'query', method),
            (name, bytes, flags)=>call(name, 'query', 'GetData', ['out', bytes, flags])),
        present: ()=>{
            call('#1', 'chain', 'Present', [0, 0]);
        },
        constants: ()=>{
            // A frame's: one small buffer, other constants for each draw, more of them than
            // it had storages for when it came.
            bindWhole(device, { vs, ps: pixel[1], layout, vertices: fixed, indices, target,
                viewport: [0, 0, 16, 16, floatWord(0), floatWord(1)] });
            device('PSSetConstantBuffers', [0, 1, { pointers: [constants] }]);
            for (let left = 20 + pick.below(60); left > 0; left--)
            {
                call(constants, 'buffer', 'Map', [D3D10_MAP.WRITE_DISCARD, 0, 'out']);
                m.writeBytes(m.readU32(OUT), new Uint8Array(Float32Array.from([pick.float(),
                    pick.float(), pick.float(), 1]).buffer));
                call(constants, 'buffer', 'Unmap');
                device('Draw', [3, pick.below(VERTICES - 3)]);
            }
        },
    };
    const names = /** @type {(keyof typeof actions)[]} */ (Object.keys(actions));
    for (let step = 0; step < steps; step++)
    {
        actions[pick.pick(names)]();
    }
    // Every call the ring carries at least once, whatever was drawn from the seed.
    carryAll(device, queries.map(({ name })=>name), { sampled, updated },
        (method, name)=>call(name, 'query', method));
    boundAt(device, 0);
    call('#1', 'chain', 'Present', [0, 0]);
    await idle(m.gpu);
    return { answers, reads: m.reads, drawn: clearsAsSeen()(m.drawn()),
        trapped, trappedBy, carried, inGuest,
        resourcesTrapped, maps: m.libraries.diagnostics().direct3d10.rings?.[0]?.maps };
}

for (const [bits, seed] of WIDTHS.flatMap(width=>[1, 2, 3, 5, 6, 7].map(
    one=>/** @type {const} */ ([width, one]))))
{
    test(`Direct3D 10 at ${bits} bits: the GPU is given what it would be with every call a trap,`
        + ` through the command ring and drawn elsewhere, seed ${seed}`, async()=>{
        const traps = await play(seed, 120, false, false, bits);
        const ring = await play(seed, 120, true, false, bits, undefined,
            { ringBytes: COMMAND_RING_BYTES });
        // Whether a query's work was sent yet, asked with no flush, is that side's to say.
        const apart = await play(seed, 120, false, true, bits);
        const elsewhere = await play(seed, 120, true, true, bits, undefined, { drained: true });
        const byCore = await play(seed, 120, true, true, bits, rustLive);
        const draws = traps.reads.filter(line=>line.includes('draw')).length;
        assert.ok(draws >= LEAST_DRAWS, `the GPU drew ${draws} times`);
        // A call the ring carries that no program makes is a call this gate does not hold.
        assert.deepEqual([...CARRIED].filter(name=>!traps.carried.has(name)), [],
            'every call the ring carries is in the program');
        // One left to the host each time would answer alike, and carry nothing.
        assert.deepEqual([...CARRIED].filter(name=>!ring.inGuest.has(name)), [],
            'each is answered in the guest');
        assert.ok(traps.trapped > 200, 'every call trapped without guest code');
        assert.ok(ring.trapped < traps.trapped / 4, `the ring carried the calls (${ring.trapped}`
            + ` of ${traps.trapped} trapped: ${JSON.stringify([...ring.trappedBy])})`);
        assert.ok(traps.resourcesTrapped > 0, 'shader resources were bound');
        assert.ok(ring.maps.storages > 40, `the turn went round: ${JSON.stringify(ring.maps)}`);
        assert.equal(ring.maps.capped, 0, 'no small buffer meets the cap');
        assert.equal(ring.resourcesTrapped, 0, 'every stage\'s 128 resources go in the ring');
        assert.deepEqual(ring.answers, traps.answers, 'every answer, through the ring');
        assert.deepEqual(ring.reads, traps.reads, 'what every draw read, through the ring');
        assert.deepEqual(elsewhere.answers, apart.answers, 'every answer, drawn elsewhere');
        assert.deepEqual(elsewhere.reads, traps.reads, 'what every draw read, drawn elsewhere');
        assert.deepEqual(byCore.answers, apart.answers, 'every answer, drawn by the core');
        byCore.drawn.forEach((one, at)=>assert.deepEqual(one, traps.drawn[at],
            `${at}: what every draw read, drawn by the core`));
        assert.equal(byCore.drawn.length, traps.drawn.length);
    });
}

/**
 * The references a program takes and gives back on what it made, the device
 * and the objects it binds, side by side on the machine where every call is a
 * trap and on the one with the guest code, which keeps each count in a word
 * of guest memory: every AddRef and Release answers the same count, the last
 * Release of a bound buffer leaves it drawn from, and on the guest's machine
 * only a crossing of zero reaches the host - Direct3D 10 programs move these
 * counts hundreds of times a frame.
 */
for (const [bits, seed] of WIDTHS.flatMap(width=>[1, 2, 3].map(
    one=>/** @type {const} */ ([width, one]))))
{
    test(`Direct3D 10 at ${bits} bits: references counted in the guest answer as they do with`
        + ` every call a trap, and only a crossing of zero reaches the host (seed ${seed})`, ()=>{
        const runs = [false, true].map(guestCode=>{
            const m = machineOn(null, guestCode, { bits });
            const draw = random(seed);
            const pick = ()=>draw.below(1000) / 1000;
            /** @type {string[]} */
            const answers = [];
            let crossedAbove = 0;
            /** @param {string} on @param {string} kind @param {string} method @param {any[]} [args] */
            const call = (on, kind, method, args = [])=>{
                const answer = m.run({ on, kind, method, args },
                    method.startsWith('Create') || method === 'GetBuffer');
                answers.push(`${on} ${method} ${answer.eax}`);
                return answer;
            };
            /** @param {string} method @param {any[]} args */
            const make = (method, args)=>/** @type {string} */ (call('#0', 'device', method,
                args).out);
            /** The objects made, each with the references the program holds. */
            const held = new Map([['#0', { kind: 'device', refs: 1 }]]);
            for (let i = 0; i < 4; i++)
            {
                held.set(make('CreateBuffer', [{ words: [256, D3D10_USAGE.DEFAULT,
                    D3D10_BIND.VERTEX_BUFFER, 0, 0] }, 0, 'out']), { kind: 'buffer', refs: 1 });
            }
            // A state object, which the device hands out once for each description.
            held.set(make('CreateRasterizerState', [{ words: [3, 1, 0, 0, 0, 0, 1, 0, 0, 0] },
                'out']), { kind: 'state', refs: 1 });
            const names = [...held.keys()];
            for (let step = 0; step < 300; step++)
            {
                const name = names[Math.floor(pick() * names.length)];
                const entry = /** @type {{ kind: string, refs: number }} */ (held.get(name));
                if (entry.refs === 0)
                {
                    continue;
                }
                const choice = pick();
                if (choice < 0.15 && entry.kind === 'buffer')
                {
                    // Bound, so its last Release leaves it alive while bound.
                    call('#0', 'device', 'IASetVertexBuffers', [0, 1, { pointers: [name] },
                        { words: [32] }, { words: [0] }]);
                    continue;
                }
                const up = choice < 0.6 || (entry.refs === 1 && name === '#0');
                const answer = call(name, entry.kind, up ? 'AddRef' : 'Release');
                // The count it answers, the runtime's own references included.
                entry.refs = answer.eax;
                // Above zero both ways: the guest's to answer.
                if (guestCode && entry.refs > 0 && (up ? entry.refs > 1 : true)
                    && answer.traps.length > 0)
                {
                    crossedAbove++;
                }
            }
            return { answers, crossedAbove };
        });
        assert.deepEqual(runs[1].answers, runs[0].answers);
        assert.equal(runs[1].crossedAbove, 0, 'every move above zero stayed in the guest');
    });
}

WIDTHS.forEach(bits=>test(`Direct3D 10 at ${bits} bits: a buffer the guest maps with DISCARD`
    + ' faster than the host plays the ring is given storages until its maps stop trapping', ()=>{
    const m = machineOn(null, true, { bits });
    const made = m.run({ on: '#0', kind: 'device', method: 'CreateBuffer', args: [
        { words: [VERTICES * STRIDE, D3D10_USAGE.DYNAMIC, D3D10_BIND.VERTEX_BUFFER,
            D3D10_CPU_ACCESS.WRITE, 0] }, 0, 'out'] }, true);
    const dynamic = /** @type {string} */ (made.out);
    /** How many of each round's maps trapped. */
    const trapped = [];
    for (let round = 0; round < 12; round++)
    {
        let traps = 0;
        // Two hundred maps in a frame, then a call of the host's, which plays the ring.
        for (let map = 0; map < 200; map++)
        {
            const answer = m.run({ on: dynamic, kind: 'buffer', method: 'Map',
                args: [D3D10_MAP.WRITE_DISCARD, 0, 'out'] }, false);
            traps += answer.traps.includes('Map') ? 1 : 0;
            m.run({ on: dynamic, kind: 'buffer', method: 'Unmap', args: [] }, false);
        }
        m.run({ on: '#0', kind: 'device', method: 'IAGetPrimitiveTopology', args: ['out'] },
            false);
        trapped.push(traps);
    }
    // A buffer of a storage traps every DISCARD it cannot move off; the host
    // gives it as many more as it has each time, and a frame's then fit.
    assert.equal(trapped.reduce((sum, count)=>sum + count, 0), 8,
        `each doubles them, to 256: ${trapped}`);
    assert.deepEqual(trapped.slice(-4), [0, 0, 0, 0], `none trapped in the end: ${trapped}`);
    // The ring says why: every trapped DISCARD found no storage free and was given one.
    const [ring] = m.libraries.diagnostics().direct3d10.rings;
    assert.equal(ring.maps.added, trapped.reduce((sum, count)=>sum + count, 0));
    assert.ok(ring.syncs >= 12, `the ring was played at each host call: ${ring.syncs}`);
}));

WIDTHS.forEach(bits=>test(`Direct3D 10 at ${bits} bits: a DISCARD is given no storage whose bytes`
    + ' the side that draws has not read', async()=>{
    for (let seed = 1; seed <= 12; seed++)
    {
        const pick = random(seed);
        const m = await machine(true, true, { bits });
        const host = (/** @type {string} */ method)=>m.run({ on: '#0', kind: 'device', method,
            args: ['out'] }, false);
        // Of the last no more than six fit under what a buffer's storages may take.
        const buffers = [400, 48, 1024, 600 << 10].slice(0, seed % 4 ? 3 : 4).map(length=>({ length, on: /** @type {string} */ (m.run({
            on: '#0', kind: 'device', method: 'CreateBuffer', args: [{ words: [length,
                D3D10_USAGE.DYNAMIC, D3D10_BIND.VERTEX_BUFFER, D3D10_CPU_ACCESS.WRITE, 0] }, 0,
            'out'] }, true).out), at: 0 }));
        const rings = ()=>m.libraries.diagnostics().direct3d10.rings[0].maps;
        const { unread } = m;
        let [waited, waits, fenced] = [0, 0, 0];
        for (let step = 0; step < 1500; step++)
        {
            const one = pick.pick(buffers);
            const discard = one.at === 0 || pick.below(5) > 0;
            const type = discard ? D3D10_MAP.WRITE_DISCARD : D3D10_MAP.WRITE_NO_OVERWRITE;
            m.run({ on: one.on, kind: 'buffer', method: 'Map', args: [type, 0, 'out'] }, false);
            const at = m.readU32(OUT);
            // With none to give, the host waits for the one it is on to be read.
            const stays = discard && at === one.at;
            waits += stays ? 1 : 0;
            stays ? assert.ok(unread.fenced > fenced, `seed ${seed} ${step}: not waited for`)
                : discard ? assert.ok(!unread.has(at), `seed ${seed} ${step}: ${at} is unread`)
                    : assert.equal(at, one.at, 'and a NO_OVERWRITE stays');
            one.at = at;
            fenced = unread.fenced;
            m.writeBytes(at, new Uint8Array(16).fill(step));
            // The side that draws is told of it as the ring is played, and reads in that order.
            unread.delete(at);
            unread.add(at);
            m.run({ on: one.on, kind: 'buffer', method: 'Unmap', args: [] }, false);
            pick.below(12) === 0 && host('IAGetPrimitiveTopology');
            waited = Math.max(waited, rings().unread);
            const reads = pick.below(20) === 0 ? pick.below(unread.size + 1) : 0;
            [...unread].slice(0, reads).forEach(storage=>unread.delete(storage));
        }
        seed % 4 || assert.ok(waits > 3, `seed ${seed}: ${waits} found none to have`);
        assert.ok(waited > 20, `seed ${seed}: ${waited} waited at the most`);
        unread.clear();
        host('IAGetPrimitiveTopology');
        assert.equal(rings().unread, 0);
        const { storages } = rings();
        for (let step = 0; step < 200; step++)
        {
            m.run({ on: buffers[0].on, kind: 'buffer', method: 'Map',
                args: [D3D10_MAP.WRITE_DISCARD, 0, 'out'] }, false);
            m.run({ on: buffers[0].on, kind: 'buffer', method: 'Unmap', args: [] }, false);
            step % 20 === 0 && host('IAGetPrimitiveTopology');
        }
        assert.equal(rings().storages, storages, 'read, they go round again');
    }
}));

WIDTHS.forEach(bits=>[undefined, rustLive].forEach(live=>test(`Direct3D 10 at ${bits} bits: the`
    + ` storages of a buffer go back with it, drawn elsewhere by ${live ? 'the core'
        : 'the JavaScript'}`, async()=>{
    const m = await machine(true, true, { bits, live });
    const create = ()=>/** @type {string} */ (m.run({ on: '#0', kind: 'device',
        method: 'CreateBuffer', args: [{ words: [400, D3D10_USAGE.DYNAMIC,
            D3D10_BIND.CONSTANT_BUFFER, D3D10_CPU_ACCESS.WRITE, 0] }, 0, 'out'] }, true).out);
    /** @param {string} on @param {string} method @param {Given[]} [args] */
    const buffer = (on, method, args = [])=>m.run({ on, kind: 'buffer', method, args }, false);
    // What the device keeps for its first buffer stays: the second's own is counted.
    buffer(create(), 'Release');
    const before = m.heap.held();
    const one = create();
    for (let map = 0; map < 100; map++)
    {
        buffer(one, 'Map', [D3D10_MAP.WRITE_DISCARD, 0, 'out']);
        buffer(one, 'Unmap');
    }
    assert.ok(m.heap.held() >= before + 64 * 400, 'a storage for most of them');
    assert.equal(buffer(one, 'Release').eax, 0);
    await idle(m.gpu);
    m.run({ on: '#0', kind: 'device', method: 'IAGetPrimitiveTopology', args: ['out'] }, false);
    assert.equal(m.heap.held(), before, 'nothing of it is left');
    assert.deepEqual(m.heap.writtenFreed(), []);
})));

/**
 * Copies as programs make them: what was written into a staging buffer moved into one that is drawn
 * from, a few vertices at a time, and the staging written over after; a dynamic one's, whole or in
 * part, and it DISCARDed after; texels of a target; and those the device makes nothing of.
 *
 * @param {(method: string, args: Given[]) => any} call  of the device or its context
 * @param {ReturnType<typeof random>} pick
 * @param {Record<'moved' | 'fixed' | 'staging' | 'drawn' | 'texels', string>} of
 * @param {(buffer: string, type: number, write: (m: { readU32: (at: number) => number,
 *     writeBytes: (at: number, bytes: Uint8Array) => void }) => void) => void} mapped
 *     maps a buffer, has it written, and unmaps it
 */
function copies(call, pick, { moved, fixed, staging, drawn, texels }, mapped){
    /** @param {number} count */
    const bytes = count=>new Uint8Array(Float32Array.from({ length: count * STRIDE / 4 },
        ()=>pick.float()).buffer);
    /** @param {number} from @param {number} to */
    const box = (from, to)=>({ words: [from * STRIDE, 0, 0, to * STRIDE, 1, 1] });
    for (let times = 1 + pick.below(4); times > 0; times--)
    {
        const count = 1 + pick.below(8);
        const from = pick.below(VERTICES - count);
        mapped(staging, D3D10_MAP.WRITE, m=>m.writeBytes(m.readU32(OUT) + from * STRIDE,
            bytes(count)));
        call('CopySubresourceRegion', [fixed, 0, pick.below(VERTICES - count) * STRIDE, 0, 0,
            staging, 0, box(from, from + count)]);
    }
    for (let times = 1 + pick.below(3); times > 0; times--)
    {
        mapped(moved, D3D10_MAP.WRITE_DISCARD, m=>m.writeBytes(m.readU32(OUT), bytes(VERTICES)));
        const some = pick.below(VERTICES - 4);
        pick.below(3) === 0 ? call('CopyResource', [fixed, moved])
            : call('CopySubresourceRegion', [fixed, 0, some * STRIDE, 0, 0, moved, 0,
                box(some, some + 4)]);
    }
    call('CopySubresourceRegion', [texels, 0, 1, 1, 0, drawn, 0, { words: [4, 4, 0, 7, 7, 1] }]);
    call('CopyResource', [pick.pick([fixed, texels]), pick.pick([0, fixed])]);
    call('CopySubresourceRegion', [fixed, 0, 0, 0, 0, staging, 0, box(4, pick.below(4))]);
}

/** The routines Direct3D 11's immediate context runs in the guest. */
const CARRIED11 = new Set(Object.values(CONTEXT_RING));

/**
 * A Direct3D 11 program drawn from a seed, through its immediate context:
 * Direct3D 10's calls under 11's interface, with 11's own arguments -- class
 * instances, viewports of floats, maps through the context.
 *
 * @param {number} seed @param {number} steps @param {boolean} guestCode
 * @param {boolean} worker @param {32 | 64} bits
 * @param {typeof rustLive} [live]  what draws elsewhere in the JavaScript's place
 * @param {MachineKind} [how]
 */
async function play11(seed, steps, guestCode, worker, bits, live, how = {}){
    const m = await machine(guestCode, worker, { eleven: true, bits, live, ...how });
    let calls = 0;
    /** The program's timestamp query. */
    let stamp = '';
    const pick = random(seed);
    /** @type {string[]} */
    const answers = [];
    let trapped = 0;
    /** Whether those are counted: a getter is the host's once after what binds behind the guest. */
    let counted = true;
    /** @type {Map<string, number>} */
    const trappedBy = new Map();
    /** @type {Set<string>} */
    const carried = new Set();
    /** Those the guest answered itself at least once. @type {Set<string>} */
    const inGuest = new Set();
    /** @param {string} on @param {string} kind @param {string} method @param {Call['args']} args */
    const call = (on, kind, method, args = [])=>{
        how.drained && ++calls % 5 === 0 && m.libraries.drainRings(1);
        const answer = m.run({ on, kind, method, args },
            method.startsWith('Create') || method === 'GetBuffer');
        const routine = kind === 'context' ? /** @type {Record<string, string>} */ (CONTEXT_RING)[
            method] : undefined;
        if (routine)
        {
            carried.add(routine);
            if (answer.traps.length === 0)
            {
                inGuest.add(routine);
            }
            if (counted && answer.traps.includes(method))
            {
                trapped++;
                trappedBy.set(method, (trappedBy.get(method) ?? 0) + 1);
            }
        }
        // Where a map puts the bytes is the device's to choose; its pitches are not.
        // And when a timestamp was taken is the clock's.
        if (method === 'GetData' && [on, args[0]].includes(stamp))
        {
            answers.push(`GetData ${answer.eax}`);
            return answer;
        }
        answers.push(method === 'Map'
            ? `Map ${answer.eax.toString(16)} ${answer.out !== 0} ${answer.upper} ${answer.out2} ${
                answer.out3}`
            : `${method} ${answer.eax.toString(16)} ${answer.out} ${answer.upper} ${answer.out2} ${
                answer.out3}`);
        return answer;
    };
    /** @param {string} method @param {Call['args']} args */
    const device = (method, args = [])=>call('#0', 'device11', method, args);
    /** @param {string} method @param {Call['args']} args */
    const context = (method, args = [])=>call('#2', 'context', method, args);
    /** @param {string} method @param {Call['args']} args @returns {string} */
    const make = (method, args)=>{
        const made = device(method, args);
        assert.ok(made.out && made.out !== 'untouched',
            `${method} made something: ${made.eax.toString(16)}`);
        return /** @type {string} */ (made.out);
    };

    const iidTexture2D = [0x6f15aaf2, 0x4e89d208, 0x9548b49a, 0x9c4fd335];
    const back = /** @type {string} */ (call('#1', 'chain', 'GetBuffer', [0,
        { words: iidTexture2D }, 'out']).out);
    const target = make('CreateRenderTargetView', [back, 0, 'out']);
    // One more, bound second, and what the stages' resources are.
    const drawn = make('CreateTexture2D', [{ words: [16, 16, 1, 1, DXGI_FORMAT.R8G8B8A8_UNORM, 1,
        0, D3D10_USAGE.DEFAULT, D3D10_BIND.RENDER_TARGET | D3D10_BIND.SHADER_RESOURCE, 0, 0] }, 0,
    'out']);
    const second = make('CreateRenderTargetView', [drawn, 0, 'out']);
    // Unbound from the stages while it is drawn into.
    const both = make('CreateShaderResourceView', [drawn, 0, 'out']);
    const texels = make('CreateTexture2D', [{ words: [4, 4, 1,
        1, DXGI_FORMAT.R8G8B8A8_UNORM, 1, 0, D3D10_USAGE.DEFAULT, D3D10_BIND.SHADER_RESOURCE, 0,
        0] }, 0, 'out']);
    const sampled = make('CreateShaderResourceView', [texels, 0, 'out']);
    const staging = make('CreateBuffer', [{ words: [VERTICES * STRIDE, D3D10_USAGE.STAGING, 0,
        D3D10_CPU_ACCESS.WRITE, 0, 0] }, 0, 'out']);
    const moved = make('CreateBuffer', [{ words: [VERTICES * STRIDE, D3D10_USAGE.DYNAMIC,
        D3D10_BIND.VERTEX_BUFFER, D3D10_CPU_ACCESS.WRITE, 0, 0] }, 0, 'out']);
    const depthTexture = make('CreateTexture2D', [{ words: [16, 16, 1, 1,
        DXGI_FORMAT.D24_UNORM_S8_UINT, 1, 0, D3D10_USAGE.DEFAULT, D3D10_BIND.DEPTH_STENCIL, 0,
        0] }, 0, 'out']);
    const depthView = make('CreateDepthStencilView', [depthTexture, 0, 'out']);
    const dynamic = make('CreateBuffer', [{ words: [VERTICES * STRIDE, D3D10_USAGE.DYNAMIC,
        D3D10_BIND.VERTEX_BUFFER, D3D10_CPU_ACCESS.WRITE, 0, 0] }, 0, 'out']);
    const fixed = make('CreateBuffer', [{ words: [VERTICES * STRIDE, D3D10_USAGE.DEFAULT,
        D3D10_BIND.VERTEX_BUFFER, 0, 0, 0] },
    { words: [{ pointer: STRUCTS + 0x200 }, 0, 0] }, 'out']);
    const indices = make('CreateBuffer', [{ words: [256, D3D10_USAGE.DEFAULT,
        D3D10_BIND.INDEX_BUFFER, 0, 0, 0] },
    { words: [{ pointer: STRUCTS + 0x200 }, 0, 0] }, 'out']);
    const constants = make('CreateBuffer', [{ words: [16, D3D10_USAGE.DYNAMIC,
        D3D10_BIND.CONSTANT_BUFFER, D3D10_CPU_ACCESS.WRITE, 0, 0] }, 0, 'out']);
    // Constants the program updates whole, as programs do every draw.
    const updated = make('CreateBuffer', [{ words: [16, D3D10_USAGE.DEFAULT,
        D3D10_BIND.CONSTANT_BUFFER, 0, 0, 0] }, 0, 'out']);
    const queries = QUERIES.map(([, kind, bytes])=>({
        name: make('CreateQuery', [{ words: [kind, 0] }, 'out']),
        bytes: kind === 4 ? 88 : bytes }));
    stamp = queries[2].name;
    const vsCode = colouredVertexShader();
    const vs = make('CreateVertexShader', [{ words: words(vsCode) }, { size: vsCode.length }, 0,
        'out']);
    const pixel = [colouredPixelShader(), constantPixelShader()].map(bytes=>make(
        'CreatePixelShader', [{ words: words(bytes) }, { size: bytes.length }, 0, 'out']));
    const layout = make('CreateInputLayout', [{ words: [
        { pointer: STRINGS }, 0, DXGI_FORMAT.R32G32B32A32_FLOAT, 0, 0, 0, 0,
        { pointer: STRINGS + 9 }, 0, DXGI_FORMAT.R32G32B32A32_FLOAT, 0, 16, 0, 0,
    ] }, 2, { words: words(vsCode) }, { size: vsCode.length }, 'out']);
    const rasterizers = [0, make('CreateRasterizerState', [{ words: [3, 1, 0, 0, 0, 0, 1, 0,
        0, 0] }, 'out'])];
    const depthStates = [0, make('CreateDepthStencilState', [{ words: [0, 1, 2, 0, 0xffff, 0, 0,
        0, 0, 0, 0, 0, 0] }, 'out'])];
    // Direct3D 11's blend description: a target's state each, ONE, ZERO, ADD.
    const blends = [0, make('CreateBlendState', [{ words: [0, 0, ...Array.from({ length: 8 },
        ()=>[0, 2, 1, 1, 2, 1, 1, 0x0f]).flat()] }, 'out'])];
    const samplers = [0, make('CreateSamplerState', [{ words: [0x15, 1, 1, 1, 0, 1, 8, 0, 0, 0,
        0, 0, floatWord(1000)] }, 'out'])];
    const vertices = ()=>words(new Uint8Array(Float32Array.from({ length: VERTICES * STRIDE / 4 },
        ()=>pick.float()).buffer));
    /** @param {string} on @param {string} kind @param {string} guid @returns {string} */
    const asked = (on, kind, guid)=>/** @type {string} */ (m.run({ on, kind,
        method: 'QueryInterface', args: [guidWords(guid), 'out'] }, true).out);
    const context1 = asked('#2', 'context', IID.ID3D11DeviceContext1);
    const deferred = make('CreateDeferredContext', [0, 'out']);
    /** The context's state that is not on it now. */
    let other = /** @type {string} */ (call(asked('#0', 'device11', IID.ID3D11Device1), 'device1',
        'CreateDeviceContextState', [0, { words: [0xb000] }, 1, D3D11_SDK_VERSION,
            guidWords(IID.ID3D11Device), 0, 'out']).out);
    const list = (/** @type {number} */ restore)=>{
        call(deferred, 'deferred', 'PSSetShader', [pick.pick(pixel), 0, 0]);
        call(deferred, 'deferred', 'PSSetConstantBuffers', [0, 1, { pointers: [updated] }]);
        const made = /** @type {string} */ (m.run({ on: deferred, kind: 'deferred',
            method: 'FinishCommandList', args: [pick.below(2), 'out'] }, true).out);
        // The deferred context's calls were the host's: what is bound is known to the guest anew.
        boundAt(context, 0, [0, 'out2']);
        context('ExecuteCommandList', [made, restore]);
        call(made, 'state', 'Release');
    };
    const behind = [
        ()=>context('ClearState'),
        ()=>list(0),
        ()=>list(1),
        ()=>{
            const { out } = m.run({ on: context1, kind: 'context1',
                method: 'SwapDeviceContextState', args: [other, 'out'] }, true);
            assert.match(String(out), /^#/);
            other = /** @type {string} */ (out);
        },
        ()=>call(context1, 'context1', 'PSSetConstantBuffers1', [0, 1, { pointers: [updated] }, 0,
            0]),
        ()=>context('OMSetRenderTargetsAndUnorderedAccessViews', [1, { pointers: [second] }, 0, 1,
            0, 0, 0]),
    ];

    const actions = {
        behind: ()=>{
            // Known to the guest before, and asked of it after, with one of its own beside.
            counted = false;
            boundAt(context, 0, [0, 'out2']);
            pick.pick(behind)();
            pick.below(2) === 0 && context('PSSetSamplers', [0, 1, { pointers: [samplers[1]] }]);
            boundAt(context, pick.below(4), [0, 'out2']);
            counted = true;
        },
        shaders: ()=>{
            // A class instance named leaves the call to the host.
            const instances = pick.below(8) === 0 ? 1 : 0;
            context('VSSetShader', [pick.pick([vs, 0]), instances ? { pointers: [0] } : 0,
                instances]);
            context('PSSetShader', [pick.pick(pixel), 0, 0]);
            context('GSSetShader', [0, 0, 0]);
            context('IASetInputLayout', [pick.pick([layout, layout, 0])]);
        },
        streams: ()=>{
            const count = pick.pick([0, 1, 2, 16, 17]);
            context('IASetVertexBuffers', [pick.below(2), count,
                pick.below(12) === 0 ? 0 : { pointers: Array.from({ length: count },
                    ()=>pick.pick([dynamic, fixed, 0])) },
                { words: Array.from({ length: count }, ()=>STRIDE) },
                { words: Array.from({ length: count }, ()=>STRIDE * pick.below(4)) }]);
            context('IASetVertexBuffers', [0, 1, { pointers: [pick.pick([dynamic, fixed])] },
                { words: [STRIDE] }, { words: [STRIDE * pick.below(4)] }]);
            context('IASetIndexBuffer', [pick.pick([indices, 0]),
                pick.pick([DXGI_FORMAT.R16_UINT, DXGI_FORMAT.R32_UINT]), 2 * pick.below(8)]);
            context('IASetPrimitiveTopology', [pick.pick([D3D10_PRIMITIVE_TOPOLOGY.TRIANGLELIST,
                D3D10_PRIMITIVE_TOPOLOGY.TRIANGLESTRIP, D3D10_PRIMITIVE_TOPOLOGY.LINELIST])]);
        },
        stages: ()=>{
            for (const stage of ['VS', 'PS', 'GS'])
            {
                const count = pick.pick([0, 1, 2, 17]);
                context(`${stage}SetConstantBuffers`, [pick.below(3), count, count > 0
                    && pick.below(10) === 0 ? 0 : { pointers: Array.from({ length: count },
                        ()=>pick.pick([constants, updated, 0])) }]);
                context(`${stage}SetSamplers`, [pick.below(3), Math.min(count, 2), { pointers:
                    Array.from({ length: Math.min(count, 2) }, ()=>pick.pick(samplers)) }]);
                // Every input resource slot a record copies (128), and one past it.
                const views = pick.pick([0, 1, 20, 128 - 2, 129]);
                context(`${stage}SetShaderResources`, [pick.below(3), views,
                    { pointers: Array.from({ length: views },
                        ()=>pick.pick([sampled, both, 0])) }]);
            }
        },
        states: ()=>{
            context('RSSetState', [pick.pick(rasterizers)]);
            context('OMSetDepthStencilState', [pick.pick(depthStates), pick.below(256)]);
            const factor = pick.below(3) === 0 ? 0 : { words: [0.5, 0.25, 1, 0].map(floatWord) };
            context('OMSetBlendState', [pick.pick(blends), factor, 0xffffffff]);
            // Viewports of floats, a half pixel in.
            const x = pick.below(4) + 0.5;
            const count = pick.pick([1, 1, 2, 17]);
            context('RSSetViewports', [count, { words: Array.from({ length: count }, ()=>[x, x,
                16 - x, 16 - x, 0, 1].map(floatWord)).flat() }]);
            context('RSSetScissorRects', [1, { words: [1, 1, 16, 16] }]);
            const targets = pick.pick([1, 2, 2, 0, 9]);
            context('OMSetRenderTargets', [targets, { pointers: [target, second, ...Array.from(
                { length: Math.max(0, targets - 2) }, ()=>0)] }, pick.pick([0, depthView])]);
        },
        map: ()=>{
            const type = pick.pick([D3D10_MAP.WRITE_DISCARD, D3D10_MAP.WRITE_NO_OVERWRITE]);
            const answer = context('Map', [dynamic, 0, type, 0, 'out']);
            const at = m.readU32(OUT);
            if (answer.eax === 0 && at !== 0)
            {
                const written = vertices();
                m.writeBytes(type === D3D10_MAP.WRITE_DISCARD ? at
                    : at + STRIDE * pick.below(VERTICES - 8), new Uint8Array(
                    new Uint32Array(type === D3D10_MAP.WRITE_DISCARD ? written
                        : written.slice(0, 64)).buffer));
            }
            context('Unmap', [dynamic, 0]);
            context('Map', [constants, 0, D3D10_MAP.WRITE_DISCARD, 0, 'out']);
            const cbAt = m.readU32(OUT);
            if (cbAt !== 0)
            {
                m.writeBytes(cbAt, new Uint8Array(Float32Array.from([pick.float(), pick.float(),
                    pick.float(), 1]).buffer));
            }
            context('Unmap', [constants, 0]);
        },
        update: ()=>{
            // Whole and with no box, which the guest carries; a box, a second
            // subresource or a texture is the host's. The source is the
            // argument area the next call writes over, so a ring that copied
            // the bytes late would draw with that call's.
            const resource = pick.pick([updated, updated, updated, fixed, depthTexture]);
            const length = resource === fixed ? VERTICES * STRIDE / 4
                : resource === depthTexture ? 16 * 16 : 4;
            // Direct3D takes no part of a depth texture.
            const box = pick.below(5) === 0 && resource !== depthTexture
                ? { words: [0, 0, 0, 8, 1, 1] } : 0;
            context('UpdateSubresource', [resource, pick.below(6) === 0 ? 1 : 0, box,
                { words: Array.from({ length }, ()=>floatWord(pick.float())) },
                16 * pick.below(2), 0]);
        },
        draw: ()=>{
            if (pick.below(4) !== 0)
            {
                bindWhole(context, { vs, ps: pick.pick(pixel), layout,
                    vertices: pick.pick([dynamic, fixed]), indices, target,
                    viewport: [0, 0, 16, 16, 0, 1].map(floatWord) }, [0, 0]);
            }
            const count = 3 * (1 + pick.below(4));
            const start = pick.below(VERTICES - count);
            context('Draw', [count, start]);
            context('DrawIndexed', [count, pick.below(8), pick.below(8)]);
            context('DrawInstanced', [count, 1 + pick.below(2), start, 0]);
            context('DrawIndexedInstanced', [count, 1 + pick.below(2), pick.below(8),
                pick.below(8), 0]);
        },
        clear: ()=>{
            context('ClearRenderTargetView', [target, { words: [pick.float(), pick.float(),
                pick.float(), 1].map(floatWord) }]);
            context('ClearDepthStencilView', [depthView, 1 + pick.below(3),
                { float: pick.float() }, pick.below(0x200)]);
        },
        read: ()=>{
            context('IAGetVertexBuffers', [0, 1, 'out', 'out2', 'out3']);
            // Past the first of each array too, which no draw here reads.
            for (const start of [0, 3])
            {
                boundAt(context, start, [0, 'out2']);
            }
            context('IAGetIndexBuffer', ['out', 'out2', 'out3']);
            context('PSGetShader', ['out', 0, 0]);
            context('RSGetViewports', [{ words: [1] }, 'out']);
            context('OMGetRenderTargets', [2, 'out', 'out3']);
            context('IAGetPrimitiveTopology', ['out']);
        },
        apart: ()=>askApart(call, pick, { device: 'device11', kept: 'buffer11',
            setters: ['#2', 'context'],
            named: [dynamic, fixed, constants, updated], samplers,
            samplerWords: [0x15, 1, 1, 1, 0, 1, 8, 0, 0, 0, 0, 0, floatWord(1000)],
            bufferWords: [16, D3D10_USAGE.DEFAULT, D3D10_BIND.CONSTANT_BUFFER, 0, 0, 0] }),
        copies: ()=>copies(context, pick, { moved, fixed, staging, drawn, texels },
            (on, type, write)=>{
                context('Map', [on, 0, type, 0, 'out']);
                write(m);
                context('Unmap', [on, 0]);
            }),
        queries: ()=>askQueries(pick, queries, (method, name)=>context(method, [name]),
            (name, bytes, flags)=>context('GetData', [name, 'out', bytes, flags])),
        present: ()=>{
            call('#1', 'chain', 'Present', [0, 0]);
        },
    };
    const names = /** @type {(keyof typeof actions)[]} */ (Object.keys(actions));
    for (let step = 0; step < steps; step++)
    {
        actions[pick.pick(names)]();
    }
    // Every call the ring carries at least once, whatever was drawn from the seed.
    carryAll(context, queries.map(({ name })=>name), { sampled, updated },
        (method, name)=>context(method, [name]));
    boundAt(context, 0, [0, 'out2']);
    call('#1', 'chain', 'Present', [0, 0]);
    await idle(m.gpu);
    return { answers, reads: m.reads, drawn: clearsAsSeen()(m.drawn()),
        trapped, trappedBy, carried, inGuest };
}

for (const [bits, seed] of WIDTHS.flatMap(width=>[1, 2, 3, 5].map(
    one=>/** @type {const} */ ([width, one]))))
{
    test(`Direct3D 11 at ${bits} bits: the GPU is given what it would be with every call of the`
        + ' immediate context a trap, through the device\'s command ring and drawn elsewhere, '
        + `seed ${seed}`,
    async()=>{
        const traps = await play11(seed, 120, false, false, bits);
        const ring = await play11(seed, 120, true, false, bits, undefined,
            { ringBytes: COMMAND_RING_BYTES });
        // Whether a query's work was sent yet, asked with no flush, is that side's to say.
        const apart = await play11(seed, 120, false, true, bits);
        const elsewhere = await play11(seed, 120, true, true, bits, undefined, { drained: true });
        const byCore = await play11(seed, 120, true, true, bits, rustLive);
        const draws = traps.reads.filter(line=>line.includes('draw')).length;
        assert.ok(draws >= LEAST_DRAWS, `the GPU drew ${draws} times`);
        assert.deepEqual([...CARRIED11].filter(name=>!traps.carried.has(name)), [],
            'every call the ring carries is in the program');
        // One left to the host each time would answer alike, and carry nothing.
        assert.deepEqual([...CARRIED11].filter(name=>!ring.inGuest.has(name)), [],
            'each is answered in the guest');
        assert.ok(traps.trapped > 200, 'every call trapped without guest code');
        // Each getter is the host's once after what binds behind the guest, in whatever step.
        const carriedLess = [...ring.trappedBy].reduce((sum, [name, count])=>
            (/^[A-Z]+Get/.test(name) ? sum : sum + count), 0);
        assert.ok(ring.trapped < traps.trapped / 3 && carriedLess < traps.trapped / 8,
            `the ring carried the calls (${ring.trapped} of ${traps.trapped} trapped: ${
                JSON.stringify([...ring.trappedBy])})`);
        assert.deepEqual(ring.answers, traps.answers, 'every answer, through the ring');
        assert.deepEqual(ring.reads, traps.reads, 'what every draw read, through the ring');
        assert.deepEqual(elsewhere.answers, apart.answers, 'every answer, drawn elsewhere');
        assert.deepEqual(elsewhere.reads, traps.reads, 'what every draw read, drawn elsewhere');
        assert.deepEqual(byCore.answers, apart.answers, 'every answer, drawn by the core');
        byCore.drawn.forEach((one, at)=>assert.deepEqual(one, traps.drawn[at],
            `${at}: what every draw read, drawn by the core`));
        assert.equal(byCore.drawn.length, traps.drawn.length);
    });
}

for (const bits of WIDTHS)
{
    test(`Direct3D 11 at ${bits} bits: a call that meets nothing the ring's records do leaves them`
        + ' unplayed', async()=>{
        const m = await machine(true, false, { eleven: true, bits });
        const syncs = ()=>m.libraries.diagnostics().direct3d10.rings[0].syncs;
        /** @param {string} on @param {string} kind @param {string} method @param {Given[]} args */
        const call = (on, kind, method, args)=>m.run({ on, kind, method, args },
            method.startsWith('Create'));
        const desc = { words: [16, D3D10_USAGE.DEFAULT, D3D10_BIND.CONSTANT_BUFFER, 0, 0, 0] };
        const made = /** @type {string} */ (call('#0', 'device11', 'CreateBuffer',
            [desc, 0, 'out']).out);
        const guid = { words: [1, 2, 3, 4] };
        call('#2', 'context', 'PSSetConstantBuffers', [0, 1, { pointers: [made] }]);
        const before = syncs();
        call('#0', 'device11', 'CreateBuffer', [desc, 0, 'out']);
        call(made, 'buffer11', 'SetPrivateData', [guid, 4, { words: [7] }]);
        assert.equal(call(made, 'buffer11', 'GetPrivateData', [guid, { words: [4] }, 'out']).out,
            7);
        call(made, 'buffer11', 'GetDesc', ['out']);
        call('#0', 'device11', 'CheckFormatSupport', [DXGI_FORMAT.R8G8B8A8_UNORM, 'out']);
        assert.equal(syncs(), before);
        assert.equal(call('#2', 'context', 'PSGetConstantBuffers', [0, 1, 'out']).out, made);
        assert.equal(syncs(), before, 'what is bound is answered in the guest');
        call('#2', 'context', 'ClearState', []);
        assert.ok(syncs() > before, 'and one that changes the bindings plays them');
        assert.equal(call('#2', 'context', 'PSGetConstantBuffers', [0, 1, 'out']).out, 0);
        // What a report says of whose time a host call's was, and of the maps that came to it.
        const said = m.libraries.diagnostics().direct3d10;
        assert.deepEqual(Object.keys(said.playedFor).sort(),
            ['ClearState', 'PSGetConstantBuffers']);
        assert.equal(said.playedFor.PSGetConstantBuffers.calls, 1);
        assert.deepEqual(said.hostMaps, {});
        const staging = /** @type {string} */ (call('#0', 'device11', 'CreateBuffer',
            [{ words: [64, D3D10_USAGE.STAGING, 0, D3D10_CPU_ACCESS.WRITE, 0, 0] }, 0,
                'out']).out);
        call('#2', 'context', 'Map', [staging, 0, D3D10_MAP.WRITE, 0, 'out']);
        assert.deepEqual(m.libraries.diagnostics().direct3d10.hostMaps,
            { 'buffer staging WRITE': { maps: 1, bytes: 64 } });
    });
}

for (const [bits, eleven] of WIDTHS.flatMap(width=>[false, true].map(one=>
    /** @type {const} */ ([width, one]))))
{
    test(`Direct3D ${eleven ? 11 : 10} at ${bits} bits: more than a ring of records with no call`
        + ' of the host\'s between, and what is bound is what was set last', async()=>{
        const runs = [];
        for (const [guestCode, worker] of [[false, false], [true, false], [true, true]])
        {
            const m = await machine(guestCode, worker, { eleven, bits, live: rustLive });
            const on = eleven ? /** @type {const} */ (['#2', 'context'])
                : /** @type {const} */ (['#0', 'device']);
            /** @param {string} method @param {Given[]} args */
            const call = (method, args)=>m.run({ on: on[0], kind: on[1], method, args });
            let crossed = 0;
            // 36 bytes of record each, a ring and a quarter of them.
            const sets = Math.ceil(D3D10_RING_BYTES * 1.25 / 36);
            for (let k = 0; k < sets; k++)
            {
                crossed += call('OMSetBlendState', [0, { words: [k, k, k, k].map(one=>
                    floatWord(one / sets)) }, k]).traps.length;
            }
            const bound = call('OMGetBlendState', ['out', 0, 'out2']);
            runs.push(`${bound.out} ${bound.out2}`);
            if (guestCode)
            {
                const [{ syncs }] = m.libraries.diagnostics().direct3d10.rings;
                assert.ok(crossed <= 2, `${crossed} of ${sets} crossed, ${syncs} plays`);
            }
        }
        assert.deepEqual(runs.slice(1), [runs[0], runs[0]]);
    });
}
