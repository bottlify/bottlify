/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The render pipelines a run asked for, made again while the next one loads
 * (`roadmap/ready-pipelines.md`): kept as the GPU was told of them, so the renderer whose they are
 * does not matter and what is handed over is what was asked for.
 * cold: once a pipeline, a module or a layout is made, and once a run.
 */

import { fnv1aString } from '../../../system/hash.js';
import { utf8 } from '../../../system/text.js';

/**
 * Pipelines asked for, those handed over made, those of the last run not made yet, the ms in which
 * the rest were asked for, recipes kept, those the device refused, how often they could not be
 * kept, whether there is where to keep them, and the shader modules made and those given again.
 *
 * @typedef {{ asked: number, ready: number, making: number, took: number, kept: number,
 *     refused: number, unkept: number, store: string, modules: number,
 *     shared: number }} ReadyFigures
 */

/** Recipes and characters of WGSL kept: this run's first, as it came to them. */
export const MOST = Object.freeze({ pipelines: 1024, text: 4 << 20 });
const FORMAT = 1;
const NOTHING_ASKED = Object.freeze({});
/** How long none is asked for before they are kept: writing them out is no part of a busy frame. */
const QUIET_MS = 2500;
/** And how long the first of them waits at most: a page is closed when it is closed. */
const KEPT_IN_MS = 10_000;
/** Runs in a row that may not ask for a recipe: what is made of it is the GPU process's memory. */
const IDLE_RUNS = 1;

/** Two hashes, so that two texts of one length are told apart. @param {string} text */
const nameOf = text=>`${text.length}-${fnv1aString(text)}-${fnv1aString(`${text.length}${text}`)}`;

/** What is no part of what a pipeline is. @param {string} name @param {any} value */
const plain = (name, value)=>(name === 'label' || value === null && name === 'constants'
    ? undefined : value);

/** The names of a recipe's texts. cold: as a run begins and as it is kept.
 * @param {string} key @returns {string[]} */
const textsOf = key=>{
    const { vertex, fragment } = JSON.parse(key);
    return [vertex.module, fragment?.module].filter(Boolean);
};

/** @returns {Promise<void>} */
const aFrame = ()=>new Promise(go=>{
    setTimeout(go, 16);
});

/**
 * @param {any} device  its pipelines are made through this from now on
 * @param {{ keep?: (bytes: Uint8Array) => Promise<boolean> | undefined,
 *     most?: { pipelines: number, text: number }, now?: () => number,
 *     turn?: () => Promise<void> }} [options]  `turn`: settled when the next may be made, a frame
 *     later: loading has the GPU's process to itself between them; `keep`: takes what the next
 *     run is to begin with, a while after the last was asked for and as the program's last device
 *     goes
 */
