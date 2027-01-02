#!/usr/bin/env node
/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How many of the render pipelines a program asked for could be made before its draws ask, by which
 * rule? Read from what a run keeps of them for the next (`webgpu/ready-pipelines.js`): the body of
 * all and the parts after it; or from the list beside a bottle (`graphics.pipelines`), which is
 * also checked to hold hashes, states and formats alone. Numbers are printed, and no text, name
 * or hash of a shader.
 *
 *     node tools/read/pipeline-recipes.mjs <body> [<part 1> ...]
 *     node tools/read/pipeline-recipes.mjs <bottle>/pipelines
 */

import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { isMain } from '../lib/common.mjs';

/** @param {Iterable<string>} keys @returns {Map<string, number>} */
const counted = keys=>{
    /** @type {Map<string, number>} */
    const of = new Map();
    for (const key of keys)
    {
        of.set(key, (of.get(key) ?? 0) + 1);
    }
    return of;
};
/** How many keys have one value, two, and more. @param {(readonly [string, string])[]} pairs */
const spread = pairs=>{
    /** @type {Map<string, Set<string>>} */
    const of = new Map();
    for (const [key, value] of pairs)
    {
        of.set(key, (of.get(key) ?? new Set()).add(value));
    }
    const sizes = [...of.values()].map(values=>values.size);
    return { all: sizes.length, one: sizes.filter(size=>size === 1).length,
        two: sizes.filter(size=>size === 2).length, more: sizes.filter(size=>size > 2).length,
        most: Math.max(0, ...sizes) };
};

/**
 * What the recipes of a run come to.
 *
 * @param {any[]} bodies  the kept body and its parts, as parsed
 */
export function recipeNumbers(bodies){
    const recipes = bodies.flatMap(({ pipelines })=>pipelines)
        .map((/** @type {[string, number]} */ [key, idle])=>{
            const { vertex, fragment, ...state } = JSON.parse(key);
            return { idle, vertex: String(vertex.module), pixel: String(fragment?.module ?? ''),
                // How the vertices lie, and the constants that go with it.
                layout: JSON.stringify([vertex.buffers, vertex.entryPoint, vertex.constants]),
                state: JSON.stringify([state, fragment?.targets, fragment?.entryPoint,
                    fragment?.constants]),
                blend: JSON.stringify(fragment?.targets?.map((/** @type {any} */ one)=>
                    one && [one.blend, one.writeMask, one.format])),
                targets: JSON.stringify([state.depthStencil?.format,
                    fragment?.targets?.map((/** @type {any} */ one)=>one?.format)]) };
        });
    const pairOf = (/** @type {typeof recipes[number]} */ one)=>`${one.vertex} ${one.pixel}`;
    const pairs = new Set(recipes.map(pairOf));
    const vertices = new Set(recipes.map(one=>one.vertex));
    const pixels = new Set(recipes.map(one=>one.pixel));
    const layouts = spread(recipes.map(one=>[one.vertex, one.layout]));
    const byFrequency = [...counted(recipes.map(one=>one.state))].sort((a, b)=>b[1] - a[1]);
    /** Recipes whose state is among the commonest so many. @param {number} most */
    const guessed = most=>{
        const common = new Set(byFrequency.slice(0, most).map(([state])=>state));
        return recipes.filter(one=>common.has(one.state)).length;
    };
    // In the order the run came to them: what of each was there before.
    const seen = { vertex: new Set(), pixel: new Set(), pair: new Set() };
    const known = { modules: 0, pair: 0 };
    for (const one of recipes)
    {
        known.modules += seen.vertex.has(one.vertex) && seen.pixel.has(one.pixel) ? 1 : 0;
        known.pair += seen.pair.has(pairOf(one)) ? 1 : 0;
        seen.vertex.add(one.vertex);
        seen.pixel.add(one.pixel);
        seen.pair.add(pairOf(one));
    }
    /** By shader of the program's, the texts it was translated to, where sources name them.
     * @param {string[]} names */
    const translations = names=>spread(names.filter(name=>name.startsWith('["'))
        .map(name=>[JSON.parse(name.split('+')[0])[0], name]));
    const costly = spread(recipes.map(one=>[one.pixel, one.blend]));
    const blends = [...counted(new Set(recipes.map(one=>`${one.pixel}|${one.blend}`))).keys()]
        .map(one=>one.slice(one.indexOf('|') + 1));
    return { blendsAPixel: costly, pixelBlends: blends.length, blends: new Set(blends).size,
        vertexTexts: translations(recipes.map(one=>one.vertex)),
        pixelTexts: translations(recipes.map(one=>one.pixel)),
        recipes: recipes.length, ofRunBefore: recipes.filter(one=>one.idle > 0).length,
        vertices: vertices.size, pixels: pixels.size, pairs: pairs.size,
        everyPair: vertices.size * pixels.size,
        targets: new Set(recipes.map(one=>one.targets)).size, layouts,
        states: byFrequency.length,
        statesAPair: spread(recipes.map(one=>[pairOf(one), one.state])),
        pixelsAVertex: spread(recipes.map(one=>[one.vertex, one.pixel])), known,
        guessed: [1, 2, 3, 5, 8, 12].map(most=>({ most, recipes: guessed(most) })) };
}

