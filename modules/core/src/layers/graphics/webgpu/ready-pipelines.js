/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The render pipelines a run asked for, made again while the next one loads
 * (`roadmap/ready-pipelines.md`): kept as the GPU was told of them, so the renderer whose they are
 * does not matter and what is handed over is what was asked for. A text whose renderer says what it
 * was made from is kept by that (`source`): a build that writes it otherwise, or a machine that was
 * only given the recipes, makes the same pipelines as soon as the program creates its shaders.
 * cold: once a pipeline, a module or a layout is made, and once a run.
 */

import { fnv1aString } from '../../../system/hash.js';
import { keptLater } from '../../../system/kept-later.js';
import { utf8 } from '../../../system/text.js';

/**
 * Pipelines: `asked` for, handed over `ready`, in the `making` yet, the ms the rest `took` to ask
 * for, `kept` for the next run, `refused` by the device. `unkept`: bodies that could not be kept.
 * `shaders`: how long after its creation each is first drawn with; `missed`: why not ready.
 *
 * @typedef {{ asked: number, ready: number, making: number, took: number, kept: number,
 *     refused: number, unkept: number, store: string, modules: number, shared: number,
 *     shaders: string, missed: string }} ReadyFigures
 */

/** Recipes and characters of WGSL kept: this run's first, as it came to them. `idle`: made and not
 * asked for at a time, some 0.1 MB each in the GPU's process. */
export const MOST = Object.freeze({ pipelines: 1024, text: 4 << 20, idle: 350 });
const FORMAT = 3;
const NOTHING_ASKED = Object.freeze({});
const NO_TEXT = Object.freeze({ text: null, by: '' });
/** The parts a run keeps after its first body, each what came since the last, before one of all. */
const MOST_PARTS = 64;
/** Made at a time: as soon done as all at once on four cores, and no frame meanwhile waits for the
 * GPU longer than one of them takes (`roadmap/ready-pipelines.md`). */
const TOGETHER = 4;
/** Between a shader's creation and its first draw, in ms: what there is to make a pipeline in. */
const LEADS = Object.freeze([20, 200, 2000, 20_000, Infinity]);
/** Runs in a row that may not ask for a recipe: what is made of it is the GPU process's memory. */
const IDLE_RUNS = 1;

/** Two hashes, so that two texts of one length are told apart. @param {string} text */
const nameOf = text=>`${text.length}-${fnv1aString(text)}-${fnv1aString(`${text.length}${text}`)}`;

/** What is no part of what a pipeline is. @param {string} name @param {any} value */
const plain = (name, value)=>(name === 'label' || value === null && name === 'constants'
    ? undefined : value);

/** The names of a recipe's texts. cold: as a run begins.
 * @param {string} key @returns {string[]} */
const textsOf = key=>{
    const { vertex, fragment } = JSON.parse(key);
    return [vertex.module, fragment?.module].filter(Boolean);
};

