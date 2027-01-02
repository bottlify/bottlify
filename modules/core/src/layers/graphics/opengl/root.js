/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What OpenGL's contexts are made by and swapped through, as one object: the
 * root a recording wraps when a context draws in the graphics worker
 * (`remote/opengl.js`), and what the exports use either way.
 *
 * Every context of a root draws through one renderer: `gpu.js` on a device, handed in by
 * who draws (`createRenderer`), so that a thread that does not never loads it,
 * the model (`gpu-model.js`) on the side whose twin draws, or none, and then
 * the processor draws.
 */

import { askDigests } from './texel-digests.js';
import { AliveTextures } from './alive-textures.js';
import { createGlContext } from './context.js';
import { createModelRenderer } from './gpu-model.js';
import { createProcessorLevels } from './processor-levels.js';
import { forgetRgba } from './objects.js';

/** Swaps between two looks for texels no draw has needed (`spill`): about a second at 60. */
const SPILL_SWAPS = 60;

/** A successful SwapBuffers, whether the device held it or let it go at once. */
const swapped = ()=>1;

/**
 * @typedef {Object} OpenglRootServices
 * @property {import('./matrix.js').MatrixRun} [run]  the run's memory, where each context's
 *     matrices are placed (`GlContextOptions.run`)
 * @property {import('../../../system/port.js').Port} [guest]  the program's memory: absent, a context
 *     reads no arrays or pixels of the program's
 * @property {(bytes: number) => number} [allocate]  guest memory a mapped buffer is put in
 * @property {(address: number) => void} [free]  gives a mapped buffer's memory back
 * @property {import('./kernel.js').ContextMemory['fillMap']} [fillMap]
 * @property {() => any} [backend]  with `createSampler`, a device every context draws on
 * @property {(descriptor: any) => any} [createSampler]
 * @property {typeof import('./gpu.js').createGpuRenderer} [createRenderer]  with `backend`
 * @property {boolean} [model]  the renderer only keeps state: a twin elsewhere draws
 * @property {(glsl?: import('./left-by-rust.js').GlslSeen) => boolean} [keepsVertices]
 *     asked at a draw: false
 *     where that twin copies client vertices at every draw and keeps none, as the
 *     renderer in Rust: each draw lends it all it reads
 * @property {() => Promise<any> | null} [shadersAsked]  told that the program looks for a call
 *     GLSL is given by: what draws it may have to come first
 * @property {(program: import('./glsl-link.js').LinkedProgram, spirv: boolean) => void} [linked]
 *     told of each GLSL program that linked: what draws it may hang on what is in it
 * @property {(what: string) => boolean} [leftUndrawn]  on a recorded root: told of each thing in a
 *     program it linked that the renderer in Rust leaves undrawn; answers whether who draws
 *     takes it
 * @property {() => void} [occlusionCounted]  told whenever a query's count is known, where
 *     a twin elsewhere is to be told it (`remote/counted.js`)
 * @property {import('../webgpu/internal/latency.js').FrameQueued} [frameQueued]
 * @property {(detail: string, severity?: 'loss') => void} [divergence]
 * @property {(detail: string, severity?: 'loss') => void} [refused]  of a model: what it refused
 *     itself, which the context that draws never hears of
 * @property {() => void} [unkept]  told that a client range a draw was named is not here
 * @property {boolean} [raster]
 * @property {boolean} [keepPrimitives]
 * @property {boolean} [compressedTextures]
 * @property {boolean} [digestTexels]  every upload digested for the run's report
 *     (`texel-digests.js`), on whichever side reads it
 * @property {boolean} [astcTextures]
 * @property {import('./gpu.js').GpuServices['texelCache']} [texelCache]
 * @property {import('./kept-ranges.js').Keep} [keep]  the client ranges a remote
 *     root's side keeps (`GlContextOptions.keep`)
 * @property {import('./kept-ranges.js').WatchWrites} [watchWrites]  the engine's write
 *     watch, which a recorded root lends client ranges by
 * @property {(name: string, length: number) => import('../../cache/scratch.js').Held} [holds]
 *     memory its contexts hold for an object's life (`GlContextOptions.holds`)
 * @property {boolean} [dumpDraws]
 * @property {number} [dumpEvery]  the same for every this-many-th frame (`gpu.js`)
 * @property {number} [maxDraws]
 * @property {boolean} [keepDraws]  the renderer's (`GpuServices`)
 * @property {string | null} [skipTexture]
 * @property {string | null} [probeTexture]
 * @property {import('./gpu.js').GpuServices['liveDump']} [liveDump]
 */

/**
 * @param {OpenglRootServices} services
 */
