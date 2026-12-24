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
 * tag's adjacent regions (one wasm memory is several regions of 128 MB side by side),
 * and the regions' protections (`vmmap`) let `account` give every byte an owner; on Linux
 * its map (`/proc/PID/smaps`) does, whose regions have no tags. Given the
 * page's session, each of its isolates is measured too, in play and once collected, and a
 * second dump then says what each owner held of garbage. With `pressure`, a third dump
 * follows a critical memory-pressure signal to every process (what the browser does when
 * the system runs short: allocators purge their free pages, V8 shrinks its heaps): what an
 * owner gave back then was the allocator's to keep or give, not anything a heap reached.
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
 * @typedef {{ owner: string, bytes: number,
 *     how: 'measured' | 'from the dump' | 'derived' | 'not accounted' }} Owner
 * @typedef {{ footprint: number, owners: Owner[], isolates: Isolate[],
 *     collected: Accounting | null, purged?: Accounting | null }} Accounting
 * @typedef {{ pid: number, name: string, footprint: number | null,
 *     allocators: AllocatorMemory[], system: SystemView | string,
 *     accounted: Accounting | null }} ProcessMemory
 * @typedef {{ footprint: number, names: string[],
 *     rows: [number, number, number, number, string, number?][] }} Regions
 * @typedef {{ usedSize: number, totalSize: number, backingStorageSize?: number }} HeapUsage
 * @typedef {{ label: string, before: HeapUsage | null, after: HeapUsage | null }} Isolate
 * @typedef {{ name: string, bytes: number }} WasmMemory
 * @typedef {{ traceEvents: any[], footprint?: Record<string, SystemView | string>,
 *     regions?: Record<string, Regions>, isolates?: Isolate[],
 *     memories?: WasmMemory[], collected?: MemoryTrace, purged?: MemoryTrace }} MemoryTrace
 */

/** Processes this large get the system's view beside the allocators'. */
const SYSTEM_VIEW_FROM = 64 << 20;
/** A span holding this much is listed by itself; smaller ones are summed by tag. */
const SPAN_FROM = 8 << 20;

/**
 * Takes one dump, writes the trace to `path`. Given the page, its isolates are measured
 * around it and, once each has collected its garbage, a second dump is taken
 * (`trace.collected`): what an owner lost between the two was garbage.
 *
 * @param {import('./cdp.mjs').CdpEndpoint} cdp  the browser's connection
 * @param {string} path
 * @param {{ session: string, workers: Map<string, string>, memories?: WasmMemory[],
 *     pressure?: boolean } | null} [page]  the page's session, its workers (`followWorkers`)
 *     and the wasm memories the caller knows it makes, named in its renderer's regions by
 *     their size; `pressure` for the third dump
 * @returns {Promise<ProcessMemory[]>}
 */
export async function dumpMemory(cdp, path, page = null){
    const isolates = page ? await measureIsolates(cdp, page) : null;
    const trace = await takeDump(cdp);
    trace.memories = page?.memories ?? [];
    if (isolates)
    {
        trace.isolates = await isolates.after();
        // V8 hands freed pages back to the system from a thread of its own, a moment later.
        await new Promise(done=>setTimeout(done, 2000));
        trace.collected = await takeDump(cdp);
        if (page?.pressure)
        {
            await cdp.send('Memory.simulatePressureNotification', { level: 'critical' },
                page.session);
            // The purges run as tasks of each process, after the signal reaches it.
            await new Promise(done=>setTimeout(done, 3000));
            trace.purged = await takeDump(cdp);
        }
    }
    writeFileSync(path, JSON.stringify(trace));
    return summariseMemory(trace);
}

/**
 * One memory-infra dump's events.
 *
 * @param {import('./cdp.mjs').CdpEndpoint} cdp
 * @param {'background' | 'detailed'} level
 * @returns {Promise<any[]>}
 */
