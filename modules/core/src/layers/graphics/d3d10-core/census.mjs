/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program asks for that the core has not, all of it in one run: the program is drawn in
 * JavaScript, and beside it the core is given the same calls on a GPU that does nothing. What the
 * core would stop at is counted and that call left out. It measures, and draws nothing: no
 * program is played so.
 */

import { viewOf } from '../../../system/byte-source.js';
import { createLive } from './live.mjs';

/** So many lines of a report: a program that fills them has said enough. */
const MOST = 400;
/** Methods that only answer, and the JavaScript's answer is the program's. */
const ANSWERS = new Set(['map', 'guestOf', 'addStorage', 'pendingReadback', 'stillRead', 'recorded',
    'submitted', 'diagnostics', 'streamStatistics', 'bufferBytes', 'gpuArguments', 'capture']);

/** Anything of a GPU, which does nothing. @type {any} */
const NOTHING = new Proxy(()=>{}, { apply: ()=>NOTHING,
    // None is a promise.
    get: (_, name)=>(name === 'then' ? undefined : NOTHING) });
/** What comes back from it. */
const NO_BYTES = new ArrayBuffer(0);
/** @param {any} device  what it can do is the real one's */
const idleDevice = ({ features, limits })=>({ features, limits,
    queue: { submit(){}, writeBuffer(){}, writeTexture(){}, onSubmittedWorkDone: async()=>{} },
    createBuffer: ()=>({ destroy(){}, unmap(){}, mapAsync: async()=>{},
        getMappedRange: ()=>NO_BYTES }),
    createTexture: (/** @type {{ size: number[], format: string }} */ { size, format })=>({ format,
        width: size[0], height: size[1] ?? 1, createView: ()=>NOTHING, destroy(){} }),
    createRenderPipelineAsync: async()=>NOTHING, createComputePipelineAsync: async()=>NOTHING,
    ...Object.fromEntries(['Sampler', 'ShaderModule', 'BindGroupLayout', 'PipelineLayout',
        'RenderPipeline', 'ComputePipeline', 'BindGroup', 'QuerySet', 'CommandEncoder']
        .map(name=>[`create${name}`, ()=>NOTHING])) });

/** Memory that is nobody's, of zeros: the core beside writes nothing of the program's. */
const nobodys = ()=>{
    let next = 0x10000;
    return { allocate(/** @type {number} */ bytes){
        const at = next;
        next += Math.ceil(bytes / 256) * 256;
        return at;
    }, memory: { setBytes(){},
        snapshot: (/** @type {number} */ _, /** @type {number} */ length,
            /** @type {Uint8Array} */ into, at = 0)=>void into.fill(0, at, at + length) } };
};

/**
 * A device that draws as it did, with the core beside it (`d3d10/device.js` `live`).
 *
 * @param {WebAssembly.Module} module  `drawing.wasm` @param {any} options @param {boolean} eleven
 * @param {{ renderer: () => any, state: () => any }} drawn  what draws
 */
export function createCensus(module, options, eleven, drawn){
    const [renderer, state] = [drawn.renderer(), drawn.state()];
    const began = performance.now();
    let frame = 0;
    /** By what is said before its numbers. @type {Map<string, { times: number, frame: number,
     *     seconds: number, last: number, first: string }>} */
    const lacks = new Map();
    let past = 0;
    /** Calls the core was given: a list of nothing is worth as much as they are many. */
    let asked = 0;
    /** @param {string} what */
    const counts = what=>{
        const [name] = what.split('; ');
        const known = lacks.get(name);
        if (known)
        {
            known.times++;
            known.last = frame;
            return;
        }
        if (lacks.size === MOST)
        {
            past++;
            return;
        }
        // cold: once a kind.
        lacks.set(name, { times: 1, frame, last: frame, first: what,
            seconds: Math.round((performance.now() - began) / 100) / 10 });
        options.divergence?.('Direct3D 10', `the core has not, frame ${frame}: ${what}`);
    };
    /** @type {ReturnType<typeof createLive> | null} */
    let core = createLive(module, { ...options, gpuDevice: idleDevice(options.gpuDevice),
        guest: nobodys(), frames: null, onScreen: null, occlusionCounted: undefined,
        backend: { surfaceOver: ()=>NOTHING, beginFrame: ()=>NOTHING },
        divergence: (/** @type {string} */ _, /** @type {string} */ detail,
            /** @type {string | undefined} */ loss)=>void (loss && counts(`lost: ${detail}`)) },
    eleven, counts);
    /** The core's part of a call. Once it stopped it is told nothing more, and the report says so.
     * @param {(core: ReturnType<typeof createLive>) => any} call */
    const beside = call=>{
        try
        {
            asked += core ? 1 : 0;
            return core && call(core);
        }
        catch (e){
            core = null;
            counts(`the count ended here, as the core stopped: ${/** @type {Error} */ (e).message}`);
            return null;
        }
    };
    /** What the core has for an answer of the JavaScript's: a count, or bindings set aside.
     * @type {WeakMap<object, any>} */
    const twins = new WeakMap();
    /** @param {any} answer @param {any} twin */
    const paired = (answer, twin)=>{
        answer && typeof answer === 'object' && twins.set(answer, twin);
        return answer;
    };
    /** An argument as the core takes it: bytes of a ring by themselves. @param {any} one */
    const twin = one=>(twins.has(one) ? twins.get(one) : viewOf(one));
    /**
     * Each method of what draws, and after it the core's of that name.
     *
     * @param {any} own @param {(core: any) => any} of  where the core's are
     */
    const both = (own, of)=>Object.fromEntries(Object.entries(own).map(([name, method])=>[name,
        typeof method !== 'function' || ANSWERS.has(name) ? method
            : (/** @type {any[]} */ ...args)=>{
                const answer = method.apply(own, args);
                return paired(answer, beside(one=>of(one)[name]?.(...args.map(twin))));
            }]));
    return {
        renderer: { ...both(renderer, one=>one.renderer),
            /** @param {any} back */
            present(back){
                frame++;
                beside(one=>void one.renderer.present(back));
                return renderer.present(back);
            },
            /** Where the JavaScript has them of the program's bytes the draw names no buffer.
             * @param {any} of */
            gpuArguments(of){
                const buffer = renderer.gpuArguments?.(of);
                buffer || counts('a draw whose counts a buffer has');
                return buffer;
            },
            // The core's frames are nobody's to wait for.
            idle: ()=>renderer.idle(),
            // A line each, which a report keeps (`graphics/module.js` `d3d10Lacks`).
            diagnostics: ()=>({ ...renderer.diagnostics(), coreLacks: [...[...lacks.values()].map(
                one=>`${one.times} times, frames ${one.frame} to ${one.last}, from ${one.seconds
                } s: ${one.first}`), ...past ? [`${past} times what is past ${MOST} kinds`] : []],
            coreAsked: asked }) },
        state: { ...both(state, one=>one.state),
            snapshot: state.snapshot,
            // `restore` is given what a list begins with, which the core is set one by one.
            methods: both(state.methods, one=>one.state.methods) },
        /** @param {any} object @param {any} what */
        made: (object, what)=>void beside(one=>one.made(object, what)),
        /** @param {any} shader */
        streamed: shader=>void beside(one=>one.streamed(shader)),
    };
}
