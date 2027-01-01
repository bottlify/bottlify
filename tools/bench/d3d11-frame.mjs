#!/usr/bin/env node
/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a frame of many Direct3D 11 draws costs the graphics worker by a game's whole way: a
 * program (`fixtures/d3d11-frames-program.mjs`) under the engine, its ring and its recording, and
 * the worker on a thread of its own, drawing on the fake GPU by the renderer in JavaScript or by
 * the core in Rust. A draw maps and updates constants and binds all it draws with.
 *
 *     node tools/bench/d3d11-frame.mjs [--draws 2000] [--runs 3] [--seconds 6] [--settle 12]
 *         [--bits 32|64] [--sites 0]
 *
 * The arms take turns, a process each. Prints, a run, the worker's processor time a frame (of its
 * thread, whatever else runs beside it) over windows after `--settle` seconds, and where it went
 * by V8's profiler: the core, what plays it, the recording's other end, the fake GPU, garbage.
 */

import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isMain, median, number } from '../lib/common.mjs';

const ARMS = ['JavaScript', 'Rust'];
/** Where a function is, by its file: the first that fits. @type {[string, RegExp][]} */
const PLACES = [['fake GPU', /fake-device/], ['core', /^wasm:/],
    ['its player', /gpu-core\/|d3d10-core\//], ['renderer', /graphics\/(d3d10|d3d11|webgpu)\//],
    ['recording', /graphics\/(remote|d3d8|seam)\//], ['cache', /layers\/cache|cellar/],
    ['engine, other', /modules\//]];

/** The share of a profile's time by place, and its costliest functions.
 * @param {any} profile @param {number} most */
export function placesOf({ nodes, samples, timeDeltas }, most){
    const byId = new Map(nodes.map((/** @type {any} */ node)=>[node.id, node.callFrame]));
    /** @type {Record<string, number>} */
    const places = {};
    /** @type {Record<string, number>} */
    const sites = {};
    let all = 0;
    samples.forEach((/** @type {number} */ id, /** @type {number} */ at)=>{
        const { functionName: name, url, lineNumber } = byId.get(id);
        if (name === '(idle)' || name === '(program)')
        {
            return;
        }
        const [place] = name === '(garbage collector)' ? ['garbage']
            : PLACES.find(([, of])=>of.test(url)) ?? ['built in'];
        const site = `${name || '(anonymous)'} ${url.split('/').at(-1)}:${lineNumber + 1}`;
        all += timeDeltas[at];
        places[place] = (places[place] ?? 0) + timeDeltas[at];
        sites[site] = (sites[site] ?? 0) + timeDeltas[at];
    });
    /** @param {Record<string, number>} of */
    const shares = of=>Object.entries(of).map(([name, time])=>
        /** @type {[string, number]} */ ([name, time / all])).sort(([, a], [, b])=>b - a);
    return { places: shares(places), sites: shares(sites).slice(0, most) };
}

/** One arm in this process. @param {string} arm @param {Record<string, number>} how */
async function measured(arm, { draws, bits, seconds, settle, sites }){
    await import('../../modules/cork/src/testing/workspace.preload.js');
    const { graphicsThread } = await import(
        '../../modules/core/src/host/graphics-thread.fixture.js');
    const { d3d11FramesProgram } = await import('../fixtures/d3d11-frames-program.mjs');
    const { startScene } = await import('../lib/garbage-scene.mjs');
    setInterval(()=>{}, 1 << 30);
    const { openWorker, thread } = graphicsThread({ frames: 'none' });
    const mark = await startScene({ step: { of: 'frames' }, openWorker,
        executable: d3d11FramesProgram({ frames: 0x7fffffff, draws, queries: 0, saves: 0,
            bits: /** @type {32 | 64} */ (bits) }),
        options: { graphics: { rust: arm === 'Rust' ? 'direct3d10' : 'opengl' } } });
    await sleep(settle * 1000);
    /** @type {number[]} */
    const costs = [];
    /** @param {number} ms */
    const window = async ms=>{
        const [from, began] = [mark(), await /** @type {any} */ (thread).cpuUsage()];
        await sleep(ms);
        const [to, ended] = [mark(), await /** @type {any} */ (thread).cpuUsage()];
        if (to.ended || to.steps - from.steps < 3)
        {
            throw new Error(`${arm}: ${to.steps - from.steps} frames in a window ${to.ended}`);
        }
        if (!new RegExp(`in ${arm}(:|$)`).test(to.drawnBy ?? ''))
        {
            throw new Error(`${arm} was asked for, and what draws is ${to.drawnBy || 'not said'}`);
        }
        return (ended.user + ended.system - began.user - began.system) / 1000
            / (to.steps - from.steps);
    };
    for (let at = 0; at < 3; at++)
    {
        costs.push(await window(seconds * 1000));
    }
    const profiler = await /** @type {any} */ (thread).startCpuProfile();
    await window(seconds * 1000);
    return { costs, ...placesOf(JSON.parse(await profiler.stop()), sites) };
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const how = { draws: number(argv, '--draws', 2000), bits: number(argv, '--bits', 32),
        seconds: number(argv, '--seconds', 6), settle: number(argv, '--settle', 12),
        sites: number(argv, '--sites', 0) };
    if (argv[0] === '--arm')
    {
        console.log(JSON.stringify(await measured(argv[1], how)));
        process.exit(0);
    }
    const runs = number(argv, '--runs', 3);
    console.log(`${how.draws} draws a frame, ${how.bits} bits, 3 windows of ${how.seconds} s `
        + `after ${how.settle} s; node ${process.versions.node}`);
    /** @type {Record<string, number[]>} */
    const all = { JavaScript: [], Rust: [] };
    for (let run = 0; run < runs; run++)
    {
        for (const arm of run % 2 ? [...ARMS].reverse() : ARMS)
        {
            const said = execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--arm',
                arm, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
            const { costs, places, sites } = JSON.parse(said.trim().split('\n').at(-1) ?? '');
            all[arm].push(...costs);
            /** @param {[string, number][]} of */
            const shares = of=>of.map(([name, share])=>`${name} ${(share * 100).toFixed(1)}%`);
            console.log(`${arm}: ${costs.map((/** @type {number} */ ms)=>ms.toFixed(2)).join(', ')
            } ms a frame; ${shares(places).join(', ')}`);
            shares(sites).forEach(site=>console.log(`    ${site}`));
        }
    }
    const [before, after] = ARMS.map(arm=>median(all[arm]));
    console.log(`median: JavaScript ${before.toFixed(2)} ms, Rust ${after.toFixed(2)} ms a frame, ${
        (before * 1000 / how.draws).toFixed(2)} and ${(after * 1000 / how.draws).toFixed(2)
    } us a draw`);
}