async function dumpEvents(cdp, level){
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
        // Not deterministic: that collects every isolate first, and the footprint read after
        // it is neither the play's nor a collected one (the freed pages are still held).
        const answer = await cdp.send('Tracing.requestMemoryDump',
            { deterministic: false, levelOfDetail: level }, null, 120_000);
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
    return events;
}

/**
 * What each process holds now, by its private footprint - what the system's own task manager
 * counts for it. The level is the one Chrome reports its own memory by from people's machines:
 * no heap is walked and nothing collected, about 100 ms, so a run is asked while it plays.
 *
 * @param {import('./cdp.mjs').CdpEndpoint} cdp
 * @returns {Promise<Footprint>}
 */
export async function footprintNow(cdp){
    return footprintOf(await dumpEvents(cdp, 'background'));
}

/** @typedef {{ renderer: number | null, gpu: number | null, all: number }} Footprint  bytes */

/**
 * @param {any[]} events
 * @returns {Footprint}  the renderer: the largest, which under a game is the page's
 */
export function footprintOf(events){
    const names = new Map(events.filter(event=>event.ph === 'M' && event.name === 'process_name')
        .map(event=>[event.pid, String(event.args?.name)]));
    /** @type {{ name: string, held: number }[]} */
    const held = [...totalsOf(events)].filter(([, given])=>given.private_footprint_bytes)
        .map(([pid, given])=>({ name: names.get(pid) ?? '',
            held: bytes(given.private_footprint_bytes) }));
    if (held.length === 0)
    {
        throw new Error('the browser named no process\'s footprint');
    }
    /** @param {string} name */
    const largest = name=>held.filter(one=>one.name.startsWith(name))
        .reduce((most, one)=>Math.max(most ?? 0, one.held), /** @type {number | null} */ (null));
    return { renderer: largest('Renderer'), gpu: largest('GPU'),
        all: held.reduce((sum, one)=>sum + one.held, 0) };
}

/**
 * One memory-infra dump, and each large process's regions at that moment.
 *
 * @param {import('./cdp.mjs').CdpEndpoint} cdp
 * @returns {Promise<MemoryTrace>}
 */
async function takeDump(cdp){
    const events = await dumpEvents(cdp, 'detailed');
    /** @type {MemoryTrace} */
    const trace = { traceEvents: events, footprint: {}, regions: {} };
    for (const [pid, totals] of totalsOf(events))
    {
        if (bytes(totals.private_footprint_bytes) >= SYSTEM_VIEW_FROM)
        {
            const view = regionsOf(pid);
            /** @type {Record<string, SystemView | string>} */ (trace.footprint)[pid]
                = typeof view === 'string' ? view : systemOf(view);
            if (typeof view !== 'string')
            {
                /** @type {Record<string, Regions>} */ (trace.regions)[pid] = compact(view);
            }
        }
    }
    return trace;
}

/**
 * Every worker the browser attaches from now on, by session: each is an isolate of the
 * page's renderer. Made before anything asks for workers, so none is missed.
 *
 * @param {import('./cdp.mjs').CdpEndpoint} cdp
 * @returns {Map<string, string>}  session to the worker's script URL
 */
export function followWorkers(cdp){
    /** @type {Map<string, string>} */
    const workers = new Map();
    cdp.on('Target.attachedToTarget', (/** @type {any} */ params)=>{
        if (params.targetInfo?.type === 'worker' && typeof params.sessionId === 'string')
        {
            workers.set(params.sessionId, String(params.targetInfo.url ?? ''));
        }
    });
    cdp.on('Target.detachedFromTarget', (/** @type {any} */ params)=>{
        workers.delete(String(params.sessionId));
    });
    return workers;
}

/**
 * Each isolate of the page (its own and every worker's, nested ones too): heap usage now,
 * then, from `after`, once each has collected its garbage. `backingStorageSize` is the
 * isolate's array buffers outside its heap, wasm memories not among them. What wasm
 * objects an isolate holds is not asked: `Runtime.queryObjects` walks the heap, and in
 * Electron 45's renderer that walk crashed it (SIGBUS in a worker, Doom 3 at 280 s).
 *
 * @param {import('./cdp.mjs').CdpEndpoint} cdp
 * @param {{ session: string, workers: Map<string, string> }} page
 */
