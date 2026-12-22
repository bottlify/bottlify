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

import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT } from './common.mjs';

/** The site of what no JS function was on the stack for: the VM's own work. */
export const NO_CALLER = '(no JS caller)';

/** What a profile without one sample says of itself. */
export const NOT_MEASURED = 'not measured: no allocation was sampled';

/** The reading's own sites (`node-heaps.mjs`): a profile handed over is no run's garbage. */
const READING = /tools\/lib\/node-heaps\.mjs:\d+$/;

/** Whether a frame is the VM's or node's rather than a script's. @param {any} frame */
const builtIn = frame=>frame.url === '' || frame.url.startsWith('node:');

/** A script's path from the repository's root, or from its server's. @param {string} url */
function pathOf(url){
    if (url.startsWith('file:'))
    {
        return relative(REPO_ROOT, fileURLToPath(url)).replaceAll('\\', '/');
    }
    return url.replace(/^[a-z]+:\/\/[^/]*\//, '').replace(/\?.*$/, '');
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
 * @typedef {object} Site
 * @property {string} site  `function path:line`, the line its function begins at
 * @property {number} bytes
 * @property {number} samples  how many samples the bytes are estimated from: one is noise
 * @property {[string, number][]} via  the built-ins that made them, the most first
 * @property {[string, number][]} callers  the JS functions that called the site, likewise
 */

/** @param {Map<string, number>} by @returns {[string, number][]} */
const largest = by=>[...by].filter(([, bytes])=>bytes > 0).sort((a, b)=>b[1] - a[1]);

/**
 * The sites of a profile, the largest first; with `before`, an earlier profile of the same
 * sampling, only what was allocated since.
 * @param {any} profile @param {any} [before]
 * @returns {{ total: number, samples: number, sites: Site[] }}
 */
export function heapSites(profile, before = null){
    const at = nodeSites(profile);
    /** @type {Map<number, { bytes: number, samples: number }>} */
    const own = new Map();
    /** @param {any} from @param {number} sign */
    const count = (from, sign)=>{
        const walk = (/** @type {any} */ node)=>{
            const counted = own.get(node.id) ?? { bytes: 0, samples: 0 };
            counted.bytes += sign * node.selfSize;
            own.set(node.id, counted);
            node.children.forEach(walk);
        };
        walk(from.head);
        for (const sample of from.samples)
        {
            // One taken while the profile was being written may be of a node it has not.
            const counted = own.get(sample.nodeId);
            if (counted)
            {
                counted.samples += sign;
            }
        }
    };
    count(profile, 1);
    if (before)
    {
        count(before, -1);
    }
    /** @type {Map<string, { bytes: number, samples: number, via: Map<string, number>,
     *     callers: Map<string, number> }>} */
    const sites = new Map();
    let total = 0;
    let samples = 0;
    for (const [id, counted] of own)
    {
        const place = at.get(id);
        if (counted.bytes <= 0 || !place || READING.test(place.site))
        {
            continue;
        }
        const row = sites.get(place.site)
            ?? { bytes: 0, samples: 0, via: new Map(), callers: new Map() };
        sites.set(place.site, row);
        row.bytes += counted.bytes;
        row.samples += counted.samples;
        total += counted.bytes;
        samples += counted.samples;
        if (place.via)
        {
            row.via.set(place.via, (row.via.get(place.via) ?? 0) + counted.bytes);
        }
        if (place.caller)
        {
            row.callers.set(place.caller, (row.callers.get(place.caller) ?? 0) + counted.bytes);
        }
    }
    return { total, samples, sites: [...sites].map(([site, row])=>({ site, bytes: row.bytes,
        samples: row.samples, via: largest(row.via), callers: largest(row.callers) }))
        .sort((a, b)=>b.bytes - a.bytes) };
}

/** A site with the built-ins that made most of its bytes. @param {Site} one */
export const siteLabel = one=>(one.via.length > 0
    ? `${one.site} [${one.via.slice(0, 3).map(([name])=>name).join(', ')}]` : one.site);

/**
 * The sites as lines: the thread's bytes, a second and a frame, then a row a site - its
 * share, its bytes a frame (a second without frames, else in all), its samples, the
 * built-ins that made them and the caller that asked for most.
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
        ` share  ${unit.padStart(10)}  samples  site`,
        ...sites.slice(0, top).map(one=>{
            const caller = one.callers.length > 0 ? ` < ${one.callers[0][0]}` : '';
            return `${(100 * one.bytes / total).toFixed(1).padStart(5)}%  ${
                whole(one.bytes / by).padStart(10)}  ${String(one.samples).padStart(7)}  ${
                siteLabel(one)}${caller}`;
        })];
}
