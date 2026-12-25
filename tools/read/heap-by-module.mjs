/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whose a thread's heap is, by module of the source: from a snapshot of a build that keeps its
 * names (`npm run build -w @bottlify/core -- --readable`), whose chunks say where each module
 * begins, as `run/thread-heaps.mjs --snapshots DIR` leaves it. A function is its module's by where
 * it stands, a variable by where it is declared, and anything else the nearest one's that leads
 * to it.
 *
 *     node tools/read/heap-by-module.mjs <DIR/thread.heapsnapshot> --dist DIST [--top 25]
 *         [--diff <earlier.heapsnapshot>] [--within MODULE]
 *
 * `--diff` takes the same thread with another program: what grew. `--within` lists what a module
 * holds by kind instead. What no module leads to is V8's own, said as `(none)`.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMain } from '../lib/common.mjs';

/** @typedef {{ lines: { line: number, module: string }[], names: Map<string, string> }} Chunk */

/**
 * Where each module of a readable chunk begins (its line, from 0), and whose each name declared
 * in the scope they share is.
 *
 * @param {string} text @returns {Chunk}
 */
export function modulesOf(text){
    /** @type {Chunk} */
    const found = { lines: [], names: new Map() };
    let module = '';
    text.split('\n').forEach((line, at)=>{
        const begins = /^\/\/ ((?:\.\.\/|src\/|node_modules\/)\S+\.m?js)$/.exec(line)?.[1];
        if (begins)
        {
            module = begins;
            found.lines.push({ line: at, module });
            return;
        }
        const name = /^(?:async )?(?:var|let|const|class|function\*?)\s+([\w$]+)/.exec(line)?.[1];
        if (name && module !== '')
        {
            found.names.set(name, module);
        }
    });
    return found;
}

/** @param {Chunk} chunk @param {number} line */
const moduleAt = (chunk, line)=>chunk.lines.findLast(one=>one.line <= line)?.module ?? null;

/**
 * Each thing's owner: the module of the nearest function or variable that leads to it, by the
 * strong edges, breadth first. What two modules hold alike is the nearer one's, or the first's.
 *
 * @param {any} snapshot  parsed @param {(url: string | undefined, script: number) => Chunk | null}
 *     chunkOf  by the script's address, which an older V8 does not say, and its number: null for
 *     one that is not ours
 */
export function heapByModule(snapshot, chunkOf){
    const { node_types: [nodeTypes], edge_types: [edgeTypes], node_fields: { length: NODE },
        edge_fields: { length: EDGE }, location_fields: { length: PLACE } }
        = snapshot.snapshot.meta;
    const { nodes, edges, strings, locations } = snapshot;
    const count = nodes.length / NODE;
    const first = new Uint32Array(count + 1);
    for (let at = 0; at < count; at++)
    {
        first[at + 1] = first[at] + nodes[at * NODE + 4] * EDGE;
    }
    const typeOf = (/** @type {number} */ at)=>nodeTypes[nodes[at * NODE]];
    const nameOf = (/** @type {number} */ at)=>String(strings[nodes[at * NODE + 1]]);
    /**
     * Its strong edges.
     *
     * @param {number} at @param {(to: number, name: string, type: string) => void} each
     */
    const leads = (at, each)=>{
        for (let edge = first[at]; edge < first[at + 1]; edge += EDGE)
        {
            const type = edgeTypes[edges[edge]];
            if (type !== 'weak')
            {
                each(edges[edge + 2] / NODE, ['element', 'hidden'].includes(type)
                    ? String(edges[edge + 1]) : String(strings[edges[edge + 1]]), type);
            }
        }
    };
    /** @type {(string | null)[]} */
    const owner = new Array(count).fill(null);
    /** @type {number[]} */
    const queue = [];
    /** @param {number} at @param {string | null | undefined} module */
    const own = (at, module)=>{
        if (module && owner[at] === null)
        {
            owner[at] = module;
            queue.push(at);
        }
    };
    /** The functions, and the chunk of each. @type {Map<number, Chunk>} */
    const functions = new Map();
    const fields = snapshot.snapshot.meta.location_fields;
    const scriptAt = fields.indexOf('script_object_index');
    for (let at = 0; at < locations.length; at += PLACE)
    {
        // The script's node is named by its address.
        const url = scriptAt < 0 ? undefined
            : /\S+:\/\/\S+$/.exec(nameOf(locations[at + scriptAt] / NODE))?.[0];
        const chunk = chunkOf(url, locations[at + fields.indexOf('script_id')]);
        if (chunk)
        {
            const closure = locations[at] / NODE;
            functions.set(closure, chunk);
            own(closure, moduleAt(chunk, locations[at + fields.indexOf('line')]));
        }
    }
    // The scope a chunk's modules share: a variable of it is its declarer's.
    /** @type {Map<number, { chunk: Chunk, modules: Set<string | null> }>} */
    const scopes = new Map();
    for (const [closure, chunk] of functions)
    {
        leads(closure, (to, name)=>{
            if (name === 'context')
            {
                const scope = scopes.get(to) ?? { chunk, modules: new Set() };
                scope.modules.add(owner[closure]);
                scopes.set(to, scope);
            }
        });
    }
    /** Nobody's, and not gone through: they lead to every module's. */
    const shared = new Set();
    for (const [scope, { chunk, modules }] of scopes)
    {
        let declared = 0;
        leads(scope, (to, name, type)=>{
            declared += Number(type === 'context' && chunk.names.has(name));
        });
        if (declared > 0 || modules.size > 1)
        {
            shared.add(scope);
            leads(scope, (to, name, type)=>{
                if (type === 'context')
                {
                    own(to, chunk.names.get(name));
                }
            });
        }
    }
    // What a chunk exports is in no scope but in cells, named by a table of the module's.
    for (let at = 0; at < count; at++)
    {
        if (!/ SourceTextModule$/.test(nameOf(at)))
        {
            continue;
        }
        shared.add(at);
        leads(at, table=>{
            /** @type {[string, number][]} */
            const cells = [];
            let name = '';
            leads(table, to=>{
                if (typeOf(to) === 'string')
                {
                    name = nameOf(to);
                }
                else if (/ Cell$/.test(nameOf(to)) && name !== '')
                {
                    cells.push([name, to]);
                    name = '';
                }
            });
            /** @type {Chunk | undefined} */
            let chunk;
            for (const [, cell] of cells)
            {
                leads(cell, to=>{
                    chunk ??= functions.get(to);
                });
            }
            cells.forEach(([named, cell])=>own(cell, chunk?.names.get(named)));
        });
    }
    for (let next = 0; next < queue.length; next++)
    {
        const at = queue[next];
        leads(at, (to, name)=>{
            // A hidden class and a prototype lead to what everyone has.
            if (!shared.has(to) && name !== 'map' && name !== '__proto__'
                && typeOf(to) !== 'synthetic')
            {
                own(to, owner[at]);
            }
        });
    }
    /** @type {Map<string, { code: number, data: number }>} */
    const modules = new Map();
    /** @type {Map<string, Map<string, number>>} */
    const kinds = new Map();
    for (let at = 1; at < count; at++)
    {
        const type = typeOf(at);
        // Beside the heap, where the run's memory is too, whole; and what V8 makes of a script
        // for whoever asks where a function stands, as the snapshot did.
        if (type === 'native' || type === 'synthetic' || nameOf(at) === '(script line ends)')
        {
            continue;
        }
        const module = owner[at] ?? '(none)';
        const bytes = nodes[at * NODE + 3];
        const held = modules.get(module) ?? { code: 0, data: 0 };
        held[type === 'code' ? 'code' : 'data'] += bytes;
        modules.set(module, held);
        const within = kinds.get(module) ?? new Map();
        const kind = type === 'string' ? 'string' : `${type}:${nameOf(at).replace(/ @\d+/, '')
            .split(' / ').slice(0, 2).join(' / ').slice(0, 60)}`;
        within.set(kind, (within.get(kind) ?? 0) + bytes);
        kinds.set(module, within);
    }
    return { modules, kinds };
}

