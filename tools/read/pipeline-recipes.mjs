#!/usr/bin/env node
/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How many of the render pipelines a program asked for could be made before its draws ask, by which
 * rule? Read from what a run keeps of them for the next (`webgpu/ready-pipelines.js`): the body of
 * all and the parts after it. Numbers alone are printed, and no text, name or hash of a shader.
 *
 *     node tools/read/pipeline-recipes.mjs <body> [<part 1> ...]
 */

import { readFileSync } from 'node:fs';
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
    return { recipes: recipes.length, ofRunBefore: recipes.filter(one=>one.idle > 0).length,
        vertices: vertices.size, pixels: pixels.size, pairs: pairs.size,
        everyPair: vertices.size * pixels.size,
        targets: new Set(recipes.map(one=>one.targets)).size, layouts,
        states: byFrequency.length,
        statesAPair: spread(recipes.map(one=>[pairOf(one), one.state])),
        pixelsAVertex: spread(recipes.map(one=>[one.vertex, one.pixel])), known,
        guessed: [1, 2, 3, 5, 8, 12].map(most=>({ most, recipes: guessed(most) })) };
}

/** @param {number} part @param {number} all */
const share = (part, all)=>`${part} (${(100 * part / Math.max(1, all)).toFixed(0)} %)`;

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
    const bodies = files.map(file=>JSON.parse(readFileSync(file, 'utf8')));
    const wrong = bodies.findIndex(one=>!Array.isArray(one?.pipelines));
    if (wrong >= 0)
    {
        console.error(`${files[wrong]}: no body of pipelines; not measured`);
        process.exit(1);
    }
    console.log(recipeLines(recipeNumbers(bodies)).join('\n'));
}