async function measureIsolates(cdp, page){
    // Workers made by workers are attached once their parent asks: ask each, until none is new.
    for (let round = 0, seen = -1; round < 6 && seen !== page.workers.size; round++)
    {
        seen = page.workers.size;
        for (const session of [page.session, ...page.workers.keys()])
        {
            await cdp.send('Target.setAutoAttach', { autoAttach: true,
                waitForDebuggerOnStart: false, flatten: true }, session).catch(()=>{});
        }
        await new Promise(done=>setTimeout(done, 500));
    }
    const sessions = [[page.session, 'page'], ...[...page.workers].map(([session, url])=>
        [session, url.replace(/^.*\/\/[^/]+/, '')])];
    const usage = async(/** @type {string} */ session)=>{
        const one = await cdp.send('Runtime.getHeapUsage', {}, session, 10_000).catch(()=>null);
        return one ? { usedSize: one.usedSize, totalSize: one.totalSize,
            backingStorageSize: one.backingStorageSize } : null;
    };
    const before = await Promise.all(sessions.map(([session])=>usage(session)));
    return {
        /** @returns {Promise<Isolate[]>} */
        async after(){
            const out = [];
            for (const [at, [session, label]] of sessions.entries())
            {
                await cdp.send('HeapProfiler.collectGarbage', {}, session, 60_000).catch(()=>null);
                out.push({ label, before: before[at], after: await usage(session) });
            }
            return out;
        },
    };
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
    const view = regionsOf(pid);
    return typeof view === 'string' ? view : systemOf(view);
}

/**
 * `footprint -v`'s answer for one process, each region with its protection as `vmmap`
 * gives it (`rw-`, `rwx`; `?` where vmmap has no region there): what tells a wasm
 * memory's pages from compiled code's in one tag.
 *
 * @param {number} pid
 * @returns {any | string}
 */
function regionsOf(pid){
    if (process.platform === 'linux')
    {
        try
        {
            return smapsRegions(readFileSync(`/proc/${pid}/smaps`, 'utf8'));
        }
        catch (e){
            return `not measured: smaps ${/** @type {Error} */ (e).message}`;
        }
    }
    if (process.platform !== 'darwin')
    {
        return 'not measured: a process\'s regions are read on macOS and Linux';
    }
    const dir = mkdtempSync(join(tmpdir(), 'footprint-'));
    try
    {
        execFileSync('footprint', ['-v', '-j', join(dir, 'out.json'), String(pid)],
            { stdio: 'ignore', timeout: 120_000 });
        const one = JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8')).processes?.[0];
        if (!one)
        {
            return 'not measured: footprint found no such process';
        }
        const ranges = protections(execFileSync('vmmap', ['-v', '-interleaved', String(pid)],
            { encoding: 'utf8', maxBuffer: 256 << 20, timeout: 120_000,
                stdio: ['ignore', 'pipe', 'ignore'] }));
        for (const region of one.regions ?? [])
        {
            region.prot = protectionAt(ranges, region.addr);
        }
        return one;
    }
    catch (e){
        return `not measured: footprint ${/** @type {Error} */ (e).message}`;
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
}

const ANONYMOUS = 'anonymous memory';

/**
 * A process's map on Linux (`/proc/PID/smaps`) in the shape `footprint -v` gives: a region
 * holds its anonymous pages and those on the swap, which are what Chrome counts as the
 * private footprint. The kernel names no owner: every anonymous region is of one name.
 *
 * @param {string} text
 * @returns {{ footprint: number, regions: { addr: number, vsize: number, dirty: number,
 *     swapped: number, name: string, prot: string }[] }}
 */
export function smapsRegions(text){
    /** @type {ReturnType<typeof smapsRegions>['regions']} */
    const regions = [];
    for (const line of text.split('\n'))
    {
        const head = /^([0-9a-f]+)-([0-9a-f]+) ([r-][w-][x-])\S \S+ \S+ \d+\s*(.*)$/.exec(line);
        const last = regions.at(-1);
        if (head)
        {
            const addr = parseInt(head[1], 16);
            regions.push({ addr, vsize: parseInt(head[2], 16) - addr, dirty: 0, swapped: 0,
                name: head[4].startsWith('/') ? 'files\' private pages' : ANONYMOUS,
                prot: head[3] });
        }
        else if (last)
        {
            const [, field, kb] = /^(Anonymous|Swap): +(\d+) kB$/.exec(line) ?? [];
            last.dirty += field === 'Anonymous' ? Number(kb) * 1024 : 0;
            last.swapped += field === 'Swap' ? Number(kb) * 1024 : 0;
        }
    }
    return { footprint: regions.reduce((sum, one)=>sum + one.dirty + one.swapped, 0), regions };
}

/**
 * Each region `vmmap -v` lists, by start, end and current protection, sorted by start.
 *
 * @param {string} text
 * @returns {{ from: number, to: number, prot: string }[]}
 */
export function protections(text){
    const out = [];
    for (const line of text.split('\n'))
    {
        const one = / ([0-9a-f]+)-([0-9a-f]+) +\[[^\]]*\] ([r-][w-][x-])\/[r-][w-][x-] /.exec(line);
        if (one)
        {
            out.push({ from: parseInt(one[1], 16), to: parseInt(one[2], 16), prot: one[3] });
        }
    }
    return out.sort((a, b)=>a.from - b.from);
}