/** @param {string} file @param {string} dist */
function read(file, dist){
    /** @type {Map<string, Chunk | null>} */
    const known = new Map();
    return heapByModule(JSON.parse(readFileSync(file, 'utf8')), url=>{
        if (url === undefined)
        {
            return null;
        }
        if (!known.has(url))
        {
            // The build is served under `/dist/`; the page's other scripts are the instrument's.
            const [, own] = /^\/dist\/(.+\.js)$/.exec(new URL(url).pathname) ?? [];
            known.set(url, own ? modulesOf(readFileSync(join(dist, own), 'utf8')) : null);
        }
        return known.get(url) ?? null;
    });
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    /** @param {string} name @returns {string | undefined} */
    const option = name=>(argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
    const dist = option('--dist');
    if (!argv[0] || argv[0].startsWith('--') || !dist)
    {
        console.error('usage: heap-by-module.mjs <DIR/thread.heapsnapshot> --dist DIST [--top N]'
            + ' [--diff <earlier.heapsnapshot>] [--within MODULE]');
        process.exit(1);
    }
    const now = read(argv[0], dist);
    const earlier = option('--diff');
    const before = earlier ? read(earlier, dist) : null;
    const top = Number(option('--top') ?? 25);
    const kb = (/** @type {number} */ bytes)=>(bytes / 1024).toFixed(1).padStart(9);
    const within = option('--within');
    if (within)
    {
        const was = before?.kinds.get(within);
        [...now.kinds.get(within) ?? []].map(([kind, bytes])=>
            /** @type {const} */ ([kind, bytes - (was?.get(kind) ?? 0)]))
            .sort((a, b)=>b[1] - a[1]).slice(0, top)
            .forEach(([kind, bytes])=>console.log(`${kb(bytes)} KB  ${kind}`));
    }
    else
    {
        const rows = [...now.modules].map(([module, { code, data }])=>({ module,
            code: code - (before?.modules.get(module)?.code ?? 0),
            data: data - (before?.modules.get(module)?.data ?? 0) }))
            .sort((a, b)=>b.code + b.data - a.code - a.data);
        const sum = (/** @type {'code' | 'data'} */ what)=>
            rows.reduce((all, row)=>all + row[what], 0);
        console.log('  code KB   data KB  module');
        console.log(`${kb(sum('code'))} ${kb(sum('data'))}  all ${rows.length}`);
        rows.slice(0, top).forEach(({ module, code, data })=>
            console.log(`${kb(code)} ${kb(data)}  ${module}`));
    }
}
