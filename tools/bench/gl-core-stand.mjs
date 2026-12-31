#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * OpenGL A, the existing graphics worker. Each capture has its own marked window.
 *   node tools/bench/gl-core-stand.mjs [--capture FILE] [--seed 17] [--runs 3]
 *       [--only triangle|random|doom|capture] [--chrome [--diagnostics] | --safari PORT] [--json]
 * --chrome uses the release diagnostics switch. --diagnostics keeps the same extra
 * work as the Node and Safari source replays. For Safari start safaridriver -p PORT first.
 * Keep captures outside the tree. Chrome includes per-source allocation estimates
 * in allocationProfiles (bytes over the entire marked window) and heap readings for
 * the whole worker. processHeapAfterGC is Node's alone.
 * Timings include the wire, rendering to a fake device and settling a present.
 * The capture has no engine-thread work preceding the wire. The split is a second
 * pass: synchronous renderer methods vs everything else, including state and dispatch.
 */

import { deepStrictEqual } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { cpus, tmpdir, release } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { REPO_ROOT, isMain } from '../lib/common.mjs';
import { commitHere } from '../lib/commit.mjs';
import { chromeReplay } from './gl-core-chrome.mjs';
import { safari } from './gl-core-safari.mjs';

/** @param {number[]} values */
export function series(values){
    const sorted = [...values].sort((a, b)=>a - b);
    const mid = Math.floor(sorted.length / 2);
    return { values, median: (sorted[mid] + sorted[(sorted.length - 1) >> 1]) / 2,
        min: sorted[0], max: sorted[sorted.length - 1] };
}

/** @param {any[]} results */
export function report(results){
    const checks = results.filter(r=>r.mode === 'verify');
    const [first, second] = checks;
    if (checks.length !== 2 || !first.digests.length)
    {
        throw new Error('need two checked plays');
    }
    deepStrictEqual(second.digests, first.digests, 'GPU command stream changed');
    deepStrictEqual(second.calls, first.calls, 'GL call counts changed');
    deepStrictEqual(second.uploads, first.uploads, 'GPU uploads changed');
    for (const result of results)
    {
        deepStrictEqual(result.counts, first.counts, 'GPU counters changed');
    }
    const frames = first.counts.length;
    const calls = /** @type {Record<string,number>} */ (first.calls);
    const glDraws = Object.entries(calls).reduce((sum, [name, count])=>
        sum + (/^glDraw(Arrays|Elements|RangeElements)/.test(name) ? count : 0), 0);
    if (!glDraws)
    {
        throw new Error('no GL array or indexed draws in the marked window');
    }
    /** @param {string} key */
    const mean = key=>first.counts.reduce((/** @type {number} */ total, /** @type {any} */ row)=>
        total + row[key], 0) / frames;
    /** @param {string} mode @param {(r: any)=>number} pick */
    const samples = (mode, pick)=>{
        const list = results.filter(r=>r.mode === mode).map(pick);
        return list.length ? series(list) : null;
    };
    return {
        captureCommit: first.commit, frames, digests: first.digests, uploads: first.uploads,
        callsPerFrame: Object.fromEntries(Object.entries(calls).sort(([a], [b])=>
            a.localeCompare(b)).map(([name, count])=>[name, count / frames])),
        glDrawsPerFrame: glDraws / frames,
        gpuPerFrame: { draws: mean('draws'), bindings: mean('bindGroups'),
            bufferWrites: mean('writes'), bufferBytes: mean('written'),
            textureBytes: mean('texels') },
        usPerGLDraw: samples('time', r=>1000 * r.ms / glDraws),
        stateAndDispatchUs: samples('split', r=>1000 * (r.ms - r.renderMs) / glDraws),
        rendererUs: samples('split', r=>1000 * r.renderMs / glDraws),
        sampledGraphicsBytesPerFrame: samples('heap', r=>r.allocated / frames),
        ...results.some(row=>row.workerHeapAfterGC !== undefined) ? {
            workerHeapAfterGC: samples('heap', r=>r.workerHeapAfterGC),
            workerHeapBeforeGC: samples('heap', r=>r.workerHeapBeforeGC),
            workerHeapAtMark: samples('heap', r=>r.workerHeapAtMark),
            allocationProfiles: results.filter(r=>r.mode === 'heap').map(r=>r.allocationProfile),
        } : {},
        processHeapAfterGC: first.heap === undefined ? null : samples('time', r=>r.heap),
    };
}

