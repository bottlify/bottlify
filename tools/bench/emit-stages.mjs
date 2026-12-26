/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { parseArgs } from 'node:util';
import { decode, decodeScratch, MODE_64 } from '../../modules/cork/src/decode/decoder.js';
import { formRegion } from '../../modules/cork/src/region.js';
import { REGION_BLOCKS } from '../../modules/cork/src/region-limits.js';
import { ModuleBuilder } from '../../modules/cork/src/wasm/encoder.js';
import { buildHelpersModule } from '../../modules/cork/src/emit/helpers.js';
import { emitRegion } from '../../modules/cork/src/emit/region.js';
import { finishModule, prepareModule } from '../../modules/cork/src/emit/module.js';
import { mathImports } from '../../modules/cork/src/emit/math-imports.js';
import { ownLayout, PAGE } from '../../modules/cork/src/runtime/layout.js';
import { workspaceRun, WORKER_WORKSPACE_BYTES } from '../../modules/cork/src/emit/workspace.js';
import { batchWords, readAnswer, readRequest, transferOf, writeAnswer, writeRequest }
    from '../../modules/cork/src/runtime/batch-record.js';
import { allOk, rowAt, rowOk } from '../../modules/cork/src/runtime/batch-rows.js';
import { CACHE_VERSION, moduleDigest, packRegion, packWords } from '../../modules/cork/src/runtime/cache.js';
import { relinkPages } from '../../modules/cork/src/runtime/emit-jobs.js';
import { relinkJob } from '../../modules/cork/src/runtime/relink-forming.js';
import { frame as framed } from '../../modules/cork/src/runtime/record-frame.js';
import { storedFunctions } from '../../modules/cork/src/runtime/stored-functions.js';
import { placeTestWorkspace } from '../../modules/cork/src/testing/workspace.fixture.js';
import { isMain, median } from '../lib/common.mjs';
import { corpus, HOST, IMAGE_BASE, images, OPTIONS } from '../lib/emit-corpus.mjs';
import { externalOf } from './external-bytes.mjs';
import { clocks, markFormation, probes, trace } from './emit-probes.mjs';

const budget = new URL('./emit-stages.json', import.meta.url);
const missing = 'not measured';
const interval = 4096;
const compileInterval = 128;
// Ten Node 26 arm64 sweeps peaked 3.08% above budget outside compilation and
// formation on misses. Round up with one percentage point for another run.
export const margin = 0.05;
/** @typedef {32 | 64} Bits */
/** @typedef {Record<string, number>} Counts */
/** @typedef {{id: number, selfSize: number, callFrame?: {url?: string, functionName: string, lineNumber?: number}, children: HeapNode[]}} HeapNode */
/** @typedef {{head: HeapNode, samples: {ordinal: number, nodeId: number, size: number}[]}} Profile */

// As in gl-ring-draws, a large elements store survives inlining as a sample in allocation order.
export const markerLength = 15013;
const kept = { mark: /** @type {unknown} */ (null) };
/** @type {string[] | undefined} */
let marks;
/** @param {string} stage */
function mark(stage){
    if (marks)
    {
        marks.push(stage);
        kept.mark = new Array(markerLength);
    }
}

/**
 * A batch as the store keeps it, framed: its module, and a record a region naming it.
 * @param {Map<string, Uint8Array>} bodies @param {string} key
 * @param {import('../../modules/cork/src/runtime/emit-jobs.js').BuiltBatch} batch
 * @param {import('../../modules/cork/src/runtime/emit-jobs.js').RelinkJob[]} list
 */
function keepBatch(bodies, key, { module, rows, options }, list){
    bodies.set(key, framed(packRegion({ module, labels: [], cut: [], entryTop: 0,
        instructions: 0 })));
    list.forEach((job, i)=>rowOk(rows, i) && bodies.set(`${key}/${i}`, framed(packWords(
        rows.words, rowAt(rows, i), { moduleKey: key, options,
            shape: { hash: job.hash, ...job.copies ? { copies: true } : {},
                ...job.checked ? { checked: true } : {} } }))));
}

/** @type {Counts} */
let sites = {};

