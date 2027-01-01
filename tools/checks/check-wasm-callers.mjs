/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * No function that outlives a run calls the run's wasm itself. Chrome's compiled code of a shared
 * function keeps the instance it called, and the instance the memory it imports: a page held the
 * game before it. A function made for the run dies with it, and the code with that, so long as
 * the instance does not reach it: its imports go through a relay the run empties as it ends.
 *
 *     node tools/checks/check-wasm-callers.mjs
 *
 * Seen are calls of `wasm.name(...)`, `exports.name(...)` and `core.name(...)` in the glue of the
 * cores in Rust, each by the function it is written in; one that makes a run's functions
 * (`create...`, `...Root`, `...Adapter`) is called once a run and is never compiled.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as espree from 'espree';
import { isMain } from '../lib/common.mjs';

const GRAPHICS = fileURLToPath(new URL('../../modules/core/src/layers/graphics/', import.meta.url));
/** Each core's glue, by its name in a report. */
const CORES = Object.freeze({ OpenGL: ['opengl-core/live'],
    'Direct3D 9': ['d3d9-core', 'd3d9-core/live'], 'Direct3D 10': ['d3d10-core'] });
/** Shared, and of an instance that imports nothing: there is no run to keep by it. */
const OF_NO_RUN = new Set(['d3d9-core/live/record-vertices.mjs',
    'd3d10-core/shaders.mjs']);
const INSTANCE = /^(?:wasm|exports|core)$/;
const MAKES = /^(?:create|make[A-Z])|(?:Root|Adapter|Calls)$/;

/**
 * The calls of a run's wasm in a module, and those of them a shared function makes.
 *
 * @param {string} text
 * @returns {{ calls: number, shared: { name: string, line: number }[] }}
 */
export function wasmCallers(text){
    let calls = 0;
    /** @type {{ name: string, line: number }[]} */
    const shared = [];
    /** @param {any} node @param {string[]} within  the functions around it, outermost first */
    const walk = (node, within)=>{
        if (node === null || typeof node !== 'object')
        {
            return;
        }
        const callee = node.type === 'CallExpression' ? node.callee : null;
        const of = callee?.type === 'MemberExpression' ? callee.object : null;
        if (of && INSTANCE.test(of.name ?? of.property?.name ?? ''))
        {
            calls++;
            if (within.length < 2 && !MAKES.test(within[0] ?? ''))
            {
                shared.push({ name: within[0] ?? 'the module', line: node.loc.start.line });
            }
        }
        const named = node.id?.name ?? node.key?.name;
        for (const [key, value] of Object.entries(node))
        {
            for (const one of key === 'loc' ? [] : [value].flat())
            {
                const made = /Function/.test(one?.type ?? '');
                walk(one, made ? [...within, one.id?.name ?? named ?? 'a function'] : within);
            }
        }
    };
    walk(espree.parse(text, { ecmaVersion: 'latest', sourceType: 'module', loc: true }), []);
    return { calls, shared };
}

if (isMain(import.meta.url))
{
    /** @type {Record<string, number>} */
    const seen = {};
    const found = Object.entries(CORES).flatMap(([core, folders])=>folders.flatMap(folder=>
        readdirSync(join(GRAPHICS, folder)).filter(name=>/(?<!fixture)\.mjs$/.test(name))
            .flatMap(file=>{
                const { calls, shared } = wasmCallers(
                    readFileSync(join(GRAPHICS, folder, file), 'utf8'));
                seen[core] = (seen[core] ?? 0) + calls;
                return OF_NO_RUN.has(`${folder}/${file}`) ? [] : shared.map(({ name, line })=>`  ${folder}/${file}:${line} ${name}`);
            })));
    const unseen = Object.keys(CORES).filter(core=>!seen[core]);
    if (unseen.length > 0)
    {
        throw new Error(`check-wasm-callers: no call of the wasm was seen of ${unseen.join()}`);
    }
    if (found.length > 0)
    {
        console.error('check-wasm-callers: a function that outlives a run calls its wasm, and'
            + ` Chrome keeps the run's memory for it: call it in one made for the run:\n${
                found.join('\n')}`);
        process.exitCode = 1;
    }
    else
    {
        console.log(`check-wasm-callers: ${Object.entries(seen).map(([core, calls])=>
            `${calls} calls of ${core}'s wasm`).join(', ')}, each in a run's own function`);
    }
}