export function createOpenglRoot(services){
    if (services.digestTexels)
    {
        askDigests();
    }
    /** @type {import('./kernel.js').ContextMemory | undefined} */
    const memory = services.guest
        ? { guest: services.guest, allocate: services.allocate, free: services.free,
            fillMap: services.fillMap }
        : undefined;

    /**
     * The renderer, made when the first context is: a program that never
     * makes one never builds a GPU.
     *
     * @type {any}
     */
    let gpu;
    /** The share groups of the contexts made here, whose textures the diagnostics count. */
    const groups = new Set();
    /**
     * What the contexts on the processor keep of their levels, made with the
     * first of them; and their share groups, looked through for idle levels.
     *
     * @type {import('./processor-levels.js').ProcessorLevels | null}
     */
    let processorLevels = null;
    /** @type {Set<any>} */
    const processorGroups = new Set();
    /** The textures the looks for idle levels walk, one look at a time. */
    const alive = new AliveTextures(groups);
    /** @param {any} group */
    const groupGone = group=>{
        groups.delete(group);
        processorGroups.delete(group);
    };
    const onProcessor = new AliveTextures(processorGroups);
    let swaps = 0;
    /**
     * Where the contexts' matrices lie, given back by a context's deletion or
     * else by the root's `close`.
     *
     * @type {Set<number>}
     */
    const places = new Set();
    const given = services.run;
    /** @type {import('./matrix.js').MatrixRun | undefined} */
    const run = given && {
        memory: given.memory,
        place(bytes){
            const at = given.place(bytes, { name: 'gl' });
            places.add(at);
            return at;
        },
        // Once: a context deleted after the root closed gives nothing again.
        give(at){
            if (places.delete(at))
            {
                given.give(at);
            }
        },
    };
    const renderer = ()=>{
        if (gpu === undefined)
        {
            if (services.model)
            {
                gpu = createModelRenderer(services.keepsVertices);
            }
            else if (services.backend && services.createSampler)
            {
                if (!services.createRenderer)
                {
                    throw new Error('opengl: a device to draw on and no renderer for it');
                }
                gpu = services.createRenderer({
                    backend: services.backend(),
                    createSampler: services.createSampler,
                    divergence: services.divergence,
                    unkept: services.unkept,
                    dumpDraws: services.dumpDraws,
                    dumpEvery: services.dumpEvery,
                    maxDraws: services.maxDraws,
                    keepDraws: services.keepDraws,
                    skipTexture: services.skipTexture,
                    probeTexture: services.probeTexture,
                    compressedTextures: services.compressedTextures,
                    astcTextures: services.astcTextures,
                    liveDump: services.liveDump,
                    texelCache: services.texelCache,
                    holds: services.holds,
                });
            }
            else
            {
                gpu = null;
            }
        }
        return gpu;
    };

    return {
        /**
         * @param {{ extensions?: readonly string[], processor?: boolean,
         *     version?: import('./version.js').ContextVersion }} options
         *     `processor`: the context draws on the processor whatever the
         *     root has, as the generic renderer of a memory DC does.
         */
        CreateContext(options){
            const drawsOn = options.processor ? undefined : renderer() ?? undefined;
            // Over the root's names in the run's cache, which a root drawn by
            // the run is always given.
            if (!drawsOn && services.texelCache)
            {
                processorLevels ??= createProcessorLevels({ cache: services.texelCache,
                    holds: services.holds, forgetRgba, divergence: services.divergence ?? null });
            }
            const context = createGlContext({
                extensions: options.extensions,
                version: options.version,
                memory,
                divergence: services.divergence,
                gpu: drawsOn,
                levels: drawsOn ? undefined : processorLevels ?? undefined,
                // A model's twin draws, and is sent each level's data with
                // the call that gives it: kept here as well, every texture a
                // program loaded was held twice (the Doom 3 demo's first
                // level: 161 MB of texels and 47 MB of blocks on the engine's
                // thread).
                keepTexels: !services.model,
                twinCounts: services.model,
                occlusionCounted: services.occlusionCounted,
                linked: services.linked,
                raster: services.raster,
                keepPrimitives: services.keepPrimitives,
                holds: services.holds,
                keep: services.keep,
                run,
                groupGone,
            });
            groups.add(context.shareGroup);
            if (!drawsOn)
            {
                processorGroups.add(context.shareGroup);
            }
            return context;
        },

        /**
         * The frame drawn since the context's last swap is shown, and the
         * next one is drawn into the other buffer.
         *
         * @param {any} context
         * @returns {boolean} whether the device had a drawable for the frame
         */
        Swap(context){
            // The texture given levels last goes to the device with the frame.
            gpu?.uploadGiven?.();
            const shown = renderer()?.present(context) ?? false;
            services.keep?.frame();
            // Now and then, what the contexts' textures hold that no draw has
            // needed goes to the run's cache (`spill`).
            if (++swaps % SPILL_SWAPS === 0)
            {
                if (typeof gpu?.spill === 'function')
                {
                    gpu.spill(alive);
                }
                processorLevels?.look(onProcessor);
            }
            return shown;
        },

        /**
         * Asked after `Swap`. The channel delivers this same BOOL when it
         * releases a swap held for a remote device.
         *
         * @returns {number | Promise<number>}
         */
        Present(){
            const device = renderer();
            const held = device && services.frameQueued?.(device.settled());
            return held ? held.then(swapped) : 1;
        },

        /**
         * A window or a pbuffer destroyed: its surfaces go once no context uses them.
         *
         * @param {string} key  as `attach` was given it
         */
        ForgetDrawable(key){
            renderer()?.forgetDrawable?.(key);
        },

        /** What a call that filled a recording waits for (`gpu.js` takeFilled). */
        filled: ()=>gpu?.takeFilled?.() ?? null,

        /**
         * The root ends: the places of the contexts no program deleted go
         * back to the run. Nothing is made on the root after.
         */
        close(){
            for (const at of places)
            {
                run?.give(at);
            }
        },

        diagnostics: ()=>{
            const figures = renderer()?.diagnostics() ?? null;
            if (figures === null && processorLevels)
            {
                return { processorLevels: processorLevels.figures() };
            }
            if (figures === null || typeof gpu?.heldTexels !== 'function')
            {
                return figures;
            }
            // What the contexts' textures still hold beside the device's copy.
            const heldTexels = gpu.heldTexels(alive);
            return { ...figures, heldTexels,
                // By their age, and the device buffers waiting for another range.
                keptRanges: { ...services.keep?.figures(), spares: figures.keptSpares } };
        },
    };
}