/**
 * @param {{ from: number, to: number, prot: string }[]} ranges  sorted by start
 * @param {number | undefined} addr
 */
function protectionAt(ranges, addr){
    if (addr === undefined)
    {
        return '?';
    }
    let lo = 0;
    let hi = ranges.length - 1;
    while (lo <= hi)
    {
        const mid = (lo + hi) >> 1;
        if (ranges[mid].to <= addr)
        {
            lo = mid + 1;
        }
        else if (ranges[mid].from > addr)
        {
            hi = mid - 1;
        }
        else
        {
            return ranges[mid].prot;
        }
    }
    return '?';
}

/**
 * The regions as the trace keeps them: `[addr, vsize, held, name, prot, swapped]`, a name
 * by its index in `names`, a region with no address at -1; `held` counts `swapped`, the
 * pages in the compressor or on disk (a trace from before kept no `swapped`).
 *
 * @param {any} one  a process of `footprint -v -j`, protections added
 * @returns {Regions}
 */
export function compact(one){
    /** @type {string[]} */
    const names = [];
    const rows = (one.regions ?? []).map((/** @type {any} */ region)=>{
        let name = names.indexOf(region.name);
        if (name < 0)
        {
            name = names.push(region.name) - 1;
        }
        return [region.addr ?? -1, region.vsize ?? 0, (region.dirty ?? 0) + (region.swapped ?? 0),
            name, region.prot ?? '?', region.swapped ?? 0];
    });
    return { footprint: one.footprint, names, rows };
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
    /** @type {ProcessMemory[]} */
    const processes = [...byPid].map(([pid, nodes])=>{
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
            system: trace.footprint?.[pid] ?? 'not measured: no system view was taken',
            accounted: null };
    });
    // The page's isolates live in its renderer, the largest one under a game.
    const page = processes.filter(one=>one.name.startsWith('Renderer'))
        .sort((a, b)=>(b.footprint ?? 0) - (a.footprint ?? 0))[0];
    // A trace from before the second dump kept only the footprint there.
    const collected = trace.collected?.traceEvents
        ? summariseMemory({ ...trace.collected, isolates: trace.isolates,
            memories: trace.memories }) : [];
    const purged = trace.purged?.traceEvents
        ? summariseMemory({ ...trace.purged, isolates: trace.isolates,
            memories: trace.memories }) : [];
    for (const one of processes)
    {
        const regions = trace.regions?.[one.pid];
        if (regions)
        {
            one.accounted = account(regions, one.allocators,
                one === page ? trace.isolates ?? [] : [],
                collected.find(after=>after.pid === one.pid)?.accounted ?? null,
                one === page ? trace.memories ?? [] : []);
            one.accounted.purged = purged.find(after=>after.pid === one.pid)?.accounted ?? null;
        }
    }
    return processes;
}

