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
 *         [--heap OUT] [--all] [--uploads] [--json] [--digest OUT] [--indices]
 *         [--submits] [--differences]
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
 * the last. A capture has the program's memory the calls read, and the devices
 * read it. A device's own work -- a real GPU's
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
 * `--indices` counts, over the whole capture, the draws by index that reach past their vertices
 * and the good ones after them from the same buffer (`lib/indices-past.mjs`): what Safari drops.
 * `--submits` counts the bytes each submit carried, over the whole capture
 * (`lib/submit-bytes.mjs`): what a load holds at once.
 * `--differences` says in what each measured draw differs from the one before it
 * (`lib/draw-differences.mjs`): what of a draw is worth keeping for the next.
 *
 * `--root DIR` names a checkout whose graphics worker takes each root's calls
 * through its rings (`remote/ring.js`), as this one's does.
 */

import { createReadStream, writeFileSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Session } from 'node:inspector/promises';
import { captureRecords, capturedBatches }
    from '../../modules/core/src/layers/graphics/remote/capture.js';
import { playCapture } from './graphics-play.mjs';

const args = process.argv.slice(2);
/** @param {string} name @param {string} fallback */
const flag = (name, fallback)=>(args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const file = args.find((arg, index)=>!arg.startsWith('--')
    && (index === 0
        || !['--root', '--reps', '--profile', '--heap', '--digest'].includes(args[index - 1])));
if (!file)
{
    console.error('usage: node tools/read/graphics-replay.mjs FILE [--root DIR] [--reps N]'
        + ' [--profile OUT] [--heap OUT] [--all] [--uploads] [--json]'
        + ' [--digest OUT] [--indices] [--submits] [--differences]');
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
 * @param {boolean} profiled
 * @param {boolean} [checked]  its reads are held to what the capture has: not to be timed
 */
const play = async(profiled, checked = false)=>{
    /** @type {Session | null} */
    let session = null;
    return playCapture({ serveGraphics, createFakeDevice, createWriteStamps, KIND, openRingIn,
        openRingOut, placeRings, createReader }, records(), {
        args, checked, all, digestOut, settle,
        fail: (/** @type {string} */ message)=>{
            console.error(message);
            process.exitCode = 1;
        },
        begin: async()=>{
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
        },
        end: async()=>{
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
        },
    });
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

const results = [];
/** What the capture says of itself: a word of its commit and its device. */
let about = /** @type {any} */ ({});
/**
 * A play of its own first, not timed: how many reads the capture had nothing for, as a
 * checkout that reads more than the one captured makes. Null, not measured.
 */
const { missing, indices, submits, differences } = await play(false, true);
if (missing && missing.reads > 0)
{
    process.exitCode = 1;
}
for (let rep = 0; rep < reps; rep++)
{
    const { frames, told, digests, about: said } = await play(rep === reps - 1);
    about = { format: said.format ?? 1, commit: said.commit ?? 'not recorded',
        features: said.features ?? 'not recorded' };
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
    });
}
if (json)
{
    console.log(JSON.stringify({ file, root, about, missing, indices, submits, differences,
        results }));
}
else
{
    console.log(`a capture of ${about.commit}`);
    for (const one of results)
    {
        console.log(`rep ${one.rep}: ${one.frames} frames, ${one.msPerFrame.toFixed(2)} ms a frame`
            + ` (median ${one.median.toFixed(2)}, p90 ${one.p90.toFixed(2)}),`
            + ` ${one.drawsPerFrame.toFixed(0)} draws, ${one.usPerDraw.toFixed(2)} us a draw,`
            + ` ${one.bindGroupsPerFrame.toFixed(0)} bind groups,`
            + ` ${one.writesPerFrame.toFixed(0)} buffer writes`
            + ` of ${one.writtenKBPerFrame.toFixed(0)} KB,`
            + ` ${one.texelsKBPerFrame.toFixed(0)} KB of texels a frame`);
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
    if (submits)
    {
        console.log(submits);
    }
    if (differences)
    {
        console.log(differences);
    }
    if (indices)
    {
        console.log(indices);
    }
    console.log(!missing ? 'reads the capture has no bytes for: not measured (the checkout'
        + ' played has no place to look from)'
        : missing.reads === 0 ? 'every read had its bytes in the capture'
            : `${missing.reads} reads had no bytes in the capture and read zeros,`
                + ` ${missing.measured} of them in the measured frames, the first`
                + ` ${missing.first}: the times above are not of the program's frames`);
}