/** @param {Profile} profile @param {string[]} order @param {Counts} [detail]
 * @param {number} [passes] */
export function attribute({ head, samples }, order, detail, passes = 1){
    // V8 estimates bytes per site. Divide each site's estimate among the windows it ran in.
    /** @type {Map<number, number>} */
    const weights = new Map();
    /** @type {Map<number, string>} */
    const owners = new Map();
    /** @param {HeapNode} node @param {string} [owner] */
    function visit(node, owner = ''){
        // Charge native calls such as Map.set to the nearest script frame.
        const frame = node.callFrame;
        if (frame?.url)
        {
            owner = `${frame.url.split('/cork/src/').at(-1)}:${Number(frame.lineNumber) + 1} ${frame.functionName}`;
        }
        owners.set(node.id, owner);
        weights.set(node.id, node.selfSize);
        node.children.forEach(child=>visit(child, owner));
    }
    visit(head);
    /** @type {Map<number, number>} */
    const sums = new Map();
    for (const { nodeId, size } of samples)
    {
        sums.set(nodeId, (sums.get(nodeId) ?? 0) + size);
    }
    /** @type {Counts} */
    const bytes = {};
    let at = 0;
    for (const { nodeId, size } of samples.sort((a, b)=>a.ordinal - b.ordinal))
    {
        const wide = size - (16 + 8 * markerLength);
        const narrow = size - (8 + 4 * markerLength);
        if (wide === 0 || wide === 32 || wide === 48
            || narrow === 0 || narrow === 16 || narrow === 24)
        {
            at++;
            continue;
        }
        const stage = order[at - 1];
        if (stage)
        {
            const estimate = size * Number(weights.get(nodeId)) / Number(sums.get(nodeId)) / passes;
            bytes[stage] = (bytes[stage] ?? 0) + estimate;
            if (detail)
            {
                const key = `${stage} ${owners.get(nodeId)}`;
                detail[key] = (detail[key] ?? 0) + estimate;
            }
        }
    }
    if (at !== order.length || !at || order.at(-1) !== '')
    {
        throw new Error(`not measured - found ${at} of ${order.length} heap markers`);
    }
    for (const stage of order)
    {
        if (stage && !(bytes[stage] > 0))
        {
            throw new Error(`${stage} not measured - no allocation samples`);
        }
    }
    return bytes;
}

/** @param {Session} session @param {() => void} work
 * @param {{samplingInterval?: number, passes?: number, cold?: boolean}} [settings] */
async function sample(session, work,
    { samplingInterval = interval, passes = 1, cold = false } = {})
{
    const options = { samplingInterval, includeObjectsCollectedByMinorGC: true,
        includeObjectsCollectedByMajorGC: true };
    // Stopping the previous profile forces a collection. Warm this workload
    // afterwards so V8 can reoptimise it before the first marker.
    if (!cold)
    {
        work();
    }
    /** @type {Counts} */
    const bytes = {};
    // Give cold passes a collection between them so a live module from one
    // pass cannot turn compilation into a cache hit on the next.
    const profiles = cold ? passes : 1;
    for (let i = 0; i < profiles; i++)
    {
        await session.post('HeapProfiler.startSampling', options);
        marks = [];
        for (let j = 0; j < passes / profiles; j++)
        {
            work();
        }
        const order = marks;
        marks = undefined;
        const { profile } = await session.post('HeapProfiler.stopSampling');
        if (!('samples' in profile))
        {
            throw new Error('not measured - the heap profile has no sample order');
        }
        add(bytes, attribute(/** @type {Profile} */ (/** @type {unknown} */ (profile)),
            order, sites, passes));
    }
    return bytes;
}

/** @param {Session} session @param {() => void} work */
export function sampleCompilation(session, work){
    return sample(session, ()=>{
        mark('compile');
        work();
        mark('');
    }, { samplingInterval: compileInterval, passes: 3, cold: true });
}

/** @param {Counts} values @param {Counts} more */
function add(values, more){
    for (const [key, value] of Object.entries(more))
    {
        values[key] = (values[key] ?? 0) + value;
    }
}

