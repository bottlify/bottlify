/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What an OpenGL program's calls put into the batches a graphics worker is
 * sent: a level's load -- textures plain and compressed, a static buffer --
 * then frames that rewrite a dynamic buffer, map another, and draw from
 * client arrays, all across a root's two rings as they cross to the worker.
 * The sender's figures are read after the load and after every frame, so a
 * test and a measurement read the bytes per upload and per frame by kind.
 */

import assert from 'node:assert/strict';
import { createOpengl } from '../opengl/exports.js';
import { GL } from '../opengl/constants.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { createReceiver, createSender } from './channel.js';
import { CALLS_BYTES, REPLIES_BYTES, createRingMemory } from './ring.js';
import { playedOpengl, recordedOpengl } from './opengl.js';
import { gpuReads } from '../seam/frames-contract.itest.js';
import { sharedGuest } from './lending.fixture.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { glRun } from '../opengl/run.fixture.js';
import { GL_COMMANDS, playRing } from '../opengl/commands.js';
import { markRun } from '../opengl/mark-run.fixture.js';
import { keptLooks } from '../opengl/kept-ranges.js';
import { createGpuRenderer } from '../opengl/gpu.js';
import { COMMAND } from '../seam/block.js';

/** @param {number} value */
const floatBits = value=>{
    const view = new DataView(new ArrayBuffer(4));
    view.setFloat32(0, value, true);
    return view.getUint32(0, true);
};

/**
 * @typedef {Object} Traffic
 * @property {any} diagnostics       the device's, read after the last frame (`gpu.keptTexels`)
 * @property {number} loadBytes        batch bytes the load published
 * @property {number} uploadedBytes    the texels and buffer data the load uploaded
 * @property {number[]} frameBytes     batch bytes each frame published
 * @property {number} frameDataBytes   the data a frame hands the device (dynamic, mapped, arrays)
 * @property {{ name: string, count: number, bytes: number }[]} methods  the sender's
 *     `methodBytes`
 * @property {{ kept: number, handed: number, written: number }} named  the ring's draws by how
 *     their indices were marked
 * @property {Record<string, number>} lentBy  its `lentBy`: what was lent where it lies, by
 *     what the calls read it for
 */

/**
 * What a scene plays with: the exports, the memory, a ring's draw of indices at an address, the
 * swap played to its end, the device and its backend.
 *
 * @typedef {{ gl: (name: string, ...args: number[]) => any, view: DataView,
 *     writing: (address: number, length: number) => void,
 *     ringDraw: (address: number, count: number, mode?: number) => void,
 *     swap: () => Promise<void>, gpu: any, backend: any }} Stage
 */

/**
 * @param {Object} [options]
 * @param {number} [options.textures]  how many 256x256 levels, half RGBA, half DXT5
 * @param {number} [options.frames]
 * @param {number} [options.stillBytes]  the static buffer's bytes
 * @param {boolean} [options.remote]  false: the contexts draw themselves, no worker
 * @param {(diagnostics: () => any) => void | Promise<void>} [options.loaded]  told when the
 *     load is published, with what reads the played device's diagnostics then
 * @param {import('../internal/texel-store.js').TexelCache | null} [options.texelCache]  where the
 *     played device's levels no draw needs yet wait: the run's cache, whatever its ceiling
 * @param {number} [options.idleSwaps]  frames swapped between the load and the first draw, so
 *     the device's periodic spill (`SPILL_SWAPS`) finds the whole load undrawn
 * @param {number} [options.restSwaps]  and before the last, in which nothing is drawn
 * @param {() => void | Promise<void>} [options.drawn]  told when the last frame is played,
 *     both sides still open
 * @param {number} [options.ringIndices]  each frame also draws the static buffer by this
 *     many 32-bit indices out of the program's memory, never written again, as the
 *     command ring plays a draw whose routine copied them (`playRing`)
 * @param {{ scratches: (name: string) => import('../../cache/scratch.js').Scratch,
 *     holds: (name: string, length: number, whole?: boolean) =>
 *         import('../../cache/scratch.js').Held,
 *     lose: (detail: string, severity?: 'loss') => void }} [options.rooms]  the played device's
 *     rooms and its backend's, and who is told of its losses
 * @param {(detail: string, severity?: 'loss') => void} [options.lose]  told what the played
 *     contexts say
 * @param {Uint8Array | Uint8Array[] | null} [options.passed]  the ring's draws the engine leaves
 *     to the worker (`PASSED`)
 * @param {(stage: Stage) => Promise<void>} [options.scene]  plays its own frames after the load
 * @returns {Promise<Traffic & { drawn: string[] }>}  `drawn`: what each frame's
 *     draws read (`gpuReads`), with `rooms`
 */
