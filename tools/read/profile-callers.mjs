#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Who a function's self time came from: a CPU profile (`game.mjs --cpu-profile`,
 * a `-cpu-N.cpuprofile` beside the report) folded by the caller chains of the
 * functions whose name matches. A report says a thread spent a third of its
 * time in `sleepFor`; this says which wait - an executor's bell, a fence for the
 * graphics worker, a lend's claim - by the frames above it.
 *   node tools/read/profile-callers.mjs <profile> <name-regex> [depth]
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The self milliseconds of the functions `name` matches, by their caller chain
 * `depth` frames up, heaviest first; and the profile's whole sampled time.
 *
 * @param {any} profile  Profiler's Profile
 * @param {RegExp} name @param {number} depth
 */
export function callersOf(profile, name, depth){
    /** @type {Map<number, any>} */
    const nodes = new Map(profile.nodes.map((/** @type {any} */ node)=>[node.id, node]));
    /** @type {Map<number, number>} */
    const parent = new Map();
    for (const node of profile.nodes)
    {
        for (const child of node.children ?? [])
        {
            parent.set(child, node.id);
        }
    }
    /** @type {Map<string, number>} */
    const by = new Map();
    let total = 0;
    for (let at = 0; at < profile.samples.length; at++)
    {
        const ms = (profile.timeDeltas[at + 1] ?? 0) / 1000;
        total += ms;
        const node = nodes.get(profile.samples[at]);
        if (!name.test(node.callFrame.functionName))
        {
            continue;
        }
        const chain = [];
        for (let id = parent.get(node.id); id !== undefined && chain.length < depth;
            id = parent.get(id))
        {
            const frame = nodes.get(id).callFrame;
            chain.push(`${frame.functionName || '(anonymous)'} ${frame.url.split('/').pop()}:`
                + `${frame.lineNumber + 1}`);
        }
        const key = `${node.callFrame.functionName} < ${chain.join(' < ')}`;
        by.set(key, (by.get(key) ?? 0) + ms);
    }
    return { total, rows: [...by].sort((a, b)=>b[1] - a[1]) };
}

if (process.argv[1] === fileURLToPath(import.meta.url))
{
    const [file, pattern, depth = '5'] = process.argv.slice(2);
    if (!file || !pattern)
    {
        console.error('usage: profile-callers.mjs <profile> <name-regex> [depth]');
        process.exit(2);
    }
    const { total, rows } = callersOf(JSON.parse(readFileSync(file, 'utf8')),
        new RegExp(pattern), Number(depth));
    console.log(`${total.toFixed(0)} ms sampled`);
    for (const [chain, ms] of rows.slice(0, 20))
    {
        console.log(`${ms.toFixed(0).padStart(7)} ms  ${chain}`);
    }
}