/** @param {Bits} bits @param {Awaited<ReturnType<typeof probes>>} hooks */
function workload(bits, hooks){
    const form = { maxBlocks: REGION_BLOCKS, mode: bits === 64 ? MODE_64 : undefined };
    const rows = Array.from(corpus(bits), ({ code, at, entry })=>{
        const read = (/** @type {number} */ address)=>code[address - at] ?? 0xf4;
        hooks.record(read, entry, form);
        if (!trace.length)
        {
            throw new Error('decode not measured - no calls recorded');
        }
        return { read, entry, calls: trace.splice(0) };
    });
    const regions = rows.length * OPTIONS.length;
    const replay = ()=>{
        for (const { read, calls } of rows)
        {
            for (let i = 0; i < OPTIONS.length; i++)
            {
                for (const address of calls)
                {
                    if (address < 0)
                    {
                        decodeScratch(read, -1 - address, form.mode);
                    }
                    else
                    {
                        decode(read, address, form.mode);
                    }
                }
            }
        }
    };

    const ramSize = 16 << 20;
    const layout = ownLayout({ ramSize, bits, ramBase: PAGE });
    const memory = new WebAssembly.Memory({ initial: (ramSize + PAGE) / PAGE });
    const helpers = new WebAssembly.Module(
        /** @type {Uint8Array<ArrayBuffer>} */ (buildHelpersModule(layout)));
    const imports = { env: { memory, rdtsc: ()=>0, ...mathImports(),
        ...new WebAssembly.Instance(helpers, { env: { memory } }).exports,
        table: new WebAssembly.Table({ element: 'anyfunc', initial: 0 }) } };

    /** @type {Uint8Array<ArrayBuffer>[]} */
    const modules = [];
    /** @param {typeof rows} inputs @param {boolean} [save] */
    function translate(inputs, save = false){
        const ms = { form: 0, prepare: 0, emit: 0, encode: 0, compile: 0, instantiate: 0 };
        for (const { read, entry } of inputs)
        {
            for (const { processors = 1, checked = true, hostFeatures, ...options } of OPTIONS)
            {
                mark('form');
                const start = performance.now();
                const region = formRegion(read, entry, form);
                const formed = performance.now();
                mark('prepare');
                const builder = new ModuleBuilder();
                const state = ownLayout({ ramSize, processors, ramBase: PAGE, bits });
                // Probing the real host would compile and instantiate a module inside prepare.
                const context = prepareModule(builder, state, hostFeatures, {}, options);
                const prepared = performance.now();
                mark('emit');
                const { functionIndex } = emitRegion(context, region, { entryTop: 0, checked });
                finishModule(context, [functionIndex]);
                builder.exportFunction('region', functionIndex);
                const emitted = performance.now();
                mark('encode');
                const wasm = builder.toBytes();
                const encoded = performance.now();
                mark('');
                if (!marks)
                {
                    const module = new WebAssembly.Module(wasm);
                    const compiled = performance.now();
                    new WebAssembly.Instance(module, imports);
                    ms.instantiate += performance.now() - compiled;
                    ms.compile += compiled - encoded;
                }
                if (save)
                {
                    modules.push(wasm);
                }
                ms.form += formed - start;
                ms.prepare += prepared - formed;
                ms.emit += emitted - prepared;
                ms.encode += encoded - emitted;
            }
        }
        return ms;
    }

    // An executor's forming, which keeps no records (`records`): a pass of its own, as the
    // stages of one pass share the sites a sample is divided among.
    const lean = { ...form, records: false };
    /** @param {typeof rows} inputs */
    function unrecorded(inputs){
        mark('unrecorded');
        const start = performance.now();
        for (const { read, entry } of inputs)
        {
            for (let i = 0; i < OPTIONS.length; i++)
            {
                formRegion(read, entry, lean);
            }
        }
        const ms = performance.now() - start;
        mark('');
        return ms;
    }

    /** @type {Parameters<typeof hooks.relink>[0][]} */
    const batches = [];
    let jobs = 0;
    for (const { code, entries } of images(bits, undefined, 0))
    {
        const read = (/** @type {number} */ address)=>code[address - IMAGE_BASE] ?? 0;
        const list = entries.map(entry=>relinkJob(formRegion(read, entry, form),
            { entryTop: 0, checked: true, copies: false }, {}));
        /** @type {[number, Uint8Array][]} */
        const pages = [];
        for (let i = 0; i < code.length; i += 4096)
        {
            pages.push([(IMAGE_BASE + i) >>> 12, code.subarray(i, i + 4096)]);
        }
        jobs += list.length;
        for (let i = 0; i < list.length; i += 32)
        {
            batches.push({ jobs: list.slice(i, i + 32), pages, form });
        }
    }
    /** @param {boolean} copies */
    function relink(copies){
        for (const batch of batches)
        {
            for (const job of batch.jobs)
            {
                job.copies = copies;
            }
        }
        // The fresh arm's modules and records, framed as the store keeps them: the replay's.
        /** @type {Map<string, Uint8Array>} */
        const bodies = new Map();
        const stored = storedFunctions((name, read)=>{
            const body = bodies.get(name);
            return body && read(body);
        });
        return ['fresh', 'replay'].map(kind=>{
            const arm = copies ? `${kind}+copies` : kind;
            const before = { ...clocks };
            let hits = 0;
            let ms = 0;
            let compileMs = 0, instantiateMs = 0, encodeMs = 0;
            // The whole batch can hide a regression in the worker's decoder.
            if (marks && arm === 'fresh')
            {
                markFormation(mark);
            }
            for (const [at, batch] of batches.entries())
            {
                const from = batch.jobs.map((_, i)=>({ record: `${at}/${i}`, key: `${at}`,
                    module: `${at}` }));
                mark(arm);
                const start = performance.now();
                const built = hooks.relink(kind === 'fresh' ? batch : { ...batch, from }, layout,
                    HOST, { hash: true, callReturn: true, looseStacks: true, timings: true },
                    stored);
                ms += performance.now() - start;
                mark('');
                if (built.rows.count !== batch.jobs.length || !allOk(built.rows))
                {
                    throw new Error(`${bits} ${arm} relink failed`);
                }
                encodeMs += built.encodeMs;
                const encoded = performance.now();
                const module = new WebAssembly.Module(
                    /** @type {Uint8Array<ArrayBuffer>} */ (built.module));
                const compiled = performance.now();
                new WebAssembly.Instance(module, imports);
                instantiateMs += performance.now() - compiled;
                compileMs += compiled - encoded;
                hits += built.how?.filter(how=>how === 'taken').length ?? 0;
                if (kind === 'fresh')
                {
                    keepBatch(bodies, `${at}`, built, batch.jobs);
                }
            }
            markFormation();
            if (kind === 'replay' && hits !== jobs)
            {
                throw new Error(`replay not measured - ${hits} of ${jobs} taken from the store`);
            }
            return { arm, ms, hits, compileMs, instantiateMs, encodeMs: encodeMs || null,
                formMs: clocks.form - before.form || null,
                prepareMs: clocks.prepare - before.prepare || null,
                emitMs: clocks.emit - before.emit || null };
        });
    }
    // The port gives the same buffers back. Measure writing the answer apart
    // from posting it and reading it so the two ends have separate budgets.
    /** @param {Session} session */
    async function delivery(session){
        const run = workspaceRun();
        if (!run)
        {
            throw new Error('delivery not measured - no workspace');
        }
        const { port1, port2 } = new MessageChannel();
        const at = run.place(WORKER_WORKSPACE_BYTES);
        try
        {
            const words = batchWords({ memory: run.memory, at, bytes: WORKER_WORKSPACE_BYTES });
            if (!words)
            {
                throw new Error('delivery not measured - no shared memory');
            }
            const options = { hash: true, callReturn: true, looseStacks: true, timings: true };
            const guest = new Uint8Array(new SharedArrayBuffer(ramSize + PAGE));
            const messages = batches.map(({ jobs: list, pages }, id)=>{
                for (const job of list)
                {
                    job.copies = false;
                }
                const ram = relinkPages(guest.buffer, layout, pages.map(([page])=>page));
                const batch = hooks.relink({ jobs: list, pages, form }, layout, HOST,
                    options);
                if (!allOk(batch.rows))
                {
                    throw new Error('delivery not measured - failed job');
                }
                const compiled = new WebAssembly.Module(/** @type {Uint8Array<ArrayBuffer>} */ (
                    batch.module));
                batch.digest = moduleDigest(batch.module);
                batch.packed = packRegion({ module: batch.module, labels: [], cut: [],
                    entryTop: 0, instructions: 0 }, CACHE_VERSION, true);

                return { id, pages, request: { jobs: list, ram, form }, compiled, batch };
            });
            // A worker snapshots first reads only when forming over shared pages.
            const shared = ()=>{
                let ms = 0;
                for (const { request, pages, batch } of messages)
                {
                    for (const [page, data] of pages)
                    {
                        const offset = PAGE + page * 4096;
                        guest.set(data, offset);
                        guest.fill(0, offset + data.length, offset + 4096);
                    }
                    mark('shared');
                    const start = performance.now();
                    const built = hooks.relink(request, layout, HOST, options);
                    ms += performance.now() - start;
                    mark('');
                    if (moduleDigest(built.module) !== batch.digest || !allOk(built.rows))
                    {
                        throw new Error('shared relink differs from copied pages');
                    }
                }
                return ms;
            };
            shared();
            const sharedTimes = Array.from({ length: 3 }, shared);
            const sharedBytes = await sample(session, shared);
            const receive = ()=>receiveMessageOnPort(port2)?.message;
            const deliver = ()=>{
                let worker = 0, executor = 0, answerMs = 0;
                for (const item of messages)
                {
                    const { id, request, batch, compiled } = item;
                    const record = writeRequest(words, request);
                    port1.postMessage({ id, record, storeVersion: CACHE_VERSION,
                        options: { checkReads: false, flat: true, looseStacks: true } });
                    mark('worker');
                    const start = performance.now();
                    const asked = readRequest(words, receive().record, form,
                        run.memory);
                    worker += performance.now() - start;
                    mark('');
                    if (asked.jobs.length !== request.jobs.length)
                    {
                        throw new Error('delivery lost a job');
                    }
                    mark('answer');
                    const writing = performance.now();
                    const replyRecord = writeAnswer(words, batch);
                    answerMs += performance.now() - writing;
                    mark('');
                    port1.postMessage({ id, record: replyRecord, compiled,
                        busyMs: 1, compileMs: 1, packMs: 1 }, transferOf(batch));
                    mark('executor');
                    const sent = performance.now();
                    const reply = receive();
                    const answer = readAnswer(words, reply.record, run.memory);
                    executor += performance.now() - sent;
                    mark('');
                    if (!(reply.compiled instanceof WebAssembly.Module)
                        || answer.rows.count !== asked.jobs.length)
                    {
                        throw new Error('delivery lost a result');
                    }
                    item.batch = answer;
                }
                return { worker, executor, answerMs };
            };
            deliver();
            const times = Array.from({ length: 5 }, deliver);
            const repeats = 6;
            const bytes = await sample(session, deliver,
                { samplingInterval: compileInterval, passes: repeats });
            return { times, repeats, sharedTimes, shared: sharedBytes.shared,
                answer: bytes.answer, worker: bytes.worker, executor: bytes.executor };
        }
        finally
        {
            port1.close();
            port2.close();
            run.give(at);
        }
    }
    /** The buffers behind the arrays, made and copied from emitting to stored. */
    const external = ()=>{
        for (const job of batches.flatMap(batch=>batch.jobs))
        {
            job.copies = false;
        }
        return externalOf(batches, (batch, room)=>hooks.relink(batch, layout, HOST,
            { hash: true, callReturn: true, looseStacks: true, room }),
        batch=>batch.jobs.length);
    };
    function sweep(){
        const start = performance.now();
        replay();
        const decodeMs = performance.now() - start;
        return { ms: { decode: decodeMs, unrecorded: unrecorded(rows), ...translate(rows) },
            relink: [...relink(false), ...relink(true)] };
    }
    /** @param {Session} session */
    async function allocations(session){
        const bytes = await sample(session, ()=>{
            mark('decode');
            replay();
            mark('');
        });
        // Bound the inspector's sample list even when the corpus grows.
        for (let i = 0; i < rows.length; i += 80)
        {
            add(bytes, await sample(session, ()=>translate(rows.slice(i, i + 80))));
        }
        add(bytes, await sample(session, ()=>unrecorded(rows)));
        // Compilation allocates little on the JS heap, so sample its own pass more densely.
        add(bytes, await sampleCompilation(session, ()=>{
            for (const wasm of modules)
            {
                new WebAssembly.Module(wasm);
            }
        }));
        const compiled = modules.map(wasm=>new WebAssembly.Module(wasm));
        add(bytes, await sample(session, ()=>{
            mark('instantiate');
            for (const module of compiled)
            {
                new WebAssembly.Instance(module, imports);
            }
            mark('');
        }, { samplingInterval: compileInterval }));
        for (const copies of [false, true])
        {
            add(bytes, await sample(session, ()=>relink(copies), { passes: 3 }));
        }
        bytes.fresh += bytes.freshForm;
        return bytes;
    }
    const hash = createHash('sha256');
    translate(rows, true);
    for (const wasm of modules)
    {
        hash.update(wasm);
    }
    return { regions, jobs, batches: batches.length, digest: hash.digest('hex'),
        sweep, allocations, delivery, external };
}

