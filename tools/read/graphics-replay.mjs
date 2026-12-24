/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program's real frames cost the graphics worker, in node: a capture
 * of everything the worker was sent in a run (`game.mjs --graphics-capture
 * FILE`, the frames to measure marked with `captureFrames(n)`) played through
 * the played side of an engine -- this checkout's, or `--root DIR`'s -- over a
 * quiet fake GPU. Every root is made as it was, every batch is played in its
 * order; the frames after the mark are measured: the played side's own time
 * a frame, both the calls of its batches and the replay onto the device, and
 * what it handed the device -- draws, bind groups, bytes to copy.
 *
 *     node tools/read/graphics-replay.mjs FILE [--root DIR] [--reps N] [--profile OUT]
 *         [--heap OUT] [--all] [--uploads] [--constants] [--json] [--digest OUT]
 *
 * `--reps` plays the capture that many times, each on a worker of its own,
 * and reports every one: the first frames of the measured window are warm
 * already, since the run's load and everything before the mark were played
 * before it. `--profile OUT` writes a CPU profile of the measured frames of
 * the last rep, and `--heap OUT` a sampling profile of what they allocated:
 * what a draw leaves for the collector, by the function that made it. `--all`
 * measures every frame from the first, for a capture
 * that was never marked. `--uploads` prints what the played device's
 * buffers moved over the measured frames -- each dynamic buffer's writes,
 * bytes written and bytes marked by unlocks and draws, and the uniform
 * ring's -- from the diagnostics the run asked the device for in them (the
 * driver asks every few seconds), the first answer after the mark against
 * the last. A capture made with `--capture-memory` has the program's memory the
 * calls read, and the devices read it; of another they read zeros, which cost
 * as much to move as the program's. A device's own work -- a real GPU's
 * encoding, its copies -- is not here: what the frame costs on a device is
 * this plus that.
 *
 * `--digest OUT` writes, for every batch that presents, a digest of all the
 * device was asked meanwhile -- each call, the objects it names by the order
 * they were made, the bytes written by their content -- one line a batch: two
 * checkouts that play a capture into the same lines handed the GPU the same
 * work, and the first line that differs is where they parted. The device then
 * keeps its log, so the times are not a measurement.
 *
 * `--constants` counts, over the measured frames, what each draw's shaders read and what of it
 * changed since the draw before, stage by stage, with the samplers that changed: counts alone,
 * nothing of what the program set. The device then keeps its log too.
 *
 * `--root DIR` names a checkout whose graphics worker takes each root's calls
 * through its rings (`remote/ring.js`), as this one's does.
 */

import { createReadStream, writeFileSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Session } from 'node:inspector/promises';
import { CAPTURE, captureRecords, capturedBatches }
    from '../../modules/core/src/layers/graphics/remote/capture.js';
import { FNV_OFFSET, FNV_PRIME } from '../../modules/core/src/system/hash.js';
import { IN_PLACE, createMemory } from '@bottlify/cellar';
import { openRunCache } from '../../modules/core/src/process/run-cache.js';
import { cacheSpace } from '../../modules/core/src/layers/cache/module.js';
import { watchDraws }
    from '../../modules/core/src/layers/graphics/webgpu/internal/shader-reads.fixture.js';
import { createCaptureBorrower } from '../lib/capture-borrower.mjs';
import { changeLines, createDrawChanges } from '../lib/draw-changes.mjs';