/** The three OpenGL entry chunks in a production build, including the shader translators. */
export function chunks(){
    const dist = join(REPO_ROOT, 'modules/core/dist');
    const files = readdirSync(dist).filter(name=>
        /^core-(graphics-remote-plays|parts)-opengl(-drawn)?-[A-Z0-9]+\.js$/.test(name));
    if (files.length !== 3)
    {
        throw new Error('run npm run build first (expected three OpenGL chunks)');
    }
    return files.sort().map(name=>{
        const file = readFileSync(join(dist, name));
        return { name, bytes: file.length, gzip: gzipSync(file).length };
    });
}

/**
 * @param {string} file @param {number} runs @param {number} port
 * @param {boolean} chrome @param {boolean} diagnostics
 */
async function measure(file, runs, port, chrome, diagnostics){
    const browser = chrome ? await chromeReplay(file, diagnostics)
        : port ? await safari(file, port) : null;
    try
    {
        const modes = ['verify', 'verify', ...Array(runs).fill(['time', 'split']).flat(),
            ...port ? [] : Array(runs).fill('heap')];
        const rows = [];
        for (const mode of modes)
        {
            const row = browser ? await browser.run(mode)
                : JSON.parse(execFileSync(process.execPath,
                    ['--expose-gc', join(REPO_ROOT, 'tools/bench/gl-core-node.mjs'), file, mode],
                    { encoding: 'utf8', maxBuffer: 1 << 26 }));
            rows.push({ ...row, mode });
        }
        const runtime = browser ? (chrome ? '' : 'Safari ') + browser.version
            : 'Node ' + process.version;
        return { runtime, diagnostics, ...report(rows) };
    }
    finally
    {
        await browser?.close();
    }
}

if (isMain(import.meta.url))
{
    const { values } = parseArgs({ options: {
        capture: { type: 'string' }, only: { type: 'string' }, safari: { type: 'string' },
        seed: { type: 'string', default: '17' }, runs: { type: 'string', default: '3' },
        json: { type: 'boolean' }, chrome: { type: 'boolean' }, diagnostics: { type: 'boolean' },
    } });
    if (values.chrome && values.safari !== undefined)
    {
        throw new Error('choose one browser per run');
    }
    if (values.diagnostics && !values.chrome)
    {
        throw new Error('--diagnostics applies to --chrome only');
    }
    const runs = Number(values.runs);
    const port = Number(values.safari ?? 0);
    const seed = Number(values.seed);
    const scenes = ['triangle', 'random', 'doom', ...values.capture ? ['capture'] : []];
    if (!Number.isInteger(runs) || runs < 3 || !Number.isInteger(seed)
        || (values.safari !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))
        || (values.only !== undefined && !scenes.includes(values.only)))
    {
        throw new Error('need >=3 runs, integer seed, valid port and a scene with its input');
    }
    const build = chunks();
    const directory = mkdtempSync(join(tmpdir(), 'gl-core-'));
    /** @type {Record<string,any>} */
    const streams = {};
    try
    {
        for (const scene of values.only ? [values.only] : scenes)
        {
            const file = scene === 'capture' ? String(values.capture)
                : join(directory, scene + '.gz');
            if (scene !== 'capture')
            {
                const size = scene === 'doom' ? ['--frames', '17']
                    : ['--warm', '40', '--frames', '168'];
                execFileSync(process.execPath, [join(REPO_ROOT, 'tools/bench/gl-ring-draws.mjs'),
                    '--scene', scene, '--seed', String(seed), '--capture', file, ...size]);
            }
            streams[scene] = await measure(file, runs, port, !!values.chrome,
                !values.chrome || !!values.diagnostics);
        }
        const cellar = commitHere(join(REPO_ROOT, 'node_modules/@bottlify/cellar'));
        const output = { commit: commitHere(), cellar, cpu: cpus()[0].model,
            os: process.platform, release: release(), seed, runs, build, streams };
        console.log(JSON.stringify(output, null, values.json ? 0 : 2));
    }
    finally
    {
        rmSync(directory, { recursive: true, force: true });
    }
}