const V8_TAG = 'app-specific tag 16';
const PA_TAG = 'app-specific tag 14';
const WASM_CODE = 'wasm code (executable pages past JS code)';

/**
 * A process's footprint by owner, summing to it: every region's held bytes go to one row.
 * Its V8 pages are split by protection - executable ones are compiled code (V8's code
 * space as its dump says, the rest wasm's), a wasm memory the caller names is the
 * reservation accessible from its start for the memory's length, the rest is V8's and
 * Oilpan's heaps as
 * their dumps say; PartitionAlloc's pages are malloc's and Blink's partitions, live and
 * allocator overhead; any other tag is its own row. Linux's anonymous regions tell only code
 * from data: the data less every dump's figure is the rest. What no owner takes is "not
 * accounted".
 *
 * @param {Regions} regions
 * @param {AllocatorMemory[]} allocators
 * @param {Isolate[]} isolates  the page's
 * @param {Accounting | null} collected  the same process once every isolate collected
 * @param {WasmMemory[]} [memories]  the page's wasm memories the caller knows, by size
 * @returns {Accounting}
 */
export function account(regions, allocators, isolates, collected, memories = []){
    const effective = (/** @type {RegExp} */ name)=>allocators.filter(a=>name.test(a.name))
        .reduce((sum, a)=>sum + a.effective, 0);
    // An allocator's own size: its effective one moves to whichever dump claims its bytes
    // (V8's isolates claim malloc they made), so live and overhead are taken by size.
    const size = (/** @type {RegExp} */ name)=>allocators.filter(a=>name.test(a.name))
        .reduce((sum, a)=>sum + a.size, 0);
    const sum = (/** @type {Regions['rows']} */ rows)=>rows.reduce((total, r)=>total + r[2], 0);
    /** @type {Owner[]} */
    const owners = [];
    /** @type {(owner: string, held: number, how: Owner['how']) => void} */
    const add = (owner, held, how)=>{
        if (held !== 0)
        {
            owners.push({ owner, bytes: held, how });
        }
    };
    /** @type {Map<string, Regions['rows']>} */
    const byTag = new Map();
    for (const row of regions.rows)
    {
        const name = regions.names[row[3]];
        byTag.set(name, [...byTag.get(name) ?? [], row]);
    }
    /** Executable pages: V8's code space as its dump says, the rest wasm's.
     * @param {Regions['rows']} code @returns {number} JS code's */
    const addCode = code=>{
        const jsCode = Math.min(sum(code),
            effective(/^v8\/[^/]+\/heap\/code_(?:large_object_)?space$/));
        add('JS code (V8 code space)', jsCode, 'from the dump');
        add(WASM_CODE, sum(code) - jsCode, 'derived');
        return jsCode;
    };
    /** The wasm memories the caller names, each accessible from its reservation's start, as
     * long as it is. @param {ReturnType<typeof piecesOf>} pieces @returns {number} theirs */
    const addMemories = pieces=>{
        let held = 0;
        for (const memory of memories)
        {
            const piece = pieces.find(p=>!p.taken && p.accessible === memory.bytes);
            if (piece)
            {
                piece.taken = true;
                add(`wasm memory: ${memory.name}`, piece.held, 'measured');
                held += piece.held;
            }
            else
            {
                owners.push({ owner: `wasm memory: ${memory.name}, no reservation of its size`,
                    bytes: 0, how: 'measured' });
            }
        }
        return held;
    };
    /** Only V8's heaps are V8's pages: its malloc and handles are malloc's.
     * @param {number} jsCode @returns {number} the heaps' and Oilpan's */
    const addHeaps = jsCode=>{
        const heaps = effective(/^v8\/[^/]+\/heap$|^v8\/shared$/) - jsCode;
        const oilpan = effective(/^blink_gc$/);
        add('V8 heaps but code (old, new, large, trusted)', heaps, 'from the dump');
        add('Oilpan (Blink GC)', oilpan, 'from the dump');
        return heaps + oilpan;
    };
    /** Malloc's pages and Blink's partitions. @returns {number} */
    const addPartitions = ()=>{
        const [malloc, partitions] = [size(/^malloc$/), size(/^partition_alloc$/)];
        const mallocLive = size(/^malloc\/allocated_objects$/);
        const paLive = size(/^partition_alloc\/allocated_objects$/);
        add('malloc, live', mallocLive, 'from the dump');
        add('malloc, allocator overhead (free slots, metadata)', malloc - mallocLive,
            'from the dump');
        add('Blink partitions (buffers, array buffers, strings), live', paLive, 'from the dump');
        add('Blink partitions, allocator overhead', partitions - paLive, 'from the dump');
        return malloc + partitions;
    };
    const untold = byTag.get(ANONYMOUS);
    if (untold)
    {
        const data = untold.filter(r=>!r[4].includes('x'));
        const jsCode = addCode(untold.filter(r=>r[4].includes('x')));
        add('anonymous memory, rest (no heap, memory or allocator counts it)', sum(data)
            - addMemories(piecesOf(data)) - addHeaps(jsCode) - addPartitions(),
        'not accounted');
        byTag.delete(ANONYMOUS);
    }
    const v8 = byTag.get(V8_TAG) ?? [];
    if (v8.length > 0)
    {
        const data = v8.filter(r=>!r[4].includes('x'));
        const jsCode = addCode(v8.filter(r=>r[4].includes('x')));
        const pieces = piecesOf(data);
        const rest = sum(data) - addMemories(pieces) - addHeaps(jsCode);
        // Pages a heap let go and made inaccessible, which the system still counts: those
        // the system had compressed before (macOS's MADV_FREE_REUSABLE drops a resident
        // page from the footprint, not its compressed copy), and any still resident.
        const shut = pieces.filter(p=>!p.taken).flatMap(p=>p.rows).filter(r=>r[4] === '---');
        if (shut.every(r=>r[5] !== undefined))
        {
            const compressed = shut.reduce((total, r)=>total + Number(r[5]), 0);
            add('V8 pages made inaccessible, still held, compressed', compressed, 'measured');
            add('V8 pages made inaccessible, still held, resident', sum(shut) - compressed,
                'measured');
        }
        else
        {
            add('V8 pages made inaccessible, still held', sum(shut), 'measured');
        }
        add('V8 tag, rest (no heap or memory counts it)', rest - sum(shut),
            'not accounted');
        byTag.delete(V8_TAG);
    }
    const pa = byTag.get(PA_TAG);
    if (pa)
    {
        add('PartitionAlloc tag, rest (no allocator counts it)', sum(pa) - addPartitions(),
            'not accounted');
        byTag.delete(PA_TAG);
    }
    let small = 0;
    for (const [name, rows] of byTag)
    {
        if (sum(rows) >= SPAN_FROM)
        {
            add(`system: ${name}`, sum(rows), 'measured');
        }
        else
        {
            small += sum(rows);
        }
    }
    add('system: the rest (libraries\' data, stacks, page tables, smaller tags)', small,
        'measured');
    return { footprint: regions.footprint, owners, isolates, collected };
}

