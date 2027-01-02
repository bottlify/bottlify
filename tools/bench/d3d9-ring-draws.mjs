#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a Direct3D 9 frame costs the engine's thread, which records it, and the graphics
 * worker, which plays it, in bytes allocated and in time: the device's command ring
 * (`d3d9/commands.js`) recorded (`remote/direct3d.js`), shipped through the root's rings in
 * the run's memory (`remote/channel.js`) and played on a device that draws (`replay.js`),
 * on the fake GPU, both sides in this thread. A frame is a scene of `--draws` draws from
 * seeded choices: most through a vertex and a pixel shader (constants, a texture, a model's
 * buffers, a blend on or off), some fixed-function (a world matrix, a stage's state), some
 * from a dynamic buffer the frame rewrites under DISCARD; one texture is written again each
 * frame through its lock, as a streamed one is. The ring is read where the game's is, in
 * guest memory, `--batch` draws a run.
 *
 *   node tools/bench/d3d9-ring-draws.mjs [--draws 600] [--batch 64] [--frames 60] [--warm 12]
 *       [--runs 1] [--sites 12] [--seed 1] [--mode remote|direct] [--cases <n>] [--put-out]
 *       [--digest [--dump <dir>]] [--profile <file>] [--capture <file>]
 *       [--stream mixed|shader|states|still|appended] [--floor] [--makes <n>] [--rust] [--asks]
 *       [--decals] [--whole] [--one-by-one]
 *
 * Prints, a line a run, the engine's and the worker's time a frame (the median over the
 * frames after `--warm`; the worker's is the time spent in the receiver's takes, its replay
 * what the frame takes after its last one until the device is idle - the draws recorded
 * played onto the device, which no take holds -, the engine's the time in the device's calls
 * less the takes made in them, and not what the bench spends writing the ring); then a
 * run more under V8's sampling heap profiler, garbage included, for the bytes a frame and a
 * draw each side allocates (`side-allocations.mjs`), and the `--sites` functions that
 * allocate most a side; a line says whether each is told apart from its caller, as it is under
 * node's --no-turbo-inlining --no-maglev-inlining. `--cases` adds to a frame, through the ring as
 * a program's go, that many draws of the kinds the renderer takes apart or puts together itself:
 * strips and fans, points and wireframe, user pointers, one shader without the other, fog under a
 * shader, a further stream, and a texture written between two draws of the frame.
 * `--digest` prints instead a hash of everything each frame asked of
 * the GPU, with the fake GPU keeping its log. The calls after the first frame agree
 * for a direct run and a remote one of the same seed (`d3d9-ring-replay.itest.js`).
 * `--put-out` has every frame of the program's memory no lend holds out as the worker plays, as
 * a full bottle puts them out, and fails where the worker finds bytes nowhere.
 * `--makes` adds to a frame that many draws, each from a vertex buffer made for it, filled through
 * its lock and let go of a frame later.
 * `--whole` has the engine play every record of the ring, none of them taken by the walk in Rust
 * (`remote/ring-walk.js`); `--one-by-one` looks each object a record names up by itself
 * (`seam/ring-names.js`). `--rust` has the worker play on the core in Rust (`d3d9-core`).
 * `--asks` prints instead what a frame after the warm ones asks of the GPU, by call, the median
 * over them: both cores of one stream side by side say which cuts passes, uploads in pieces or
 * makes groups anew. `--capture` writes instead what the worker was sent, the frames after the
 * warm ones marked, for `tools/read/graphics-replay.mjs`. `--stream` takes another frame:
 * `shader`, every draw through the shaders; `states`, each with six states more, a second texture
 * and twenty registers of constants, as a game's; `still`, three draws of four asking for what the
 * one before had; `appended`, each of vertices and indices the program put after the last draw's
 * in two dynamic buffers before the run, and each line then says how many pieces of them a frame
 * lent. `--floor` says, for one of the first three, the worker's time a draw beside the least the
 * same calls cost (`lib/plain-draws.mjs`), and fails where the two ask the device for different
 * things.
 */

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { commitHere } from '../lib/commit.mjs';
import { pieceFile } from '../lib/piece-file.mjs';
import { countingPass, createPlainDraws, differencesOf } from '../lib/plain-draws.mjs';
import { MARKS, allocatedBySide, createMarks } from '../lib/side-allocations.mjs';

const graphics = new URL('../../modules/core/src/layers/graphics/', import.meta.url);
const inGraphics = (/** @type {string} */ path)=>new URL(path, graphics).href;
const { createDirect3D9 } = await import(inGraphics('d3d9/device.js'));
const { createRenderer: direct3dRenderer } = await import(inGraphics('d3d8/render.js'));
const { D3D9_COMMANDS, commandSlot } = await import(inGraphics('d3d9/commands.js'));
const { createRingNames } = await import(inGraphics('seam/ring-names.js'));
const { D3DDECLTYPE, D3DDECLUSAGE } = await import(inGraphics('d3d9/declaration.js'));
const { D3DCULL, D3DFMT, D3DPOOL, D3DRS, D3DSWAPEFFECT, D3DUSAGE, D3D_OK } =
    await import(inGraphics('d3d9/constants.js'));
const { indexedBytes } = await import(inGraphics('d3d8/commands.js'));
const { D3DCLEAR, D3DCMP, D3DFILL, D3DFMT_INDEX, D3DFOG, D3DLOCK, D3DPT, D3DTADDRESS, D3DTEXF,
    D3DTS, D3DTSS } =
    await import(inGraphics('d3d8/constants.js'));
const { createBackend } = await import(inGraphics('webgpu/backend.js'));
const { createFakeDevice } = await import(inGraphics('webgpu/internal/fake-device.fixture.js'));
const { readsOf } = await import(inGraphics('webgpu/internal/draws-read.fixture.js'));
const { FVF } = await import(inGraphics('webgpu/internal/vertexformat.js'));
const { createCapture } = await import(inGraphics('remote/capture.js'));
const { createReceiver, createSender } = await import(inGraphics('remote/channel.js'));
const { lendPlay, lendTally } = await import(inGraphics('remote/lend-tally.js'));
const { placeRings } = await import(inGraphics('remote/ring.js'));
const { ringWalks } = await import(inGraphics('remote/ring-walk.js'));
const { playedDirect3D, recordedDirect3D } = await import(inGraphics('remote/direct3d.js'));
const { sharedGuest } = await import(inGraphics('remote/lending.fixture.js'));
const { random } = await import(inGraphics('remote/played-fixtures.js'));
const { testCache } = await import(inGraphics('../cache/testing.fixture.js'));
const { GuestSpan } = await import(inGraphics('internal/guest-span.js'));

const args = process.argv.slice(2);
/** @param {string} name @param {string} fallback */
const flag = (name, fallback)=>(args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const draws = Number(flag('--draws', '600'));
const batch = Number(flag('--batch', '64'));
const frames = Number(flag('--frames', '60'));
const warm = Number(flag('--warm', '12'));
const runs = Number(flag('--runs', '1'));
const topSites = Number(flag('--sites', '12'));
const seed = Number(flag('--seed', '1'));
const remote = flag('--mode', 'remote') === 'remote';
const putOut = args.includes('--put-out');
const cases = Number(flag('--cases', '0'));
const makes = Number(flag('--makes', '0'));
const digest = args.includes('--digest');
/** Where `--digest` writes each frame's calls as the text it hashed, to compare two runs. */
const dump = flag('--dump', '');
const captureOut = flag('--capture', '');
const stream = flag('--stream', 'mixed');
if (!['mixed', 'shader', 'states', 'still', 'appended'].includes(stream))
{
    throw new Error(`--stream ${stream}: mixed, shader, states, still or appended`);
}
const floor = args.includes('--floor');
const rust = args.includes('--rust');
const { rustTwin } = rust ? await import(inGraphics('d3d9-core/live/twin.fixture.mjs'))
    : { rustTwin: null };
/** Every third draw has a depth bias, half of those a slope too, as what lies on a wall has. */
const decals = args.includes('--decals');
const asks = args.includes('--asks');
/** The engine plays every record of the ring itself, none taken by the walk in Rust. */
const whole = args.includes('--whole');
const oneByOne = args.includes('--one-by-one');
if (rust && (floor || !remote))
{
    throw new Error('--rust is a worker\'s renderer: --mode remote, no --floor');
}
if (floor && (stream === 'mixed' || stream === 'appended' || cases > 0 || !remote))
{
    throw new Error('--floor plays draws by shader alone: --stream shader, states or still,'
        + ' no --cases, --mode remote');
}
if (captureOut !== '' && !remote)
{
    throw new Error('--capture writes down what a worker is sent: --mode remote');
}
if (!(frames > warm))
{
    throw new Error(`--frames ${frames} --warm ${warm}: more frames than warm ones`);
}
if (!(Number.isInteger(batch) && batch > 0))
{
    throw new Error(`--batch ${batch}: a run holds at least one draw`);
}

/** D3DSAMPLERSTATETYPE. */
const D3DSAMP = { ADDRESSU: 1, MAGFILTER: 5, MINFILTER: 6 };

const CACHE_BYTES = 128 << 20;
const MODELS = 8;
const VERTICES = 1024;
const STRIDE = 20;
const INDICES = 3000;
const TEXTURES = 12;
const TEXTURE_SIZE = 64;
const DYNAMIC_BYTES = 64 << 10;
/** The vertices a dynamic draw declares and its indices reach, from its stream's offset. */
const DYNAMIC_VERTICES = 256;
/** What a draw of the `appended` stream has of its own: vertices, and indices of them. */
const OWN_VERTICES = 24;
const OWN_INDICES = 36;
/** How many offsets dynamic draws read the buffer from, and how far apart, in vertices. */
const DYNAMIC_OFFSETS = 64;
const DYNAMIC_STEP = 8;
if ((DYNAMIC_OFFSETS - 1) * DYNAMIC_STEP + DYNAMIC_VERTICES > DYNAMIC_BYTES / STRIDE)
{
    throw new Error('a dynamic draw would read past its buffer');
}

/**
 * vs_2_0: dcl_position v0, dcl_texcoord v1, m4x4 oPos, v0, c0, mov oT0, v1.
 * ps_2_0: dcl t0.xy, dcl_2d s0, texld r0, t0, s0, mul r0, r0, c0, mov oC0, r0.
 */
const VERTEX_SHADER = [0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000, 0x0200001f, 0x80000005,
    0x900f0001, 0x03000014, 0xc00f0000, 0x90e40000, 0xa0e40000, 0x02000001, 0xe00f0000,
    0x90e40001, 0x0000ffff];
const PIXEL_SHADER = [0xffff0200, 0x0200001f, 0x80000000, 0xb0030000, 0x0200001f, 0x90000000,
    0xa00f0800, 0x03000042, 0x800f0000, 0xb0e40000, 0xa0e40800, 0x03000005, 0x800f0000,
    0x80e40000, 0xa0e40000, 0x02000001, 0x800f0800, 0x80e40000, 0x0000ffff];

const bits = new DataView(new ArrayBuffer(4));
/** @param {number} value */
const floatBits = value=>{
    bits.setFloat32(0, value, true);
    return bits.getUint32(0, true);
};

/** Where each side's work begins and ends in a profile. */
const marks = createMarks();

/** GPUBufferUsage.INDEX and VERTEX. */
const DRAWN_FROM = 0x10 | 0x20;
/** Whether a call is none that fills what draws read: that is told by what they read of it, as what
 * none reads may be sent later, or never. @param {any} call */
const notWritten = call=>(((call.op === 'writeBuffer' ? call.buffer
    : call.op === 'copyBufferToBuffer' ? call.destination : null)?.descriptor?.usage ?? 0)
    & DRAWN_FROM) === 0;
/** The calls a frame is told by: what fills the buffers draws read left out, and the encoder of
 * copies to them alone. @param {any[]} calls */
const toldBy = calls=>{
    const copies = new Set(calls.filter(call=>call.op === 'createCommandEncoder'
        && call.descriptor?.label === 'carries').map(call=>call.encoder));
    const finished = new Set(calls.filter(call=>call.op === 'finish' && copies.has(call.encoder))
        .map(call=>call.buffer));
    return calls.filter(call=>notWritten(call) && !copies.has(call.encoder)).map(call=>(
        call.op === 'submit' ? { ...call, buffers: call.buffers.filter((/** @type {any} */ one)=>
            !finished.has(one)) } : call));
};
/** Writes beside each submit what its draws read. @param {any} gpu */
function noteReads(gpu){
    /** @type {any[]} */
    const drawn = [];
    const { createBuffer } = gpu.device;
    gpu.device.createBuffer = (/** @type {any} */ descriptor)=>{
        const made = createBuffer(descriptor);
        (descriptor.usage & DRAWN_FROM) !== 0 && drawn.push(made);
        return made;
    };
    const reads = readsOf(gpu);
    const { submit } = gpu.queue;
    gpu.queue.submit = (/** @type {any[]} */ buffers)=>{
        submit(buffers);
        gpu.calls.push({ op: 'reads', bytes: reads(drawn.filter(one=>!one.destroyed))
            .map((/** @type {any} */ { bytes })=>bytes)
            .filter((/** @type {Uint8Array} */ bytes)=>bytes.some(byte=>byte !== 0)) });
    };
}

/**
 * What a GPU call log says, as text a hash is taken of: objects by their id, views by
 * their bytes.
 * @param {any} value @param {{ last: number, start: number, met: Map<string, string> }} ids
 * @param {number} [depth]
 * @returns {any}
 */
function plain(value, ids, depth = 0){
    if (value === null || typeof value !== 'object')
    {
        return value;
    }
    if (ArrayBuffer.isView(value))
    {
        return createHash('sha256').update(new Uint8Array(value.buffer, value.byteOffset,
            value.byteLength)).digest('hex').slice(0, 16);
    }
    if (typeof value.id === 'string' && typeof value.kind === 'string' && depth > 0)
    {
        const number = Number(value.id.slice(value.kind.length + 1));
        if (number >= ids.start)
        {
            // By the order they are met in: a copy left out (`told`) has numbers of its own.
            const known = ids.met.get(value.id) ?? `${value.kind}+${ids.met.size}`;
            ids.met.set(value.id, known);
            return known;
        }
        if (number > ids.last)
        {
            ids.last = number;
        }
        return value.id;
    }
    if (depth > 6)
    {
        return '...';
    }
    if (Array.isArray(value))
    {
        return value.map(item=>plain(item, ids, depth + 1));
    }
    /** @type {Record<string, any>} */
    const out = {};
    for (const key of Object.keys(value).sort())
    {
        if (typeof value[key] !== 'function')
        {
            out[key] = plain(value[key], ids, depth + 1);
        }
    }
    return out;
}

/**
 * One run: the engine's and the worker's ms a frame; profiled, the frames after the warm
 * ones are sampled; with `--digest`, each frame's GPU calls hashed.
 * @param {Session | null} [profiler]
 * @param {ReturnType<typeof createCapture> | null} [capture]  what the worker is sent is written to
 * @param {{ runs: Int32Array[], pointers: number[], calls: any[] } | null} [kept]  the last
 *     frame's ring by its runs, the objects it names and what the GPU was asked in it
 */
async function run(profiler = null, capture = null, kept = null){
    const next = random(seed);
    const shared = await sharedGuest({ ramBytes: 32 << 20, cacheBytes: CACHE_BYTES, putOut,
        unread: (/** @type {string} */ detail)=>{
            throw new Error(detail);
        } });
    const cache = await testCache({ budget: CACHE_BYTES - (16 << 20), segmentBytes: 16 << 20,
        memory: shared.run.arena });
    const bytes = shared.ram;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    let heap = 16 << 20;
    /** @type {Map<number, number>} */
    const sizes = new Map();
    /** @type {Map<number, number[]>} */
    const freed = new Map();
    const gpu = createFakeDevice({ quiet: !digest && !kept && !asks });
    digest && noteReads(gpu);
    /** Bytes of the buffers not destroyed, and of the textures by their texels. */
    const held = { buffers: 0, buffersMost: 0, textures: 0 };
    if (asks)
    {
        const { createBuffer, createTexture } = gpu.device;
        /** @param {any} made @param {'buffers' | 'textures'} kind @param {number} size */
        const count = (made, kind, size)=>{
            held[kind] += size;
            held.buffersMost = Math.max(held.buffersMost, held.buffers);
            const { destroy } = made;
            made.destroy = ()=>{
                held[kind] -= made.destroyed ? 0 : size;
                destroy.call(made);
            };
            return made;
        };
        gpu.device.createBuffer = (/** @type {any} */ given)=>
            count(createBuffer(given), 'buffers', given.size);
        gpu.device.createTexture = (/** @type {any} */ given)=>{
            const [width, height] = Array.isArray(given.size) ? given.size
                : [given.size.width, given.size.height];
            return count(createTexture(given), 'textures', width * height * 4);
        };
    }
    const backend = createBackend({ scratches: (/** @type {string} */ name)=>
        cache.api.scratch(name), device: gpu.device, queue: gpu.queue, presentTo: ()=>{},
    now: ()=>0 });
    const services = {
        texelCache: cache.api.owner('texels'),
        scratches: (/** @type {string} */ name)=>cache.api.scratch(name),
        holds: (/** @type {string} */ name, /** @type {number} */ length)=>
            cache.api.hold(name, length),
        backend, direct3dRenderer,
        guest: shared.guest,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler',
            id: `sampler-${JSON.stringify(descriptor)}`, descriptor }),
        allocate: (/** @type {number} */ length)=>{
            // A block given back is the next of its size, as a heap's.
            const size = (length + 0xff) & ~0xff;
            const back = freed.get(size)?.pop();
            const at = back ?? heap;
            heap += back === undefined ? size : 0;
            sizes.set(at, size);
            return at;
        },
        free: (/** @type {number} */ address)=>{
            const size = /** @type {number} */ (sizes.get(address));
            freed.has(size) || freed.set(size, []);
            /** @type {number[]} */ (freed.get(size)).push(address);
        },
    };
    let workerMs = 0;
    let engineTotal = 0;
    /** The engine's work, marked and timed. @template T @param {() => T} work @returns {T} */
    const onEngine = work=>{
        const t0 = performance.now();
        const worker0 = workerMs;
        const answer = marks.side('engine', work);
        engineTotal += performance.now() - t0 - (workerMs - worker0);
        return answer;
    };
    /** @type {(() => void) | null} */
    let take = null;
    /** @type {(() => void)[]} */
    const ends = [];
    /** @type {any} */
    let d3d;
    if (remote)
    {
        const rings = placeRings(shared.run);
        let captured = 0;
        const { borrower } = shared;
        borrower.reading = capture
            ? (/** @type {any} */ inPlace)=>capture.reading(()=>captured, inPlace) : undefined;
        const given = { ...services, borrower, writeBack: shared.raw.setBytes };
        const played = rustTwin ? rustTwin({ ...given,
            gpuDevice: Object.assign(gpu.device, { queue: gpu.queue }) })
            : playedDirect3D(createDirect3D9, given);
        captured = capture?.root({ api: 'd3d9', options: {}, lending: true,
            memory: bytes.length }) ?? 0;
        const receiver = createReceiver({ played, rings, run: shared.run,
            seen: (/** @type {ArrayBufferLike} */ buffer, /** @type {number} */ start,
                /** @type {number} */ length)=>capture?.calls(captured, buffer, length, start) });
        take = ()=>{
            const t0 = performance.now();
            marks.side('worker', ()=>receiver.take());
            workerMs += performance.now() - t0;
        };
        const sender = createSender({ rings, run: shared.run, lending: shared.lent,
            whileFull: ()=>take?.(),
            on: { divergence: (/** @type {any} */ _, /** @type {string} */ detail)=>{
                throw new Error(detail);
            } } });
        ends.push(()=>{
            sender.close();
            receiver.close();
            shared.borrower.close();
        });
        // The engine's write watch, as a run gives it: a static index buffer's ranges are
        // kept by it, and a draw from a dynamic buffer sends only the vertices they name.
        d3d = recordedDirect3D(createDirect3D9, { ...services, holdPages: shared.holdPages,
            walkRoom: whole ? undefined : ringWalks(shared.run).root().room,
            watchWrites: shared.watchWrites }, sender);
    }
    else
    {
        d3d = createDirect3D9(services);
    }
    /** @param {number} hr @param {string} what */
    const ok = (hr, what)=>{
        if (hr !== D3D_OK)
        {
            throw new Error(`${what} answered 0x${(hr >>> 0).toString(16)}`);
        }
    };
    /** @type {{ device?: any }} */
    const made = {};
    ok(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 640, backBufferHeight: 480, backBufferFormat: D3DFMT.X8R8G8B8,
        enableAutoDepthStencil: true, autoDepthStencilFormat: D3DFMT.D24S8 }, made),
    'CreateDevice');
    const device = made.device;
    /** Each object the ring names, by the pointer the program would hold it at. */
    const byPointer = new Map();
    /** @param {any} object */
    const pointerOf = object=>{
        const pointer = 0x7f000000 + byPointer.size * 16;
        byPointer.set(pointer, object);
        return pointer;
    };
    /** @param {number} address @param {number} length */
    const writing = (address, length)=>shared.writing(address, length);
    /** @param {any} resource @param {(at: number) => void} fill @param {number} flags */
    const lockAndFill = (resource, fill, flags = 0)=>{
        /** @type {{ pBits?: number }} */
        const locked = {};
        ok(resource.Lock(0, 0, locked, flags), 'Lock');
        fill(/** @type {number} */ (locked.pBits));
        ok(resource.Unlock(), 'Unlock');
    };
    /** @param {any} texture @param {number} value @param {number} rows */
    const writeTexture = (texture, value, rows)=>{
        /** @type {{ pBits?: number, Pitch?: number }} */
        const rect = {};
        ok(texture.LockRect(0, rect, null, 0), 'LockRect');
        const at = /** @type {number} */ (rect.pBits);
        writing(at, rows * TEXTURE_SIZE * 4);
        for (let k = 0; k < rows * TEXTURE_SIZE; k++)
        {
            view.setUint32(at + k * 4, (value + k * 2654435761) >>> 0, true);
        }
        ok(texture.UnlockRect(0), 'UnlockRect');
    };

    /** @type {{ shader?: any }} */
    const vs = {};
    ok(device.CreateVertexShader(VERTEX_SHADER, vs), 'CreateVertexShader');
    /** @type {{ shader?: any }} */
    const ps = {};
    ok(device.CreatePixelShader(PIXEL_SHADER, ps), 'CreatePixelShader');
    /** @type {{ declaration?: any }} */
    const declared = {};
    ok(device.CreateVertexDeclaration([
        { Stream: 0, Offset: 0, Type: D3DDECLTYPE.FLOAT3, Method: 0,
            Usage: D3DDECLUSAGE.POSITION, UsageIndex: 0 },
        { Stream: 0, Offset: 12, Type: D3DDECLTYPE.FLOAT2, Method: 0,
            Usage: D3DDECLUSAGE.TEXCOORD, UsageIndex: 0 },
    ], declared), 'CreateVertexDeclaration');
    const shader = { vs: pointerOf(vs.shader), ps: pointerOf(ps.shader),
        declaration: pointerOf(declared.declaration) };
    /** @type {number[]} */
    const vertexBuffers = [];
    /** @type {number[]} */
    const indexBuffers = [];
    for (let m = 0; m < MODELS; m++)
    {
        /** @type {{ buffer?: any }} */
        const vertices = {};
        ok(device.CreateVertexBuffer(VERTICES * STRIDE, D3DUSAGE.WRITEONLY, 0, D3DPOOL.MANAGED,
            vertices), 'CreateVertexBuffer');
        lockAndFill(vertices.buffer, at=>{
            writing(at, VERTICES * STRIDE);
            for (let k = 0; k < VERTICES * STRIDE; k += 4)
            {
                view.setFloat32(at + k, next.float(), true);
            }
        });
        vertexBuffers.push(pointerOf(vertices.buffer));
        /** @type {{ buffer?: any }} */
        const indices = {};
        ok(device.CreateIndexBuffer(INDICES * 2, D3DUSAGE.WRITEONLY, D3DFMT_INDEX.INDEX16,
            D3DPOOL.MANAGED, indices), 'CreateIndexBuffer');
        lockAndFill(indices.buffer, at=>{
            writing(at, INDICES * 2);
            for (let k = 0; k < INDICES; k++)
            {
                view.setUint16(at + k * 2, next.below(VERTICES), true);
            }
        });
        indexBuffers.push(pointerOf(indices.buffer));
    }
    // A dynamic draw's indices stay within the vertices it declares, as Direct3D asks.
    /** @type {{ buffer?: any }} */
    const dynamicIndices = {};
    ok(device.CreateIndexBuffer(INDICES * 2, D3DUSAGE.WRITEONLY, D3DFMT_INDEX.INDEX16,
        D3DPOOL.MANAGED, dynamicIndices), 'CreateIndexBuffer');
    lockAndFill(dynamicIndices.buffer, at=>{
        writing(at, INDICES * 2);
        for (let k = 0; k < INDICES; k++)
        {
            view.setUint16(at + k * 2, next.below(DYNAMIC_VERTICES), true);
        }
    });
    const dynamicIndexPointer = pointerOf(dynamicIndices.buffer);
    /** @type {{ buffer?: any }} */
    const dynamicMade = {};
    ok(device.CreateVertexBuffer(DYNAMIC_BYTES, D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY, 0,
        D3DPOOL.DEFAULT, dynamicMade), 'CreateVertexBuffer');
    const dynamic = dynamicMade.buffer;
    const dynamicPointer = pointerOf(dynamic);
    /** The two buffers the `appended` stream fills, a part a run. @type {any[]} */
    const appended = [];
    if (stream === 'appended')
    {
        /** @type {{ buffer?: any }} */
        const ownVertices = {};
        ok(device.CreateVertexBuffer(draws * OWN_VERTICES * STRIDE,
            D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY, 0, D3DPOOL.DEFAULT, ownVertices),
        'CreateVertexBuffer');
        /** @type {{ buffer?: any }} */
        const ownIndices = {};
        ok(device.CreateIndexBuffer(draws * OWN_INDICES * 2,
            D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY, D3DFMT_INDEX.INDEX16, D3DPOOL.DEFAULT,
            ownIndices), 'CreateIndexBuffer');
        appended.push(ownVertices.buffer, ownIndices.buffer);
    }
    const appendedPointers = appended.map(pointerOf);
    /** Where the program writes each of them this frame. */
    const appendedAt = [0, 0];
    /**
     * The program's part of draws `first` to `first + count`, put after the last ones: under
     * locks the guest answers itself, so nothing but the draws says what was written.
     * @param {number} first @param {number} count @param {number} f
     */
    const append = (first, count, f)=>{
        for (const [which, buffer] of appended.entries())
        {
            const own = which === 0 ? OWN_VERTICES * STRIDE : OWN_INDICES * 2;
            if (first === 0)
            {
                onEngine(()=>lockAndFill(buffer, at=>{
                    appendedAt[which] = at;
                }, D3DLOCK.DISCARD));
            }
            const at = appendedAt[which] + first * own;
            writing(at, count * own);
            for (let k = 0; k < count * own; k += which === 0 ? 4 : 2)
            {
                if (which === 0)
                {
                    view.setFloat32(at + k, ((k >> 2) + first + f) % 97 / 97, true);
                }
                else
                {
                    // Every vertex named, each draw's by the first of its indices.
                    view.setUint16(at + k, ((k >> 1) * 5 + f) % OWN_VERTICES, true);
                }
            }
        }
    };
    /** @type {number[]} */
    const textures = [];
    /** @type {any[]} */
    const textureObjects = [];
    for (let t = 0; t < TEXTURES; t++)
    {
        /** @type {{ texture?: any }} */
        const texture = {};
        ok(device.CreateTexture(TEXTURE_SIZE, TEXTURE_SIZE, 1, 0, D3DFMT.A8R8G8B8,
            D3DPOOL.MANAGED, texture), 'CreateTexture');
        writeTexture(texture.texture, t * 0x01010101, TEXTURE_SIZE);
        textures.push(pointerOf(texture.texture));
        textureObjects.push(texture.texture);
    }

    // The frame's draws: what kind each is, its model, texture and constants, chosen once.
    const plan = Array.from({ length: draws }, ()=>{
        const roll = next.below(10);
        return { kind: stream !== 'mixed' || roll < 7 ? 'shader' : roll < 9 ? 'fixed' : 'dynamic',
            model: next.below(MODELS), texture: next.below(TEXTURES), blend: next.below(3) === 0,
            first: next.below(INDICES / 3 - 100) * 3, count: 20 + next.below(80),
            tint: [next.float(), next.float(), next.float(), 1] };
    });
    plan.sort((a, b)=>(a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));

    const RING_AT = 0x100000;
    /** The program's pointer a record's copy was made from: the copy follows the arguments. */
    const COPIED = 0x3400;
    let write = RING_AT;
    /** @param {string} name @param {number[]} words */
    const record = (name, ...words)=>{
        view.setUint32(write, commandSlot(name), true);
        view.setUint32(write + 4, 8 + words.length * 4, true);
        for (let k = 0; k < words.length; k++)
        {
            view.setUint32(write + 8 + k * 4, words[k] >>> 0, true);
        }
        write += 8 + words.length * 4;
    };
    /** @param {number} d @param {number} f */
    const matrix = (d, f)=>[1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, (d % 13) / 13, (d % 7) / 7,
        (f % 5) / 5, 1].map(floatBits);
    /** @param {string} kind */
    const enter = kind=>{
        if (kind === 'fixed')
        {
            record('SetVertexShader', 0);
            record('SetPixelShader', 0);
            record('SetFVF', FVF.XYZ | (1 << FVF.TEXCOUNT_SHIFT));
            record('SetRenderState', D3DRS.LIGHTING, 0);
            record('SetTextureStageState', 0, D3DTSS.COLOROP, 4);
        }
        else
        {
            record('SetVertexDeclaration', shader.declaration);
            record('SetVertexShader', shader.vs);
            record('SetPixelShader', shader.ps);
        }
    };
    /** What a game sets besides, some of it as it was. @param {number} d */
    const statesOf = d=>{
        record('SetRenderState', D3DRS.ZWRITEENABLE, d % 11 ? 1 : 0);
        record('SetRenderState', D3DRS.CULLMODE, d % 2 ? D3DCULL.CCW : D3DCULL.NONE);
        record('SetRenderState', D3DRS.ZFUNC, D3DCMP.LESSEQUAL);
        if (decals)
        {
            record('SetRenderState', D3DRS.DEPTHBIAS, floatBits(d % 3 === 2 ? -0.0001 : 0));
            record('SetRenderState', D3DRS.SLOPESCALEDEPTHBIAS, floatBits(d % 6 === 2 ? -1.1 : 0));
        }
        record('SetSamplerState', 0, D3DSAMP.MAGFILTER, D3DTEXF.LINEAR);
        record('SetSamplerState', 0, D3DSAMP.MINFILTER, d % 2 ? D3DTEXF.LINEAR : D3DTEXF.POINT);
        record('SetSamplerState', 0, D3DSAMP.ADDRESSU, D3DTADDRESS.WRAP);
        record('SetTexture', 1, textures[(plan[d].texture + 1) % TEXTURES]);
        record('SetVertexShaderConstantF', 4, COPIED, 20,
            ...Array.from({ length: 80 }, (_, k)=>floatBits((d + k) % 31 / 31)));
    };
    /** @param {number} d @param {number} f */
    const drawOf = (d, f)=>{
        const { first, count } = plan[d];
        if (stream === 'still')
        {
            d -= d % 4;
        }
        const step = plan[d];
        if (step.kind === 'dynamic')
        {
            record('SetStreamSource', 0, dynamicPointer,
                (d % DYNAMIC_OFFSETS) * STRIDE * DYNAMIC_STEP, STRIDE);
            record('SetIndices', dynamicIndexPointer);
        }
        else if (stream === 'appended')
        {
            record('SetStreamSource', 0, appendedPointers[0], 0, STRIDE);
            record('SetIndices', appendedPointers[1]);
        }
        else
        {
            record('SetStreamSource', 0, vertexBuffers[step.model], 0, STRIDE);
            record('SetIndices', indexBuffers[step.model]);
        }
        record('SetTexture', 0, textures[step.texture]);
        record('SetRenderState', D3DRS.ALPHABLENDENABLE, step.blend ? 1 : 0);
        if (step.kind === 'fixed')
        {
            record('SetTransform', D3DTS.WORLD, COPIED, ...matrix(d, f));
        }
        else
        {
            if (stream === 'states')
            {
                statesOf(d);
            }
            record('SetVertexShaderConstantF', 0, COPIED, 4, ...matrix(d, f));
            record('SetPixelShaderConstantF', 0, COPIED, 1, ...step.tint.map(floatBits));
        }
        if (stream === 'appended')
        {
            record('DrawIndexedPrimitive', D3DPT.TRIANGLELIST, d * OWN_VERTICES, 0,
                OWN_VERTICES, d * OWN_INDICES, OWN_INDICES / 3);
            return;
        }
        record('DrawIndexedPrimitive', D3DPT.TRIANGLELIST, 0, 0,
            step.kind === 'dynamic' ? DYNAMIC_VERTICES : VERTICES, first, count);
    };

    /** What the cases draw, chosen once; a buffer of strips, some with a restart value. */
    const chosen = Array.from({ length: cases }, (_, k)=>({ kind: k % 10,
        model: next.below(MODELS), texture: next.below(TEXTURES), blend: next.below(2),
        first: next.below(200) * 3, count: 2 + next.below(20) }));
    /** @type {{ buffer?: any }} */
    const strips = {};
    ok(device.CreateIndexBuffer(INDICES * 2, D3DUSAGE.WRITEONLY, D3DFMT_INDEX.INDEX16,
        D3DPOOL.MANAGED, strips), 'CreateIndexBuffer');
    lockAndFill(strips.buffer, at=>{
        writing(at, INDICES * 2);
        for (let k = 0; k < INDICES; k++)
        {
            view.setUint16(at + k * 2, k % 97 === 0 ? 0xffff : next.below(VERTICES), true);
        }
    });
    /** @type {{ declaration?: any }} */
    const twoStreams = {};
    ok(device.CreateVertexDeclaration([
        { Stream: 0, Offset: 0, Type: D3DDECLTYPE.FLOAT3, Method: 0,
            Usage: D3DDECLUSAGE.POSITION, UsageIndex: 0 },
        { Stream: 1, Offset: 12, Type: D3DDECLTYPE.FLOAT2, Method: 0,
            Usage: D3DDECLUSAGE.TEXCOORD, UsageIndex: 0 },
    ], twoStreams), 'CreateVertexDeclaration');
    /** As the seam resolves a record's pointer, and the list its runs share. */
    const objectAt = (/** @type {number} */ pointer)=>byPointer.get(pointer);
    const runObjects = /** @type {any[]} */ ([]);
    // No pointer here is ever another object's.
    const ringNames = createRingNames({ publisher: { objectAt, onForgotten: ()=>{} },
        room: oneByOne ? null : ringWalks(shared.run).root().room });
    /** The most a ring run holds here. */
    const RUN_BYTES = 128 << 10;
    const openRing = ()=>{
        write = RING_AT;
        writing(RING_AT, RUN_BYTES);
    };
    /** What was recorded since `openRing`, played. */
    const playRing = ()=>{
        if (write > RING_AT + RUN_BYTES)
        {
            throw new Error(`a ring run of ${write - RING_AT} bytes`);
        }
        kept?.runs.push(Int32Array.from({ length: (write - RING_AT) >> 2 },
            (_, k)=>view.getInt32(RING_AT + k * 4, true)));
        const records = new GuestSpan(shared.guest, RING_AT, write - RING_AT);
        onEngine(()=>device.commands(records, ringNames.of(D3D9_COMMANDS, records, runObjects)));
    };
    // What a draw by pointer names, whose bytes its record carries.
    const bytesOf = (/** @type {number} */ length)=>
        Uint8Array.from({ length }, ()=>next.below(64));
    const pointers = new Uint32Array(bytesOf(64 * STRIDE).buffer);
    const pointerIndices = new Uint32Array(Uint16Array.from({ length: 96 },
        ()=>next.below(64)).buffer);
    const [stripPointer, twoStreamsPointer] = [strips.buffer, twoStreams.declaration]
        .map(pointerOf);
    /** @param {(typeof chosen)[number]} one */
    const drawPointers = one=>{
        const { count } = one;
        if (one.blend)
        {
            record('DrawPrimitiveUP', D3DPT.TRIANGLEFAN, count, COPIED, STRIDE,
                ...pointers.subarray(0, (count + 2) * STRIDE / 4));
            return;
        }
        const type = one.model & 1 ? D3DPT.TRIANGLELIST : D3DPT.TRIANGLESTRIP;
        const copied = indexedBytes(type, count, D3DFMT_INDEX.INDEX16, 64, STRIDE);
        record('DrawIndexedPrimitiveUP', type, 0, 64, count, COPIED, D3DFMT_INDEX.INDEX16,
            COPIED, STRIDE, ...pointerIndices.subarray(0, copied.at / 4), ...pointers);
    };
    /** @param {number} f */
    const drawCases = f=>{
        openRing();
        for (const [k, one] of chosen.entries())
        {
            const indexed = [D3DPT.TRIANGLESTRIP, D3DPT.TRIANGLEFAN, D3DPT.LINESTRIP];
            const withVertex = one.kind === 6 || one.kind === 8 || one.kind === 9;
            const withPixel = one.kind === 7 || one.kind === 9;
            record('SetVertexShader', withVertex ? shader.vs : 0);
            record('SetPixelShader', withPixel ? shader.ps : 0);
            if (one.kind === 9)
            {
                record('SetVertexDeclaration', twoStreamsPointer);
            }
            else
            {
                record('SetFVF', FVF.XYZ | (1 << FVF.TEXCOUNT_SHIFT));
            }
            record('SetTexture', 0, textures[one.texture]);
            record('SetRenderState', D3DRS.ALPHABLENDENABLE, one.blend);
            record('SetRenderState', D3DRS.ALPHAFUNC, D3DCMP.ALWAYS);
            record('SetRenderState', D3DRS.FOGENABLE, k & 1);
            record('SetRenderState', D3DRS.FOGCOLOR, 0x00102030 * one.blend);
            record('SetRenderState', D3DRS.FOGVERTEXMODE, D3DFOG.LINEAR);
            record('SetRenderState', D3DRS.FILLMODE, one.kind === 3 ? D3DFILL.WIREFRAME
                : one.kind === 4 ? D3DFILL.POINT : D3DFILL.SOLID);
            record('SetTransform', D3DTS.WORLD, COPIED, ...matrix(k, f));
            record('SetStreamSource', 0, vertexBuffers[one.model], one.blend * STRIDE, STRIDE);
            record('SetStreamSource', 1, vertexBuffers[(one.model + 1) % MODELS], 0, STRIDE);
            record('SetIndices', one.kind < 3 ? stripPointer : indexBuffers[one.model]);
            // One the frame has drawn with already, so the upload keeps its place in it.
            if (one.kind === 0)
            {
                playRing();
                onEngine(()=>writeTexture(textureObjects[one.texture], f * 0x01020304 + k, 8));
                openRing();
            }
            if (one.kind === 5)
            {
                drawPointers(one);
            }
            else if (one.kind === 8)
            {
                record('DrawPrimitive', D3DPT.TRIANGLEFAN, one.first, one.count);
            }
            else
            {
                record('DrawIndexedPrimitive', one.kind < 3 ? indexed[one.kind]
                    : D3DPT.TRIANGLELIST, 0, 0, VERTICES - 1, one.first, one.count);
            }
        }
        record('SetRenderState', D3DRS.FOGENABLE, 0);
        record('SetRenderState', D3DRS.FILLMODE, D3DFILL.SOLID);
        playRing();
    };

    /** The buffers the frame before made. @type {any[]} */
    const madeBefore = [];
    /** @param {number} f */
    const drawMade = f=>{
        while (madeBefore.length > 0)
        {
            madeBefore.pop().release();
        }
        for (let k = 0; k < makes; k++)
        {
            ok(device.CreateVertexBuffer(VERTICES * STRIDE, D3DUSAGE.WRITEONLY, 0,
                D3DPOOL.MANAGED, made), 'CreateVertexBuffer');
            const { buffer } = /** @type {any} */ (made);
            lockAndFill(buffer, at=>{
                writing(at, VERTICES * STRIDE);
                view.setFloat32(at + 4 * k % 256, f, true);
            });
            ok(device.SetStreamSource(0, buffer, 0, STRIDE), 'SetStreamSource');
            ok(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 2), 'DrawPrimitive');
            madeBefore.push(buffer);
        }
    };

    let last = '';
    /** @param {number} first @param {number} count @param {number} f */
    const playRun = (first, count, f)=>{
        openRing();
        for (let d = first; d < first + count; d++)
        {
            if (plan[d].kind !== last)
            {
                last = plan[d].kind;
                enter(last);
            }
            drawOf(d, f);
        }
        playRing();
    };

    /** What a warm frame lent of the buffers its draws read. @type {any} */
    let lent = null;
    /** @type {number[]} */
    const engineMs = [];
    /** @type {number[]} */
    const workerFrameMs = [];
    /** @type {number[]} */
    const replayMs = [];
    /** @type {string[]} */
    const digests = [];
    /** @type {Map<string, number>[]} */
    const asked = [];
    const ids = { last: -1, start: Infinity, met: new Map() };
    let sent = { submits: 0, passes: 0 };
    for (let f = 0; f < frames; f++)
    {
        // The last warm frame alone: the count costs time of its own.
        const counted = remote && stream === 'appended' && f === warm - 1;
        if (counted)
        {
            lendPlay(true);
        }
        if (f === warm)
        {
            sent = { ...gpu.stats };
            capture?.mark(frames - warm);
        }
        if (f === warm && profiler)
        {
            await profiler.post('HeapProfiler.startSampling', { samplingInterval: 256,
                includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
            marks.marking(true);
        }
        if (kept)
        {
            kept.runs.length = 0;
            gpu.reset();
        }
        const engine0 = engineTotal;
        const worker0 = workerMs;
        onEngine(()=>{
            ok(device.Clear(0, null, D3DCLEAR.TARGET | D3DCLEAR.ZBUFFER, 0xff000000 + f, 1, 0),
                'Clear');
            ok(device.BeginScene(), 'BeginScene');
            lockAndFill(dynamic, at=>{
                writing(at, DYNAMIC_BYTES);
                for (let k = 0; k < DYNAMIC_BYTES; k += 4)
                {
                    view.setFloat32(at + k, ((k >> 2) + f) % 97 / 97, true);
                }
            }, D3DLOCK.DISCARD);
            writeTexture(textureObjects[f % TEXTURES], f * 0x9e3779b9, 16);
        });
        last = '';
        for (let d = 0; d < draws; d += batch)
        {
            append(d, Math.min(batch, draws - d), f);
            playRun(d, Math.min(batch, draws - d), f);
        }
        drawCases(f);
        onEngine(()=>drawMade(f));
        const presented = onEngine(()=>{
            ok(device.EndScene(), 'EndScene');
            return device.Present();
        });
        take?.();
        marks.mark(MARKS.worker);
        const replay0 = performance.now();
        const taken0 = workerMs;
        await presented;
        await device.idle?.();
        const replayed = performance.now() - replay0 - (workerMs - taken0);
        marks.mark(MARKS.worker);
        if (counted)
        {
            lent = { ...lendTally.kinds.dynamic };
            lendPlay(false);
        }
        if (f >= warm)
        {
            engineMs.push(engineTotal - engine0);
            workerFrameMs.push(workerMs - worker0);
            replayMs.push(replayed);
        }
        if (asks)
        {
            f >= warm && asked.push(askedOf(gpu.calls));
            gpu.reset();
        }
        if (digest)
        {
            ids.met = new Map();
            const text = JSON.stringify(plain(toldBy(gpu.calls), ids), null, 1);
            // On the first upload a partial buffer may need a copy encoder on
            // just one side. Keep the ids made then. Count all later objects
            // from that boundary so every frame sees the same id for each one.
            if (f === 0)
            {
                ids.start = ids.last + 1;
            }
            digests.push(createHash('sha256').update(text).digest('hex').slice(0, 16));
            if (dump)
            {
                writeFileSync(`${dump}/frame-${f}.json`, text);
            }
            gpu.reset();
        }
    }
    if (kept)
    {
        kept.pointers = [...byPointer.keys()];
        kept.calls = [...gpu.calls];
    }
    marks.marking(false);
    if (gpu.errors.length > 0)
    {
        throw new Error(`the device refused: ${gpu.errors[0]}`);
    }
    const profile = profiler ? (await profiler.post('HeapProfiler.stopSampling')).profile : null;
    for (const end of ends)
    {
        end();
    }
    return { engineMs, workerFrameMs, replayMs, lent, digests, asked, held, profile,
        errors: digest || asks ? gpu.errors : [], drawn: Math.floor(gpu.stats.draws / frames),
        sent: { submits: (gpu.stats.submits - sent.submits) / (frames - warm),
            passes: (gpu.stats.passes - sent.passes) / (frames - warm) } };
}

/**
 * The least the frame's calls cost: the floor's played as often as the engine's frames, over a
 * ring in shared memory, one constant of every draw moved each time, as the bench's frames do.
 *
 * @param {{ runs: Int32Array[], pointers: number[], calls: any[] }} kept
 */
function floorOf({ runs: rings, pointers, calls }){
    const length = rings.reduce((sum, ring)=>sum + ring.length, 0);
    const words = new Int32Array(new SharedArrayBuffer(length * 4));
    const ends = [0];
    for (const ring of rings)
    {
        words.set(ring, ends[ends.length - 1]);
        ends.push(ends[ends.length - 1] + ring.length);
    }
    const pass = countingPass();
    const least = createPlainDraws({ pointers, pass, width: 640, height: 480,
        uniformBytes: draws * 512 + 512 });
    const frame = ()=>{
        least.begin();
        for (let k = 1; k < ends.length; k++)
        {
            least.play(words, ends[k - 1], ends[k]);
        }
    };
    pass.keeping = true;
    frame();
    pass.keeping = false;
    const compared = differencesOf(pass.asked, least.uniforms, calls);
    // The matrix's word that the frame's number is in (`matrix`).
    const moving = [];
    const constants = commandSlot('SetVertexShaderConstantF');
    for (let at = 0; at < length; at += words[at + 1] >> 2)
    {
        if (words[at] === constants && words[at + 2] === 0)
        {
            moving.push(at + 5 + 14);
        }
    }
    const ms = [];
    for (let f = 0; f < frames; f++)
    {
        for (const at of moving)
        {
            words[at] = f;
        }
        const t0 = performance.now();
        frame();
        if (f >= warm)
        {
            ms.push(performance.now() - t0);
        }
    }
    return { ...compared, ms: median(ms), min: Math.min(...ms) };
}

/** @param {number[]} values */
const median = values=>[...values].sort((a, b)=>a - b)[values.length >> 1];

/** A frame's calls by name, with the bytes its writes carried. @param {any[]} calls */
function askedOf(calls){
    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const call of calls)
    {
        counts.set(call.op, (counts.get(call.op) ?? 0) + 1);
        if (call.op === 'writeBuffer')
        {
            counts.set('bytes written', (counts.get('bytes written') ?? 0)
                + (call.size ?? call.data?.byteLength ?? 0));
        }
    }
    return counts;
}
if (asks)
{
    const { asked, held, errors } = await run();
    console.log(`${rust ? 'Rust' : 'JavaScript'}, ${stream}, ${draws} draws, ${batch} a ring run,`
        + ` ${cases} cases, ${makes} made, seed ${seed}: gpu errors ${errors.length}`);
    for (const name of [...new Set(asked.flatMap(counts=>[...counts.keys()]))].sort())
    {
        console.log(`  ${name}: ${median(asked.map(counts=>counts.get(name) ?? 0))}`);
    }
    console.log(`  held at the end: buffers ${(held.buffers / 1e6).toFixed(1)} MB (${
        (held.buffersMost / 1e6).toFixed(1)} at the most), textures ${
        (held.textures / 1e6).toFixed(1)} MB`);
    process.exit(errors.length > 0 ? 1 : 0);
}
if (digest)
{
    const { digests, errors } = await run();
    console.log(`${remote ? 'remote' : 'direct'} seed ${seed}, ${draws} draws, ${frames} frames:`
        + ` gpu errors ${errors.length}`);
    for (const [f, hash] of digests.entries())
    {
        console.log(`frame ${f} ${hash}`);
    }
    process.exit(0);
}
if (captureOut !== '')
{
    const capture = createCapture({ out: pieceFile(captureOut), commit: commitHere() });
    capture.open('count');
    await run(null, capture);
    capture.finish();
    const { batches, presents, failed } = capture.counts();
    console.log(`${captureOut}: ${batches} batches, ${presents} presents, the last`
        + ` ${frames - warm} marked${failed ? `; it stopped: ${failed}` : ''}`);
    process.exit(failed ? 1 : 0);
}
console.log(`${remote ? 'remote' : 'direct'}, ${draws} draws a frame, ${batch} a ring run,`
    + `${cases > 0 ? ` ${cases} cases,` : ''}`
    + ` ${frames} frames (median of the last ${frames - warm}), seed ${seed};`
    + ` node ${process.versions.node}`);
