/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * V8's sampling heap profile summed by the JS function that allocated. A built-in's bytes
 * (`filter`, `subarray`, an iterator's `next`, node's own modules) are its JS caller's, the
 * one to change. A site's line is where its function begins: V8 keeps no statement's line,
 * and what it inlined is charged to the function it was inlined into.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT } from './common.mjs';

/** The site of what no JS function was on the stack for: the VM's own work. */
export const NO_CALLER = '(no JS caller)';

/** What a profile without one sample says of itself. */
export const NOT_MEASURED = 'not measured: no allocation was sampled';

/**
 * The modules of node that do what a browser does outside the JS heap or not at all: its
 * hooks on promises, timers, clock, the inspector a measure reads by, its web streams with
 * the zlib and the files under them, all of them JS here. Not all of node's: its
 * TextDecoder is JS too, and the string it answers is made in any browser.
 */
const NODE_ONLY = new RegExp('^node:(internal/(async_hooks|timers|perf/|process/|errors|test_runner/'
    + '|webstreams/|streams/|fs/)|async_hooks|timers|inspector|zlib|stream|fs)');

/** Whether a frame is the VM's or node's rather than a script's. @param {any} frame */
const builtIn = frame=>frame.url === '' || frame.url.startsWith('node:');

/** A linked package's name by the folder of a script of it. @type {Map<string, string>} */
const packages = new Map();

/**
 * The package a folder outside the repository belongs to, by its package.json: the folder it
 * is linked from has another name on each machine. '' for none.
 * @param {string} folder @returns {string}
 */
