#!/usr/bin/env node
/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every endless program of ours (`lib/endless-programs.mjs`) still runs: each in a process of its
 * own, in node, on the stand-in GPU and its graphics thread, for some seconds, or for as long as it
 * takes to settle where that is more. One that stops or makes no step fails the gate. Nothing is
 * measured: what a merge broke is found in a minute, where the gates that weigh these take many.
 *
 *     node tools/gates/scenes-run.mjs [scene...] [--seconds 4] [--jobs 4]
 */

import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isMain, number, option } from '../lib/common.mjs';
import { ENDLESS, sceneOf } from '../lib/endless-programs.mjs';

/** What a scene is given to make its first step in, and to end by itself once it is told. */
const START_MS = 30_000;

/** One scene in this process: how many steps it made. @param {string} name @param {number} seconds */
async function ran(name, seconds){
    await import('../../modules/cork/src/testing/workspace.preload.js');
    const { graphicsThread } = await import(
        '../../modules/core/src/host/graphics-thread.fixture.js');
    const { RATE } = await import('../fixtures/tone-program.mjs');
    const { listen } = await import('../lib/audio-thread.mjs');
    const { startScene } = await import('../lib/garbage-scene.mjs');
    // Cellar holds a node thread by a timer of this length while it sleeps.
    setInterval(()=>{}, 1 << 30);
    const { graphics, heard, settle, ...scene } = sceneOf(name, RATE);
    const mark = await startScene({ ...scene,
        openWorker: graphics ? graphicsThread({ frames: 'none' }).openWorker : undefined,
        listen: heard ? output=>listen(output, { rate: RATE, burst: 8 }) : undefined });
    const until = performance.now() + START_MS;
    let first = mark();
    // One of high addresses is not where it has to be before its device is made.
    while ((first.ended === '' ? first.steps === 0 : / lies at 0,/.test(first.ended))
        && performance.now() < until)
    {
        await sleep(50);
        first = mark();
    }
    await sleep(Math.max(seconds * 1000, settle));
    const last = mark();
    if (last.ended !== '' || last.steps <= first.steps)
    {
        throw new Error(last.ended || `no step after ${last.steps} of them`);
    }
    return Math.round(last.steps);
}

/**
 * A scene in a process of its own: how it ended.
 *
 * @param {string} name @param {number} seconds
 * @returns {Promise<{ name: string, good: boolean, said: string }>}
 */
const apart = (name, seconds)=>new Promise(resolve=>{
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--one', name,
        '--seconds', String(seconds)], { stdio: ['ignore', 'pipe', 'pipe'],
        timeout: START_MS + seconds * 1000 + 30_000 });
    let out = '';
    let errors = '';
    child.stdout.setEncoding('utf8').on('data', text=>void (out += text));
    child.stderr.setEncoding('utf8').on('data', text=>void (errors += text));
    child.on('close', (code, signal)=>{
        const steps = /^ran (\d+)$/m.exec(out)?.[1];
        const good = code === 0 && steps !== undefined;
        resolve({ name, good, said: good ? `${steps} steps`
            : /^\w*Error: (.*)$/m.exec(errors)?.[1] ?? `ended with ${signal ?? code}` });
    });
});

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const seconds = number(argv, '--seconds', 4);
    const one = option(argv, '--one');
    if (one !== undefined)
    {
        console.log(`ran ${await ran(one, seconds)}`);
        process.exit(0);
    }
    const asked = argv.filter((given, at)=>!given.startsWith('--')
        && !/^--(seconds|jobs)$/.test(argv[at - 1] ?? ''));
    const unknown = asked.filter(name=>!(name in ENDLESS));
    if (unknown.length > 0)
    {
        console.error(`no such scene: ${unknown.join(', ')}; there are ${
            Object.keys(ENDLESS).join(', ')}`);
        process.exit(2);
    }
    const left = asked.length > 0 ? asked : Object.keys(ENDLESS);
    const all = left.length;
    const began = performance.now();
    /** @type {string[]} */
    const bad = [];
    await Promise.all(Array.from({ length: number(argv, '--jobs', 4) }, async()=>{
        for (let name = left.shift(); name !== undefined; name = left.shift())
        {
            const { good, said } = await apart(name, seconds);
            good || bad.push(name);
            console.log(`${good ? 'ok ' : 'RED'} ${name.padEnd(18)} ${said}`);
        }
    }));
    console.log(`${all} scenes, ${bad.length} red${bad.length > 0 ? ` (${bad.join(', ')})` : ''}, ${
        ((performance.now() - began) / 1000).toFixed(0)} s`);
    process.exitCode = bad.length > 0 ? 1 : 0;
}
