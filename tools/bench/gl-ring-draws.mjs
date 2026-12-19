#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the engine's thread spends a draw on when it plays an OpenGL context's command
 * ring (`opengl/commands.js` playRing) for a graphics worker: the recorded context
 * keeping state and the wire it is sent on. A frame is Doom 3's shape (`--state doom`): for
 * each light a depth draw, three stencil shadow draws (scissor, two-sided stencil by
 * glActiveStencilFaceEXT, a shadow vertex program) and twelve interactions (an ARB program
 * pair, fifteen program parameters, a cube map and up to six 2D textures on seven units,
 * arrays out of a buffer object), then two GUI draws a light out of client arrays (blend,
 * texture environment, coordinate generation); draws move among entity matrices and the
 * interactions among six blend stages, alpha test on or off, as a scene's shaders do. Each
 * draw's indices are copied by the routine, unwritten since, so the draw names them by
 * address, and the ring is read where the game's is, in guest memory (a GuestSpan, no shared
 * view at hand). The played side runs in the
 * same thread, on a fake GPU, when the wire to it is full and at each frame's end; its time
 * is left out of the engine's figure and given apart as the worker's.
 * Each frame also redefines two dynamic vertex stores as Doom 3's vertex cache does
 * (glBufferDataARB of 65640 and 35008 bytes, the buffers handed out from its free list
 * the other way round each frame), and the run counts the holds a frame asks the run's
 * cache for on both sides: a graphics worker's hold waits for the engine's thread.
 *
 *   node tools/bench/gl-ring-draws.mjs [--lights 30] [--indices 300] [--frames 24]
 *       [--batch 64] [--resident 3000] [--state doom|none] [--mode remote|direct] [--runs 3]
 *       [--sites 12] [--profile <file>] [--watch clock|cellar-stamps] [--dynamic] [--models 1]
 *       [--fresh 0] [--warm 3]
 *
 * --lights sets the frame's size (23 draws a light: 690 at 30, Doom 3's frame of a lit
 * room). --batch is how many draws the ring holds when the host reads it (a crossing call
 * reads it). --resident is how many other ranges the level drew before and the kept ranges
 * still hold. Prints µs a draw on the engine's side and on the worker's, the median over the
 * frames after the first `--warm` (three), a line a run; then a run more under V8's sampling heap
 * profiler, garbage included, for the bytes a frame allocates on each side: the worker's
 * is what is made while it plays (and while the played frame ends after the swap), the
 * engine's what is made in the calls into the context, the bench's own writing of the
 * ring and the fake GPU's work left out. --sites lists that many top allocating functions
 * a side (a function's own bytes, a built-in's named with its caller; run node with
 * --no-turbo-inlining --no-maglev-inlining for the exact site),
 * --profile writes the profile for DevTools.
 * --watch clock (the default, what a run watches the program's writes by) is the processor's
 * write clock (`cpu/internal/write-clock.js`) over page marks the bench keeps as the
 * translator's are kept, another executor running guest code at every other ring read;
 * `cellar-stamps` is Cellar's write stamps, which no run's engine watches by.
 * --dynamic gives the shadow draws Doom 3's frame-temporary geometry: vertices put in
 * a buffer redefined each frame by glBufferSubDataARB before each draw, at rising offsets,
 * and indices written again each frame. --models spreads the static vertices over that many
 * buffer objects, a draw reading its model's, as a level's models each have their own.
 * --fresh makes that many of the draws' textures anew each frame (deleted, named and
 * specified again), as a level streamed in or a texture of a video is. Each run prints its
 * bind groups: made, held and let go of.
 */

import { writeFileSync } from 'node:fs';
import { Session } from 'node:inspector/promises';

const graphics = new URL('../../modules/core/src/layers/graphics/', import.meta.url);
const inGraphics = (/** @type {string} */ path)=>new URL(path, graphics).href;
const { createOpengl } = await import(inGraphics('opengl/exports.js'));
const { GL } = await import(inGraphics('opengl/constants.js'));
const { GL_COMMANDS, playRing } = await import(inGraphics('opengl/commands.js'));
const { keptLooks } = await import(inGraphics('opengl/kept-ranges.js'));
const { createBackend } = await import(inGraphics('webgpu/backend.js'));
const { createFakeDevice } = await import(inGraphics('webgpu/internal/fake-device.js'));
const { createReceiver, createSender } = await import(inGraphics('remote/channel.js'));
const { placeRings } = await import(inGraphics('remote/ring.js'));
const { playedOpengl, recordedOpengl } = await import(inGraphics('remote/opengl.js'));
const { sharedGuest } = await import(inGraphics('remote/lending.fixture.js'));
const { testCache } = await import(inGraphics('../cache/testing.fixture.js'));
const { glRun } = await import(inGraphics('opengl/run.fixture.js'));
const { GuestSpan } = await import(inGraphics('internal/guest-span.js'));
const { createWriteClock } = await import(inGraphics('../cpu/internal/write-clock.js'));
/** `putBytes`' copies each way, where the tree counts them. */
const copyFigures = (await import(inGraphics('../../system/byte-source.js'))).copyFigures
    ?? (()=>null);