export function readyPipelines(device, options = NOTHING_ASKED){
    const { most = MOST, now = ()=>performance.now(), turn = aFrame } = options;
    /** Let go of at the end: the canvas keeps the device, and this with it, past the run. */
    let keep = options.keep ?? null;
    /** What each object of the device's was made of: a module's text, a layout's JSON.
     * @type {WeakMap<object, string>} */
    const madeOf = new WeakMap();
    /** The texts of the recipes by name, and the modules made of them here.
     * @type {Map<string, { text: string, module: any }>} */
    const texts = new Map();
    /** By recipe: made, being made or neither, the runs since one asked for it.
     * @type {Map<string, { pipeline: any, making: Promise<any> | null, idle: number }>} */
    const recipes = new Map();
    /** Those this run asked for, in that order. @type {Set<string>} */
    const used = new Set();
    let changed = false;
    let closed = false;
    let askedAt = 0, firstAt = 0;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let later = null;
    /** @type {ReadyFigures} */
    const figures = { asked: 0, ready: 0, making: 0, took: 0, kept: 0, refused: 0, unkept: 0,
        store: 'open', modules: 0, shared: 0 };
    const make = device.createRenderPipeline.bind(device);
    const makeLater = device.createRenderPipelineAsync.bind(device);
    const module = device.createShaderModule.bind(device);
    const group = device.createBindGroupLayout.bind(device);
    const layout = device.createPipelineLayout.bind(device);

    /** @param {any} made @param {string} of */
    const noted = (made, of)=>{
        madeOf.set(made, of);
        return made;
    };
    /** Each text's module for as long as it lives: one is a parsed tree in the GPU's process till
     * it is collected, and a renderer that makes one a pipeline made it again for each of a text's.
     * @type {Map<string, WeakRef<any>>} */
    const alive = new Map();
    const collected = new FinalizationRegistry((/** @type {string} */ text)=>{
        // Another may have been made of it since.
        alive.get(text)?.deref() === undefined && alive.delete(text);
    });
    /** @param {any} asked */
    const moduleFor = asked=>{
        const held = alive.get(asked.code)?.deref();
        if (held !== undefined)
        {
            figures.shared++;
            return held;
        }
        const made = noted(module(asked), asked.code);
        figures.modules++;
        alive.set(asked.code, new WeakRef(made));
        collected.register(made, asked.code);
        return made;
    };
    device.createShaderModule = moduleFor;
    device.createBindGroupLayout = (/** @type {any} */ asked)=>
        noted(group(asked), JSON.stringify(asked.entries, plain));
    device.createPipelineLayout = (/** @type {any} */ asked)=>
        noted(layout(asked), `[${asked.bindGroupLayouts.map((/** @type {any} */ one)=>
            (one ? madeOf.get(one) : 'null')).join()}]`);

    /**
     * A pipeline as it is kept: its modules by name, its layout as what it is of. Null for one of
     * an object not made here.
     *
     * @param {any} asked
     */
    const recipeOf = asked=>{
        const stages = [asked.vertex, asked.fragment].map(stage=>
            (stage ? madeOf.get(stage.module) : ''));
        const places = asked.layout === 'auto' ? '"auto"' : madeOf.get(asked.layout);
        if (places === undefined || stages.includes(undefined))
        {
            return null;
        }
        const [vertex, fragment] = stages.map(text=>(text ? nameOf(text) : undefined));
        return { texts: stages, names: [vertex, fragment], key: JSON.stringify({ ...asked,
            layout: places, vertex: { ...asked.vertex, module: vertex },
            fragment: asked.fragment && { ...asked.fragment, module: fragment } }, plain) };
    };
    /**
     * A pipeline asked for, as what this has of it, kept for the next run.
     *
     * @param {any} asked
     */
    const ask = asked=>{
        figures.asked++;
        if (closed)
        {
            return null;
        }
        const recipe = recipeOf(asked);
        if (recipe === null)
        {
            return null;
        }
        for (const [i, name] of recipe.names.entries())
        {
            const text = /** @type {string} */ (recipe.texts[i]);
            const held = name && texts.get(name);
            // Another text by the same hashes: this pipeline is made as ever.
            if (held && held.text !== text)
            {
                return null;
            }
            name && !held && texts.set(name, { text, module: null });
        }
        let one = recipes.get(recipe.key);
        if (one && used.has(recipe.key))
        {
            return one;
        }
        recipes.set(recipe.key, one ??= { pipeline: null, making: null, idle: 0 });
        used.add(recipe.key);
        askedAt = now();
        if (later === null && keep)
        {
            firstAt = askedAt;
            later = laterOn();
        }
        changed = true;
        return one;
    };
    device.createRenderPipeline = (/** @type {any} */ asked)=>{
        const one = ask(asked);
        if (one?.pipeline)
        {
            figures.ready++;
            return one.pipeline;
        }
        const from = now();
        const made = make(asked);
        figures.took += now() - from;
        return made;
    };
    device.createRenderPipelineAsync = (/** @type {any} */ asked)=>{
        const one = ask(asked);
        if (one?.pipeline || one?.making)
        {
            figures.ready++;
            return one.making ?? Promise.resolve(one.pipeline);
        }
        return makeLater(asked);
    };

    /** A kept text's module, one for all its pipelines. @param {string} name */
    const moduleOf = name=>{
        const one = texts.get(name);
        if (!one)
        {
            throw new Error(`no text ${name}`);
        }
        return one.module ??= moduleFor({ code: one.text });
    };
    /** @param {string} key */
    const madeAgain = key=>{
        const { layout: kept, vertex, fragment, ...rest } = JSON.parse(key);
        const places = JSON.parse(kept);
        return makeLater({ ...rest,
            layout: places === 'auto' ? places : layout({ bindGroupLayouts: places.map(
                (/** @type {any} */ entries)=>entries && group({ entries })) }),
            vertex: { ...vertex, module: moduleOf(vertex.module) },
            fragment: fragment && { ...fragment, module: moduleOf(fragment.module) } });
    };
    /** The last run's, one at a time: the GPU's process has the program's own work as well.
     * @param {string[]} waiting */
    const makeWaiting = async waiting=>{
        // As the last run came to them: a menu's before a battle's.
        /** How many are to be made of each text yet: its module goes with the last of them.
         * @type {Map<string, number>} */
        const uses = new Map();
        for (const name of waiting.flatMap(textsOf))
        {
            uses.set(name, (uses.get(name) ?? 0) + 1);
        }
        const over = (/** @type {string} */ key)=>{
            for (const name of textsOf(key))
            {
                const left = (uses.get(name) ?? 1) - 1;
                uses.set(name, left);
                const text = left === 0 && texts.get(name);
                text && (text.module = null);
            }
        };
        for (const [i, key] of waiting.entries())
        {
            figures.making = waiting.length - i;
            await turn();
            if (closed)
            {
                return;
            }
            const one = recipes.get(key);
            // Asked for by now, and made in the asking.
            if (!one || used.has(key))
            {
                over(key);
                continue;
            }
            device.pushErrorScope?.('validation');
            try
            {
                one.making = madeAgain(key);
            }
            catch (e){
                one.making = Promise.reject(e);
            }
            const scope = device.popErrorScope?.();
            try
            {
                one.pipeline = await one.making;
                if (await scope)
                {
                    throw new Error('refused');
                }
            }
            catch {
                // Of another browser's version, or another GPU's: the next one is asked for anew.
                recipes.delete(key);
                used.delete(key);
                figures.refused++;
                changed = true;
            }
            one.making = null;
            over(key);
        }
        figures.making = 0;
    };

    /** What the next run is to begin with, null where nothing was asked for since. */
    const kept = ()=>{
        if (!changed)
        {
            return null;
        }
        changed = false;
        /** @type {Record<string, string>} */
        const named = {};
        /** @type {[string, number][]} */
        const pipelines = [];
        let length = 0;
        /** @type {[string, number][]} */
        const all = [];
        for (const key of used)
        {
            all.push([key, 0]);
        }
        for (const [key, { idle }] of recipes)
        {
            used.has(key) || idle >= IDLE_RUNS || all.push([key, idle + 1]);
        }
        for (const [key, idle] of all)
        {
            const names = textsOf(key);
            for (const name of names)
            {
                length += named[name] ? 0 : texts.get(name)?.text.length ?? 0;
            }
            if (pipelines.length === most.pipelines || length > most.text)
            {
                break;
            }
            for (const name of names)
            {
                named[name] = texts.get(name)?.text ?? '';
            }
            pipelines.push([key, idle]);
        }
        figures.kept = pipelines.length;
        return utf8.encode(JSON.stringify({ format: FORMAT, pipelines, texts: named }));
    };
    const keepNow = async()=>{
        const bytes = closed ? null : kept();
        try
        {
            bytes && await keep?.(bytes) === false && figures.unkept++;
        }
        catch {
            // The cache went first: the next run makes them as its draws ask.
            figures.unkept++;
        }
    };
    /** Once the asking is over for now. */
    const laterOn = ()=>{
        const timer = setTimeout(()=>{
            later = null;
            if (now() - askedAt < QUIET_MS && now() - firstAt + QUIET_MS <= KEPT_IN_MS)
            {
                later = laterOn();
                return;
            }
            keepNow();
        }, QUIET_MS);
        /** @type {any} */ (timer).unref?.();
        return timer;
    };

    return {
        kept,
        /**
         * Begins to make what the last run kept (`kept`): what is no such body is nothing.
         *
         * @param {Uint8Array | null} bytes
         * @returns {Promise<void>}  once all of them are made
         */
        begin(bytes){
            /** @type {string[]} */
            const waiting = [];
            try
            {
                const last = bytes ? JSON.parse(utf8.decode(bytes)) : null;
                const own = last?.format === FORMAT;
                for (const [key, idle] of own ? last.pipelines : [])
                {
                    recipes.has(key) || recipes.set(key, { pipeline: null, making: null, idle })
                        && waiting.push(key);
                }
                for (const [name, text] of Object.entries(own ? last.texts : {}))
                {
                    texts.has(name) || texts.set(name, { text, module: null });
                }
            }
            catch {
                // A body cut short: this run keeps a new one.
            }
            return makeWaiting(waiting);
        },
        figures: ()=>({ ...figures }),
        /** What was asked for since is kept now: the program's last device went. */
        keep: keepNow,
        /**
         * No more is made or kept. The run's cache may be closed by now.
         *
         * @param {string} [why]  that there is nothing to keep them in, for the report
         */
        close(why = 'closed'){
            closed = true;
            figures.store = why;
            later !== null && clearTimeout(later);
            keep = null;
            recipes.clear();
            used.clear();
            texts.clear();
            alive.clear();
        },
    };
}
