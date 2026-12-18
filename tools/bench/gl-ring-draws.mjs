#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the engine's thread spends a draw on when it plays an OpenGL context's command
 * ring (`opengl/commands.js` playRing) for a graphics worker: the recorded context
 * keeping state and the wire it is sent on. Each draw is preceded in the ring by the
 * state calls an ARB-program renderer sets for it (Doom 3's interaction: its arrays out
 * of a buffer object, fifteen program parameters, five textures), its indices copied by
 * the routine, unwritten since, so the draw names them by address. The played side runs
 * in the same thread, on a fake GPU, when the wire to it is full and at each frame's end;
 * its time is left out of the engine's figure and given apart as the worker's: a game's
 * engine waits for ring room when the worker is the slower of the two.
 * Each frame also redefines two dynamic vertex stores as Doom 3's vertex cache does
 * (glBufferDataARB of 65640 and 35008 bytes, the buffers handed out from its free list
 * the other way round each frame), and the run counts the holds a frame asks the run's
 * cache for on both sides: a graphics worker's hold waits for the engine's thread.
 *
 *   node tools/bench/gl-ring-draws.mjs [--draws 1100] [--indices 300] [--frames 24]
 *       [--batch 64] [--resident 3000] [--state doom|none] [--mode remote|direct] [--runs 3]
 *
 * --batch is how many draws the ring holds when the host reads it (a crossing call reads
 * it). --resident is how many other ranges the level drew before and the kept ranges still
 * hold. Prints µs a draw on the engine's side and on the worker's, the median over the
 * frames after the first three, a line a run.
 */

const graphics = new URL('../../modules/core/src/layers/graphics/', import.meta.url);
const at = (/** @type {string} */ path)=>new URL(path, graphics).href;
const { createOpengl } = await import(at('opengl/exports.js'));
const { GL } = await import(at('opengl/constants.js'));
const { GL_COMMANDS, playRing } = await import(at('opengl/commands.js'));
const { keptLooks } = await import(at('opengl/kept-ranges.js'));
const { createBackend } = await import(at('webgpu/backend.js'));
const { createFakeDevice } = await import(at('webgpu/internal/fake-device.js'));
const { createReceiver, createSender } = await import(at('remote/channel.js'));
const { placeRings } = await import(at('remote/ring.js'));
const { playedOpengl, recordedOpengl } = await import(at('remote/opengl.js'));
const { sharedGuest } = await import(at('remote/lending.fixture.js'));
const { roomy, testScratch } = await import(at('../cache/testing.fixture.js'));
const { glRun } = await import(at('opengl/run.fixture.js'));