/** A text of the fixed stages: an entry of ours, and the states it is written by in numbers. */
const FIXED = /^\[0,"[a-z]\w{0,39}",\[[\d,]{1,520}\]\](\+(flat|clip|tested))*$/i;
/** A shader by its source: two hashes, and numbers of how it was translated. */
const SOURCE = /^\[("[\da-f]{16}-[\da-z]{1,7}"|0),("[\da-f]{16}-[\da-z]{1,7}"|0),\[\[[\d,]{1,48}\](,(null|\[[\d,]{1,180}\]))?\]\](\+(flat|clip|tested))*$/;
/** A name of ours: an entry point, a constant of one, a field. */
const NAME = /^[a-z]\w{0,39}$/i;
/**
 * What a pipeline's descriptor and its layouts may say in words, by the enumerations of the WebGPU
 * specification (W3C, sections 6, 8 to 10), each written out.
 */
const WORDS = new Set([
    'auto',
    // GPUTextureFormat.
    ...[8, 16, 32].flatMap(bits=>['r', 'rg', 'rgba'].flatMap(of=>
        ['unorm', 'snorm', 'uint', 'sint', 'float'].map(kind=>`${of}${bits}${kind}`))),
    'rgba8unorm-srgb', 'bgra8unorm', 'bgra8unorm-srgb', 'rgb9e5ufloat', 'rgb10a2uint',
    'rgb10a2unorm', 'rg11b10ufloat', 'stencil8', 'depth16unorm', 'depth24plus',
    'depth24plus-stencil8', 'depth32float', 'depth32float-stencil8',
    ...['bc1-rgba-unorm', 'bc2-rgba-unorm', 'bc3-rgba-unorm', 'bc7-rgba-unorm', 'etc2-rgb8unorm',
        'etc2-rgb8a1unorm', 'etc2-rgba8unorm', ...['4x4', '5x4', '5x5', '6x5', '6x6', '8x5', '8x6',
            '8x8', '10x5', '10x6', '10x8', '10x10', '12x10', '12x12'].map(one=>`astc-${one}-unorm`)]
        .flatMap(one=>[one, `${one}-srgb`]),
    'bc4-r-unorm', 'bc4-r-snorm', 'bc5-rg-unorm', 'bc5-rg-snorm', 'bc6h-rgb-ufloat',
    'bc6h-rgb-float', 'eac-r11unorm', 'eac-r11snorm', 'eac-rg11unorm', 'eac-rg11snorm',
    // GPUVertexFormat, GPUVertexStepMode, GPUIndexFormat.
    ...['uint8', 'sint8', 'unorm8', 'snorm8', 'uint16', 'sint16', 'unorm16', 'snorm16', 'float16',
        'float32', 'uint32', 'sint32'].flatMap(one=>['', 'x2', 'x3', 'x4'].map(of=>one + of)),
    'unorm10-10-10-2', 'unorm8x4-bgra', 'vertex', 'instance',
    // GPUTextureViewDimension, GPUTextureSampleType, GPUSamplerBindingType, GPUBufferBindingType,
    // GPUStorageTextureAccess.
    '1d', '2d', '2d-array', 'cube', 'cube-array', '3d', 'float', 'unfilterable-float', 'depth',
    'sint', 'uint', 'filtering', 'non-filtering', 'comparison', 'uniform', 'storage',
    'read-only-storage', 'write-only', 'read-only', 'read-write',
    // GPUPrimitiveTopology, GPUFrontFace, GPUCullMode.
    'point-list', 'line-list', 'line-strip', 'triangle-list', 'triangle-strip', 'ccw', 'cw',
    'none', 'front', 'back',
    // GPUCompareFunction, GPUStencilOperation.
    'never', 'less', 'equal', 'less-equal', 'greater', 'not-equal', 'greater-equal', 'always',
    'keep', 'zero', 'replace', 'invert', 'increment-clamp', 'decrement-clamp', 'increment-wrap',
    'decrement-wrap',
    // GPUBlendFactor, GPUBlendOperation.
    'one', ...['src', 'src-alpha', 'dst', 'dst-alpha', 'constant', 'src1', 'src1-alpha']
        .flatMap(one=>[one, `one-minus-${one}`]), 'src-alpha-saturated',
    'add', 'subtract', 'reverse-subtract', 'min', 'max',
]);

