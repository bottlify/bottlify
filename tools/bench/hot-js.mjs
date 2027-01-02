#!/usr/bin/env node
/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How much of each hot thread is still our JavaScript: endless programs of ours
 * (`lib/endless-programs.mjs`) in node, every thread under V8's profiler once it has settled, and
 * what its time was made of (`lib/thread-time.mjs`).
 *
 *     node tools/bench/hot-js.mjs [scene...] [--seconds 8] [--most 25] [--save DIR]
 *
 * With no scene: d3d9-level, d3d11, gl, sound-heard. Each runs in a process of its own. A row a
 * thread, then its functions, the costliest first, until they are 95 % of its JavaScript.
 *
 * The GPU, the disk and the sound card are stand-ins here: what the browser's calls cost is not
 * measured, and is read from a run in Chrome (`game.mjs --cpu-profile`, then
 * `read/thread-time.mjs --work`), as is a game.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import threads from 'node:worker_threads';
import { isMain, number, option } from '../lib/common.mjs';
import { describeWork, threadTime, workOf } from '../lib/thread-time.mjs';
import { MAIN, kindOf } from '../lib/thread-kinds.mjs';

const SCENES = ['d3d9-level', 'd3d11', 'gl', 'sound-heard'];

/** One scene in this process: each thread's profile, by its name.
 * @param {string} name @param {number} seconds */
async function profiled(name, seconds){
    /** @type {{ name: string, worker: any }[]} */
    const workers = [];
    const Worker = threads.Worker;
    threads.Worker = class extends Worker {
        /** @param {any} file @param {any} [options] */
        constructor(file, options){
            super(file, options);
            const one = { name: options?.name || String(file).replace(/^.*\//, ''), worker: this };
            workers.push(one);
            this.once('exit', ()=>void workers.splice(workers.indexOf(one), 1));
        }
    };
    syncBuiltinESMExports();
    await import('../../modules/cork/src/testing/workspace.preload.js');
    const { graphicsThread } = await import(
        '../../modules/core/src/host/graphics-thread.fixture.js');
    const { RATE } = await import('../fixtures/tone-program.mjs');
    const { listen } = await import('../lib/audio-thread.mjs');
    const { sceneOf } = await import('../lib/endless-programs.mjs');
    const { startScene } = await import('../lib/garbage-scene.mjs');
    // Cellar holds a node thread by a timer of this length while it sleeps.
    setInterval(()=>{}, 1 << 30);
    const { graphics, heard, settle, ...scene } = sceneOf(name, RATE);
    const mark = await startScene({ ...scene,
        openWorker: graphics ? graphicsThread({ frames: 'none' }).openWorker : undefined,
        listen: heard ? output=>listen(output, { rate: RATE, burst: 8 }) : undefined });
    // Twice as long as garbage is waited for: what runs first runs in V8's interpreter.
    await sleep(settle * 2);
    const { Session } = await import('node:inspector/promises');
    const session = new Session();
    session.connect();
    await session.post('Profiler.enable');
    await session.post('Profiler.setSamplingInterval', { interval: 500 });
    const followed = await Promise.all(workers.map(async one=>({ name: one.name,
        profile: await one.worker.startCpuProfile() })));
    await session.post('Profiler.start');
    const from = mark();
    await sleep(seconds * 1000);
    const to = mark();
    const { profile } = await session.post('Profiler.stop');
    if (to.ended || to.steps === from.steps)
    {
        throw new Error(`${name} is not measured: ${to.ended || 'it made no step'}`);
    }
    return { steps: to.steps - from.steps, ms: to.at - from.at,
        profiles: [{ name: MAIN, profile }, ...(await Promise.all(followed.map(async one=>({
            name: one.name, profile: await stopped(one.profile) })))).filter(one=>one.profile)] };
}

/** A thread's profile; null of one that ended meanwhile, as the compiler ahead does with no work.
 * @param {{ stop: () => Promise<string> }} profile @returns {Promise<any>} */
async function stopped(profile){
    try
    {
        return JSON.parse(await profile.stop());
    }
    catch (e){
        if (/** @type {any} */ (e).code !== 'ERR_WORKER_NOT_RUNNING')
        {
            throw e;
        }
        return null;
    }
}

/** A thread's share of our JavaScript and the rest, a row of a table.
 * @param {string} scene @param {string} thread @param {any} profile */
function rowOf(scene, thread, profile){
    const { kinds } = threadTime(profile);
    const { parts } = workOf(profile);
    const all = Object.values(kinds).reduce((sum, ms)=>sum + ms, 0);
    /** @param {number} ms */
    const share = ms=>`${(100 * ms / all).toFixed(1)}`.padStart(6);
    return `${scene.padEnd(12)} ${thread.padEnd(11)}${[parts.ours, parts.wasm, parts.crossing,
        parts.api, kinds.gc, kinds.asleep + kinds.idle, kinds.spin,
        parts.native + parts.standIn + parts.unknown].map(share).join(' ')}`;
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const seconds = number(argv, '--seconds', 8);
    const most = number(argv, '--most', 25);
    const save = option(argv, '--save');
    const scenes = argv.filter((given, at)=>!given.startsWith('--')
        && !/^--(seconds|most|save|one)$/.test(argv[at - 1] ?? ''));
    const one = option(argv, '--one');
    if (one !== undefined)
    {
        const { steps, ms, profiles } = await profiled(one, seconds);
        if (save !== undefined)
        {
            mkdirSync(save, { recursive: true });
            profiles.forEach(({ name, profile }, at)=>writeFileSync(
                join(save, `${one}-${at}-${kindOf(name)}.cpuprofile`), JSON.stringify(profile)));
        }
        // A translator with nothing to do tells nothing.
        const told = profiles.filter(({ profile })=>{
            const { kinds } = threadTime(profile);
            return kinds.work + kinds.gc + kinds.spin > 0.005 * ms;
        });
        console.log(JSON.stringify({ steps, ms,
            rows: told.map(({ name, profile })=>rowOf(one, kindOf(name), profile)),
            lists: told.map(({ name, profile })=>[`${one}, ${kindOf(name)}: ${
                describeWork(profile, most)[0]}`, ...describeWork(profile, most).slice(1)]) }));
        process.exit(0);
    }
    /** @type {string[]} */
    const rows = [];
    /** @type {string[][]} */
    const lists = [];
    for (const scene of scenes.length > 0 ? scenes : SCENES)
    {
        const ran = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--one', scene,
            '--seconds', String(seconds), '--most', String(most),
            ...save === undefined ? [] : ['--save', save]], { encoding: 'utf8',
            maxBuffer: 1 << 28 });
        if (ran.status !== 0)
        {
            const why = /^\w*Error: (.*)$/m.exec(ran.stderr)?.[1] ?? `it ended with ${ran.status}`;
            rows.push(`${scene.padEnd(12)} not measured: ${why}`);
            process.exitCode = 1;
            continue;
        }
        const said = JSON.parse(ran.stdout.trim().split('\n').at(-1) ?? '');
        rows.push(...said.rows);
        lists.push(...said.lists);
        console.error(`${scene}: ${said.steps} steps in ${(said.ms / 1000).toFixed(1)} s`);
    }
    console.log('% of a thread\'s time          ours   wasm  cross    api     gc  sleep   spin'
        + '  other');
    rows.forEach(row=>console.log(row));
    lists.forEach(list=>console.log(`\n${list.join('\n')}`));
}
