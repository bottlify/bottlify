/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What of a thread's heap is its code: machine code by the compiler that made it, bytecode,
 * feedback, scopes and the rest, by kind, by module and by function, from a heap snapshot with
 * numbers in it (`run/thread-heaps.mjs --snapshots`) of a build with its names
 * (`npm run build -- --readable`), whose files say where each module begins.
 *
 *     node tools/read/heap-code.mjs <file.heapsnapshot> [--dist DIR] [--top 25]
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

const MIB = 2 ** 20;
const OPTIMISED = 'machine code, optimised';
const BASELINE = 'machine code, baseline';

/**
 * A chunk's modules as esbuild marks them, a comment with the path before each.
 *
 * @param {string} text @returns {{ at: number, path: string }[]}
 */
export function modulesIn(text){
    return [...text.matchAll(/^\/\/ ((?:\.\.\/|src\/|node_modules\/)[^\n]*\.m?js)$/gm)]
        .map(one=>({ at: one.index, path: one[1].replace(/^(\.\.\/)+/, '') }));
}

/** @param {{ at: number, path: string }[]} modules @param {number} position */
export const moduleOf = (modules, position)=>
    modules.findLast(one=>one.at <= position)?.path ?? '(before any module)';

/**
 * @typedef {{ name: string, script: string, start: number, end: number,
 *     bytes: Record<string, number>, total: number }} OneFunction
 */

/**
 * The code nodes of a snapshot, each given to the function it is of; `rest` is by kind what
 * no function was found for.
 *
 * @param {any} snapshot
 * @returns {{ functions: OneFunction[], rest: Record<string, number>, scripts: number }}
 */
export function codeOf(snapshot){
    const { nodes, edges, strings, snapshot: { meta } } = snapshot;
    const NODE = meta.node_fields.length;
    const EDGE = meta.edge_fields.length;
    const [nodeTypes] = meta.node_types;
    const [edgeTypes] = meta.edge_types;
    const edgesAt = meta.node_fields.indexOf('edge_count');
    const count = nodes.length / NODE;
    const first = new Uint32Array(count + 1);
    for (let at = 0; at < count; at++)
    {
        first[at + 1] = first[at] + nodes[at * NODE + edgesAt] * EDGE;
    }
    const nameOf = (/** @type {number} */ at)=>String(strings[nodes[at * NODE + 1]]);
    const isCode = (/** @type {number} */ at)=>nodeTypes[nodes[at * NODE]] === 'code';
    /** Every strong edge of a node: its name and where it leads. @param {number} at */
    const out = at=>{
        /** @type {[string, number][]} */
        const list = [];
        for (let edge = first[at]; edge < first[at + 1]; edge += EDGE)
        {
            const type = edgeTypes[edges[edge]];
            if (type !== 'weak')
            {
                list.push([type === 'element' || type === 'hidden' ? `[${edges[edge + 1]}]`
                    : String(strings[edges[edge + 1]]), edges[edge + 2] / NODE]);
            }
        }
        return list;
    };
    const owner = new Int32Array(count).fill(-1);
    /** @type {number[]} */
    const shared = [];
    // V8's versions name these nodes differently and give them the same edges.
    for (let at = 0; at < count; at++)
    {
        if (isCode(at) && out(at).some(([name])=>name === 'name_or_scope_info'))
        {
            owner[at] = at;
            shared.push(at);
        }
    }
    const isFunction = (/** @type {number} */ at)=>owner[at] === at;
    /** What a stream of machine code is of. @type {Map<number, string>} */
    const streams = new Map();
    /** Code of an optimising compiler. @type {number[]} */
    const optimised = [];
    /** @type {number[]} */
    const vectors = [];
    for (let at = 0; at < count; at++)
    {
        const named = isCode(at) ? nameOf(at) : '';
        const edgesOut = named === '' || isFunction(at) ? [] : out(at);
        const stream = edgesOut.find(([name])=>name === 'instruction_stream')?.[1];
        if (stream === undefined && !named.startsWith('system / FeedbackVector'))
        {
            continue;
        }
        // Optimised code names its function in what it is deoptimised by.
        const deopt = edgesOut.find(([name])=>name === 'deoptimization_data')?.[1];
        const by = stream === undefined ? at : deopt === undefined ? undefined
            : out(deopt).find(([, to])=>nameOf(to).startsWith('system / SharedFunctionInfoW'))?.[1];
        const own = by === undefined ? undefined : out(by).find(([, to])=>isFunction(to))?.[1];
        if (own !== undefined)
        {
            (stream === undefined ? vectors : optimised).push(at);
            owner[at] = own;
        }
        if (stream !== undefined)
        {
            streams.set(stream, own === undefined ? BASELINE : OPTIMISED);
        }
    }
    const scripts = new Set(shared.flatMap(at=>out(at).filter(([name])=>name === 'script')
        .map(([, to])=>to)));
    // An optimised function's own code before what the functions reach through their code.
    const queue = [...optimised, ...vectors, ...shared];
    for (let index = 0; index < queue.length; index++)
    {
        for (const [, to] of out(queue[index]))
        {
            if (owner[to] < 0 && isCode(to) && !scripts.has(to))
            {
                owner[to] = owner[queue[index]];
                queue.push(to);
            }
        }
    }
    const number = (/** @type {number | undefined} */ at)=>{
        const value = at === undefined ? undefined : out(at).find(([name])=>name === 'value');
        return value ? Number(nameOf(value[1])) : NaN;
    };
    /** @type {Map<number, OneFunction>} */
    const functions = new Map();
    for (const at of shared)
    {
        const said = new Map(out(at));
        const script = said.get('script');
        const source = script === undefined ? undefined : new Map(out(script)).get('name');
        functions.set(at, { name: nameOf(at).replace(/^(system \/ SharedFunctionInfo( \/ )?|\(shared function info\))/, ''),
            start: number(said.get('start_position')), end: number(said.get('end_position')),
            script: source === undefined ? '' : nameOf(source), bytes: {}, total: 0 });
    }
    /** @type {Record<string, number>} */
    const rest = {};
    for (let at = 0; at < count; at++)
    {
        if (isCode(at))
        {
            const size = nodes[at * NODE + 3];
            const kind = streams.get(at) ?? (isFunction(at) ? 'SharedFunctionInfo'
                : scripts.has(at) ? 'Script'
                    : nameOf(at).replace(/^system \/ /, '').replace(/( \/| @).*$/s, ''));
            const own = functions.get(owner[at]);
            const into = own ? own.bytes : rest;
            into[kind] = (into[kind] ?? 0) + size;
            if (own)
            {
                own.total += size;
            }
        }
    }
    return { functions: [...functions.values()], rest,
        scripts: scripts.size };
}