const args = process.argv.slice(2);
/** @param {string} name @param {string} fallback */
const flag = (name, fallback)=>(args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const draws = Number(flag('--draws', '1100'));
const indexCount = Number(flag('--indices', '300'));
const frames = Number(flag('--frames', '24'));
const batch = Number(flag('--batch', '64'));
const doom = flag('--state', 'doom') === 'doom';
const remote = flag('--mode', 'remote') === 'remote';
const runs = Number(flag('--runs', '3'));
const resident = Number(flag('--resident', '3000'));

const bits = new DataView(new ArrayBuffer(4));
/** @param {number} value */
const floatBits = value=>{
    bits.setFloat32(0, value, true);
    return bits.getUint32(0, true);
};

/** One run: µs a draw for each frame measured, and the wire's bytes a draw. */
async function run(){
    const shared = await sharedGuest({ ramBytes: 64 << 20, lost: detail=>{
        throw new Error(detail);
    } });
    const bytes = shared.ram;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    let next = 48 << 20;
    const gpu = createFakeDevice({ quiet: true });
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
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
        run: glRun, guest: shared.guest, watchWrites: shared.watchWrites,
        holds: (/** @type {string} */ name, /** @type {number} */ length)=>{
            holdsAsked++;
            return roomy.api.hold(name, length);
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
                receiver.take();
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
    const gl = (name, ...values)=>table[name].handler(values);
    gl('wglSetPixelFormat', 0x900d, 1, 0);
    gl('wglMakeCurrent', 0x900d, gl('wglCreateContext', 0x900d));

    // A static buffer of 60-byte vertices (idDrawVert).
    const VERTS = 65536;
    const STRIDE = 60;
    const staging = 0x100000;
    shared.writing(staging, VERTS * STRIDE);
    for (let i = 0; i < VERTS * STRIDE; i += 4)
    {
        view.setFloat32(staging + i, (i % 977) / 977, true);
    }
    gl('glGenBuffersARB', 1, 0x3800);
    const vbo = view.getUint32(0x3800, true);
    gl('glBindBufferARB', GL.ARRAY_BUFFER, vbo);
    gl('glBufferDataARB', GL.ARRAY_BUFFER, VERTS * STRIDE, staging, GL.STATIC_DRAW);
    // Each draw's indices, never written again, as a model's triangles are; and those of
    // the level's other meshes, drawn once before, which the kept ranges hold too.
    const indicesAt = 0x1000000;
    const ranges = draws + resident;
    shared.writing(indicesAt, ranges * indexCount * 4);
    for (let d = 0; d < ranges; d++)
    {
        for (let i = 0; i < indexCount; i++)
        {
            view.setUint32(indicesAt + (d * indexCount + i) * 4, (d * 37 + i) % VERTS, true);
        }
    }
    // Five small textures, and an ARB vertex and fragment program bound.
    gl('glGenTextures', 5, 0x3000);
    const textures = [0, 1, 2, 3, 4].map(i=>view.getUint32(0x3000 + i * 4, true));
    shared.writing(staging, 64);
    for (const [unit, name] of textures.entries())
    {
        gl('glActiveTextureARB', GL.TEXTURE0 + unit);
        gl('glBindTexture', GL.TEXTURE_2D, name);
        gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
        gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, staging);
    }
    gl('glActiveTextureARB', GL.TEXTURE0);
    gl('glGenProgramsARB', 2, 0x3100);
    const programs = [
        [GL.VERTEX_PROGRAM_ARB, '!!ARBvp1.0\nMOV result.position, vertex.position;\n'
            + 'MOV result.texcoord[0], vertex.attrib[8];\n'
            + 'MOV result.color, program.env[17];\nEND\n'],
        [GL.FRAGMENT_PROGRAM_ARB, '!!ARBfp1.0\nTEMP c;\n'
            + 'TEX c, fragment.texcoord[0], texture[0], 2D;\n'
            + 'MUL result.color, c, program.env[0];\nEND\n'],
    ];
    for (const [k, [target, text]] of programs.entries())
    {
        const name = view.getUint32(0x3100 + k * 4, true);
        shared.writing(0x3200, text.length);
        bytes.set(new TextEncoder().encode(text), 0x3200);
        gl('glBindProgramARB', target, name);
        gl('glProgramStringARB', target, GL.PROGRAM_FORMAT_ASCII_ARB, text.length, 0x3200);
        gl('glEnable', target);
    }
    gl('glEnableClientState', GL.VERTEX_ARRAY);
    for (let index = 8; index < 12; index++)
    {
        gl('glEnableVertexAttribArrayARB', index);
    }
    gl('glVertexPointer', 3, GL.FLOAT, STRIDE, 0);
    // Two dynamic stores, their sizes and the buffers they go to as Doom 3's frames give them.
    gl('glGenBuffersARB', 2, 0x3810);
    const dynamic = [view.getUint32(0x3810, true), view.getUint32(0x3814, true)];
    const DYNAMIC_SIZES = [65640, 35008];
    shared.writing(0x200000, DYNAMIC_SIZES[0]);
    /** @param {number} f */
    const redefine = f=>{
        for (const [k, size] of DYNAMIC_SIZES.entries())
        {
            gl('glBindBufferARB', GL.ARRAY_BUFFER, dynamic[(k + f) % 2]);
            gl('glBufferDataARB', GL.ARRAY_BUFFER, size, 0x200000, GL.STATIC_DRAW);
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
    /** The state an interaction sets before its draw. @param {number} d */
    const state = d=>{
        record('glBindBufferARB', GL.ARRAY_BUFFER, vbo);
        record('glVertexPointer', 3, GL.FLOAT, STRIDE, 0);
        for (let index = 8; index < 12; index++)
        {
            record('glVertexAttribPointerARB', index, index === 8 ? 2 : 3, GL.FLOAT, 0, STRIDE,
                12 + (index - 8) * 12);
        }
        for (let p = 0; p < 15; p++)
        {
            const target = p < 13 ? GL.VERTEX_PROGRAM_ARB : GL.FRAGMENT_PROGRAM_ARB;
            const v = (d * 15 + p) % 97 / 97;
            record('glProgramEnvParameter4fvARB', target, p < 13 ? 4 + p : p - 13, 0x3300,
                floatBits(v), floatBits(1 - v), floatBits(v / 2), floatBits(1));
        }
        for (let unit = 4; unit >= 0; unit--)
        {
            record('glActiveTextureARB', GL.TEXTURE0 + unit);
            record('glBindTexture', GL.TEXTURE_2D, textures[(unit + d) % 5]);
        }
    };
    /** A run of the ring: `count` draws from the `first`, each after its state. */
    const play = (/** @type {number} */ first, /** @type {number} */ count)=>{
        write = ringAt;
        shared.writing(ringAt, count * (2048 + indexCount * 4));
        for (let d = first; d < first + count; d++)
        {
            if (doom)
            {
                state(d);
            }
            const source = indicesAt + d * indexCount * 4;
            record('glDrawElements', GL.TRIANGLES, indexCount, GL.UNSIGNED_INT, source);
            bytes.copyWithin(write, source, source + indexCount * 4);
            view.setUint32(write - 20, 24 + indexCount * 4, true);
            write += indexCount * 4;
        }
        const records = bytes.subarray(ringAt, write);
        const now = keptLooks();
        const t0 = performance.now() - workerMs;
        opengl.withContext((/** @type {any} */ context)=>playRing(context, records, since,
            { kept: 0, handed: 0, written: 0 }));
        since = now;
        return performance.now() - workerMs - t0;
    };
    let since = 0;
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
    for (let f = 0; f < frames; f++)
    {
        gl('glClear', GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT);
        sender?.flush();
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
        sender?.flush();
        take?.();
        if (f >= 3)
        {
            perDraw.push(ms / draws * 1000);
            workerPerDraw.push((workerMs - workerBefore) / draws * 1000);
            wire += (sender?.sent().bytes ?? 0) - wireBefore;
            holds += holdsAsked - holdsBefore;
        }
        await gl('wglSwapBuffers', 0x900d);
        while (queued.length <= f)
        {
            await new Promise(resolve=>setTimeout(resolve, 0));
        }
        await queued[f];
    }
    gl('wglMakeCurrent', 0, 0);
    for (const end of ends)
    {
        end();
    }
    return { perDraw, workerPerDraw, wireBytes: wire / (frames - 3) / draws,
        holds: holds / (frames - 3) };
}

/** @param {number[]} values */
const median = values=>[...values].sort((a, b)=>a - b)[values.length >> 1];
console.log(`${remote ? 'remote' : 'direct'}, state ${doom ? 'doom' : 'none'}, `
    + `${draws} draws a frame of ${indexCount} indices, ${batch} a ring run, `
    + `${resident} other ranges kept, ${frames} frames (median of the last ${frames - 3}); `
    + `node ${process.versions.node}`);
for (let r = 0; r < runs; r++)
{
    const { perDraw, workerPerDraw, wireBytes, holds } = await run();
    const sorted = [...perDraw].sort((a, b)=>a - b);
    const worker = [...workerPerDraw].sort((a, b)=>a - b);
    console.log(`run ${r + 1}: ${median(perDraw).toFixed(2)} µs a draw `
        + `(min ${sorted[0].toFixed(2)}, max ${sorted[sorted.length - 1].toFixed(2)}), `
        + `wire ${Math.round(wireBytes)} bytes a draw, ${holds.toFixed(1)} holds a frame`
        + (remote ? `; worker ${median(workerPerDraw).toFixed(2)} µs a draw (min ${
            worker[0].toFixed(2)})` : ''));
}
process.exit(0);