const args = process.argv.slice(2);
/** @param {string} name @param {string} fallback */
const flag = (name, fallback)=>(args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const lights = Number(flag('--lights', '30'));
const indexCount = Number(flag('--indices', '300'));
const frames = Number(flag('--frames', '24'));
const warm = Number(flag('--warm', '3'));
const batch = Number(flag('--batch', '64'));
const doom = flag('--state', 'doom') === 'doom';
const remote = flag('--mode', 'remote') === 'remote';
const runs = Number(flag('--runs', '3'));
const resident = Number(flag('--resident', '3000'));
const topSites = Number(flag('--sites', '12'));
const clockWatch = flag('--watch', 'clock') === 'clock';
const dynamicGeometry = args.includes('--dynamic');
const models = Math.max(1, Number(flag('--models', '1')));
const fresh = Math.max(0, Number(flag('--fresh', '0')));
/** The run's cache: the textures, the buffer stores and the backend's scratch rings. */
const CACHE_BYTES = 192 << 20;
/** What the bench places in the run's memory halfway, to grow it under the views made before. */
const GROW_BYTES = 64 << 20;

/**
 * A frame's draws in order, by pass (`KINDS` in `run`): the depth fill, each light's shadow
 * volumes and interactions, the shader passes last. Without Doom's state, as many plain draws.
 * @type {{ kind: 'depth' | 'shadow' | 'interaction' | 'shader' | 'fog', light: number }[]}
 */
const plan = [];
if (doom)
{
    for (let k = 0; k < lights * 6; k++)
    {
        plan.push({ kind: 'depth', light: 0 });
    }
    for (let light = 0; light < lights; light++)
    {
        for (let k = 0; k < 15; k++)
        {
            plan.push({ kind: k < 3 ? 'shadow' : 'interaction', light });
        }
    }
    for (let k = 0; k < lights * 2; k++)
    {
        plan.push({ kind: k < lights * 5 / 3 ? 'shader' : 'fog', light: 0 });
    }
}
const draws = doom ? plan.length : lights * 23;

const bits = new DataView(new ArrayBuffer(4));
/** @param {number} value */
const floatBits = value=>{
    bits.setFloat32(0, value, true);
    return bits.getUint32(0, true);
};

/**
 * Where a side's work begins and ends, marked in a profile by an array of a length nothing
 * else makes, large enough to be sampled for certain: a profile's stacks lose what V8
 * inlined, the order of its samples does not. Each mark opens or closes its side.
 */
const MARKS = { engine: 1531, worker: 1543 };
/**
 * Whether a sample is a mark of `length` elements: its elements' store, alone or made in
 * one piece by optimised code with the array and its memento. Elements are 8 bytes in
 * node's V8 and 4 in a browser's, whose pointers are compressed (Electron's).
 * @param {number} size @param {number} length
 */
const isMark = (size, length)=>{
    const wide = size - (16 + 8 * length);
    const narrow = size - (8 + 4 * length);
    return wide === 0 || wide === 32 || wide === 48 || narrow === 0 || narrow === 16
        || narrow === 24;
};
/** Where a mark is kept, so that it is made. */
const kept = { mark: /** @type {unknown} */ (null) };
/** Marks while a run is profiled. */
let marking = false;
/** @param {number} length */
const mark = length=>{
    if (marking)
    {
        kept.mark = new Array(length);
    }
};

/** The engine's work, marked. @template T @param {(value?: any) => T} work */
function engineSide(work, value = undefined){
    mark(MARKS.engine);
    try
    {
        return work(value);
    }
    finally
    {
        mark(MARKS.engine);
    }
}

/**
 * One run: µs a draw for each frame measured, and the wire's bytes a draw; profiled, the
 * frames measured are sampled for what they allocate (`allocatedBySide`).
 * @param {Session | null} [profiler]
 */
async function run(profiler = null){
    const shared = await sharedGuest({ ramBytes: 64 << 20, cacheBytes: CACHE_BYTES,
        reserve: GROW_BYTES,
        lost: detail=>{
            throw new Error(detail);
        } });
    // The run's cache in the run's memory, as a run opens it (`run-cache.js`): a scratch
    // ring's rooms and the ring of calls lie in one buffer, as in a game.
    const cache = await testCache({ budget: CACHE_BYTES - (16 << 20), segmentBytes: 16 << 20,
        memory: shared.run.arena });
    // The pages written since each was last taken, and those ever taken (armed), as the
    // translator keeps its marks (`takeWrites`), a byte a page as its page flags are; the
    // other executor's count of its runs.
    const dirty = new Uint8Array((64 << 20) >>> 12);
    const armed = new Uint8Array(dirty.length);
    let epoch = 0;
    const epochs = [0];
    /** @param {number} address @param {number} length */
    const writing = (address, length)=>{
        shared.writing(address, length);
        for (let page = address >>> 12; page <= (address + length - 1) >>> 12; page++)
        {
            dirty[page] = 1;
        }
    };
    const clock = createWriteClock({
        // Into the clock's list, as the engine's `takeWrites` fills it.
        take: (from, length, out)=>{
            let n = 0;
            for (let page = from >>> 12; page <= (from + length - 1) >>> 12; page++)
            {
                if (!armed[page] || dirty[page])
                {
                    out[n++] = page;
                    armed[page] = 1;
                    dirty[page] = 0;
                }
            }
            return n;
        },
        epochs: ()=>{
            epochs[0] = epoch;
            return epochs;
        },
    });
    const bytes = shared.ram;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    let next = 48 << 20;
    const gpu = createFakeDevice({ quiet: true });
    const backend = createBackend({ scratches: name=>cache.api.scratch(name),
        device: gpu.device, queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 });
    /** @type {any} */
    let sender = null;
    /** @type {PromiseLike<unknown>[]} */
    const queued = [];
    /** @type {(() => void)[]} */
    const ends = [];
    let workerMs = 0;
    let holdsAsked = 0;
    /** The worker's side, played in this thread. @type {(() => void) | null} */
    let take = null;
    const opengl = createOpengl({
        run: glRun, guest: shared.guest,
        watchWrites: clockWatch ? clock.watch : shared.watchWrites,
        holds: (/** @type {string} */ name, /** @type {number} */ length)=>{
            holdsAsked++;
            return cache.api.hold(name, length);
        },
        scratch: { allocate: (/** @type {number} */ length)=>{
            const place = next;
            next += length + 15 & ~15;
            return place;
        } },
        screen: ()=>({ width: 800, height: 600 }), present: ()=>{},
        presenter: ()=>({ claim: ()=>{} }), backend: ()=>backend,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        frameQueued: (/** @type {any} */ settled)=>{
            if (settled)
            {
                queued.push(settled);
            }
            return null;
        },
        remote: remote ? (/** @type {any} */ factory, /** @type {any} */ services)=>{
            const rings = placeRings(shared.run);
            const played = playedOpengl(made=>factory(made), { ...services, texelCache: null,
                writeBack: services.guest.setBytes, borrower: shared.borrower });
            const receiver = createReceiver({ played, rings, run: shared.run });
            take = ()=>{
                const t0 = performance.now();
                mark(MARKS.worker);
                receiver.take();
                mark(MARKS.worker);
                workerMs += performance.now() - t0;
            };
            sender = createSender({ rings, run: shared.run, lending: shared.lent,
                // The worker's share, played here while the wire is full: not the engine's.
                whileFull: ()=>take?.(),
                on: { divergence: (/** @type {any} */ _, /** @type {string} */ detail)=>{
                    throw new Error(detail);
                } } });
            ends.push(()=>{
                sender.close();
                receiver.close();
                shared.borrower.close();
            });
            return recordedOpengl(factory, services, sender, shared.holdPages);
        } : undefined,
    });
    const table = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
        opengl.table);
    /** @param {string} name @param {number[]} values */
    const gl = (name, ...values)=>engineSide(table[name].handler, values);
    gl('wglSetPixelFormat', 0x900d, 1, 0);
    gl('wglMakeCurrent', 0x900d, gl('wglCreateContext', 0x900d));

    // A static buffer of 60-byte vertices (idDrawVert).
    const VERTS = 65536;
    const STRIDE = 60;
    const staging = 0x100000;
    writing(staging, VERTS * STRIDE);
    for (let i = 0; i < VERTS * STRIDE; i += 4)
    {
        view.setFloat32(staging + i, (i % 977) / 977, true);
    }
    gl('glGenBuffersARB', 1, 0x3800);
    const vbo = view.getUint32(0x3800, true);
    gl('glBindBufferARB', GL.ARRAY_BUFFER, vbo);
    gl('glBufferDataARB', GL.ARRAY_BUFFER, VERTS * STRIDE, staging, GL.STATIC_DRAW);
    // `--models`: the level's models, each its own buffer of the vertices a draw reaches, as
    // Doom 3's static vertex cache gives each model's surfaces one.
    const REACHED = models > 1 ? 2048 : VERTS;
    const vbos = [vbo];
    for (let k = 1; k < models; k++)
    {
        gl('glGenBuffersARB', 1, 0x3800);
        vbos.push(view.getUint32(0x3800, true));
        gl('glBindBufferARB', GL.ARRAY_BUFFER, vbos[k]);
        // Past the bytes the textures are written over later.
        gl('glBufferDataARB', GL.ARRAY_BUFFER, REACHED * STRIDE, staging + 4096,
            GL.STATIC_DRAW);
    }
    /** The buffer of the model draw `d` is a surface of. @param {number} d */
    const vboOf = d=>vbos[d % models];
    // Each draw's indices, never written again, as a model's triangles are; and those of
    // the level's other meshes, drawn once before, which the kept ranges hold too.
    const indicesAt = 0x1000000;
    const ranges = draws + resident;
    writing(indicesAt, ranges * indexCount * 4);
    for (let d = 0; d < ranges; d++)
    {
        for (let i = 0; i < indexCount; i++)
        {
            view.setUint32(indicesAt + (d * indexCount + i) * 4,
                (d * 37 + i) % (models > 1 ? REACHED - 1024 : VERTS), true);
        }
    }
    // The GUI's surfaces: quads of 64 vertices each in the program's memory, drawn from
    // client arrays by the same indices.
    const clientAt = 0x2800000;
    writing(clientAt, 32 * 64 * STRIDE);
    bytes.copyWithin(clientAt, staging, staging + 32 * 64 * STRIDE);
    const guiIndicesAt = 0x2900000;
    writing(guiIndicesAt, indexCount * 4);
    for (let i = 0; i < indexCount; i++)
    {
        view.setUint32(guiIndicesAt + i * 4, i % 64, true);
    }
    // Doom 3's textures: the normalisation cube map and seven 2D images (white, bump,
    // falloff, projection, diffuse, specular, the specular table), a few of each kind.
    const TEXTURES_2D = 12;
    gl('glGenTextures', TEXTURES_2D + 1, 0x3000);
    const cubeMap = view.getUint32(0x3000, true);
    const textures = Array.from({ length: TEXTURES_2D },
        (_, i)=>view.getUint32(0x3004 + i * 4, true));
    writing(staging, 64);
    gl('glBindTexture', GL.TEXTURE_CUBE_MAP, cubeMap);
    gl('glTexParameteri', GL.TEXTURE_CUBE_MAP, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    for (let face = 0; face < 6; face++)
    {
        gl('glTexImage2D', GL.TEXTURE_CUBE_MAP_POSITIVE_X + face, 0, GL.RGBA, 4, 4, 0, GL.RGBA,
            GL.UNSIGNED_BYTE, staging);
    }
    for (const name of textures)
    {
        gl('glBindTexture', GL.TEXTURE_2D, name);
        gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
        gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, staging);
    }
    // The interaction's programs, sampling all seven units, and the shadow's vertex program.
    gl('glGenProgramsARB', 3, 0x3100);
    const [interactionVp, interactionFp, shadowVp] = [0, 1, 2].map(k=>
        view.getUint32(0x3100 + k * 4, true));
    const programs = [
        [GL.VERTEX_PROGRAM_ARB, interactionVp, '!!ARBvp1.0\nMOV result.position, vertex.position;\n'
            + 'MOV result.texcoord[0], vertex.attrib[8];\n'
            + 'MOV result.texcoord[1], vertex.attrib[9];\n'
            + 'MOV result.color, program.env[17];\nEND\n'],
        [GL.FRAGMENT_PROGRAM_ARB, interactionFp, '!!ARBfp1.0\nTEMP c, d;\n'
            + 'TEX c, fragment.texcoord[1], texture[0], CUBE;\n'
            + 'TEX d, fragment.texcoord[0], texture[1], 2D;\nMUL c, c, d;\n'
            + 'TEX d, fragment.texcoord[0], texture[2], 2D;\nMUL c, c, d;\n'
            + 'TEX d, fragment.texcoord[0], texture[3], 2D;\nMUL c, c, d;\n'
            + 'TEX d, fragment.texcoord[0], texture[4], 2D;\nMUL c, c, d;\n'
            + 'TEX d, fragment.texcoord[0], texture[5], 2D;\nMUL c, c, d;\n'
            + 'TEX d, fragment.texcoord[0], texture[6], 2D;\n'
            + 'MUL result.color, c, d;\nEND\n'],
        [GL.VERTEX_PROGRAM_ARB, shadowVp, '!!ARBvp1.0\nTEMP p;\n'
            + 'SUB p, vertex.position, program.env[4];\n'
            + 'MAD result.position, vertex.position.wwww, vertex.position, p;\nEND\n'],
    ];
    for (const [target, name, text] of programs)
    {
        writing(0x3200, text.length);
        bytes.set(new TextEncoder().encode(text), 0x3200);
        gl('glBindProgramARB', target, name);
        gl('glProgramStringARB', target, GL.PROGRAM_FORMAT_ASCII_ARB, text.length, 0x3200);
    }
    gl('glEnableClientState', GL.VERTEX_ARRAY);
    gl('glEnable', GL.DEPTH_TEST);
    gl('glEnable', GL.SCISSOR_TEST);
    gl('glEnable', GL.CULL_FACE);
    // Two dynamic stores, their sizes and the buffers they go to as Doom 3's frames give them.
    gl('glGenBuffersARB', 2, 0x3810);
    const dynamic = [view.getUint32(0x3810, true), view.getUint32(0x3814, true)];
    const DYNAMIC_SIZES = [65640, 35008];
    // The frame's temporary geometry (`--dynamic`): a shadow volume's 64 vertices a draw.
    gl('glGenBuffersARB', 1, 0x3818);
    const frameTemp = view.getUint32(0x3818, true);
    const TEMP_VERTICES = 64;
    const TEMP_BYTES = 128 * 1024;
    const shadowVertices = 0x2a00000;
    writing(shadowVertices, TEMP_VERTICES * 16);
    bytes.copyWithin(shadowVertices, staging, staging + TEMP_VERTICES * 16);
    let tempAt = 0;
    writing(0x200000, DYNAMIC_SIZES[0]);
    /** @param {number} f */
    const redefine = f=>{
        for (let k = 0; k < Math.min(fresh, textures.length); k++)
        {
            writing(0x3080, 4);
            view.setUint32(0x3080, textures[k], true);
            gl('glDeleteTextures', 1, 0x3080);
            gl('glGenTextures', 1, 0x3080);
            textures[k] = view.getUint32(0x3080, true);
            gl('glBindTexture', GL.TEXTURE_2D, textures[k]);
            gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
            gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
                staging);
        }
        for (const [k, size] of DYNAMIC_SIZES.entries())
        {
            gl('glBindBufferARB', GL.ARRAY_BUFFER, dynamic[(k + f) % 2]);
            gl('glBufferDataARB', GL.ARRAY_BUFFER, size, 0x200000, GL.STATIC_DRAW);
        }
        if (dynamicGeometry)
        {
            gl('glBindBufferARB', GL.ARRAY_BUFFER, frameTemp);
            gl('glBufferDataARB', GL.ARRAY_BUFFER, TEMP_BYTES, 0, GL.STREAM_DRAW);
            tempAt = 0;
            // The shadow volumes' indices, made again for the frame.
            for (const [d, step] of plan.entries())
            {
                if (step.kind === 'shadow')
                {
                    const at = indicesAt + d * indexCount * 4;
                    writing(at, indexCount * 4);
                    for (let i = 0; i < indexCount; i++)
                    {
                        view.setUint32(at + i * 4, (i * 7 + f) % TEMP_VERTICES, true);
                    }
                }
            }
        }
        gl('glBindBufferARB', GL.ARRAY_BUFFER, vbo);
    };

    // The ring's records as the routines write them: slot, length, arguments, what is copied.
    const ringAt = 0x2000000;
    let write = ringAt;
    /** @param {string} name @param {number[]} words */
    const record = (name, ...words)=>{
        view.setUint32(write, GL_COMMANDS.commandSlot(name), true);
        view.setUint32(write + 4, 8 + words.length * 4, true);
        for (const [k, word] of words.entries())
        {
            view.setUint32(write + 8 + k * 4, word >>> 0, true);
        }
        write += 8 + words.length * 4;
    };
    const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1].map(floatBits);
    /** An entity's modelview: each surface of another entity loads its own. @param {number} d */
    const entity = d=>[1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, d % 13, d % 7, -(d % 5), 1]
        .map(floatBits);
    /**
     * The blends of a material's stages: a shader pass's draws change it from stage to stage,
     * as Doom 3's materials do, an alpha-tested one among them.
     */
    const STAGES = [[GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA], [GL.ONE, GL.ONE],
        [GL.DST_COLOR, GL.ZERO], [GL.ZERO, GL.ONE_MINUS_SRC_COLOR], [GL.ONE, GL.ZERO],
        [GL.SRC_ALPHA, GL.ONE]];
    /** @param {number} p @param {number} v */
    const envParameter = (p, v)=>record('glProgramEnvParameter4fvARB',
        p < 13 ? GL.VERTEX_PROGRAM_ARB : GL.FRAGMENT_PROGRAM_ARB, p < 13 ? 4 + p : p - 13,
        0x3300, floatBits(v), floatBits(1 - v), floatBits(v / 2), floatBits(1));
    /** @param {number} unit @param {number} target @param {number} name */
    const bind = (unit, target, name)=>{
        record('glActiveTextureARB', GL.TEXTURE0 + unit);
        record('glBindTexture', target, name);
    };
    /** @param {number} unit @param {number} cap @param {boolean} on */
    const unitCap = (unit, cap, on)=>{
        record('glActiveTextureARB', GL.TEXTURE0 + unit);
        record(on ? 'glEnable' : 'glDisable', cap);
    };
    /** @param {number} at a vertex's offset @param {boolean} client @param {number} d */
    const fixedArrays = (at, client, d)=>{
        record('glBindBufferARB', GL.ARRAY_BUFFER, client ? 0 : vboOf(d));
        record('glVertexPointer', 3, GL.FLOAT, STRIDE, at);
        record('glTexCoordPointer', 2, GL.FLOAT, STRIDE, at + 12);
    };
    /**
     * A frame's passes as Doom 3's ARB2 renderer draws them (draw_arb2.cpp, draw_common.cpp):
     * the depth fill (fixed function, unit 0's white image, no colour), then for each light
     * its scissor, a stencil clear, the shadow volumes (a vertex program, both faces' stencil
     * operations through GL_EXT_stencil_two_side), the interactions (an ARB vertex and
     * fragment program, five arrays, fifteen parameters, seven units, a cube map on unit 0,
     * additive blend), and last the shader passes: blended stages from the vertex buffer,
     * GUI surfaces from client arrays, fog with generated coordinates. Each kind's entry
     * sets what its pass changes; its draws set the rest.
     */
    const KINDS = {
        depth: {
            enter: ()=>{
                record('glColorMask', 0, 0, 0, 0);
                record('glDepthFunc', GL.LESS);
                record('glDepthMask', 1);
                record('glDisable', GL.BLEND);
                record('glDisable', GL.STENCIL_TEST);
                record('glDisable', GL.ALPHA_TEST);
                unitCap(0, GL.TEXTURE_2D, true);
                record('glEnableClientState', GL.TEXTURE_COORD_ARRAY);
            },
            /** @param {number} d */
            draw: d=>{
                if (d % 2 === 0)
                {
                    record('glLoadMatrixf', 0x3400, ...(d % 4 === 0 ? IDENTITY : entity(d)));
                }
                fixedArrays((d % 1024) * STRIDE, false, d);
                record('glColor4f', 0, 0, 0, floatBits(1));
                record('glBindTexture', GL.TEXTURE_2D, textures[0]);
            },
        },
        shadow: {
            /** @param {number} light */
            enter: light=>{
                record('glScissor', light * 7 % 400, light * 11 % 300, 400, 300);
                record('glClear', GL.STENCIL_BUFFER_BIT);
                record('glEnable', GL.VERTEX_PROGRAM_ARB);
                record('glBindProgramARB', GL.VERTEX_PROGRAM_ARB, shadowVp);
                unitCap(0, GL.TEXTURE_2D, false);
                record('glDisableClientState', GL.TEXTURE_COORD_ARRAY);
                record('glColorMask', 0, 0, 0, 0);
                record('glDepthMask', 0);
                record('glDepthFunc', GL.LESS);
                record('glEnable', GL.STENCIL_TEST);
                record('glStencilFunc', GL.ALWAYS, 1, 255);
                record('glDisable', GL.CULL_FACE);
                record('glEnable', GL.STENCIL_TEST_TWO_SIDE_EXT);
            },
            /** @param {number} d */
            draw: d=>{
                if (dynamicGeometry)
                {
                    // Put where the frame's temporary buffer has room, as Doom 3's vertex
                    // cache does, the bytes copied into the record.
                    const size = TEMP_VERTICES * 16;
                    tempAt = (tempAt + size) % TEMP_BYTES;
                    record('glBindBufferARB', GL.ARRAY_BUFFER, frameTemp);
                    record('glBufferSubDataARB', GL.ARRAY_BUFFER, tempAt, size, shadowVertices);
                    bytes.copyWithin(write, shadowVertices, shadowVertices + size);
                    view.setUint32(write - 20, 24 + size, true);
                    write += size;
                    record('glVertexPointer', 4, GL.FLOAT, 16, tempAt);
                }
                else
                {
                    record('glBindBufferARB', GL.ARRAY_BUFFER, vboOf(d));
                    record('glVertexPointer', 4, GL.FLOAT, 16, (d % 4096) * 16);
                }
                envParameter(0, d % 97 / 97);
                record('glActiveStencilFaceEXT', GL.BACK);
                record('glStencilOp', GL.KEEP, GL.DECR_WRAP, GL.DECR_WRAP);
                record('glActiveStencilFaceEXT', GL.FRONT);
                record('glStencilOp', GL.KEEP, GL.INCR_WRAP, GL.INCR_WRAP);
            },
        },
        interaction: {
            enter: ()=>{
                record('glDisable', GL.STENCIL_TEST_TWO_SIDE_EXT);
                record('glEnable', GL.CULL_FACE);
                record('glStencilFunc', GL.GEQUAL, 128, 255);
                record('glStencilOp', GL.KEEP, GL.KEEP, GL.KEEP);
                record('glColorMask', 1, 1, 1, 1);
                record('glEnable', GL.BLEND);
                record('glBlendFunc', GL.ONE, GL.ONE);
                record('glDepthFunc', GL.EQUAL);
                record('glEnable', GL.VERTEX_PROGRAM_ARB);
                record('glEnable', GL.FRAGMENT_PROGRAM_ARB);
                record('glBindProgramARB', GL.VERTEX_PROGRAM_ARB, interactionVp);
                record('glBindProgramARB', GL.FRAGMENT_PROGRAM_ARB, interactionFp);
                record('glEnableClientState', GL.COLOR_ARRAY);
                for (let index = 8; index < 12; index++)
                {
                    record('glEnableVertexAttribArrayARB', index);
                }
                unitCap(0, GL.TEXTURE_CUBE_MAP, true);
                for (let unit = 1; unit < 4; unit++)
                {
                    unitCap(unit, GL.TEXTURE_2D, true);
                }
            },
            /** @param {number} d */
            draw: d=>{
                const at = (d % 1024) * STRIDE;
                record('glBindBufferARB', GL.ARRAY_BUFFER, vboOf(d));
                record('glColorPointer', 4, GL.UNSIGNED_BYTE, STRIDE, at + 56);
                for (let index = 8; index < 12; index++)
                {
                    record('glVertexAttribPointerARB', index, index === 8 ? 2 : 3, GL.FLOAT, 0,
                        STRIDE, at + 12 + (index - 8) * 12);
                }
                record('glVertexPointer', 3, GL.FLOAT, STRIDE, at);
                for (let p = 0; p < 15; p++)
                {
                    envParameter(p, (d * 15 + p) % 97 / 97);
                }
                bind(0, GL.TEXTURE_CUBE_MAP, cubeMap);
                for (let unit = 1; unit < 7; unit++)
                {
                    bind(unit, GL.TEXTURE_2D, textures[1 + (unit * 3 + d) % (TEXTURES_2D - 1)]);
                }
            },
            exit: ()=>{
                record('glDisableClientState', GL.COLOR_ARRAY);
                for (let index = 8; index < 12; index++)
                {
                    record('glDisableVertexAttribArrayARB', index);
                }
                for (let unit = 3; unit > 0; unit--)
                {
                    unitCap(unit, GL.TEXTURE_2D, false);
                }
                unitCap(0, GL.TEXTURE_CUBE_MAP, false);
                record('glDisable', GL.FRAGMENT_PROGRAM_ARB);
                record('glDisable', GL.VERTEX_PROGRAM_ARB);
                record('glDisable', GL.BLEND);
            },
        },
        shader: {
            enter: ()=>{
                record('glScissor', 0, 0, 800, 600);
                record('glDisable', GL.STENCIL_TEST);
                record('glDepthFunc', GL.LEQUAL);
                record('glEnable', GL.BLEND);
                record('glBlendFunc', GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA);
                unitCap(0, GL.TEXTURE_2D, true);
                record('glEnableClientState', GL.TEXTURE_COORD_ARRAY);
                record('glEnableClientState', GL.COLOR_ARRAY);
            },
            /** @param {number} d */
            draw: d=>{
                const client = d % 2 === 1;
                const at = (client ? clientAt + (d % 32) * 64 * STRIDE : (d % 1024) * STRIDE);
                fixedArrays(at, client, d);
                record('glColorPointer', 4, GL.UNSIGNED_BYTE, STRIDE, at + 56);
                record('glBindTexture', GL.TEXTURE_2D, textures[d % TEXTURES_2D]);
                record('glTexEnvi', GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, GL.MODULATE);
                const [src, dst] = STAGES[d % STAGES.length];
                record('glBlendFunc', src, dst);
                record(src === GL.ONE && dst === GL.ZERO ? 'glEnable' : 'glDisable',
                    GL.ALPHA_TEST);
                if (d % 3 === 0)
                {
                    record('glLoadMatrixf', 0x3400, ...entity(d));
                }
            },
        },
        fog: {
            enter: ()=>{
                record('glDisableClientState', GL.COLOR_ARRAY);
                record('glBindBufferARB', GL.ARRAY_BUFFER, vbo);
                for (const [coordinate, cap] of [[GL.S, GL.TEXTURE_GEN_S],
                    [GL.T, GL.TEXTURE_GEN_T]])
                {
                    record('glTexGeni', coordinate, GL.TEXTURE_GEN_MODE, GL.OBJECT_LINEAR);
                    record('glEnable', cap);
                }
            },
            /** @param {number} d */
            draw: d=>{
                if (models > 1)
                {
                    record('glBindBufferARB', GL.ARRAY_BUFFER, vboOf(d));
                }
                record('glVertexPointer', 3, GL.FLOAT, STRIDE, (d % 1024) * STRIDE);
                record('glColor4f', floatBits(0.5), floatBits(0.5), floatBits(0.5), floatBits(1));
            },
            exit: ()=>{
                record('glDisable', GL.TEXTURE_GEN_S);
                record('glDisable', GL.TEXTURE_GEN_T);
            },
        },
    };
    /** The interaction alone: the frame the bench drew before Doom's passes were added. */
    const NONE = { enter: ()=>{}, draw: ()=>{} };
    /** The kind the last draw recorded was of, and its light. */
    let last = { kind: /** @type {string | null} */ (null), light: -1 };
    /** A run of the ring: `count` draws from the `first`, each after its state. */
    const play = (/** @type {number} */ first, /** @type {number} */ count)=>{
        write = ringAt;
        epoch++;
        writing(ringAt, count * (2560 + indexCount * 4));
        for (let d = first; d < first + count; d++)
        {
            const step = plan[d] ?? null;
            const kind = step ? KINDS[step.kind] : NONE;
            if (step && (step.kind !== last.kind || step.light !== last.light))
            {
                const before = last.kind ? /** @type {any} */ (KINDS)[last.kind] : null;
                before?.exit?.();
                kind.enter(step.light);
                last = { kind: step.kind, light: step.light };
            }
            kind.draw(d);
            const gui = step?.kind === 'shader' && d % 2 === 1;
            const source = gui ? guiIndicesAt : indicesAt + d * indexCount * 4;
            record('glDrawElements', GL.TRIANGLES, indexCount, GL.UNSIGNED_INT, source);
            bytes.copyWithin(write, source, source + indexCount * 4);
            view.setUint32(write - 20, 24 + indexCount * 4, true);
            write += indexCount * 4;
        }
        // In guest memory, as a game's ring is read where a shared view of it is not at hand.
        const records = new GuestSpan(shared.guest, ringAt, write - ringAt);
        const now = keptLooks();
        const t0 = performance.now() - workerMs;
        ringNow.records = records;
        ringNow.since = since;
        engineSide(playNow);
        since = now;
        return performance.now() - workerMs - t0;
    };
    let since = 0;
    // The ring a read plays, and its play: made once, so the engine's side counts the
    // engine's garbage and not the bench's.
    const ringNow = { records: /** @type {any} */ (null), since: 0,
        named: { kept: 0, handed: 0, written: 0 } };
    /** @param {any} context */
    const playOn = context=>playRing(context, ringNow.records, ringNow.since, ringNow.named);
    const playNow = ()=>opengl.withContext(playOn);
    /** @type {number[]} */
    const perDraw = [];
    /** @type {number[]} */
    const workerPerDraw = [];
    let wire = 0;
    let holds = 0;
    for (let d = draws; d < ranges; d += batch)
    {
        play(d, Math.min(batch, ranges - d));
    }
    const flush = ()=>sender?.flush();
    const copiesBefore = copyFigures();
    let grown = { from: 0, to: 0 };
    for (let f = 0; f < frames; f++)
    {
        if (f === frames >> 1)
        {
            // The memory grown mid-run, as a level's load grows it, under the views made
            // before: the copies line says which way `putBytes` went across it.
            const from = shared.run.memory.buffer.byteLength;
            shared.run.place(GROW_BYTES, { reaching: true });
            grown = { from, to: shared.run.memory.buffer.byteLength };
        }
        if (f === warm && profiler)
        {
            await profiler.post('HeapProfiler.startSampling', { samplingInterval: 256,
                includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
            marking = true;
        }
        gl('glClear', GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT);
        engineSide(flush);
        take?.();
        const wireBefore = sender?.sent().bytes ?? 0;
        const workerBefore = workerMs;
        const holdsBefore = holdsAsked;
        redefine(f);
        let ms = 0;
        for (let d = 0; d < draws; d += batch)
        {
            ms += play(d, Math.min(batch, draws - d));
        }
        engineSide(flush);
        take?.();
        if (f >= warm)
        {
            perDraw.push(ms / draws * 1000);
            workerPerDraw.push((workerMs - workerBefore) / draws * 1000);
            wire += (sender?.sent().bytes ?? 0) - wireBefore;
            holds += holdsAsked - holdsBefore;
        }
        const swapped = gl('wglSwapBuffers', 0x900d);
        // The played frame ends here, on its own: the worker's.
        mark(MARKS.worker);
        await swapped;
        while (queued.length <= f)
        {
            await new Promise(resolve=>setTimeout(resolve, 0));
        }
        await queued[f];
        mark(MARKS.worker);
    }
    marking = false;
    const profile = profiler ? (await profiler.post('HeapProfiler.stopSampling')).profile : null;
    gl('wglMakeCurrent', 0, 0);
    for (const end of ends)
    {
        end();
    }
    const copiesNow = copyFigures();
    const copies = copiesNow && copiesBefore ? { within: copiesNow.within - copiesBefore.within,
        viewed: copiesNow.viewed - copiesBefore.viewed } : null;
    return { perDraw, workerPerDraw, wireBytes: wire / (frames - warm) / draws,
        holds: holds / (frames - warm), profile, groups: backend.bindGroups?.() ?? null, grown,
        copies };
}

/**
 * The bytes a sampled profile says each side allocated, its samples taken in order between
 * the marks (`MARKS`): the worker's while it is open, else the engine's while that is open,
 * else the bench's own; what the fake device makes, and what it calls makes, is no side's.
 * @param {any} profile
 * @returns {{ engine: number, worker: number,
 *     sites: { engine: Map<string, number>, worker: Map<string, number> } }}
 */
function allocatedBySide(profile){
    /** @type {Map<number, number>} */
    const selfBytes = new Map();
    /** @type {Map<number, string>} */
    const siteOf = new Map();
    /** What the fake device made, and what it called made: the bench's GPU, not ours. */
    const device = new Set();
    /** @param {any} frame */
    const named = frame=>`${frame.functionName || '(anonymous)'} `
        + `${frame.url.slice(frame.url.lastIndexOf('/') + 1)}:${frame.lineNumber + 1}`;
    /**
     * A built-in's site is named with its caller's (`next :0 <- uniformsOf gpu.js:3470`).
     * @param {any} node @param {boolean} inDevice @param {string} caller
     */
    const walk = (node, inDevice, caller)=>{
        selfBytes.set(node.id, node.selfSize);
        const frame = node.callFrame;
        const here = inDevice || frame.url.endsWith('/fake-device.js');
        if (here)
        {
            device.add(node.id);
        }
        const name = named(frame);
        siteOf.set(node.id, frame.url === '' && caller ? `${name} <- ${caller}` : name);
        for (const child of node.children)
        {
            walk(child, here, name);
        }
    };
    walk(profile.head, false, '');
    /** @type {Map<number, number>} */
    const sampled = new Map();
    for (const sample of profile.samples)
    {
        sampled.set(sample.nodeId, (sampled.get(sample.nodeId) ?? 0) + sample.size);
    }
    const samples = [...profile.samples].sort((a, b)=>a.ordinal - b.ordinal);
    const sides = { engine: 0, worker: 0 };
    /** Bytes by allocating site (`function file:line`), each side's. */
    const sites = { engine: new Map(), worker: new Map() };
    let engine = false;
    let worker = false;
    for (const sample of samples)
    {
        if (isMark(sample.size, MARKS.engine))
        {
            engine = !engine;
        }
        else if (isMark(sample.size, MARKS.worker))
        {
            worker = !worker;
        }
        else if ((worker || engine) && !device.has(sample.nodeId))
        {
            const side = worker ? 'worker' : 'engine';
            const size = sample.size * /** @type {number} */ (selfBytes.get(sample.nodeId))
                / /** @type {number} */ (sampled.get(sample.nodeId));
            sides[side] += size;
            const site = siteOf.get(sample.nodeId);
            sites[side].set(site, (sites[side].get(site) ?? 0) + size);
        }
    }
    if (engine || worker)
    {
        throw new Error('a mark was not sampled: the sides cannot be told apart');
    }
    return { ...sides, sites };
}

/** @param {number[]} values */
const median = values=>[...values].sort((a, b)=>a - b)[values.length >> 1];
console.log(`${remote ? 'remote' : 'direct'}, state ${doom ? 'doom' : 'none'}, `
    + `${draws} draws a frame of ${indexCount} indices, ${batch} a ring run, `
    + `${resident} other ranges kept, ${frames} frames (median of the last ${frames - warm}); `
    + `node ${process.versions.node}`);
for (let r = 0; r < runs; r++)
{
    const { perDraw, workerPerDraw, wireBytes, holds, groups, grown, copies } = await run();
    const sorted = [...perDraw].sort((a, b)=>a - b);
    const worker = [...workerPerDraw].sort((a, b)=>a - b);
    console.log(`run ${r + 1}: ${median(perDraw).toFixed(2)} µs a draw `
        + `(min ${sorted[0].toFixed(2)}, max ${sorted[sorted.length - 1].toFixed(2)}), `
        + `wire ${Math.round(wireBytes)} bytes a draw, ${holds.toFixed(1)} holds a frame`
        + (remote ? `; worker ${median(workerPerDraw).toFixed(2)} µs a draw (min ${
            worker[0].toFixed(2)})` : ''));
    console.log(groups ? `  bind groups: made ${groups.created}, found again ${groups.reused},`
        + ` held ${groups.held}, let go ${groups.letGo} in ${groups.generations} generations;`
        + ` misses by what they met first: ${Object.entries(groups.missedFor)
            .map(([kind, count])=>`${kind} ${count}`).join(', ') || 'none'}`
        : '  bind groups: not measured');
    console.log(`  memory grown mid-run from ${grown.from >> 20} to ${grown.to >> 20} MiB;`
        + (copies ? ` copies past 64 bytes: ${copies.within} within one buffer,`
            + ` ${copies.viewed} through a view` : ' copies: not measured'));
}
const profiler = new Session();
profiler.connect();
await profiler.post('HeapProfiler.enable');
const { profile } = await run(profiler);
if (args.includes('--profile'))
{
    writeFileSync(flag('--profile', ''), JSON.stringify(profile));
}
const { engine, worker, sites } = allocatedBySide(profile);
const kb = (/** @type {number} */ bytes)=>`${Math.round(bytes / (frames - warm) / 1024)} KB`;
console.log(`allocated a frame, sampled: engine ${kb(engine)}`
    + (remote ? `, worker ${kb(worker)}` : ''));
for (const side of /** @type {const} */ (['engine', 'worker']))
{
    const top = [...sites[side]].sort((a, b)=>b[1] - a[1]).slice(0, topSites);
    for (const [site, bytes] of remote || side === 'engine' ? top : [])
    {
        console.log(`  ${side} ${kb(bytes).padStart(7)}  ${site}`);
    }
}
process.exit(0);