/**
 * Stretches of adjacent regions, each its accessible pages then its inaccessible ones: one
 * reservation's worth each where reservations lie side by side (a wasm memory, its guard).
 *
 * @param {Regions['rows']} rows
 */
function piecesOf(rows){
    /** @type {{ accessible: number, size: number, held: number, rows: Regions['rows'],
     *     taken: boolean, end: number, open: boolean }[]} */
    const pieces = [];
    for (const row of [...rows].sort((a, b)=>a[0] - b[0]))
    {
        const last = pieces.at(-1);
        const open = row[4] !== '---';
        if (!last || last.end !== row[0] || (open && !last.open))
        {
            pieces.push({ accessible: 0, size: 0, held: 0, rows: [], taken: false, end: row[0],
                open });
        }
        const piece = /** @type {typeof pieces[number]} */ (pieces.at(-1));
        piece.accessible += open ? row[1] : 0;
        piece.size += row[1];
        piece.held += row[2];
        piece.rows.push(row);
        piece.end = row[0] + row[1];
        piece.open = open;
    }
    return pieces;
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
        if (one.accounted)
        {
            lines.push(...accountedLines(one.accounted));
        }
    }
    return lines;
}

/**
 * The accounted block: every owner with its bytes and how it is known, the rows summing
 * to the footprint - in play, and once every isolate collected where that was taken -
 * then each isolate's heap before and after its collection.
 *
 * @param {Accounting} accounted
 */