const args = process.argv.slice(2);
/** @param {string} name @param {string} fallback */
const flag = (name, fallback)=>(args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const file = args.find((arg, index)=>!arg.startsWith('--')
    && (index === 0
        || !['--root', '--reps', '--profile', '--heap', '--digest'].includes(args[index - 1])));
if (!file)
{
    console.error('usage: node tools/read/graphics-replay.mjs FILE [--root DIR] [--reps N]'
        + ' [--profile OUT] [--heap OUT] [--all] [--uploads] [--constants] [--json]'
        + ' [--digest OUT]');
    process.exit(2);
}
const root = pathToFileURL(`${resolve(flag('--root', '.'))}/`).href;
const reps = Number(flag('--reps', '1'));
const profileOut = flag('--profile', '');
const heapOut = flag('--heap', '');
const json = args.includes('--json');
const all = args.includes('--all');
const uploads = args.includes('--uploads');
const digestOut = flag('--digest', '');
const constants = args.includes('--constants');
if (constants && digestOut !== '')
{
    console.error('--constants and --digest each read the device\'s log: ask for one');
    process.exit(2);
}

const graphics = `${root}modules/core/src/layers/graphics/`;
const { serveGraphics } = await import(`${graphics}remote/worker.js`);
const { createFakeDevice } = await import(`${graphics}webgpu/internal/fake-device.fixture.js`);
const { createWriteStamps } = await import(`${graphics}remote/write-stamps.js`);
const { KIND, openRingIn, openRingOut, placeRings } = await import(`${graphics}remote/ring.js`);
const { createReader } = await import(`${graphics}remote/wire.js`);

/**
 * The capture's records as they are decompressed: zeros keep their places, so
 * a run's capture is gigabytes once open, and a rep reads it again.
 */
const records = ()=>capturedBatches(captureRecords(createReadStream(file)
    .pipe(createGunzip({ chunkSize: 1 << 20 }))));

/** Turns of the event loop: what a played frame leaves to promises settles in them. */
const settle = async(turns = 2)=>{
    for (let turn = 0; turn < turns; turn++)
    {
        await new Promise(done=>setImmediate(done));
    }
};

/** @param {number[]} values @param {number} q */
const quantile = (values, q)=>{
    const sorted = [...values].sort((a, b)=>a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
};

/**
 * A running digest of what the device is asked: two FNV-1a lanes over every
 * call's operation and arguments, a device object by its id (the order it
 * was made in), bytes by their content, a dictionary by its keys in order.
 */
const createDigest = ()=>{
    let a = FNV_OFFSET;
    let b = 0x2f6b1a77;
    let count = 0;
    const scratch = new Float64Array(1);
    const words = new Int32Array(scratch.buffer);
    /** @param {number} word */
    const mix = word=>{
        a = Math.imul(a ^ word, FNV_PRIME);
        b = Math.imul(b ^ word, 0x5bd1e995);
    };
    /** @param {string} text */
    const mixText = text=>{
        mix(text.length);
        for (let index = 0; index < text.length; index++)
        {
            mix(text.charCodeAt(index));
        }
    };
    /** @param {Uint8Array} bytes */
    const mixBytes = bytes=>{
        mix(bytes.length);
        for (let index = 0; index < bytes.length; index++)
        {
            mix(bytes[index]);
        }
    };
    /** @param {any} value @param {number} depth */
    const visit = (value, depth)=>{
        if (value === null || value === undefined)
        {
            mixText(String(value));
            return;
        }
        if (typeof value === 'number')
        {
            scratch[0] = value;
            mix(words[0]);
            mix(words[1]);
            return;
        }
        if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'bigint')
        {
            mixText(String(value));
            return;
        }
        if (typeof value !== 'object')
        {
            return;
        }
        if (typeof value.kind === 'string' && typeof value.id === 'string')
        {
            mixText(value.id);
            return;
        }
        if (ArrayBuffer.isView(value))
        {
            mixBytes(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
            return;
        }
        if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer)
        {
            mixBytes(new Uint8Array(value));
            return;
        }
        if (depth > 8)
        {
            mixText('deeper');
            return;
        }
        if (Array.isArray(value))
        {
            mix(value.length);
            for (const item of value)
            {
                visit(item, depth + 1);
            }
            return;
        }
        for (const key of Object.keys(value).sort())
        {
            mixText(key);
            visit(value[key], depth + 1);
        }
    };
    return {
        /** @param {any} call */
        add: call=>{
            count++;
            visit(call, 0);
            return 0;
        },
        /** The digest of the calls since the last take, and how many they were. */
        take: ()=>{
            const line = `${(a >>> 0).toString(16).padStart(8, '0')}`
                + `${(b >>> 0).toString(16).padStart(8, '0')} ${count}`;
            a = FNV_OFFSET;
            b = 0x2f6b1a77;
            count = 0;
            return line;
        },
    };
};

/**
 * What a replay of a capture without the program's memory reads: zeros for every
 * range, out of a reusable window grown on demand.
 * Older windows remain readable until the root's last batch is done.
 *
 * @param {import('@bottlify/cellar').MemoryHandle} run
 */
function replayBorrower(run){
    const stamps = createWriteStamps(run);
    /** @type {number[]} */
    const places = [];
    let zeros = new Uint8Array(run.memory.buffer, 0, 0);
    /** @param {number} address @param {number} length */
    const placed = (address, length)=>{
        if (length > zeros.length)
        {
            const size = Math.max(length, zeros.length * 2, 65536);
            const at = run.place(size);
            places.push(at);
            zeros = new Uint8Array(run.memory.buffer, at, size);
        }
        return 0;
    };
    return {
        stamps, placed, memory: ()=>zeros,
        lends: {
            expect: ()=>true, begin: ()=>IN_PLACE, over: ()=>0,
            finish(){}, release(){}, done(){},
            /** @param {number} at @param {number} length */
            viewOf: (at, length)=>zeros.subarray(at, at + length),
            /** @param {number} at @param {number} length @param {Uint8Array} out
             * @param {number} offset */
            readInto: (at, length, out, offset)=>out.fill(0, offset, offset + length),
        },
        close(){
            stamps.close();
            for (const at of places)
            {
                run.give(at);
            }
        },
    };
}

/**
 * @param {boolean} profiled
 * @param {boolean} [checked]  its reads are held to what the capture has: not to be timed
 */
const play = async(profiled, checked = false)=>{
    const gpu = createFakeDevice({ quiet: digestOut === '' && !constants });
    const digest = digestOut === '' ? null : createDigest();
    if (digest)
    {
        gpu.device.calls.push = digest.add;
    }
    /** One line a batch that presented: its place, its presents, the digest. @type {string[]} */
    const digests = [];
    let batches = 0;
    Object.assign(gpu.device, { queue: gpu.queue, features: new Set(),
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    /** @type {any} */
    const scope = { postMessage: ()=>{}, onmessage: null };
    // Driven: each batch is played here, when it is put in, and timed so.
    // A run's cache of this thread's, where the roots and the backend hold
    // their memory as a run's graphics worker holds it in the run's.
    const run = await openRunCache();
    const machine = await createMemory({ memory: { hot: 1 << 30 } });
    /** What the capture says of itself, and its roots' memory where it kept that. */
    let about = /** @type {any} */ ({});
    /** @type {ReturnType<typeof createCaptureBorrower> | null} */
    let borrower = null;
    /** @type {ReturnType<typeof createCaptureBorrower>[]} */
    const borrowers = [];
    /** The reads with no bytes so far, over every root. */
    const missed = ()=>borrowers.reduce((sum, one)=>sum + (one.missing()?.reads ?? 0), 0);
    let missedBefore = 0;
    const borrow = ()=>{
        if (!about.memory)
        {
            return replayBorrower(machine);
        }
        borrower = createCaptureBorrower(createWriteStamps(machine), detail=>{
            console.error(`not in the capture: ${detail}`);
            process.exitCode = 1;
        }, checked);
        borrowers.push(borrower);
        return borrower;
    };
    /**
     * Each root's rings: its calls, which the capture's batches are put in, and
     * what its played side says, read after each.
     *
     * @type {Map<number, { calls: any, replies: any, places: number[],
     *     borrower: ReturnType<typeof createCaptureBorrower> | null }>}
     */
    const roots = new Map();
    const served = serveGraphics(scope, {
        run: Promise.resolve(machine),
        driven: { borrow, drain(){
            for (const ends of roots.values())
            {
                ends.replies.drain();
            }
        } },
        hold: cacheSpace(run.reader, 'rooms').hold,
        gpu: { requestAdapter: async()=>({ features: new Set(), info: { vendor: 'fake' },
            requestDevice: async()=>gpu.device }) },
        canvas: (/** @type {number} */ width, /** @type {number} */ height)=>
            Object.assign(gpu.canvas, { width, height,
                transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) }),
    });
    if (served.open)
    {
        await served.open({ frames: 'count' });
        scope.onmessage = ({ data })=>served.root(data);
    }
    else
    {
        // A checkout selected with --root can predate the link protocol.
        scope.onmessage({ data: { type: 'open', frames: 'count' } });
    }
    await settle();
    let measuring = all;
    const changes = constants ? createDrawChanges() : null;
    if (changes)
    {
        watchDraws({ calls: gpu.device.calls }, changes.draw, ()=>measuring);
    }
    /**
     * The device's diagnostics the run asked for while measuring: the first
     * and the last answer.
     *
     * @type {any[]}
     */
    const told = [];
    /** @type {{ ms: number, draws: number, bindGroups: number, written: number, writes: number,
     *     texels: number }[]} */
    const frames = [];
    let frame = { ms: 0, draws: 0, bindGroups: 0, written: 0, writes: 0, texels: 0 };
    let before = { ...gpu.stats };
    /** @type {Session | null} */
    let session = null;
    for await (const record of records())
    {
        if (record.kind === CAPTURE.OPEN)
        {
            about = record.json;
        }
        else if (record.cut)
        {
            console.error(`the capture ends inside a batch: its last ${record.cut} records are`
                + ' not played');
        }
        else if (record.kind === CAPTURE.ROOT)
        {
            const { places, ...rings } = placeRings(machine);
            // Both sides run on this thread. A full ring serves its peer synchronously.
            rings.replies.roomBell = rings.replies.bell;
            const said = createReader({ ref: ()=>undefined, service: ()=>undefined, owned: true });
            // What the played side answers goes nowhere: the capture is what
            // the program did with the answers it had. Its diagnostics are
            // kept, for `--uploads`.
            /**
             * @param {number} kind @param {ArrayBufferLike} buffer @param {number} start
             * @param {number} length
             */
            const hear = (kind, buffer, start, length)=>{
                const message = kind === KIND.VALUE ? said.value(buffer, length, start) : null;
                // A call the played side could not play stops its root: said,
                // and the run fails, rather than measuring frames it never drew.
                if (message?.type === 'failed')
                {
                    console.error(`root ${record.root} stopped at batch ${batches}:`
                        + ` ${message.message}`);
                    process.exitCode = 1;
                }
                if (measuring && message?.type === 'diagnostics')
                {
                    told[told.length === 0 ? 0 : 1] = { diagnostics: message.diagnostics,
                        frames: frames.length };
                }
            };
            const replies = openRingIn(rings.replies, hear, machine);
            const made = record.json;
            const open = served.roots();
            scope.onmessage({ data: { type: 'root', id: record.root, api: made.api,
                options: made.options ?? {}, rings, source: made.source } });
            while (served.roots() === open)
            {
                await settle(1);
                replies.drain();
                if (replies.closed())
                {
                    throw new Error(`capture root ${record.root} failed to open`);
                }
            }
            const calls = openRingOut(rings.calls, { identity: machine.identity,
                whileFull: ()=>served.take() });
            roots.set(record.root, { calls, replies, places, borrower });
        }
        else if (record.kind === CAPTURE.CALLS)
        {
            const ends = /** @type {NonNullable<ReturnType<typeof roots.get>>} */ (
                roots.get(record.root));
            ends.borrower?.prepare(record.reads ?? []);
            const began = performance.now();
            ends.calls.put(KIND.BATCH, new Uint8Array(record.buffer), 0);
            served.take();
            const pending = served.pending();
            if (pending)
            {
                await pending;
            }
            ends.replies.drain();
            batches++;
            if ((record.presents ?? 0) > 0)
            {
                await settle();
                if (digest)
                {
                    digests.push(`${batches} ${record.presents} ${digest.take()}`);
                }
            }
            if (measuring)
            {
                frame.ms += performance.now() - began;
                for (let left = record.presents ?? 0; left > 0; left--)
                {
                    const now = gpu.stats;
                    frame.draws = now.draws - before.draws;
                    frame.bindGroups = now.bindGroups - before.bindGroups;
                    frame.written = now.written - before.written;
                    frame.writes = now.writes - before.writes;
                    frame.texels = now.texels - before.texels;
                    before = { ...now };
                    frames.push(frame);
                    changes?.frame();
                    frame = { ms: 0, draws: 0, bindGroups: 0, written: 0, writes: 0, texels: 0 };
                }
            }
        }
        else if (record.kind === CAPTURE.CLOSE)
        {
            const ends = roots.get(record.root);
            if (ends)
            {
                ends.replies.drain();
                ends.replies.close();
                ends.calls.close();
                served.take();
                ends.places.forEach(at=>machine.give(at));
                roots.delete(record.root);
            }
        }
        else if (record.kind === CAPTURE.MARK)
        {
            measuring = true;
            missedBefore = missed();
            before = { ...gpu.stats };
            if (profiled && (profileOut !== '' || heapOut !== ''))
            {
                session = new Session();
                session.connect();
                if (profileOut !== '')
                {
                    await session.post('Profiler.enable');
                    await session.post('Profiler.start');
                }
                if (heapOut !== '')
                {
                    // Every 4 KiB on average: a draw's objects are tens of
                    // bytes, and the default's coarser samples name few of them.
                    // What the collector took back is counted too: a draw's
                    // garbage is the question, and by the end of the window
                    // nearly all of it is gone.
                    await session.post('HeapProfiler.enable');
                    await session.post('HeapProfiler.startSampling', { samplingInterval: 4096,
                        includeObjectsCollectedByMajorGC: true,
                        includeObjectsCollectedByMinorGC: true });
                }
            }
        }
    }
    if (session)
    {
        if (profileOut !== '')
        {
            const { profile } = await session.post('Profiler.stop');
            writeFileSync(profileOut, JSON.stringify(profile));
        }
        if (heapOut !== '')
        {
            const { profile } = await session.post('HeapProfiler.stopSampling');
            writeFileSync(heapOut, JSON.stringify(profile));
        }
        session.disconnect();
    }
    // Answers said in the last batches are read before the rings close.
    await settle(4);
    served.take();
    for (const ends of roots.values())
    {
        ends.replies.drain();
        ends.replies.close();
        ends.calls.close();
    }
    served.take();
    served.close();
    // The rings and the backend give their places back in a turn of their own.
    await settle();
    run.close();
    machine.close();
    const looked = borrowers.length > 0 && borrowers.every(one=>one.missing() !== null);
    const missing = looked ? { reads: missed(), measured: missed() - missedBefore,
        first: borrowers.map(one=>one.missing()?.first).find(Boolean) ?? '' } : null;
    return { about, missing, frames, told, digests, changes: changes?.counts() ?? null };
};

/**
 * What each dynamic buffer and the uniform ring moved between two of the
 * device's diagnostics, the heaviest first, and over how many frames.
 *
 * @param {{ diagnostics: any, frames: number }} from
 * @param {{ diagnostics: any, frames: number }} to
 */
const uploadsBetween = (from, to)=>{
    const first = from.diagnostics;
    const last = to.diagnostics;
    // By number: buffers of one size share a label.
    const before = new Map((first?.uploads?.buffers ?? []).map((/** @type {any} */ one)=>
        [one.id, one]));
    const lines = [];
    for (const one of last?.uploads?.buffers ?? [])
    {
        const was = before.get(one.id);
        if (was === undefined)
        {
            // Not among the heaviest at the first answer: what it moved since
            // is not known.
            continue;
        }
        lines.push({ label: `${one.label} #${one.id}`, size: one.size,
            writes: one.writes - was.writes, written: one.written - was.written,
            marked: one.marked - was.marked });
    }
    const ring = last?.uploads?.uniforms ?? {};
    const ringBefore = first?.uploads?.uniforms ?? {};
    return {
        frames: to.frames - from.frames,
        buffers: lines.sort((a, b)=>b.written - a.written),
        uniforms: { writes: (ring.writes ?? 0) - (ringBefore.writes ?? 0),
            written: (ring.written ?? 0) - (ringBefore.written ?? 0),
            laid: (ring.laid ?? 0) - (ringBefore.laid ?? 0) },
    };
};

/** What the capture says of itself, its first record. */
const opening = async()=>{
    for await (const record of records())
    {
        return record.json ?? {};
    }
    return {};
};

const results = [];
/** What the capture says of itself: a word of its commit, its memory and its device. */
let about = /** @type {any} */ ({});
/**
 * A play of its own first, not timed, where the capture has the memory: how many reads it had
 * nothing for, as a checkout that reads more than the one captured makes. Null, not measured.
 */
const { missing } = (await opening()).memory ? await play(false, true) : { missing: null };
if (missing && missing.reads > 0)
{
    process.exitCode = 1;
}
for (let rep = 0; rep < reps; rep++)
{
    const { frames, told, digests, changes, about: said } = await play(rep === reps - 1);
    about = { format: said.format ?? 1, commit: said.commit ?? 'not recorded',
        memory: said.memory === true, features: said.features ?? 'not recorded' };
    if (digestOut !== '' && rep === reps - 1)
    {
        writeFileSync(digestOut, `${digests.join('\n')}\n`);
        console.log(`digests of ${digests.length} presenting batches: ${digestOut}`
            + ' (the device kept its log: the times below are not a measurement)');
    }
    if (frames.length === 0)
    {
        console.error(`${file}: no frame after a mark in the capture -- nothing to measure`
            + ' (the run is marked with captureFrames(n); --all measures every frame)');
        process.exit(1);
    }
    const ms = frames.map(one=>one.ms);
    const total = ms.reduce((sum, one)=>sum + one, 0);
    const draws = frames.reduce((sum, one)=>sum + one.draws, 0);
    const sum = (/** @type {'bindGroups' | 'written' | 'writes' | 'texels'} */ key)=>
        frames.reduce((acc, one)=>acc + one[key], 0);
    results.push({
        rep, frames: frames.length,
        msPerFrame: total / Math.max(1, frames.length),
        median: quantile(ms, 0.5), p90: quantile(ms, 0.9),
        drawsPerFrame: draws / Math.max(1, frames.length),
        usPerDraw: draws > 0 ? total * 1000 / draws : 0,
        bindGroupsPerFrame: sum('bindGroups') / Math.max(1, frames.length),
        writesPerFrame: sum('writes') / Math.max(1, frames.length),
        writtenKBPerFrame: sum('written') / 1024 / Math.max(1, frames.length),
        texelsKBPerFrame: sum('texels') / 1024 / Math.max(1, frames.length),
        ...(uploads ? { uploads: told.length < 2 ? null
            : uploadsBetween(told[0], told[1]) } : {}),
        ...(changes ? { changes } : {}),
    });
}
if (json)
{
    console.log(JSON.stringify({ file, root, about, missing, results }));
}
else
{
    console.log(`a capture of ${about.commit}, ${about.memory ? 'with the memory its calls read'
        : 'without the program\'s memory: zeros are read for it'}`);
    for (const one of results)
    {
        console.log(`rep ${one.rep}: ${one.frames} frames, ${one.msPerFrame.toFixed(2)} ms a frame`
            + ` (median ${one.median.toFixed(2)}, p90 ${one.p90.toFixed(2)}),`
            + ` ${one.drawsPerFrame.toFixed(0)} draws, ${one.usPerDraw.toFixed(2)} us a draw,`
            + ` ${one.bindGroupsPerFrame.toFixed(0)} bind groups,`
            + ` ${one.writesPerFrame.toFixed(0)} buffer writes`
            + ` of ${one.writtenKBPerFrame.toFixed(0)} KB,`
            + ` ${one.texelsKBPerFrame.toFixed(0)} KB of texels a frame`);
        if (one.changes)
        {
            console.log('  (the device kept its log: the times above are not a measurement)');
            changeLines(one.changes).forEach(line=>console.log(line));
        }
        if (uploads)
        {
            if (!one.uploads)
            {
                console.log('  uploads: not measured (fewer than two diagnostics asked for'
                    + ' while measuring)');
                continue;
            }
            const mb = (/** @type {number} */ bytes)=>(bytes / 1048576).toFixed(1);
            console.log(`  over ${one.uploads.frames} frames:`);
            console.log(`  uniform ring: ${one.uploads.uniforms.writes} writes,`
                + ` ${mb(one.uploads.uniforms.written)} MB written,`
                + ` ${mb(one.uploads.uniforms.laid)} MB of blocks`);
            for (const buffer of one.uploads.buffers.slice(0, 12))
            {
                console.log(`  ${buffer.label} (${mb(buffer.size)} MB): ${buffer.writes} writes,`
                    + ` ${mb(buffer.written)} MB written, ${mb(buffer.marked)} MB marked`);
            }
        }
    }
    if (profileOut)
    {
        console.log(`profile of the measured frames: ${profileOut}`);
    }
    if (about.memory)
    {
        console.log(!missing ? 'reads the capture has no bytes for: not measured (the checkout'
            + ' played has no place to look from)'
            : missing.reads === 0 ? 'every read had its bytes in the capture'
                : `${missing.reads} reads had no bytes in the capture and read zeros,`
                    + ` ${missing.measured} of them in the measured frames, the first`
                    + ` ${missing.first}: the times above are not of the program's frames`);
    }
}