/**
 * What a list holds that it may not: anything but hashes, states, formats and numbers. It goes
 * from one person's machine to everybody's.
 *
 * @param {any} body  as parsed @returns {string[]}  where each is, and never what it says
 */
export function foreignIn(body){
    /** @type {string[]} */
    const found = [];
    /** @param {any} value @param {string} at @param {string} name */
    const look = (value, at, name)=>{
        if (typeof value === 'string')
        {
            const allowed = name === 'module' ? SOURCE.test(value) || FIXED.test(value)
                : name === 'entryPoint' ? NAME.test(value) : WORDS.has(value);
            name === 'layout' && value.startsWith('[') ? look(JSON.parse(value), at, '')
                : allowed || found.push(at);
        }
        else if (Array.isArray(value))
        {
            value.length > 64 && found.push(`${at}: ${value.length} of them`);
            value.forEach((one, k)=>look(one, `${at}[${k}]`, name));
        }
        else if (value && typeof value === 'object')
        {
            Object.entries(value).forEach(([key, one], k)=>(NAME.test(key)
                ? look(one, `${at}.${key}`, key) : found.push(`${at}, the name of ${k}`)));
        }
    };
    const { pipelines, texts, ...head } = body;
    Object.keys(texts ?? {}).length > 0 && found.push('texts');
    look(head, 'head', '');
    pipelines.forEach((/** @type {any} */ [key, idle], /** @type {number} */ k)=>
        look([JSON.parse(key), idle], `recipe ${k}`, ''));
    return found;
}

/** @param {number} part @param {number} all */
const share = (part, all)=>`${part} (${(100 * part / Math.max(1, all)).toFixed(0)} %)`;

/** @param {string} stage @param {ReturnType<typeof spread>} of */
const translated = (stage, { all, one, two, more, most })=>(all === 0
    ? `${stage} shaders by source: not recorded`
    : `${stage} shaders by source ${all}, translated one way ${share(one, all)}, two ${two}, more ${
        more} (the most ${most})`);

/** @param {ReturnType<typeof recipeNumbers>} of @returns {string[]} */
export function recipeLines(of){
    const { layouts, statesAPair: a, pixelsAVertex: b } = of;
    const all = of.recipes;
    return [`recipes ${all}, of them only the run before asked for ${of.ofRunBefore}`,
        `vertex shaders ${of.vertices}, pixel shaders ${of.pixels}, pairs ${of.pairs} of ${
            of.everyPair} there could be, sets of targets ${of.targets}`,
        `vertex shaders with one layout of vertices ${share(layouts.one, layouts.all)}, two ${
            layouts.two}, more ${layouts.more} (the most ${layouts.most})`,
        `pixel shaders a vertex shader goes with: one ${b.one}, two ${b.two}, more ${
            b.more} (the most ${b.most})`,
        `states ${of.states}; a pair has one ${share(a.one, a.all)}, two ${a.two}, more ${
            a.more} (the most ${a.most})`,
        `pixel shaders with their blend, format and mask ${of.pixelBlends}, of ${
            of.blends} such; a pixel shader has one ${of.blendsAPixel.one}, two ${
            of.blendsAPixel.two}, more ${of.blendsAPixel.more}`,
        translated('vertex', of.vertexTexts), translated('pixel', of.pixelTexts),
        `as it was asked for, both its modules were there ${
            share(of.known.modules, all)}, its pair ${share(of.known.pair, all)}`,
        // The pair and the layout known, which of these rules names the state as well.
        ...of.guessed.map(({ most, recipes })=>
            `a pair made with the ${most} commonest state${most > 1 ? 's' : ''}: ${
                share(recipes, all)} ready, ${of.pairs * most} made`)];
}

if (isMain(import.meta.url))
{
    const files = process.argv.slice(2);
    if (files.length === 0)
    {
        console.error('usage: node tools/read/pipeline-recipes.mjs <body> [<part 1> ...]');
        process.exit(2);
    }
    /** A list is deflated, a body of a run's cache is not. @param {string} file */
    const read = file=>{
        const bytes = readFileSync(file);
        const list = bytes[0] !== '{'.charCodeAt(0);
        const body = JSON.parse((list ? inflateRawSync(bytes) : bytes).toString());
        const foreign = list ? foreignIn(body) : [];
        if (foreign.length > 0)
        {
            console.error(`${file}: not hashes, states and formats alone: ${
                foreign.slice(0, 9).join('; ')}`);
            process.exit(1);
        }
        return body;
    };
    const bodies = files.map(read);
    const wrong = bodies.findIndex(one=>!Array.isArray(one?.pipelines));
    if (wrong >= 0)
    {
        console.error(`${files[wrong]}: no body of pipelines; not measured`);
        process.exit(1);
    }
    console.log(recipeLines(recipeNumbers(bodies)).join('\n'));
}