/** @param {Counts} keptBytes @param {Counts} measured @param {number} tolerance */
export function compare(keptBytes, measured, tolerance){
    const failures = [];
    if (!Object.keys(measured).length)
    {
        return [missing];
    }
    for (const key of new Set([...Object.keys(keptBytes), ...Object.keys(measured)]))
    {
        const base = keptBytes[key];
        const actual = measured[key];
        if (![base, actual].every(n=>Number.isFinite(n) && n > 0))
        {
            failures.push(`${key} not measured or missing budget`);
        }
        else if (actual > base * (1 + tolerance))
        {
            failures.push(`${key} ${actual.toFixed(3)} exceeds ${base}`
                + ` + ${100 * tolerance}%`);
        }
    }
    return failures;
}

/** @param {number} n @param {number} digits */
const show = (n, digits)=>Number.isFinite(n) && n > 0 ? n.toFixed(digits) : missing;

/** @param {(number | null)[]} times @param {number} count */
export function stageTime(times, count){
    return times.length && times.every(t=>t !== null && t > 0 && Number.isFinite(t))
        ? show(median(times.map(Number)) * 1000 / count, 2) : missing;
}

/** @param {Bits} bits @param {Awaited<ReturnType<typeof externalOf>>} buffers
 * @param {Counts} measured */