function packageOf(folder){
    let name = packages.get(folder);
    if (name === undefined)
    {
        const above = dirname(folder);
        const manifest = join(folder, 'package.json');
        name = existsSync(manifest)
            ? `${JSON.parse(readFileSync(manifest, 'utf8')).name ?? ''}`.replace(/^@[^/]*\//, '')
            : above === folder ? '' : packageOf(above);
        packages.set(folder, name);
    }
    return name;
}

/**
 * A script's path from the repository's root, or from its server's; a linked package's from
 * its `src`, under the package's name, or as it lies where it has none. @param {string} url
 */
function pathOf(url){
    if (url.startsWith('file:'))
    {
        const file = fileURLToPath(url);
        const path = relative(REPO_ROOT, file).replaceAll('\\', '/');
        const name = /^(\.\.|node_modules)\//.test(path) ? packageOf(dirname(file)) : '';
        return name === '' ? path : path.replace(/^.*?[^/]+\/src\//, `${name}/src/`);
    }
    // A wasm module's name is a hash of its bytes: another with each version of it.
    return url.startsWith('wasm:') ? 'wasm'
        : url.replace(/^[a-z]+:\/\/[^/]*\//, '').replace(/\?.*$/, '')
            .replace(/^packages\/(@[^/]*\/)?/, '');
}

/**
 * Where each node's bytes belong: the site, the built-in that made them if one did, and
 * the JS function that called the site ('' for none).
 * @param {any} profile  HeapProfiler's SamplingHeapProfile
 * @returns {Map<number, { site: string, via: string | null, caller: string }>}
 */
export function nodeSites(profile){
    if (!profile?.head?.callFrame || !Array.isArray(profile.samples))
    {
        throw new Error('not a sampling heap profile: no tree of allocating functions');
    }
    /** @type {Map<number, { site: string, via: string | null, caller: string }>} */
    const at = new Map();
    /** @param {any} node @param {string} site @param {string} caller */
    const walk = (node, site, caller)=>{
        const own = node.callFrame;
        const native = builtIn(own);
        const here = native ? site
            : `${own.functionName || '(anonymous)'} ${pathOf(own.url)}:${own.lineNumber + 1}`;
        const above = native ? caller : site;
        at.set(node.id, { site: here, via: native ? own.functionName || '(native)' : null,
            caller: above });
        for (const child of node.children)
        {
            walk(child, here, above);
        }
    };
    walk(profile.head, NO_CALLER, '');
    return at;
}

/**
 * What a sample of an object says its size is: V8 writes the object's bytes times how many
 * such objects the sample stands for, rounded to a whole one.
 * @param {number} bytes @param {number} interval
 */
export const sampledAs = (bytes, interval)=>
    bytes * Math.round(1 / (1 - Math.exp(-bytes / interval)));

/**
 * What a sample of a boxed number says its size is, or null where an object of another size
 * says the same. A number is 12 bytes where pointers are compressed, as in a browser, whose
 * objects are of whole 4 bytes; else 16. JavaScriptCore boxes none.
 * @param {{ size: number }[]} samples @param {number} interval
 */
function numberAs(samples, interval){
    const word = samples.some(({ size })=>size % 8 !== 0) ? 4 : 8;
    const number = word === 4 ? 12 : 16;
    const said = sampledAs(number, interval);
    for (let bytes = number + word; bytes <= said; bytes += word)
    {
        if (sampledAs(bytes, interval) === said)
        {
            return null;
        }
    }
    return said;
}

/**
 * @typedef {object} Site
 * @property {string} site  `function path:line`, the line its function begins at
 * @property {number} bytes
 * @property {number | null} numbers  of them, in boxed numbers; null where not told apart
 * @property {number} samples  how many samples the bytes are estimated from: one is noise
 * @property {[string, number][]} via  the built-ins that made them, the most first
 * @property {[string, number][]} callers  the JS functions that called the site, likewise
 */

/** @param {Map<string, number>} by @returns {[string, number][]} */
const largest = by=>[...by].sort((a, b)=>b[1] - a[1]);

/**
 * The sites of a profile, the largest first.
 * @param {any} profile  HeapProfiler's SamplingHeapProfile
 * @param {{ without?: RegExp, host?: boolean, interval?: number }} [options]
 *     `without`: scripts, by URL, whose own and whose callees' bytes are left out: a
 *     stand-in's, not the engine's; `host` false: so is what only node makes (`NODE_ONLY`)
 *     and built-ins for it; `interval`: the sampling's,
 *     without which numbers are not told from objects
 * @returns {{ total: number, samples: number, sites: Site[] }}
 */
export function heapSites(profile, { without, host = true, interval = 0 } = {}){
    const at = nodeSites(profile);
    const number = interval > 0 ? numberAs(profile.samples, interval) : null;
    /** @type {Map<number, { samples: number, bytes: number, numbers: number }>} */
    const sampled = new Map();
    for (const { nodeId, size } of profile.samples)
    {
        const of = sampled.get(nodeId) ?? { samples: 0, bytes: 0, numbers: 0 };
        sampled.set(nodeId, of);
        of.samples++;
        of.bytes += size;
        of.numbers += size === number ? size : 0;
    }
    /** @type {Map<string, { bytes: number, numbers: number, samples: number,
     *     via: Map<string, number>, callers: Map<string, number> }>} */
    const sites = new Map();
    let total = 0;
    let samples = 0;
    /** @param {any} node @param {boolean} forNode  under a function only node has */
    const walk = (node, forNode)=>{
        const { site, via, caller } = /** @type {any} */ (at.get(node.id));
        if (without?.test(node.callFrame.url))
        {
            return;
        }
        const { url } = node.callFrame;
        const nodes = url === '' ? forNode : NODE_ONLY.test(url);
        for (const child of node.children)
        {
            walk(child, nodes);
        }
        if (!host && nodes)
        {
            return;
        }
        const of = sampled.get(node.id);
        if (!of || node.selfSize <= 0)
        {
            return;
        }
        const row = sites.get(site)
            ?? { bytes: 0, numbers: 0, samples: 0, via: new Map(), callers: new Map() };
        sites.set(site, row);
        row.bytes += node.selfSize;
        row.numbers += node.selfSize * of.numbers / of.bytes;
        row.samples += of.samples;
        total += node.selfSize;
        samples += of.samples;
        if (via)
        {
            row.via.set(via, (row.via.get(via) ?? 0) + node.selfSize);
        }
        if (caller)
        {
            row.callers.set(caller, (row.callers.get(caller) ?? 0) + node.selfSize);
        }
    };
    walk(profile.head, false);
    return { total, samples, sites: [...sites].map(([site, row])=>({ ...row, site,
        numbers: number === null ? null : row.numbers,
        via: largest(row.via), callers: largest(row.callers) }))
        .sort((a, b)=>b.bytes - a.bytes) };
}

/** A site with the built-ins that made most of its bytes. @param {Site} one */
export const siteLabel = one=>(one.via.length > 0
    ? `${one.site} [${one.via.slice(0, 3).map(([name])=>name).join(', ')}]` : one.site);

/**
 * The sites as lines: the thread's bytes, a second and a frame, then a row a site - its
 * share, its bytes a frame (a second without frames, else in all), how much of them is
 * boxed numbers, its samples, the built-ins that made them and the caller that asked for most.
 * @param {{ total: number, samples: number, sites: Site[] }} found
 * @param {{ seconds?: number, frames?: number, top?: number }} window
 */
export function siteLines({ total, samples, sites }, { seconds = 0, frames = 0, top = 25 }){
    if (samples === 0)
    {
        return [NOT_MEASURED];
    }
    const whole = (/** @type {number} */ bytes)=>String(Math.round(bytes));
    const [unit, by] = frames > 0 ? ['a frame', frames]
        : seconds > 0 ? ['a second', seconds] : ['in all', 1];
    const second = seconds > 0 ? `${whole(total / seconds)} a second` : 'a second not measured';
    const frame = frames > 0 ? `${whole(total / frames)} a frame` : 'a frame not measured';
    return [`${whole(total)} bytes, ${second}, ${frame}; ${samples} samples`,
        ` share  ${unit.padStart(10)}  numbers  samples  site`,
        ...sites.slice(0, top).map(one=>{
            const caller = one.callers.length > 0 ? ` < ${one.callers[0][0]}` : '';
            return `${(100 * one.bytes / total).toFixed(1).padStart(5)}%  ${
                whole(one.bytes / by).padStart(10)}  ${
                (one.numbers === null ? '?' : `${Math.round(100 * one.numbers / one.bytes)}%`)
                    .padStart(7)}  ${
                String(one.samples).padStart(7)}  ${siteLabel(one)}${caller}`;
        })];
}
