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

import { createRecording, playedInPlace } from './replay.js';
import { playedKeep, recordedKeep } from '../opengl/kept-ranges.js';
import { GL_COUNTS } from './counted.js';
import { spentOnceSent } from '../internal/recorded.js';
import { createPort, observed } from '../../../system/port.js';

// The destination follows the context arguments at these indices.
const BLOCK_READS = new Map([
    ['glGetCompressedTexImageARB', 2], ['glGetCompressedTextureImage', 3],
    ['glGetCompressedTextureSubImage', 4],
]);

/** The calls whose answers only the renderer has: what it says of itself, and the pixels it drew. */
const ANSWERED = new Set(['diagnostics', 'glReadPixels', 'glReadnPixels', 'glGetQueryObject',
    'readDrawable',
    // A level's image: this side keeps no texels, the side that draws reads the device.
    'glGetTexImage', 'glGetTextureImage', 'glGetTextureSubImage', 'getnTexImage',
    ...BLOCK_READS.keys(),
    // And a buffer object's bytes, which this side keeps only once asked for them.
    'bufferStore',
    // What the engine's context leaves out of a ring's runs (`PASSED`).
    'glGetProgramEnvParameterfvARB', 'glGetProgramLocalParameterfvARB', 'getUniform',
    'getnUniform']);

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

/** The root of contexts on bitmaps, with no device. @param {any} factory @param {any} services */
const rootOfBitmaps = (factory, services)=>(factory.onBitmaps ?? factory)(
    // cold: once a process
    { ...services, backend: undefined, createRenderer: undefined });

/**
 * The root the program's contexts are made by: every call on it and on the
 * contexts it makes made on contexts with no renderer behind them, and sent.
 *
 * @param {(services: import('../opengl/root.js').OpenglRootServices) => any} factory
 *     `createOpenglRoot`
 * @param {import('../opengl/root.js').OpenglRootServices} services
 * @param {import('./replay.js').Transport} transport
 * @param {import('./fence.js').PageHold['hold']} [holdPages]  where the transport lends:
 *     what a call reads is lent where it lies (`createRecording`)
 * @returns {any}
 */
export function recordedOpengl(factory, services, transport, holdPages){
    /** @type {ReturnType<typeof createRecording> | null} */
    let recording = null;
    const { guest, allocate } = services;
    // The client ranges a draw reads, lent once until written.
    const keep = guest && recordedKeep(guest, services.watchWrites,
        (address, length)=>recording?.read(address, length));
    // The played side found one it was named and does not have.
    transport.onUnkept?.(()=>keep?.doubt());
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
        // But a call refused here, which that side never hears of.
        refused: services.divergence,
        // What the contexts read and write there the played side is told of.
        guest: guest && createPort(observed(guest, {
            read: (address, length)=>recording?.read(address, length),
            wrote: (address, length)=>recording?.wrote(address, length),
        }), guest.pointerSize),
        // Both contexts know the buffer's contents. Only the guest needs the initial bytes.
        fillMap: guest?.setBytes,
        keep,
        allocate: allocate && ((/** @type {number} */ bytes)=>{
            // GL lends the exact mapped range on flush or unmap. No lock needs its block.
            const address = allocate(bytes);
            recording?.allocated(address);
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
        counting: GL_COUNTS,
        readsAs: glReadsAs,
        readsAlone: true,
        // Everything a call reads is lent and held, client arrays too: a store of the
        // program's into them before the worker read them waits for it, or stashes them.
        holdPages,
    });
    // A model has no blocks. Its legacy read can raise INVALID_OPERATION
    // even when the played side has the exact bytes. Keep earlier errors
    // and use the played result for this call alone.
    const recorded = recording.root;
    const create = recorded.CreateContext;
    /** @type {any} */
    let bitmaps = null;
    recorded.CreateContext = (/** @type {any} */ options)=>{
        if (options?.processor)
        {
            // Its picture is the bitmap's, on this side: there is nothing to send.
            bitmaps ??= rootOfBitmaps(factory, services);
            return bitmaps.CreateContext(options);
        }
        return blocksRead(create.call(recorded, options));
    };
    /** Its reads of blocks, answered so. @param {any} context */
    const blocksRead = context=>{
        // cold: as a context is made
        for (const [name, destination] of BLOCK_READS)
        {
            const read = context[name];
            context[name] = async(/** @type {any[]} */ ...args)=>{
                args[destination] = { offset: args[destination] ?? 0 };
                const previous = context.takeError();
                const reply = read.apply(context, args);
                const modelError = context.takeError();
                context.putError(previous);
                const result = await reply; // cold: the device is waited for
                if (result instanceof Uint8Array)
                {
                    return result;
                }
                const error = result?.error ?? modelError;
                if (error)
                {
                    context.putError(context.takeError() || error);
                }
                else if (result?.bufferName)
                {
                    // An earlier query may have cached this store on the model.
                    const id = result.bufferName;
                    const version = context.storeVersion(id);
                    // cold: as above
                    context.takeStore(id, await context.bufferStore(id), version);
                }
                return null;
            };
        }
        return context;
    };
    const { close } = recorded;
    recorded.close = ()=>{
        close?.call(recorded);
        bitmaps?.close?.();
    };
    return recorded;
}

/**
 * The root that draws, over the program's memory read where it lies.
 *
 * @param {(services: import('../opengl/root.js').OpenglRootServices) => any} factory
 * @param {import('../opengl/root.js').OpenglRootServices & { pointerSize?: 4 | 8,
 *     writeBack: (address: number, bytes: Uint8Array) => void,
 *     borrower?: import('./lending.js').Borrower }} services
 *     what the factory is given but for memory: `writeBack` is where what the played
 *     contexts write outside a call goes, and nothing does today; `pointerSize`, the
 *     process's (`connect.js`); `borrower`, the lending's reading side (`fence.js`)
 * @returns {{ root: any, play: (call: import('./wire.js').ReadCall) => any,
 *     read: (buffer: ArrayBufferLike, each: (call: import('./wire.js').ReadCall) => boolean | void,
 *         length?: number, start?: number)
 *         => number | undefined,
 *     spent: (buffer: ArrayBufferLike, give: () => void) => void }}
 */
export function playedOpengl(factory, services){
    const played = playedInPlace(memory=>factory({
        ...services,
        model: false,
        guest: memory.guest,
        keep: playedKeep(memory.guest, memory.lent),
        allocate: memory.allocate,
        free: memory.free,
    }), { write: services.writeBack, pointerSize: services.pointerSize,
        borrower: services.borrower, counting: GL_COUNTS, lostAnswer: 0,
        lose: services.divergence && (detail=>services.divergence?.(detail, 'loss')) });
    return { ...played, spent: spentOnceSent(played, ()=>played.root.filled?.()) };
}
