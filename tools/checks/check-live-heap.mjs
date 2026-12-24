#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What one object of a level costs the heap of each thread for as long as the program holds
 * it: a Direct3D 9 program makes many (`d3d9-frames-program.mjs`), draws, and every thread's
 * live bytes are read after a full collection. Two counts of an object, and the difference by
 * one: what a run holds besides is in both. A cost past its limit fails; a limit is lowered
 * with the change that lowers the cost.
 *
 *     node tools/checks/check-live-heap.mjs
 */

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { LEVELS, framesProgram } from '../fixtures/d3d9-frames-program.mjs';
import { isMain } from '../lib/common.mjs';

const FEW = 100;
const MANY = 1100;
/**
 * Bytes an object: a texture with its levels' surfaces, each asked for and let go of. A third
 * over what is measured: a table keyed by objects doubles at a size of its own.
 */
const LIMITS = {
    texture: { engine: 20000, graphics: 8000 },
    'locked texture': { engine: 8000, graphics: 6500 },
    // The worker's own heap moves by more than a megabyte between two runs.
    shader: { engine: 5000, graphics: 5000 },
    'drawn shader': { engine: 5500, graphics: 20000 },
};

/**
 * One run: each thread's live bytes. `drawn` are shaders drawn with once, `locked` textures
 * filled through their own locks, no surface asked for.
 *
 * @param {number} textures @param {number} shaders @param {number} drawn
 * @param {number} locked
 */
async function held(textures, shaders, drawn, locked){
    await import('../../modules/cork/src/testing/workspace.preload.js');
    const { sampleHeaps, MAIN } = await import('../lib/node-heaps.mjs');
    const { createApp } = await import('../../modules/core/src/app.js');
    const { graphicsThread } = await import(
        '../../modules/core/src/host/graphics-thread.fixture.js');
    const { createFakeDevice } = await import(
        '../../modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js');
    const heaps = await sampleHeaps();
    const gpu = createFakeDevice({ workDone: true, quiet: true });
    setInterval(()=>gpu.finish(), 1);
    Object.assign(gpu.device, { queue: gpu.queue, features: new Set(),
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    const app = await createApp({ imagePath: 'C:\\level.exe', executable: framesProgram({
        frames: 0x7fffffff, draws: 10, queries: 0, textures, shaders, drawn, locked }),
    device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
        adapter: { vendor: 'fake', architecture: '', description: 'stand-in' },
        openWorker: graphicsThread({ frames: 'none' }).openWorker } });
    let ended = '';
    app.run({ maxTurns: Infinity }).then((/** @type {number} */ code)=>{
        ended = `it exited ${code}`;
    }, (/** @type {Error} */ e)=>{
        ended = e.message;
    });
    const presented = ()=>app.diagnostics().find((/** @type {any} */ layer)=>
        layer.name === 'graphics')?.metrics.worker?.received?.presented ?? 0;
    const from = performance.now();
    while (presented() < 30)
    {
        if (ended !== '' || performance.now() - from > 60000)
        {
            throw new Error(`not measured: ${ended || `${presented()} frames in a minute`}`);
        }
        await sleep(100);
    }
    const threads = Object.fromEntries((await heaps.live()).map(({ name, heap, buffers })=>
        [name === MAIN ? 'engine' : name.startsWith('fake-graphics-worker') ? 'graphics'
            : name, { heap, buffers }]));
    console.log(JSON.stringify(threads));
    process.exit(0);
}

/** @type {(...counts: number[]) => any}  as `held` */
const run = (textures, shaders, drawn = 0, locked = 0)=>JSON.parse(execFileSync(process.execPath,
    [fileURLToPath(import.meta.url), 'run',
        ...[textures, shaders, drawn, locked].map(String)],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }));

if (isMain(import.meta.url))
{
    const [mode, textures, shaders, drawn, locked] = process.argv.slice(2);
    if (mode === 'run')
    {
        await held(Number(textures), Number(shaders), Number(drawn ?? 0),
            Number(locked ?? 0));
    }
    const base = run(FEW, FEW);
    let failed = false;
    for (const [what, more] of /** @type {[keyof typeof LIMITS, any][]} */ ([
        ['texture', run(MANY, FEW)], ['locked texture', run(FEW, FEW, 0, MANY - FEW)],
        ['shader', run(FEW, MANY)],
        ['drawn shader', run(FEW, FEW, MANY - FEW)]]))
    {
        for (const thread of /** @type {const} */ (['engine', 'graphics']))
        {
            const cost = (/** @type {'heap' | 'buffers'} */ kind)=>
                Math.round((more[thread][kind] - base[thread][kind]) / (MANY - FEW));
            const limit = LIMITS[what][thread];
            const past = !(cost('heap') <= limit);
            failed ||= past;
            console.log(`${what} on the ${thread} thread: ${cost('heap')} bytes of heap, `
                + `${cost('buffers')} of buffers`
                + (what.endsWith('texture') ? `, ${LEVELS} levels` : '')
                + (past ? ` - past its limit, ${limit}` : ''));
        }
    }
    process.exitCode = failed ? 1 : 0;
}