/** Ns a draw. @param {number} ms a frame */
const aDraw = ms=>`${Math.round(ms / draws * 1e6)} ns a draw`;
if (floor)
{
    const kept = { runs: [], pointers: [], calls: [] };
    await run(null, null, kept);
    const least = floorOf(kept);
    console.log(`the floor: ${aDraw(least.ms)} (min ${aDraw(least.min)}), ${least.calls} calls,`
        + ` ${least.differences.length} otherwise than the engine's`);
    least.differences.slice(0, 5).forEach(one=>console.log(`  ${one}`));
    process.exitCode = least.differences.length > 0 ? 1 : 0;
}
for (let r = 0; r < runs; r++)
{
    const { engineMs, workerFrameMs, replayMs, lent } = await run();
    const sorted = [...engineMs].sort((a, b)=>a - b);
    console.log(`run ${r + 1}: engine ${median(engineMs).toFixed(2)} ms a frame (min `
        + `${sorted[0].toFixed(2)}, max ${sorted[sorted.length - 1].toFixed(2)})`
        + (remote ? `; worker ${median(workerFrameMs).toFixed(2)} ms a frame (min `
            + `${Math.min(...workerFrameMs).toFixed(2)})` : '')
        + `; replay ${median(replayMs).toFixed(2)} (min ${Math.min(...replayMs).toFixed(2)})`
        + (floor ? `; the worker with its replay ${
            aDraw(median(workerFrameMs.map((ms, k)=>ms + replayMs[k])))}` : '')
        + (lent ? `; lent ${lent.lends} pieces, ${(lent.bytes / 1024).toFixed(0)} KB a frame`
            : remote && stream === 'appended' ? '; pieces lent: not measured (--warm 0)' : ''));
}
if (floor)
{
    process.exit();
}
const profiler = new Session();
profiler.connect();
await profiler.post('HeapProfiler.enable');
const { profile, drawn, sent } = await run(profiler);
if (args.includes('--profile'))
{
    writeFileSync(flag('--profile', ''), JSON.stringify(profile));
}
const { engine, worker, sites, told } = allocatedBySide(profile);
const measured = frames - warm;
const kb = (/** @type {number} */ total)=>`${Math.round(total / measured / 1024)} KB`;
console.log(`allocated a frame, sampled: engine ${kb(engine)}`
    + (remote ? `, worker ${kb(worker)}` : '')
    + `; a draw: engine ${Math.round(engine / measured / (draws + cases))} bytes`
    + (remote ? `, worker ${Math.round(worker / measured / (draws + cases))} bytes` : ''));
console.log(`the device drew ${drawn} a frame`);
console.log(`the device had ${sent.submits.toFixed(2)} submits and ${sent.passes.toFixed(2)}`
    + ' passes a frame');
console.log(told);
for (const side of /** @type {const} */ (['engine', 'worker']))
{
    const top = [...sites[side]].sort((a, b)=>b[1] - a[1]).slice(0, topSites);
    for (const [site, total] of remote || side === 'engine' ? top : [])
    {
        console.log(`  ${side} ${kb(total).padStart(7)}  ${site}`);
    }
}
process.exit(0);