function bufferRows(bits, buffers, measured){
    console.log('bits buffers   modules  wasm bytes  made B/wasm B  copied B/wasm B');
    for (const [caller, { wasm, modules, made, copied }] of Object.entries(buffers))
    {
        measured[`${bits}.${caller}Made`] = made / wasm;
        measured[`${bits}.${caller}Copied`] = copied / wasm;
        console.log(`${bits}   ${caller.padEnd(8)} ${String(modules).padStart(8)}`
            + ` ${String(wasm).padStart(11)} ${show(made / wasm, 3).padStart(14)}`
            + ` ${show(copied / wasm, 3).padStart(16)}`);
    }
}

async function main(){
    const { values } = parseArgs({ options: { runs: { type: 'string', default: '3' },
        json: { type: 'string' }, check: { type: 'boolean' }, write: { type: 'boolean' },
        buffers: { type: 'boolean' } } });
    const runs = Number(values.runs);
    if (!Number.isSafeInteger(runs) || runs < 1
        || Number(!!values.write) + Number(!!values.check) + Number(!!values.buffers) > 1)
    {
        throw new Error('use --runs N (positive integer) and at most one of --check, --write'
            + ' and --buffers');
    }
    await placeTestWorkspace();
    const hooks = await probes();
    /** @type {Counts} */
    const measured = {};
    if (values.buffers)
    {
        for (const bits of /** @type {const} */ ([32, 64]))
        {
            const buffers = await workload(bits, hooks).external();
            bufferRows(bits, buffers, measured);
            for (const [caller, { wasm, sites: made }] of Object.entries(buffers))
            {
                console.log(caller);
                for (const [site, bytes] of Object.entries(made)
                    .sort((a, b)=>b[1] - a[1]).slice(0, 8))
                {
                    console.log(`  ${show(bytes / wasm, 3).padStart(6)} ${site}`);
                }
            }
        }
        return;
    }
    const session = new Session();
    session.connect();
    const raw = [];
    console.log(`Median of ${runs} sweeps after warmup, JS heap budget +${100 * margin}%`);
    console.log('bits stage         regions   us/region    B/region   hits   form share');
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        const { regions, jobs, batches, digest, sweep, allocations, delivery, external }
            = workload(bits, hooks);
        sweep();
        const sweeps = Array.from({ length: runs }, sweep);
        sites = {};
        const bytes = await allocations(session);
        const { times: received, repeats, sharedTimes, shared, answer, worker, executor }
            = await delivery(session);
        add(bytes, { shared, answer, worker, executor });
        const buffers = await external();
        raw.push({ bits, regions, jobs, batches, digest, sweeps, bytes, delivery: received,
            repeats, sites, sharedTimes, buffers });
        /** @param {string} stage @param {number} count @param {number[]} times @param {string} [detail] */
        function row(stage, count, times, detail = ''){
            const value = bytes[stage] / count;
            measured[`${bits}.${stage}`] = value > 0 ? value : NaN;
            console.log(`${bits}   ${stage.padEnd(13)} ${String(count).padStart(7)}`
                + ` ${stageTime(times, count).padStart(11)}`
                + ` ${show(value, 1).padStart(11)}${detail}`);
        }
        for (const stage of /** @type {const} */ (['decode', 'unrecorded', 'form', 'prepare',
            'emit', 'encode', 'compile', 'instantiate']))
        {
            row(stage, regions, sweeps.map(s=>s.ms[stage]));
        }
        row('freshForm', jobs, sweeps.map(s=>Number(s.relink[0].formMs)));
        for (const i of sweeps[0].relink.keys())
        {
            const arm = sweeps.map(s=>s.relink[i]);
            const share = median(arm.map(a=>100 * Number(a.formMs) / a.ms));
            const percent = share > 0 ? `${show(share, 1)}%` : missing;
            row(arm[0].arm, jobs, arm.map(a=>a.ms),
                ` ${String(arm[0].hits).padStart(6)}   ${percent}`);
        }
        row('shared', jobs, sharedTimes);
        row('answer', jobs, received.map(one=>one.answerMs));
        row('worker', jobs, received.map(one=>one.worker));
        row('executor', jobs, received.map(one=>one.executor));
        bufferRows(bits, buffers, measured);
        const stages = /** @type {const} */ (['formMs', 'prepareMs', 'emitMs',
            'encodeMs', 'compileMs', 'instantiateMs']);
        console.log('us/job'.padEnd(15) + stages.map(key=>key.slice(0, -2).padStart(14)).join(''));
        for (const [i, { arm }] of sweeps[0].relink.entries())
        {
            console.log(arm.padEnd(15) + stages.map(key=>{
                const times = sweeps.map(s=>s.relink[i][key]);
                return stageTime(times, jobs).padStart(14);
            }).join(''));
        }
    }
    session.disconnect();
    if (values.json)
    {
        writeFileSync(values.json, JSON.stringify({ node: process.version, v8: process.versions.v8,
            arch: process.arch, peakRssKiB: process.resourceUsage().maxRSS,
            interval, compileInterval, margin, raw, bytesPerRegion: measured }, null, 2) + '\n');
    }
    if (values.check || values.write)
    {
        const failures = compare(values.check ? JSON.parse(readFileSync(budget, 'utf8')) : measured,
            measured, margin);
        if (failures.length)
        {
            console.error(failures.join('\n'));
            process.exitCode = 1;
        }
        else if (values.write)
        {
            writeFileSync(budget, JSON.stringify(measured, null, 4) + '\n');
        }
    }
}

if (isMain(import.meta.url))
{
    await main();
}
