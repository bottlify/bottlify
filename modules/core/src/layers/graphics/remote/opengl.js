/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The two halves of an OpenGL root whose contexts draw somewhere else: the
 * recorded root the program's contexts are made by, whose renderer only keeps
 * state, and the played root that draws.
 *
 * A context reads the program's memory at the call -- pixels, buffer data,
 * program text, indices, and the client arrays a draw reaches -- rather than
 * through locks, so what the recorded one reads is sent ahead of each call,
 * and the played one reads the same bytes at the same call.
 */

import { createRecording, playedOverMirror } from './replay.js';
import { createLocker } from './fence.js';
import { createPort, observed } from '../../../system/port.js';

/** The calls whose answers only the renderer has: what it says of itself, and the pixels it drew. */
const ANSWERED = new Set(['diagnostics', 'glReadPixels', 'glGetQueryObject', 'readDrawable',
    // A level's image: this side keeps no texels, the side that draws reads the device.
    'glGetTexImage', 'glGetTextureImage', 'glGetTextureSubImage', 'getnTexImage',
    'glGetCompressedTexImageARB']);

/** What the calls read that is lent where it lies, where the memory is shared (`fence.js`). */
const LENT_READS = new Set(['texels', 'buffers']);

/**
 * What a call reads the program's memory for, as the channel counts it
 * (`readsBy`): texels, buffer data, a mapped buffer's bytes, the client
 * arrays a draw reaches, program text, or other things.
 *
 * @param {string} name
 * @returns {string}
 */
export const glReadsAs = name=>(
    /^gl(Compressed)?(Tex|Texture|MultiTex)(Sub)?Image|^glDrawPixels|^glBitmap|^glColor(Sub)?Table|^glConvolutionFilter/.test(name)
        ? 'texels'
        : /^gl(Unmap|FlushMapped)/.test(name) ? 'mapped'
            : /^gl(Named)?Buffer(Sub)?Data|^gl(Named)?BufferStorage/.test(name) ? 'buffers'
                : /^gl(Multi)?Draw|^glArrayElement|^glCallList/.test(name) ? 'arrays'
                    : /^gl(ShaderSource|ProgramString|ShaderBinary|ProgramBinary)/.test(name)
                        ? 'programs' : 'other');

/**
 * The root the program's contexts are made by: every call on it and on the
 * contexts it makes made on contexts with no renderer behind them, and sent.
 *
 * @param {(services: import('../opengl/root.js').OpenglRootServices) => any} factory
 *     `createOpenglRoot`
 * @param {import('../opengl/root.js').OpenglRootServices} services
 * @param {import('./replay.js').Transport} transport
 * @param {{ fence: SharedArrayBuffer, pages: import('./fence.js').PageHold,
 *     waitUntil?: (fence: Int32Array, number: number, deadline: number) => boolean,
 *     placed?: (address: number, length: number) => number } | null}
 *     [lending]  where the played side reads the program's memory in place: the fence it
 *     publishes, the memory layer's hold of pages from the program's writes, and where a
 *     span lies whole in the memory the played side reads (`placeOf`). The
 *     texels a call reads are then lent rather than copied into the batch
 * @returns {any}
 */
export function recordedOpengl(factory, services, transport, lending = null){
    /** @type {ReturnType<typeof createRecording> | null} */
    let recording = null;
    const { guest, allocate } = services;
    const root = factory({
        ...services,
        model: true,
        backend: undefined,
        createSampler: undefined,
        // The played side's renderer paces the frames, through the channel.
        frameQueued: undefined,
        // What the played contexts have to say about the program is the
        // whole of it; these would add what only lacking a renderer makes
        // them say.
        divergence: undefined,
        // What the contexts read and write there the played side is told of.
        guest: guest && createPort(observed(guest, {
            read: (address, length)=>recording?.read(address, length),
            wrote: (address, length)=>recording?.wrote(address, length),
        }), guest.pointerSize),
        // What the played context writes in its own memory the same: a map's
        // bytes, the store's, which the played map writes there too.
        twin: (/** @type {() => void} */ work)=>(recording ? recording.twin(work) : work()),
        allocate: allocate && ((/** @type {number} */ bytes)=>{
            // A refusal too: the played context is given the same answer.
            const address = allocate(bytes);
            recording?.allocated(address, Math.max(bytes, 1));
            return address;
        }),
    });
    recording = createRecording({
        root,
        // Contexts given no memory of the program's read none.
        guest: /** @type {import('../../../system/port.js').Port} */ (guest),
        transport,
        answered: (_, name)=>ANSWERED.has(name),
        answers: ANSWERED,
        readsAs: glReadsAs,
        locker: lending && createLocker({ fence: lending.fence, pages: lending.pages,
            flush: flushOf(transport), waitUntil: lending.waitUntil, placed: lending.placed }),
        // Texels and buffer data: what a program hands over once and rarely
        // writes again before the next frame. Not the client arrays a draw
        // reaches, which it writes every frame and would wait on each time.
        lends: name=>LENT_READS.has(glReadsAs(name)),
    });
    return recording.root;
}

/**
 * How a lender hands what is recorded over now, before it waits on the fence:
 * a transport that cannot is no transport to lend over.
 *
 * @param {import('./replay.js').Transport} transport @returns {() => void}
 */
const flushOf = transport=>{
    const { flush } = transport;
    if (typeof flush !== 'function')
    {
        throw new Error('remote: an OpenGL root lends over a transport it cannot flush');
    }
    return ()=>flush.call(transport);
};

/**
 * The root that draws, over a guest memory of only the bytes it was sent.
 *
 * @param {(services: import('../opengl/root.js').OpenglRootServices) => any} factory
 * @param {import('../opengl/root.js').OpenglRootServices & { pointerSize?: 4 | 8,
 *     writeBack: (address: number, bytes: Uint8Array) => void,
 *     fenced?: ReturnType<typeof import('./fence.js').createFenceReader> }} services
 *     what the factory is given but for memory, which is the mirror's: `writeBack` is where
 *     what the played contexts write outside a call goes, and nothing does today;
 *     `pointerSize`, the process's (`connect.js`); `fenced`, the program's memory where
 *     the recorded side lends what a call reads (`fence.js`)
 * @returns {{ root: any, play: (call: import('./wire.js').ReadCall) => any,
 *     read: (buffer: ArrayBufferLike, each: (call: import('./wire.js').ReadCall) => boolean | void,
 *         length?: number, start?: number)
 *         => number | undefined,
 *     spent: (buffer: ArrayBufferLike, give: () => void) => void }}
 */
export function playedOpengl(factory, services){
    return playedOverMirror(memory=>factory({
        ...services,
        model: false,
        guest: memory.guest,
        allocate: memory.allocate,
        free: memory.free,
    }), { write: services.writeBack, pointerSize: services.pointerSize, fenced: services.fenced });
}
