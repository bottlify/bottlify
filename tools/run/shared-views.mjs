/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How many views over the run's shared memory the engine's thread makes a step of a program, and
 * how many it keeps and how many
 * it made to start, by who makes them. Each weighs in Safari as the whole memory it is over, so
 * one made at a call is no small object there. In node, over the garbage gate's programs
 * (`lib/endless-programs.mjs`); other threads' are not counted.
 *
 *     node tools/run/shared-views.mjs [SCENE ...] [--seconds 3] [--top 25] [--json]
 *
 * It is run again in a child with the counting imported before the engine. A scene that made no
 * step in its window is an error, not nought.
 */

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { isMain } from '../lib/common.mjs';

/** Views made on purpose in each window, which the count has to find. */
const KNOWN = 100;

/** Rows by weight, those under a hundredth of a step left out of the made.
 * @param {{ made: [string, number][], start: [string, number][], live: [string, number][],
 *     steps: number }} told
 * @param {number} top */
export function rowsOf({ made, start, live, steps }, top){
    if (!(steps > 0))
    {
        throw new Error('the program made no step in the window: nothing measured');
    }
    const sorted = (/** @type {[string, number][]} */ pairs)=>
        [...pairs].sort((a, b)=>b[1] - a[1]).slice(0, top);
    const sum = (/** @type {[string, number][]} */ pairs)=>pairs.reduce((all, [, n])=>all + n, 0);
    return { perStep: sum(made) / steps, started: sum(start), kept: sum(live),
        made: sorted(made).map(([site, n])=>({ site, perStep: n / steps }))
            .filter(row=>row.perStep >= 0.01),
        start: sorted(start).map(([site, n])=>({ site, made: n })),
        live: sorted(live).map(([site, n])=>({ site, kept: n })) };
}

/** @param {string} name @param {number} seconds */
async function measure(name, seconds){
    const { beginViews, endViews, liveViews, makeKnownViews } = await import('../fixtures/count-views.mjs');
    await import('../../modules/cork/src/testing/workspace.preload.js');
    const { sceneOf } = await import('../lib/endless-programs.mjs');
    const { startScene } = await import('../lib/garbage-scene.mjs');
    const { graphicsThread } = await import(
        '../../modules/core/src/host/graphics-thread.fixture.js');
    const { RATE } = await import('../fixtures/tone-program.mjs');
    const { graphics, heard, settle, ...scene } = sceneOf(name, RATE);
    void heard;
    beginViews();
    const mark = await startScene({ ...scene,
        openWorker: graphics ? graphicsThread({ frames: 'none' }).openWorker : undefined });
    await sleep(settle);
    const start = endViews();
    const from = mark();
    beginViews();
    makeKnownViews(KNOWN);
    await sleep(seconds * 1000);
    const made = endViews();
    const till = mark();
    const known = [...made].filter(([site])=>site.startsWith('makeKnownViews'));
    if (known.reduce((all, [, n])=>all + n, 0) !== KNOWN + 1)
    {
        throw new Error(`${JSON.stringify(known)} found of ${KNOWN} views made on purpose`);
    }
    known.forEach(([site])=>made.delete(site));
    if (till.ended)
    {
        throw new Error(`${name}: ${till.ended}`);
    }
    return { made: [...made], start: [...start], live: [...await liveViews()],
        steps: till.steps - from.steps };
}

if (isMain(import.meta.url))
{
    const args = process.argv.slice(2);
    const option = (/** @type {string} */ flag, /** @type {number} */ other)=>{
        const at = args.indexOf(flag);
        return at < 0 ? other : Number(args.splice(at, 2)[1]);
    };
    const [seconds, top] = [option('--seconds', 3), option('--top', 25)];
    if (args[0] === '--child')
    {
        // The exit waits for the whole answer to be taken: a pipe holds 64 KiB of it.
        process.stdout.write(JSON.stringify(await measure(args[1], seconds)) + '\n',
            ()=>process.exit(0));
        await new Promise(()=>{});
    }
    const json = args.includes('--json');
    const scenes = args.filter(arg=>!arg.startsWith('--'));
    for (const name of scenes.length > 0 ? scenes : ['frame-calls', 'load', 'files', 'gdi'])
    {
        const out = execFileSync(process.execPath, ['--expose-gc', '--import',
            new URL('../fixtures/count-views.mjs', import.meta.url).href,
            fileURLToPath(import.meta.url), '--child', name, '--seconds', String(seconds)],
        { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'inherit'] });
        const told = rowsOf(JSON.parse(out.trim().split('\n').at(-1) ?? ''), top);
        if (json)
        {
            console.log(JSON.stringify({ scene: name, ...told }));
            continue;
        }
        console.log(`${name}: ${told.perStep.toFixed(2)} views a step, ${told.started} to start `
            + `and settle, ${told.kept} kept`);
        told.made.forEach(({ site, perStep })=>
            console.log(`  ${perStep.toFixed(2)} a step  ${site}`));
        told.start.forEach(({ site, made })=>console.log(`  ${made} to start  ${site}`));
        told.live.forEach(({ site, kept })=>console.log(`  ${kept} kept  ${site}`));
    }
}
