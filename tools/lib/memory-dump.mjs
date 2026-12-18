/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What each of the browser's processes holds, by the allocator that holds it: one
 * memory-infra dump of a detailed level, taken through tracing (`Tracing.requestMemoryDump`)
 * on the browser's own connection and kept as a trace file that `tools/read/memory-dump.mjs`
 * reads again. A process's private footprint is what Task Manager counts for it; the
 * allocators below it (malloc, PartitionAlloc, V8 by isolate, Blink's GC, the GPU's) say
 * what makes it up, by Chrome's effective size (a byte two dumps hold is counted once).
 * What no allocator reports - V8's array buffer backing stores made by its own page
 * allocator (the run's shared memory) and wasm code - is the footprint less their sum;
 * on macOS the same moment's `footprint -v` of each large process says where that is, by
 * the tag Chromium's page allocators give their pages and by the largest spans of one
 * tag's adjacent regions (one wasm memory is several regions of 128 MB side by side).
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * @typedef {{ name: string, size: number, effective: number }} AllocatorMemory
 * @typedef {{ name: string, bytes: number }} Tag
 * @typedef {{ name: string, at: number | null, size: number, bytes: number, regions: number }} Span
 * @typedef {{ name: string, bytes: number, spans: number, commonest: number }} SmallSpans
 * @typedef {{ footprint: number, tags: Tag[], spanned: number, spans: Span[],
 *     small: SmallSpans[] }} SystemView
 * @typedef {{ pid: number, name: string, footprint: number | null,
 *     allocators: AllocatorMemory[], system: SystemView | string }} ProcessMemory
 * @typedef {{ traceEvents: any[], footprint?: Record<string, SystemView | string> }} MemoryTrace
 */

/** Processes this large get the system's view beside the allocators'. */
const SYSTEM_VIEW_FROM = 64 << 20;
/** A span holding this much is listed by itself; smaller ones are summed by tag. */
const SPAN_FROM = 8 << 20;

/**
 * Takes one dump, writes the trace to `path`.
 *
 * @param {import('./cdp.mjs').CdpEndpoint} cdp  the browser's connection
 * @param {string} path
 * @returns {Promise<ProcessMemory[]>}
 */
export async function dumpMemory(cdp, path){
    /** @type {any[]} */
    const events = [];
    const offData = cdp.on('Tracing.dataCollected', params=>{
        events.push(.../** @type {any} */ (params).value);
    });
    /** @type {() => void} */
    let offComplete = ()=>{};
    const complete = new Promise(done=>{
        offComplete = cdp.on('Tracing.tracingComplete', ()=>done(undefined));
    });
    try
    {
        await cdp.send('Tracing.start', {
            traceConfig: { includedCategories: ['disabled-by-default-memory-infra'],
                excludedCategories: ['*'], memoryDumpConfig: { triggers: [] } },
            transferMode: 'ReportEvents' });
        const answer = await cdp.send('Tracing.requestMemoryDump',
            { deterministic: true, levelOfDetail: 'detailed' }, null, 120_000);
        await cdp.send('Tracing.end');
        await complete;
        if (!/** @type {any} */ (answer)?.success)
        {
            throw new Error('memory dump: the browser did not take one');
        }
    }
    finally
    {
        offData();
        offComplete();
    }
    /** @type {MemoryTrace} */
    const trace = { traceEvents: events, footprint: {} };
    for (const [pid, totals] of totalsOf(events))
    {
        if (bytes(totals.private_footprint_bytes) >= SYSTEM_VIEW_FROM)
        {
            /** @type {Record<string, SystemView | string>} */ (trace.footprint)[pid]
                = systemView(pid);
        }
    }
    writeFileSync(path, JSON.stringify(trace));
    return summariseMemory(trace);
}

/**
 * A process's memory as macOS counts it (`footprint -v`), by tag and by span of adjacent
 * regions of a tag. A tag's `dirty` counts its compressed pages, a region's does not: a
 * region holds its `dirty` and its `swapped`, and on a machine short of memory most of a
 * renderer is compressed.
 *
 * @param {number} pid
 * @returns {SystemView | string}
 */
export function systemView(pid){
    if (process.platform !== 'darwin')
    {
        return 'not measured: footprint is macOS\'s';
    }
    const dir = mkdtempSync(join(tmpdir(), 'footprint-'));
    try
    {
        execFileSync('footprint', ['-v', '-j', join(dir, 'out.json'), String(pid)],
            { stdio: 'ignore', timeout: 120_000 });
        const one = JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8')).processes?.[0];
        return one ? systemOf(one) : 'not measured: footprint found no such process';
    }
    catch (e){
        return `not measured: footprint ${/** @type {Error} */ (e).message}`;
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
}

/**
 * One process of `footprint -v -j`'s answer, by tag and by span.
 *
 * @param {any} one
 * @returns {SystemView}
 */
export function systemOf(one){
    const held = (/** @type {any} */ region)=>(region.dirty ?? 0) + (region.swapped ?? 0);
    /** @type {Span[]} */
    const spans = [];
    for (const region of [...one.regions ?? []].sort((a, b)=>(a.addr ?? -1) - (b.addr ?? -1)))
    {
        const last = spans.at(-1);
        if (last && last.at !== null && last.name === region.name
            && last.at + last.size === region.addr)
        {
            last.size += region.vsize;
            last.bytes += held(region);
            last.regions++;
        }
        else
        {
            // A region with no address (the page tables) is a span of its own.
            spans.push({ name: region.name, at: region.addr ?? null, size: region.vsize,
                bytes: held(region), regions: 1 });
        }
    }
    /** @type {Map<string, SmallSpans & { sizes: Map<number, number> }>} */
    const small = new Map();
    for (const span of spans.filter(each=>each.bytes > 0 && each.bytes < SPAN_FROM))
    {
        const sum = small.get(span.name) ?? { name: span.name, bytes: 0, spans: 0,
            commonest: 0, sizes: new Map() };
        small.set(span.name, sum);
        sum.bytes += span.bytes;
        sum.spans++;
        sum.sizes.set(span.size, (sum.sizes.get(span.size) ?? 0) + 1);
    }
    return {
        footprint: one.footprint,
        tags: Object.entries(one.categories ?? {}).map(([name, part])=>({ name,
            bytes: /** @type {any} */ (part).dirty ?? 0 })).filter(tag=>tag.bytes > 0),
        spanned: spans.reduce((sum, span)=>sum + span.bytes, 0),
        spans: spans.filter(span=>span.bytes >= SPAN_FROM),
        small: [...small.values()].map(({ sizes, ...sum })=>({ ...sum,
            commonest: [...sizes].sort((a, b)=>b[1] - a[1])[0][0] })),
    };
}

const bytes = (/** @type {string | undefined} */ value)=>(value === undefined ? 0
    : parseInt(value, 16));

/**
 * Each process's totals; Chrome sends them in an event apart from its allocators.
 *
 * @param {any[]} events
 * @returns {Map<number, any>}
 */
function totalsOf(events){
    const totals = new Map();
    for (const event of events)
    {
        const given = event.ph === 'v' ? event.args?.dumps?.process_totals : undefined;
        if (given)
        {
            totals.set(event.pid, given);
        }
    }
    return totals;
}

/**
 * Every process's allocators with their sizes and Chrome's effective sizes, from a trace.
 *
 * @param {MemoryTrace} trace
 * @returns {ProcessMemory[]}
 */
export function summariseMemory(trace){
    const events = trace.traceEvents;
    /** @type {Map<number, string>} */
    const names = new Map();
    for (const event of events)
    {
        if (event.ph === 'M' && (event.name === 'process_name' || event.name === 'process_labels'))
        {
            const named = event.args?.name ?? event.args?.labels;
            if (named)
            {
                names.set(event.pid, [names.get(event.pid), named].filter(Boolean).join(' '));
            }
        }
    }
    /** @type {Map<number, Map<string, AllocatorMemory>>} */
    const byPid = new Map();
    for (const event of events)
    {
        const allocators = event.ph === 'v' ? event.args?.dumps?.allocators : undefined;
        if (!allocators || Object.keys(allocators).length === 0)
        {
            continue;
        }
        const nodes = byPid.get(event.pid) ?? new Map();
        byPid.set(event.pid, nodes);
        for (const [name, one] of Object.entries(allocators))
        {
            const attrs = /** @type {any} */ (one)?.attrs ?? {};
            nodes.set(name, { name, size: bytes(attrs.size?.value),
                effective: bytes(attrs.effective_size?.value) });
        }
    }
    const totals = totalsOf(events);
    return [...byPid].map(([pid, nodes])=>{
        // A path whose parent was not dumped (`v8/workers/heap/...` under no `v8`) is
        // summed into one, so every path is reached from a top-level name.
        const missing = new Set([...nodes.keys()].flatMap(name=>name.split('/').slice(1)
            .map((_, at)=>name.split('/').slice(0, at + 1).join('/')))
            .filter(name=>!nodes.has(name)));
        for (const parent of [...missing].sort((a, b)=>b.split('/').length - a.split('/').length))
        {
            const children = [...nodes.values()].filter(one=>one.name.startsWith(`${parent}/`)
                && !one.name.slice(parent.length + 1).includes('/'));
            nodes.set(parent, { name: parent,
                size: children.reduce((sum, one)=>sum + one.size, 0),
                effective: children.reduce((sum, one)=>sum + one.effective, 0) });
        }
        const footprint = totals.get(pid)?.private_footprint_bytes;
        return { pid, name: names.get(pid) ?? 'unnamed',
            footprint: footprint === undefined ? null : bytes(footprint),
            allocators: [...nodes.values()],
            system: trace.footprint?.[pid] ?? 'not measured: no system view was taken' };
    });
}

/**
 * Chromium's page allocators tag their pages 240 to 255 (`PageTag`), which macOS names
 * "app-specific tag" 1 to 16.
 */
const PAGE_TAGS = { 'app-specific tag 13': 'Blink GC', 'app-specific tag 14': 'PartitionAlloc',
    'app-specific tag 15': 'Chromium', 'app-specific tag 16': 'V8' };

/**
 * The report's lines: each process by its footprint; its allocators two levels deep by
 * effective size (8 MB and more), the largest leaves below them, what no allocator
 * reports, and the system's view by tag and region where it was taken.
 *
 * @param {ProcessMemory[]} processes
 */
export function memoryLines(processes){
    const mb = (/** @type {number} */ n)=>(n / 1048576).toFixed(0);
    const big = (/** @type {AllocatorMemory} */ one)=>one.effective >= 8 << 20;
    const lines = [];
    for (const one of [...processes].sort((a, b)=>(b.footprint ?? 0) - (a.footprint ?? 0)))
    {
        const tops = one.allocators.filter(a=>!a.name.includes('/') && a.name !== 'global');
        const counted = tops.reduce((sum, a)=>sum + a.effective, 0);
        lines.push(`${one.name} (pid ${one.pid}): private footprint ${one.footprint === null
            ? 'not measured' : `${mb(one.footprint)} MB`}, allocators ${mb(counted)} MB`
            + ` effective, ${one.footprint === null ? 'outside every allocator not measured'
                // A GPU's memory and shared memory are dumped where the footprint has none.
                : one.footprint >= counted ? `outside every allocator ${
                    mb(one.footprint - counted)} MB`
                    : `allocators past the footprint by ${mb(counted - one.footprint)} MB`}`);
        const row = (/** @type {AllocatorMemory} */ a)=>`  ${mb(a.effective).padStart(7)} MB`
            + ` ${mb(a.size).padStart(6)} MB  ${a.name}`;
        if (tops.some(big))
        {
            lines.push('   effective      size  allocator');
        }
        for (const top of tops.filter(big).sort((a, b)=>b.effective - a.effective))
        {
            lines.push(row(top));
            for (const child of one.allocators.filter(a=>big(a)
                && a.name.startsWith(`${top.name}/`) && a.name.split('/').length === 2)
                .sort((a, b)=>b.effective - a.effective))
            {
                lines.push(row(child));
            }
        }
        const leaves = one.allocators.filter(a=>big(a) && a.name.split('/').length > 2
            && !one.allocators.some(b=>b.effective > 0 && b.name.startsWith(`${a.name}/`)));
        if (leaves.length > 0)
        {
            lines.push('  largest leaves:');
            for (const leaf of leaves.sort((a, b)=>b.effective - a.effective).slice(0, 15))
            {
                lines.push(row(leaf));
            }
        }
        if (typeof one.system === 'string')
        {
            if (one.footprint !== null && one.footprint >= SYSTEM_VIEW_FROM)
            {
                lines.push(`  by tag: ${one.system}`);
            }
            continue;
        }
        lines.push(`  by tag (footprint ${mb(one.system.footprint)} MB):`);
        for (const tag of one.system.tags.filter(t=>t.bytes >= 4 << 20)
            .sort((a, b)=>b.bytes - a.bytes))
        {
            const page = /** @type {Record<string, string>} */ (PAGE_TAGS)[tag.name];
            lines.push(`  ${mb(tag.bytes).padStart(7)} MB  ${tag.name}${page ? ` (${page})` : ''}`);
        }
        lines.push('  largest spans of adjacent regions (held of reserved, where; all spans'
            + ` ${mb(one.system.spanned)} MB of the footprint):`);
        for (const span of [...one.system.spans].sort((a, b)=>b.bytes - a.bytes).slice(0, 15))
        {
            const where = span.at === null ? 'with no address' : `at 0x${span.at.toString(16)}`;
            lines.push(`  ${mb(span.bytes).padStart(7)} MB of ${mb(span.size).padStart(5)} MB`
                + `  ${span.name} ${where}, ${span.regions} region(s)`);
        }
        for (const sum of [...one.system.small].filter(each=>each.bytes >= 4 << 20)
            .sort((a, b)=>b.bytes - a.bytes))
        {
            lines.push(`  ${mb(sum.bytes).padStart(7)} MB in ${sum.spans} smaller spans of`
                + ` ${sum.name}, most of ${sum.commonest >= 1 << 20 ? `${mb(sum.commonest)} MB`
                    : `${(sum.commonest / 1024).toFixed(0)} KB`}`);
        }
    }
    return lines;
}
