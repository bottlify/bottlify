/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createDecoder, decoderSession, fetchDecoder } from './internal/decoder.js';
import { createIjlLibrary } from './internal/ijl.js';

/**
 * media -- the video and audio inside a cinematic, decoded.
 *
 * A thin module over one wasm binary. Everything interesting is in
 * internal/decoder.js and in the C behind it; this file only decides when the
 * binary is instantiated and what a build without one does.
 *
 * Nothing is instantiated until prepare or the first open. Assembling the module
 * graph has to stay cheap, and a program that never plays a video should not
 * pay several megabytes of compilation for the possibility.
 *
 * The instance is a service of the run rather than of the machine: a decoder
 * built by another machine -- the process this one replaced -- is handed in as
 * `config.instance` and used without instantiating, and `dispose` closes only
 * the clips this machine opened, leaving the instance for the next one.
 *
 * Beside it, internal/ holds the still-image and texture codecs (JPEG, GIF,
 * TIFF, PNG and the inflate under it, S3TC) as plain functions: the layers that require
 * media - win32's imaging and D3DX, the drawing APIs - import them, so each
 * format is read and written in one place.
 */

/** The media layer's module for one graph; see `defaultModules`. */
export function createMediaModule(){
    /**
     * The instance this module object made last, for `diagnostics()` and
     * `dispose()`. Every graph is given module objects of its own
     * (`defaultModules`), so a child's graph built beside its parent's has
     * its own and neither one's going reaches the other's.
     *
     * The module contract puts both on the module rather than on the api, so
     * something outside a `create()` call has to be able to see in. That is
     * the only reason this exists, and it holds a reference rather than the
     * state itself -- the binary, the decoder view and the given instance
     * belong to the closure `create()` returns, so a second instance in one
     * realm cannot take the first one's clips. Disposing marks the instance
     * closed, so a call still in flight when the machine went away gets the
     * refusal a build with no decoder binary gets instead of dereferencing
     * what is gone.
     *
     * @type {any}
     */
    let current = null;

    return {
        name: 'media',
        version: '0.1.0',
        requires: /** @type {readonly string[]} */ (['log']),

        /**
         * @param {any} config
         * @returns {Promise<any>}
         */
        async create(config){
            /**
             * Everything this instance owns, and whether it is still open.
             *
             * The calls an api hands out close over this object rather than over
             * module-level bindings, because `create()` may run more than once in
             * one realm -- a process replacement does, and the plan for more than
             * one machine in a worker needs two at once -- so each run keeps its
             * own decoder view.
             *
             * @type {{ decoderInstance: any, decoder: any, binary: BufferSource | null,
             *     url: string | null, fetching: AbortController | null,
             *     loading: Promise<any> | null, issues: string[],
             *     ijl: ReturnType<typeof createIjlLibrary> | null, disposed: boolean }}
             */
            const state = {
                decoderInstance: null,
                decoder: null,
                binary: config?.wasmBytes ?? null,
                url: config?.wasmUrl || null,
                fetching: null,
                loading: null,
                issues: [],
                ijl: null,
                disposed: false,
            };
            // A decoder another machine in this run already made. Given, this
            // machine's clips are opened over its memory and codecs instead of a
            // second instantiation of the same binary.
            const given = config?.instance ?? null;
            // The JPEG library a program ships beside itself, hosted: it reaches
            // guest memory through the thunks the assembling caller hands down,
            // the same way the sound layer's hosted provider does.
            state.ijl = config?.guest && config?.allocate
                ? createIjlLibrary({
                    guest: config.guest, allocate: config.allocate, warn: config.warn,
                })
                : null;
            if (!state.binary && !given && !state.url)
            {
                state.issues.push('No decoder binary was configured: nothing can be played.');
            }

            /**
             * Takes an instance under this machine's name: shared, readied, wrapped.
             *
             * @param {any} built
             */
            const adopt = built=>{
                if (state.disposed)
                {
                    throw new Error('media: closed during load');
                }
                state.binary = null;
                state.issues.length = 0;
                state.decoderInstance = built;
                state.decoder = decoderSession(built);
                return state.decoder;
            };
            if (given)
            {
                adopt(given);
            }

            /**
             * One load for every concurrent caller. A failed request can be
             * retried by a later open, without accumulating failed promises.
             */
            const load = ()=>{
                if (state.disposed)
                {
                    return Promise.reject(new Error('media: closed during load'));
                }
                if (state.decoder)
                {
                    return Promise.resolve(state.decoder);
                }
                if (state.loading)
                {
                    return state.loading;
                }
                let pending;
                if (state.binary)
                {
                    pending = createDecoder(state.binary);
                }
                else if (state.url)
                {
                    state.fetching = new AbortController();
                    pending = fetchDecoder(state.url, state.fetching.signal);
                }
                else
                {
                    return Promise.reject(new Error('media: this build has no decoder binary'));
                }
                state.loading = pending.then(adopt, e=>{
                    state.issues[0] = `The decoder binary could not be instantiated: ${
                        e instanceof Error ? e.message : String(e)}`;
                    throw e;
                }).finally(()=>{
                    state.loading = null;
                    state.fetching = null;
                });
                return state.loading;
            };

            /**
             * Whether this instance is still open. A call that was in flight when
             * the machine was disposed must not find the decoder gone: a disposed
             * media can decode nothing, so it refuses the way a build with no
             * decoder binary does rather than dereferencing what disposal took
             * away.
             */
            const live = ()=>!state.disposed;

            let generation = 0;
            /** @param {import('./internal/film-reading.js').FilmFile} file */
            const open = async file=>{
                let decoder;
                try
                {
                    if (!live())
                    {
                        throw new Error('media: this build has no decoder binary');
                    }
                    const started = generation;
                    decoder = await load();
                    if (!live() || started !== generation)
                    {
                        throw new Error('media: closed during open');
                    }
                }
                catch (e){
                    file.close();
                    throw e;
                }
                return decoder.openFile(file);
            };
            current = state;
            return {
                /** Whether this build can decode at all. */
                available: ()=>live() && (state.binary !== null || state.url !== null
                    || state.decoderInstance !== null),

                /**
                 * Instantiates the decoder without opening anything, so that a
                 * caller can pay that cost when it suits rather than on the frame
                 * a cinematic starts.
                 */
                prepare: ()=>live()
                    ? load().then(()=>undefined)
                    : Promise.reject(new Error('media: this build has no decoder binary')),

                /**
                 * Opens a clip from a film's file, read a piece at a time as
                 * the film plays. The file is closed with the clip, and where
                 * no clip is made.
                 */
                open,

                closeAll(){
                    if (live())
                    {
                        generation++;
                        state.decoder?.closeAll();
                    }
                },

                /**
                 * The decoder this machine uses, shared with the run: the next
                 * machine attaches to the same instance rather than compiling the
                 * binary again, and the counters of everything decoded through it
                 * keep counting.
                 */
                instance: ()=>live() ? state.decoderInstance : null,

                /** The libraries this layer stands in for, keyed as an import names them. */
                libraries: ()=>live() ? { ...(state.ijl?.libraries ?? {}) } : {},
                /**
                 * Which of them are redistributable runtimes answered for whoever's
                 * copy the program brought: all of them -- a decoder library a game
                 * ships is the runtime this layer stands in for.
                 */
                runtimes: ()=>live() ? Object.keys(state.ijl?.libraries ?? {}) : [],
                /** Their exports by ordinal, for a program that imports by number. */
                ordinals: ()=>live() ? { ...(state.ijl?.ordinals ?? {}) } : {},
            };
        },

        /** @returns {import('../../system/contract.js').ModuleDiagnostics} */
        diagnostics(){
            const instance = current;
            if (!instance || instance.disposed)
            {
                return {
                    name: 'media',
                    version: '0.1.0',
                    status: 'created',
                    metrics: { configured: false, libraries: [], jpeg: null },
                    issues: [],
                };
            }
            return {
                name: 'media',
                version: '0.1.0',
                status: instance.decoder ? 'ready' : 'created',
                metrics: {
                    // Separately from whether anything was decoded: a build with a
                    // binary that nothing ever asked to use looks the same as one
                    // with no binary at all until this is read.
                    configured: instance.binary !== null || instance.url !== null
                        || instance.decoderInstance !== null,
                    ...(instance.decoder ? instance.decoder.diagnostics() : {}),
                    // Which libraries a program can reach this layer through,
                    // reported the way every other exporting layer reports its
                    // own: a tally of what the loader synthesised is taken across
                    // all of them, and a library missing here is an image nobody
                    // accounts for.
                    libraries: instance.ijl ? Object.keys(instance.ijl.libraries) : [],
                    jpeg: instance.ijl ? instance.ijl.diagnostics() : null,
                },
                issues: [...instance.issues],
            };
        },

        async dispose(){
            // Only this machine's clips close. The instance itself is not this
            // machine's to end: the process that replaces it -- or the next game in
            // the session -- attaches to the same compiled module.
            if (current)
            {
                current.disposed = true;
                current.fetching?.abort();
                current.decoder?.closeAll();
                current.decoder = null;
                current.decoderInstance = null;
                current.binary = null;
            }
            current = null;
        },
    };
}

/** One graph's worth, for the boundary check and for a test that builds this layer alone. */
export const mediaModule = createMediaModule();