export function accountedLines(accounted){
    const mb = (/** @type {number} */ n)=>(n / 1048576).toFixed(0).padStart(7);
    const after = accounted.collected;
    const purged = accounted.purged ?? null;
    const bytesIn = (/** @type {Accounting | null} */ stage, /** @type {string} */ owner)=>
        stage?.owners.find(o=>o.owner === owner)?.bytes ?? 0;
    const bytesAfter = (/** @type {string} */ owner)=>bytesIn(after, owner);
    const owners = [...accounted.owners, ...[...after?.owners ?? [], ...purged?.owners ?? []]
        .filter(o=>!accounted.owners.some(own=>own.owner === o.owner))
        .filter((o, at, all)=>all.findIndex(one=>one.owner === o.owner) === at)
        .map(o=>({ ...o, bytes: 0 }))].sort((a, b)=>b.bytes - a.bytes);
    // A negative rest is an allocator counting more than its tag holds: nothing left over.
    const left = (/** @type {Owner[]} */ list)=>list.filter(o=>o.how === 'not accounted'
        && o.bytes > 0).reduce((sum, o)=>sum + o.bytes, 0);
    const row = (/** @type {number} */ play, /** @type {number | null} */ done,
        /** @type {string} */ text, /** @type {number | null} */ last = null)=>`  ${mb(play)} MB${
        done === null ? '' : ` ${mb(done)} MB`}${last === null ? '' : ` ${mb(last)} MB`}  ${text}`;
    const lines = [`  accounted, by owner (MB in play${after ? ', then once every isolate'
        + ' collected' : ''}${purged ? ', then after a critical memory-pressure signal' : ''};`
        + ' "from the dump" is the allocator\'s own figure, "derived" the region total less it):'];
    lines.push(row(accounted.footprint, after?.footprint ?? null, 'footprint',
        purged?.footprint ?? null));
    for (const one of owners.filter(o=>o.how !== 'not accounted'))
    {
        lines.push(row(one.bytes, after ? bytesAfter(one.owner) : null,
            `${one.owner} (${one.how})`, purged ? bytesIn(purged, one.owner) : null));
    }
    for (const one of owners.filter(o=>o.how === 'not accounted'))
    {
        lines.push(row(one.bytes, after ? bytesAfter(one.owner) : null, `${one.owner}${
            one.bytes < 0 ? ': the dumps count more than the pages hold' : ''}`,
        purged ? bytesIn(purged, one.owner) : null));
    }
    lines.push(row(left(accounted.owners), after ? left(after.owners) : null, 'not accounted',
        purged ? left(purged.owners) : null));
    if (accounted.owners.some(o=>o.owner === WASM_CODE))
    {
        lines.push('  executable pages (JS code, wasm code) are the whole renderer\'s, every'
            + ' thread\'s together: no row is one thread\'s. Read beside them, of the engine\'s'
            + ' report, `held by the process` (wasm bytes of every executor\'s modules, not their'
            + ' compiled code) and each executor\'s `held` and `module lives`');
    }
    if (accounted.isolates.length > 0)
    {
        const heap = (/** @type {HeapUsage | null} */ u)=>(u === null ? '  not measured'
            : `${mb(u.usedSize)} of ${mb(u.totalSize).trim()} MB`);
        const buffers = (/** @type {HeapUsage | null} */ u)=>typeof u?.backingStorageSize
            === 'number' ? `${mb(u.backingStorageSize).trim()} MB` : 'not measured';
        lines.push('  isolates: heap used of committed and buffer storage outside the heap'
            + ' in play, then after collection');
        for (const one of accounted.isolates)
        {
            lines.push(`  ${heap(one.before)} -> ${heap(one.after)}, buffers ${buffers(one.before)}`
                + ` -> ${buffers(one.after)}  ${one.label}`);
        }
    }
    return lines;
}