/** @param {{ bytes: Record<string, number> }[]} ones */
const summed = ones=>{
    /** @type {Record<string, number>} */
    const all = {};
    for (const [kind, size] of ones.flatMap(({ bytes })=>Object.entries(bytes)))
    {
        all[kind] = (all[kind] ?? 0) + size;
    }
    return all;
};

if (isMain(import.meta.url))
{
    const args = process.argv.slice(2);
    const option = (/** @type {string} */ name, /** @type {string} */ fallback)=>
        (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
    const [file] = args;
    const dist = resolve(option('--dist', join(REPO_ROOT, 'modules/core/dist')));
    const top = Number(option('--top', '25'));
    const mib = (/** @type {number} */ bytes)=>(bytes / MIB).toFixed(2).padStart(7);
    const { functions, rest, scripts } = codeOf(JSON.parse(readFileSync(file, 'utf8')));
    if (functions.every(one=>Number.isNaN(one.start)))
    {
        throw new Error(`${file} has no numbers in it: take it with run/thread-heaps.mjs`);
    }
    /** @type {Map<string, { at: number, path: string }[]>} */
    const files = new Map();
    for (const { script } of functions)
    {
        const path = join(dist, script.replace(/^.*\/dist\//, ''));
        if (!files.has(script))
        {
            files.set(script, script.includes('/dist/') && existsSync(path)
                ? modulesIn(readFileSync(path, 'utf8')) : []);
        }
    }
    const placed = functions.map(one=>{
        const modules = files.get(one.script) ?? [];
        return { ...one, module: modules.length > 0 ? moduleOf(modules, one.start)
            : one.script || '(the browser)' };
    });
    const all = summed([...functions, { bytes: rest }]);
    const total = Object.values(all).reduce((a, b)=>a + b, 0);
    console.log(`${file}: ${mib(total).trim()} MiB of code data, ${functions.length} functions, ${
        scripts} scripts`);
    for (const [kind, size] of Object.entries(all).sort((a, b)=>b[1] - a[1]).slice(0, top))
    {
        console.log(`${mib(size)}  ${kind}${rest[kind]
            ? ` (${mib(rest[kind]).trim()} of no function)` : ''}`);
    }
    const parts = (/** @type {Record<string, number>} */ bytes)=>[OPTIMISED, BASELINE,
        'BytecodeArray'].map(kind=>mib(bytes[kind] ?? 0)).join(' ');
    console.log('by module: all, optimised, baseline, bytecode, functions with bytecode of all');
    const groups = Object.entries(Object.groupBy(placed, one=>one.module));
    const modules = groups.map(([name, ones = []])=>
        ({ name, count: ones.length, bytes: summed(ones),
            total: ones.reduce((sum, one)=>sum + one.total, 0),
            ran: ones.filter(one=>one.bytes.BytecodeArray).length }));
    for (const one of modules.sort((a, b)=>b.total - a.total).slice(0, top))
    {
        console.log(`${mib(one.total)} ${parts(one.bytes)}  ${one.ran}/${one.count}  ${one.name}`);
    }
    console.log('by function: all, optimised, baseline, bytecode, letters of source');
    for (const one of placed.sort((a, b)=>b.total - a.total).slice(0, top))
    {
        console.log(`${mib(one.total)} ${parts(one.bytes)}  ${one.end - one.start}  ${one.name
            || '(no name)'}  ${one.module}`);
    }
}