export async function glTraffic(options = {}){
    const { textures = 8, frames = 4, stillBytes = 1 << 20, remote = true,
        loaded = undefined, drawn = undefined, texelCache = null, idleSwaps = 0,
        restSwaps = 0, ringIndices = 0, rooms = undefined, lose = undefined, passed = null,
        scene = undefined } = options;
    // The RAM lies in a run's memory beside the lending, as a process's in a space.
    const shared = await sharedGuest({ ramBytes: 64 << 20,
        lost: detail=>assert.fail(detail) });
    const bytes = shared.ram;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    let next = 48 << 20;
    // Quiet: the device keeps one copy of what it is handed, as a GPU does, and no log.
    const gpu = createFakeDevice({ quiet: !rooms });
    const reads = rooms ? gpuReads(gpu) : null;
    const backend = createBackend({ scratches: rooms?.scratches ?? testScratch,
        device: gpu.device, queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 });
    /** @type {(() => void)[]} */
    const ends = [];
    /** @type {ReturnType<typeof createSender> | null} */
    let sender = null;
    /** @type {(PromiseLike<unknown> | null)[]} */
    const queued = [];
    /** @type {any} */
    let playedSide = null;
    const { borrower } = shared;
    /** The program writes its memory, after the holds over it. @param {number} at @param {number} end @param {number} value */
    const fill = (value, at, end)=>{
        shared.writing(at, end - at);
        bytes.fill(value, at, end);
    };
    const opengl = createOpengl({
        run: glRun,
        guest: shared.guest,
        watchWrites: shared.watchWrites,
        holds: roomy.api.hold,
        scratch: { allocate: (/** @type {number} */ length)=>{
            const at = next;
            next += length + 15 & ~15;
            return at;
        } },
        screen: ()=>({ width: 64, height: 64 }),
        present: ()=>{},
        backend: ()=>backend,
        createRenderer: createGpuRenderer,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        frameQueued: (/** @type {PromiseLike<unknown> | null | undefined} */ settled)=>{
            // An immediate replay is on the queue already.
            queued.push(settled ?? null);
            return null;
        },
        remote: remote ? (/** @type {any} */ factory, /** @type {any} */ services)=>{
            const rings = { calls: createRingMemory({ capacity: CALLS_BYTES, align: 8 }),
                replies: createRingMemory({ capacity: REPLIES_BYTES, align: 8 }) };
            const played = playedOpengl(made=>{
                playedSide = factory(made);
                return playedSide;
            }, { ...services, texelCache,
                ...rooms ? { holds: rooms.holds, divergence: rooms.lose } : {},
                ...lose ? { divergence: lose } : {},
                writeBack: services.guest.setBytes,
                unkept: ()=>receiver.post({ type: 'unkept' }),
                borrower });
            const receiver = createReceiver({ played: /** @type {any} */ (played), rings });
            const made = createSender({ rings, lending: shared.lent,
                on: { divergence: (_, detail)=>assert.fail(detail) } });
            sender = made;
            ends.push(()=>{
                made.close();
                receiver.close();
                borrower.close();
            });
            return recordedOpengl(factory, { ...services, markRun }, made, shared.holdPages);
        } : undefined,
    });
    const table = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
        opengl.table);
    const named = { kept: 0, handed: 0, written: 0 };
    /** @param {string} name @param {number[]} args */
    const gl = (name, ...args)=>table[name].handler(args);
    try
    {
        assert.equal(gl('wglSetPixelFormat', 0x900d, 1, 0), 1);
        assert.equal(gl('wglMakeCurrent', 0x900d, gl('wglCreateContext', 0x900d)), 1);
        const channel = /** @type {ReturnType<typeof createSender> | null} */ (
            /** @type {unknown} */ (sender));
        /** Batch bytes published so far, everything written handed over. */
        const published = ()=>{
            channel?.flush();
            return channel?.sent().bytes ?? 0;
        };

        // The load: a level's images out of one staging buffer the program
        // fills again for each, then a static buffer.
        const staging = 0x100000;
        let uploaded = 0;
        gl('glGenTextures', textures, 0x3000);
        for (let index = 0; index < textures; index++)
        {
            const name = view.getUint32(0x3000 + index * 4, true);
            gl('glBindTexture', GL.TEXTURE_2D, name);
            // One level only: a mipmapped filter would leave the texture incomplete, and a
            // draw samples nothing of an incomplete texture, so no level would reach the device.
            gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
            fill(index + 1, staging, staging + 256 * 256 * 4);
            if (index % 2 === 0)
            {
                gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 256, 256, 0, GL.RGBA,
                    GL.UNSIGNED_BYTE, staging);
                uploaded += 256 * 256 * 4;
            }
            else
            {
                gl('glCompressedTexImage2DARB', GL.TEXTURE_2D, 0,
                    GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, 256, 256, 0, 256 * 256, staging);
                uploaded += 256 * 256;
            }
        }
        gl('glGenBuffersARB', 3, 0x3800);
        const [still, dynamic, mapped] = [0, 1, 2].map(at=>view.getUint32(0x3800 + at * 4, true));
        shared.writing(staging, stillBytes);
        for (let at = 0; at < stillBytes; at += 4)
        {
            view.setFloat32(staging + at, (at >> 2) % 64, true);
        }
        gl('glBindBufferARB', GL.ARRAY_BUFFER, still);
        gl('glBufferDataARB', GL.ARRAY_BUFFER, stillBytes, staging, GL.STATIC_DRAW);
        uploaded += stillBytes;
        const dynamicBytes = 64 << 10;
        gl('glBindBufferARB', GL.ARRAY_BUFFER, dynamic);
        gl('glBufferDataARB', GL.ARRAY_BUFFER, dynamicBytes, 0, GL.DYNAMIC_DRAW);
        gl('glBindBufferARB', GL.ARRAY_BUFFER, mapped);
        gl('glBufferDataARB', GL.ARRAY_BUFFER, dynamicBytes, 0, GL.STREAM_DRAW);
        gl('glBindBufferARB', GL.ARRAY_BUFFER, 0);
        const loadBytes = published();
        await loaded?.(()=>playedSide?.diagnostics());

        /** The frame shown, and played to its end. */
        const swap = async()=>{
            const shown = queued.length;
            await gl('wglSwapBuffers', 0x900d);
            while (queued.length <= shown)
            {
                await new Promise(resolve=>setTimeout(resolve, 0));
            }
            await queued[shown];
        };
        /** @param {number} swaps */
        const rest = async swaps=>{
            for (let k = 0; k < swaps; k++)
            {
                gl('glClear', GL.COLOR_BUFFER_BIT);
                await swap();
            }
        };
        await rest(idleSwaps);

        /**
         * The record as the routine leaves it: the arguments, the indices copied after; the ring
         * read after the last frame's.
         *
         * @param {number} address @param {number} count @param {number} [mode]
         */
        const ringDraw = (address, count, mode = GL.TRIANGLES)=>{
            const since = keptLooks();
            // A routine that is asked for less than none copies none.
            const copied = Math.max(0, count);
            const words = new Uint32Array(COMMAND.ARGS / 4 + 4 + copied);
            words.set([GL_COMMANDS.commandSlot('glDrawElements'), words.byteLength,
                mode, count, GL.UNSIGNED_INT, address]);
            words.set(new Uint32Array(bytes.buffer, bytes.byteOffset + address, copied),
                COMMAND.ARGS / 4 + 4);
            opengl.withContext(context=>playRing(context, new Uint8Array(words.buffer), since,
                named, passed));
        };
        await scene?.({ gl, view, writing: shared.writing, ringDraw, swap, gpu, backend });

        const clientBytes = 3 * 8 * 1024;
        // The ring draw's indices: 0, 1, 2, ... into the static buffer.
        const INDICES = 0x210000;
        shared.writing(INDICES, ringIndices * 4);
        for (let index = 0; index < ringIndices; index++)
        {
            view.setUint32(INDICES + index * 4, index % (3 * 64), true);
        }
        /** @type {number[]} */
        const frameBytes = [];
        /** @type {string[]} */
        const draws = [];
        let called = reads?.length ?? 0;
        for (let frame = 0; frame < frames; frame++)
        {
            await rest(frame === frames - 1 ? restSwaps : 0);
            const before = published();
            gl('glClear', GL.COLOR_BUFFER_BIT);
            gl('glEnableClientState', GL.VERTEX_ARRAY);
            // A dynamic buffer the program rewrites whole every frame.
            fill(frame + 1, staging, staging + dynamicBytes);
            gl('glBindBufferARB', GL.ARRAY_BUFFER, dynamic);
            gl('glBufferSubDataARB', GL.ARRAY_BUFFER, 0, dynamicBytes, staging);
            gl('glVertexPointer', 2, GL.FLOAT, 0, 0);
            gl('glDrawArrays', GL.TRIANGLES, 0, dynamicBytes / 8);
            // A buffer it maps and writes every frame.
            gl('glBindBufferARB', GL.ARRAY_BUFFER, mapped);
            const at = await gl('glMapBufferARB', GL.ARRAY_BUFFER, GL.WRITE_ONLY);
            assert.notEqual(at, 0);
            fill(frame + 2, at, at + dynamicBytes);
            assert.equal(gl('glUnmapBufferARB', GL.ARRAY_BUFFER), 1);
            gl('glVertexPointer', 2, GL.FLOAT, 0, 0);
            gl('glDrawArrays', GL.TRIANGLES, 0, dynamicBytes / 8);
            // Vertices out of the program's own memory, written every frame.
            gl('glBindBufferARB', GL.ARRAY_BUFFER, 0);
            shared.writing(0x200000, clientBytes);
            for (let vertex = 0; vertex < clientBytes / 8; vertex++)
            {
                view.setFloat32(0x200000 + vertex * 8, (vertex + frame) % 64, true);
                view.setFloat32(0x200000 + vertex * 8 + 4, vertex % 64, true);
            }
            gl('glVertexPointer', 2, GL.FLOAT, 0, 0x200000);
            gl('glDrawArrays', GL.TRIANGLES, 0, clientBytes / 8);
            // The static buffer, drawn as it was.
            gl('glBindBufferARB', GL.ARRAY_BUFFER, still);
            gl('glVertexPointer', 2, GL.FLOAT, 0, 0);
            gl('glDrawArrays', GL.TRIANGLES, 0, 3 * 64);
            if (ringIndices > 0)
            {
                ringDraw(INDICES, ringIndices);
            }
            // Every texture drawn, so each level reaches the device.
            gl('glEnable', GL.TEXTURE_2D);
            for (let index = 0; index < textures; index++)
            {
                gl('glBindTexture', GL.TEXTURE_2D, view.getUint32(0x3000 + index * 4, true));
                gl('glDrawArrays', GL.TRIANGLES, 0, 3);
            }
            gl('glDisable', GL.TEXTURE_2D);
            gl('glDisableClientState', GL.VERTEX_ARRAY);
            gl('glColor3f', floatBits(1), floatBits(1), floatBits(1));
            await swap();
            frameBytes.push(published() - before);
            draws.push(reads?.slice(called).join('\n') ?? '');
            called = reads?.length ?? 0;
        }
        await drawn?.();
        const diagnostics = playedSide?.diagnostics();
        return { drawn: draws, diagnostics, loadBytes, uploadedBytes: uploaded, frameBytes,
            frameDataBytes: 2 * dynamicBytes + clientBytes,
            methods: channel?.methodBytes() ?? [], lentBy: channel?.lentBy() ?? {},
            named };
    }
    finally
    {
        gl('wglMakeCurrent', 0, 0);
        for (const end of ends.splice(0))
        {
            end();
        }
    }
}