/**
 * What changed between two dumps of the same run: each process's footprint, its owners and
 * its allocators two levels deep, the largest changes first. A load that peaks and then
 * settles shows here what it held only while loading.
 *
 * @param {ProcessMemory[]} before @param {ProcessMemory[]} after @param {number} [top]
 */
export function diffLines(before, after, top = 12){
    const mb = (/** @type {number} */ n)=>`${n < 0 ? '-' : '+'}${(Math.abs(n) / 1048576)
        .toFixed(0)}`.padStart(7);
    const lines = [];
    for (const now of [...after].sort((a, b)=>(b.footprint ?? 0) - (a.footprint ?? 0)))
    {
        const then = before.find(one=>one.pid === now.pid)
            ?? before.find(one=>one.name === now.name);
        if (!then)
        {
            lines.push(`${now.name} (pid ${now.pid}): not in the first dump`);
            continue;
        }
        lines.push(`${now.name} (pid ${now.pid}): footprint ${now.footprint === null
            || then.footprint === null ? 'not measured'
            : `${mb(now.footprint - then.footprint).trim()} MB (${
                (then.footprint / 1048576).toFixed(0)} -> ${(now.footprint / 1048576).toFixed(0)})`}`);
        /** @type {(list: {key: string, was: number, is: number}[], title: string)=>void} */
        const changes = (list, title)=>{
            const moved = list.filter(one=>Math.abs(one.is - one.was) >= 1 << 20)
                .sort((a, b)=>Math.abs(b.is - b.was) - Math.abs(a.is - a.was)).slice(0, top);
            if (moved.length > 0)
            {
                lines.push(`  ${title}:`);
                for (const one of moved)
                {
                    lines.push(`  ${mb(one.is - one.was)} MB  ${one.key}`);
                }
            }
        };
        if (now.accounted && then.accounted)
        {
            const was = then.accounted.owners;
            const is = now.accounted.owners;
            changes([...new Set([...was, ...is].map(o=>o.owner))].map(key=>({ key,
                was: was.find(o=>o.owner === key)?.bytes ?? 0,
                is: is.find(o=>o.owner === key)?.bytes ?? 0 })), 'by owner');
        }
        const shallow = (/** @type {ProcessMemory} */ one)=>new Map(one.allocators
            .filter(a=>a.name.split('/').length <= 2 && a.name !== 'global')
            .map(a=>[a.name, a.effective]));
        const was = shallow(then);
        const is = shallow(now);
        changes([...new Set([...was.keys(), ...is.keys()])].map(key=>({ key,
            was: was.get(key) ?? 0, is: is.get(key) ?? 0 })), 'by allocator (effective)');
    }
    return lines;
}