/** A source as a list may hold it: a short array of hashes and numbers, and no words of a text. */
const NAMED = /^\[[\w\-",+[\]]{1,600}$/;

/** The shader a source is of, '' for a text by its own name. @param {string | undefined} name */
const shaderOf = name=>(name?.startsWith('["') ? name.slice(2, name.indexOf('"', 2)) : '');

/** @param {string} name */
const listed = name=>NAMED.test(name);

/** @returns {Promise<void>} */
const aFrame = ()=>new Promise(go=>{
    setTimeout(go, 16);
});

/**
 * `keep` takes what the next run begins with: all as part 0, or what came since as the next part.
 * `translators`: this build's, whose kept texts are good before a renderer comes. `busy`: a frame
 * waits for its own, which go first. `turn`: settled when the next may be made.
 *
 * @typedef {{ keep?: (bytes: Uint8Array, part: number) => Promise<boolean> | undefined,
 *     most?: { pipelines: number, text: number, idle?: number }, now?: () => number,
 *     translators?: string[], busy?: () => boolean, turn?: () => Promise<void> }} ReadyOptions
 */

/** @param {any} device  its pipelines are made through this from now on
 * @param {ReadyOptions} [options] */
export function readyPipelines(device, options = NOTHING_ASKED){
    const { most = MOST, now = ()=>performance.now(), turn = aFrame, busy = ()=>false } = options;
    const { idle: mostIdle = MOST.idle } = /** @type {{ idle?: number }} */ (most);
    /** Let go of at the end: the canvas keeps the device, and this with it, past the run. */
    let keep = options.keep ?? null;
    /** What each object of the device's was made of: a module's text, a layout's JSON.
     * @type {WeakMap<object, string>} */
    const madeOf = new WeakMap();
    /** The texts of the recipes by name, null while not known, and the modules made of them here.
     * `by`: the translator that made it from its source, '' for one of its own words.
     * @type {Map<string, { text: string | null, by: string, module: any }>} */
    const texts = new Map();
    /** What a module's text was made from, as its renderer names it, and by which translator.
     * @type {WeakMap<object, { source: string, by: string }>} */
    const sourceOf = new WeakMap();
    /** A text's name: two sources may come to one text, and the first of them names it.
     * @type {Map<string, string>} */
    const nameOfText = new Map();
    /** When the program created each shader, until a pipeline of it is asked for.
     * @type {Map<string, number>} */
    const bornAt = new Map();
    /** Every shader created so far. @type {Set<string>} */
    const met = new Set();
    /** Shaders whose first pipeline was asked for within each of `LEADS`, and later. */
    const leads = LEADS.map(()=>0);
    /** Why pipelines asked for were not ready, how many each, and the last ten.
     * @type {Map<string, number>} */
    const missed = new Map();
    /** @type {string[]} */
    const missedLately = [];
    /** What was given to be made beforehand: with nothing of that kind all are new.
     * @type {Set<string>} */
    const expected = new Set();
    /** The renderers that make texts from their sources, by the translator each has.
     * @type {Map<string, Set<(source: string) => string | null>>} */
    const translators = new Map(options.translators?.map(by=>[by, new Set()]));
    /** By recipe: made, being made or neither, the runs since one asked for it.
     * @type {Map<string, { pipeline: any, making: Promise<any> | null, idle: number,
     *     names: string[] }>} */
    const recipes = new Map();
    /** Those this run asked for, in that order. @type {Set<string>} */
    const used = new Set();
    /** Of the body of all and its parts: the recipes, and the characters of their texts. */
    const size = { recipes: 0, text: 0 };
    /** Those asked for since the last was kept. @type {string[]} */
    let fresh = [];
    /** The recipes kept by this run and the names of their texts, in the body of all or a part
     * after it: one of the last run's is in the body, and in a part too once this one asks for it.
     * @type {Set<string>} */
    const written = new Set();
    /** What its parts are told from another run's by, and how many it kept. */
    let run = 0;
    let lastRun = 0;
    let parts = 0;
    /** Those the last run kept, to be made. @type {string[]} */
    let waiting = [];
    let changed = false;
    let closed = false;
    /** @type {ReadyFigures} */
    const figures = { asked: 0, ready: 0, making: 0, took: 0, kept: 0, refused: 0, unkept: 0,
        store: 'open', modules: 0, shared: 0, shaders: '', missed: '' };
    const makeBuilt = device.createRenderPipeline.bind(device);
    const makeBuiltLater = device.createRenderPipelineAsync.bind(device);
    const module = device.createShaderModule.bind(device);
    const group = device.createBindGroupLayout.bind(device);
    const layout = device.createPipelineLayout.bind(device);

    /** @param {any} made @param {string} of */
    const noted = (made, of)=>{
        madeOf.set(made, of);
        return made;
    };
    /** The texts of the last run's recipes: a module of one is most likely asked for so as to ask
     * for a pipeline that is ready, and is built only where one is made of it after all.
     * @type {Set<string>} */
    const keptTexts = new Set();
    /** What was handed out for a module not built, and how to build it.
     * @type {WeakMap<object, () => any>} */
    const unbuilt = new WeakMap();
    /** Each text's module for as long as it lives: one is a parsed tree in the GPU's process till
     * it is collected, and a renderer that makes one a pipeline made it again for each of a text's.
     * @type {Map<string, WeakRef<any>>} */
    const alive = new Map();
    const collected = new FinalizationRegistry((/** @type {string} */ text)=>{
        // Another may have been made of it since.
        alive.get(text)?.deref() === undefined && alive.delete(text);
    });
    /** @param {any} asked */
    const build = asked=>{
        figures.modules++;
        return module(asked);
    };
    /** In place of a module, built once it is needed. @param {any} asked */
    const standIn = asked=>{
        /** @type {any} */
        let built = null;
        const real = ()=>(built ??= build(asked));
        const one = { label: asked.label ?? '',
            getCompilationInfo: ()=>real().getCompilationInfo() };
        unbuilt.set(one, real);
        return one;
    };
    /** A stage as the device takes it, its module built. @param {any} stage */
    const stageOf = stage=>{
        const real = stage && unbuilt.get(stage.module);
        return real ? { ...stage, module: real() } : stage;
    };
    /** @param {any} asked */
    const drawing = asked=>({ ...asked, vertex: stageOf(asked.vertex),
        fragment: stageOf(asked.fragment) });
    /** @param {any} asked */
    const moduleFor = asked=>{
        const held = alive.get(asked.code)?.deref();
        if (held !== undefined)
        {
            figures.shared++;
            return held;
        }
        const made = noted(keptTexts.has(asked.code) ? standIn(asked) : build(asked), asked.code);
        asked.source && sourceOf.set(made, { source: asked.source, by: asked.by ?? '' });
        alive.set(asked.code, new WeakRef(made));
        collected.register(made, asked.code);
        return made;
    };
    const make = (/** @type {any} */ asked)=>makeBuilt(drawing(asked));
    const makeLater = (/** @type {any} */ asked)=>makeBuiltLater(drawing(asked));
    device.createShaderModule = moduleFor;
    for (const name of ['createComputePipeline', 'createComputePipelineAsync'])
    {
        const compute = device[name]?.bind(device);
        if (compute)
        {
            device[name] = (/** @type {any} */ asked)=>
                compute({ ...asked, compute: stageOf(asked.compute) });
        }
    }
    device.createBindGroupLayout = (/** @type {any} */ asked)=>
        noted(group(asked), JSON.stringify(asked.entries, plain));
    device.createPipelineLayout = (/** @type {any} */ asked)=>
        noted(layout(asked), `[${asked.bindGroupLayouts.map((/** @type {any} */ one)=>
            (one ? madeOf.get(one) : 'null')).join()}]`);

    /**
     * A stage's text, the name it is kept by and its translator. Null for one of a module not made
     * here, and nothing named for no stage.
     *
     * @param {any} stage
     */
    const textOfStage = stage=>{
        const text = stage ? madeOf.get(stage.module) : '';
        if (text === undefined)
        {
            return null;
        }
        const from = stage && sourceOf.get(stage.module);
        return { text, by: from?.by ?? '',
            name: text ? nameOfText.get(text) ?? from?.source ?? nameOf(text) : undefined };
    };
    /**
     * A pipeline as it is kept: its modules by name, its layout as what it is of. Null for one of
     * an object not made here.
     *
     * @param {any} asked
     */
    const recipeOf = asked=>{
        const vertex = textOfStage(asked.vertex), fragment = textOfStage(asked.fragment);
        const places = asked.layout === 'auto' ? '"auto"' : madeOf.get(asked.layout);
        if (places === undefined || vertex === null || fragment === null)
        {
            return null;
        }
        return { stages: [vertex, fragment], key: JSON.stringify({ ...asked,
            layout: places, vertex: { ...asked.vertex, module: vertex.name },
            fragment: asked.fragment && { ...asked.fragment, module: fragment.name } }, plain) };
    };
    /**
     * A text by its name. False for another by the same hashes: its pipeline is made as ever.
     *
     * @param {string} name @param {string} text @param {string} by
     */
    const known = (name, text, by)=>{
        const held = texts.get(name);
        if (held?.text === text)
        {
            return true;
        }
        if (held?.text && by === '')
        {
            return false;
        }
        // Its source is translated otherwise now: what was made of the old text is no answer.
        for (const [key, one] of held?.text ? recipes : [])
        {
            if (one.names.includes(name))
            {
                spare -= (one.pipeline || one.making) && !used.has(key) ? 1 : 0;
                one.pipeline = one.making = null;
            }
        }
        texts.set(name, { text, by, module: null });
        nameOfText.has(text) || nameOfText.set(text, name);
        return true;
    };
    /** A text by its source, null for one that is no source of the renderer's: a list of another
     * machine may say anything. @param {(source: string) => string | null} textOf
     * @param {string} name */
    const madeFrom = (textOf, name)=>{
        try
        {
            return textOf(name);
        }
        catch {
            return null;
        }
    };
    /** Whether a recipe's texts are there, or can be made by now. @param {string[]} names */
    const resolved = names=>names.every(name=>{
        const held = texts.get(name);
        if (held?.text && (held.by === '' || translators.has(held.by)))
        {
            return true;
        }
        for (const [by, renderers] of translators)
        {
            for (const textOf of renderers)
            {
                const text = madeFrom(textOf, name);
                if (text !== null)
                {
                    keptTexts.add(text);
                    return known(name, text, by);
                }
            }
        }
        return false;
    });
    /** One of those made was asked for: there is room for another. */
    const taken = ()=>{
        spare--;
        const next = parked.shift();
        if (next !== undefined)
        {
            waiting.push(next);
            void go();
        }
    };
    /** What is new of a pipeline nobody foresaw. By the names read already: this is in the frame
     * that waits. @param {string[]} names */
    const newOf = names=>{
        const all = [...expected].map(other=>recipes.get(other)?.names ?? []);
        return all.some(have=>have.join() === names.join()) ? 'a new state of a known pair'
            : names.every(name=>all.some(have=>have.includes(name))) ? 'a new pair of known'
                : 'a new shader';
    };
    /**
     * Notes why a pipeline asked for the first time was not ready: what was not foreseen, or what
     * there was no time for.
     *
     * @param {string} key @param {string[]} names
     * @param {{ making: Promise<any> | null } | undefined} one
     */
    const miss = (key, names, one)=>{
        const why = !expected.has(key) ? names.every(listed) ? newOf(names) : 'named by no source'
            : one?.making ? 'being made' : unborn.includes(key) ? 'its shader just came'
                : parked.includes(key) ? 'no room for it' : 'not its turn yet';
        missed.set(why, (missed.get(why) ?? 0) + 1);
        const which = names.map(name=>shaderOf(name).slice(0, 8) || 'ours').join(' with ');
        missedLately.push(`${which}: ${why}`) > 10 && missedLately.shift();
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
        for (const { name, text, by } of recipe.stages)
        {
            if (name && !known(name, text, by))
            {
                return null;
            }
        }
        let one = recipes.get(recipe.key);
        if (one && used.has(recipe.key))
        {
            return one;
        }
        const names = /** @type {string[]} */ (recipe.stages.map(({ name })=>name)
            .filter(Boolean));
        for (const shader of bornAt.size > 0 ? names.map(shaderOf) : [])
        {
            const born = bornAt.get(shader);
            if (born !== undefined)
            {
                bornAt.delete(shader);
                leads[LEADS.findIndex(ms=>now() - born < ms)]++;
            }
        }
        expected.size > 0 && !one?.pipeline && miss(recipe.key, names, one);
        (one?.pipeline || one?.making) && taken();
        recipes.set(recipe.key, one ??= { pipeline: null, making: null, idle: 0, names });
        used.add(recipe.key);
        fresh.push(recipe.key);
        keep && later.came();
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
    /**
     * A pipeline that is ready, or the promise of one: two who ask for the same meanwhile have one.
     *
     * @param {any} asked
     */
    const soon = asked=>{
        const one = ask(asked);
        if (one?.pipeline || one?.making)
        {
            figures.ready++;
            return one.pipeline ?? one.making;
        }
        return one ? makingOf(one, asked) : makeLater(asked);
    };
    /** @param {{ making: Promise<any> | null }} one @param {any} asked */
    const makingOf = (one, asked)=>{
        const making = one.making = makeLater(asked);
        const over = ()=>{
            one.making = null;
        };
        making.then(over, over);
        return making;
    };

    /**
     * A renderer that makes texts from sources: `textOf` answers one it can make by now, `came`
     * says that it can make more, as the program created a shader (`shader`, the first of the
     * sources made from it), and `end` that it goes.
     *
     * @param {string} by  what tells its translator from another build's
     * @param {(source: string) => string | null} textOf
     */
    device.sources = (by, textOf)=>{
        const all = translators.get(by) ?? new Set();
        translators.set(by, all.add(textOf));
        const came = (/** @type {string} */ shader = '')=>{
            shader === '' || met.has(shader) || bornAt.set(shader, now());
            shader === '' || met.add(shader);
            waiting.push(...unborn);
            unborn = [];
            closed || void go();
        };
        came();
        return { came, end: ()=>void all.delete(textOf) };
    };

    /** A kept text's module, one for all its pipelines. @param {string} name */
    const moduleOf = name=>{
        const one = texts.get(name);
        if (!one?.text)
        {
            throw new Error(`no text ${name}`);
        }
        return one.module ??= moduleFor({ code: one.text,
            ...one.by && { source: name, by: one.by } });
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
    /** How many are to be made of each text yet: its module goes with the last of them.
     * @type {Map<string, number>} */
    const uses = new Map();
    /** @param {string[]} names */
    const over = names=>{
        for (const name of names)
        {
            const left = (uses.get(name) ?? 1) - 1;
            uses.set(name, left);
            const text = left === 0 && texts.get(name);
            text && (text.module = null);
        }
    };
    /** One recipe's pipeline, unless a draw asked for it first. @param {string} key */
    const makeOne = async key=>{
        const one = recipes.get(key);
        if (!one || used.has(key))
        {
            return;
        }
        device.pushErrorScope?.('validation');
        spare++;
        const making = one.making = (async()=>madeAgain(key))();
        const scope = device.popErrorScope?.();
        try
        {
            const pipeline = await making;
            if (await scope)
            {
                throw new Error('refused');
            }
            // A text may have become another while it was being made.
            one.making === making && (one.pipeline = pipeline);
        }
        catch {
            // Of another browser's version, or another GPU's: the next one is asked for anew.
            spare -= used.has(key) ? 0 : 1;
            recipes.delete(key);
            used.delete(key);
            figures.refused++;
            changed = true;
        }
        one.making = null;
    };
    /** Those whose shaders the program has not created yet. @type {string[]} */
    let unborn = [];
    /** Those there is no room for. @type {string[]} */
    let parked = [];
    /** How many are made, or being made, that nobody asked for. */
    let spare = 0;
    /** @type {Promise<void> | null} */
    let underWay = null;
    /** The last run's, a few at a time: the GPU's process has the program's own work as well. As
     * that run came to them: a menu's before a battle's. */
    const makeWaiting = async()=>{
        while (waiting.length > 0)
        {
            const all = waiting;
            waiting = [];
            figures.making = all.length + unborn.length + parked.length;
            await turn();
            /** @type {Set<Promise<void>>} */
            const flying = new Set();
            for (let i = 0; i < all.length; i++)
            {
                if (closed)
                {
                    return;
                }
                const names = recipes.get(all[i])?.names ?? textsOf(all[i]);
                if (!used.has(all[i]) && !resolved(names))
                {
                    unborn.push(all[i]);
                    continue;
                }
                if (spare >= mostIdle && !used.has(all[i]))
                {
                    parked.push(all[i]);
                    continue;
                }
                // What a frame waits for has the GPU's process to itself.
                while (busy())
                {
                    await turn();
                    if (closed)
                    {
                        return;
                    }
                }
                const one = makeOne(all[i]).then(()=>{
                    over(names);
                    flying.delete(one);
                    figures.making--;
                });
                flying.add(one);
                flying.size >= TOGETHER && await Promise.race(flying);
            }
            await Promise.all(flying);
        }
        figures.making = unborn.length + parked.length;
        underWay = null;
    };
    /** What waits is made, by the making under way where there is one. With nothing to make there
     * is none: one that ended within the call would be taken for one under way for ever. */
    const go = ()=>{
        if (underWay === null && waiting.length > 0)
        {
            underWay = makeWaiting();
        }
        return underWay ?? Promise.resolve();
    };

    /** @param {readonly (readonly [string, number])[]} all  recipes and their runs idle
     * @param {number} part  0 for the body of all */
    const bodyOf = (all, part)=>{
        /** Each with its translator, '' for none. @type {Record<string, [string, string]>} */
        const named = {};
        /** @type {(readonly [string, number])[]} */
        const pipelines = [];
        for (const one of all)
        {
            const names = recipes.get(one[0])?.names ?? [];
            for (const name of names)
            {
                size.text += written.has(name) ? 0 : texts.get(name)?.text?.length ?? 0;
            }
            const again = written.has(one[0]);
            if (!again && size.recipes === most.pipelines || size.text > most.text)
            {
                break;
            }
            for (const name of names)
            {
                if (!written.has(name))
                {
                    written.add(name);
                    const { text, by } = texts.get(name) ?? NO_TEXT;
                    text && (named[name] = [text, by]);
                }
            }
            pipelines.push(one);
            written.add(one[0]);
            size.recipes += again ? 0 : 1;
        }
        figures.kept = size.recipes;
        fresh = [];
        return utf8.encode(JSON.stringify({ format: FORMAT, run, part, pipelines, texts: named }));
    };
    /** What the next run is to begin with, null where nothing was asked for since. */
    const kept = ()=>{
        if (!changed)
        {
            return null;
        }
        changed = false;
        parts = 0;
        run = Math.floor(Math.random() * 2 ** 30);
        written.clear();
        size.recipes = size.text = 0;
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
        return bodyOf(all, 0);
    };
    /** @param {Uint8Array | null} bytes @param {number} part */
    const give = async(bytes, part)=>{
        try
        {
            bytes && await keep?.(bytes, part) === false && figures.unkept++;
        }
        catch {
            // The cache went first: the next run makes them as its draws ask.
            figures.unkept++;
        }
    };
    const keepNow = ()=>give(closed ? null : kept(), 0);
    /** In a pause of the asking: all of it once, then what came since alone, as the whole again
     * was megabytes of text to throw away for a pipeline or two. */
    const keepMore = ()=>{
        if (run === 0 || parts === MOST_PARTS)
        {
            return keepNow();
        }
        return give(closed || fresh.length === 0 ? null
            : bodyOf(fresh.map(key=>/** @type {const} */ ([key, 0])), ++parts), parts);
    };
    const later = keptLater(()=>void keepMore(), now);

    return {
        kept,
        soon,
        /**
         * Takes a body the last run kept: what is no such body is nothing.
         *
         * @param {Uint8Array | null} bytes @param {number} [part]  the number it was kept under
         * @param {boolean} [alone]  another machine's list: recipes, and a text in it is not taken
         * @returns {boolean}  whether there may be a part after it
         */
        take(bytes, part = 0, alone = false){
            try
            {
                const last = bytes ? JSON.parse(utf8.decode(bytes)) : null;
                if (last?.format !== FORMAT || last.part !== part
                    || (part > 0 && last.run !== lastRun))
                {
                    return false;
                }
                lastRun = last.run;
                for (const [name, [text, by]] of alone ? [] : Object.entries(last.texts))
                {
                    texts.has(name) || texts.set(name, { text, by, module: null });
                    nameOfText.has(text) || nameOfText.set(text, name);
                    keptTexts.add(text);
                }
                for (const [key, idle] of last.pipelines)
                {
                    const mine = recipes.get(key);
                    if (mine)
                    {
                        mine.idle = Math.min(mine.idle, idle);
                        continue;
                    }
                    const names = textsOf(key);
                    if (recipes.size >= most.pipelines || alone && !names.every(listed))
                    {
                        continue;
                    }
                    recipes.set(key, { pipeline: null, making: null, idle, names });
                    names.forEach(name=>uses.set(name, (uses.get(name) ?? 0) + 1));
                    waiting.push(key);
                    expected.add(key);
                }
                return true;
            }
            catch {
                // A body cut short: this run keeps a new one.
                return false;
            }
        },
        /**
         * Begins to make what was taken, and what is in `bytes`.
         *
         * @param {Uint8Array | null} [bytes] @param {boolean} [alone]  as `take`'s
         * @returns {Promise<void>}  once all of them are made
         */
        begin(bytes = null, alone = false){
            this.take(bytes, 0, alone);
            return go();
        },
        /**
         * A list for another machine's first run: what this one asked for, then what it was given
         * or had and did not come to. Recipes alone, of the shaders named by their sources: no
         * text, and nothing of a program's.
         *
         * @returns {Uint8Array}
         */
        recipes(){
            const named = [...new Set([...used, ...recipes.keys()])].filter(key=>
                recipes.get(key)?.names.every(listed)).slice(0, most.pipelines);
            return utf8.encode(JSON.stringify({ format: FORMAT, run: 0, part: 0,
                pipelines: named.map(key=>[key, 0]), texts: {} }));
        },
        figures: ()=>({ ...figures, shaders: met.size === 0 ? 'none said'
            : `${met.size} created, ${bornAt.size} not drawn with; the rest first after ${
                LEADS.map((ms, k)=>`${ms === Infinity ? 'longer' : `${ms} ms`} ${leads[k]}`)
                    .join(', ')}`, missed: missed.size === 0 ? 'none'
            : `${[...missed].map(([why, count])=>`${why} ${count}`).join(', ')}; lately ${
                missedLately.join(', ')}` }),
        /** There is nothing to keep them in, and what was given is made all the same.
         * @param {string} why  for the report */
        unstored(why){
            figures.store = why;
            keep = null;
        },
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
            later.end();
            keep = null;
            recipes.clear();
            used.clear();
            waiting = [];
            parked = [];
            texts.clear();
            nameOfText.clear();
            translators.clear();
            expected.clear();
            alive.clear();
            keptTexts.clear();
        },
    };
}
