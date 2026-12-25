#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What one part of the engine allocates a step, every site to the smallest, in the code a player
 * has (`lib/shipped-form.mjs`): for whoever is taking the garbage out of it. The part is a piece
 * of the sites' paths; the scenes are those whose list (`garbage-baseline.json`) names it, or
 * those named. Objects by the function that made them, then boxed numbers. It judges nothing:
 * `check-garbage.mjs` does.
 *
 *     node tools/checks/garbage-of.mjs PATH-PIECE [--scenes gl,load]
 */

import { readFileSync } from 'node:fs';
import { runOf, settled } from './check-garbage.mjs';
import { isMain } from '../lib/common.mjs';
import { ENDLESS } from '../lib/endless-programs.mjs';

/** Scenes run at once: more take the processor from each other's executors. */
const AT_ONCE = 3;

/**
 * The scenes whose list names a site of the part, all where none does.
 * @param {string} part
 * @param {Record<string, Record<string, import('./check-garbage.mjs').Listed>>} lists
 */
export function scenesOf(part, lists){
    const named = Object.keys(lists).filter(scene=>Object.values(lists[scene])
        .some(({ sites, sometimes })=>Object.keys({ ...sites, ...sometimes })
            .some(site=>site.includes(part))));
    return named.length > 0 ? named : Object.keys(lists);
}

/**
 * A scene's lines: a thread's bytes a step in the part and of all it makes, then each site.
 * @param {string} scene @param {string} part
 * @param {Record<string, Record<string, import('./check-garbage.mjs').Window[]>>} passes
 */
export function partLines(scene, part, passes){
    return Object.entries(passes).flatMap(([what, threads])=>
        Object.entries(threads).flatMap(([thread, windows])=>{
            const all = [...settled(windows)].map(([site, { bytes, line, everywhere }])=>
                ({ site, bytes, line, everywhere })).filter(({ bytes })=>bytes > 0);
            const ours = all.filter(({ site })=>site.includes(part))
                .sort((a, b)=>b.bytes - a.bytes);
            const sum = (/** @type {{ bytes: number }[]} */ some)=>
                some.reduce((total, { bytes })=>total + bytes, 0).toFixed(1);
            return ours.length === 0 ? [] : [
                `${scene}, ${thread}, ${what}: ${sum(ours)} of ${sum(all)} bytes a step`,
                ...ours.map(({ site, bytes, line, everywhere })=>
                    `    ${bytes.toFixed(1).padStart(8)}  ${site}:${line}${
                        everywhere ? '' : '  (not in every window)'}`)];
        }));
}

/** @param {string[]} argv */
async function main(argv){
    const at = argv.indexOf('--scenes');
    const [part] = argv;
    if (!part || part.startsWith('--') || (at >= 0 && !argv[at + 1]))
    {
        throw new Error('garbage-of.mjs PATH-PIECE [--scenes gl,load]');
    }
    const scenes = at >= 0 ? argv[at + 1].split(',') : scenesOf(part, JSON.parse(readFileSync(
        new URL('./garbage-baseline.json', import.meta.url), 'utf8')).scenarios);
    const unknown = scenes.filter(scene=>!ENDLESS[scene]);
    if (unknown.length > 0)
    {
        throw new Error(`no scene ${unknown.join(', ')}: ${Object.keys(ENDLESS).join(', ')}`);
    }
    console.log(`${part} in ${scenes.join(', ')}`);
    const left = [...scenes];
    let failed = false;
    await Promise.all(Array.from({ length: AT_ONCE }, async()=>{
        for (let scene = left.shift(); scene !== undefined; scene = left.shift())
        {
            try {
                const lines = partLines(scene, part, {
                    objects: await runOf(scene, 'objects', 'node'),
                    'boxed numbers': await runOf(scene, 'numbers', 'node') });
                console.log(lines.join('\n') || `${scene}: 0 bytes a step`);
            } catch (e){
                failed = true;
                console.log(`${scene}: ${/not measured.*/.exec(String(e))?.[0] ?? e}`);
            }
        }
    }));
    return failed ? 1 : 0;
}

if (isMain(import.meta.url))
{
    process.exitCode = await main(process.argv.slice(2));
}
