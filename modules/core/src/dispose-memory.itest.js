/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run's memory goes once its app is disposed: nothing of the engine holds it
 * past the run. A registry a module kept (a thread's held registers, a texture's
 * held bytes), or a table a translation left, held every run's memory for the life of
 * the process - a page that started a second program kept the first's. A page that keeps
 * the app itself holds none of it either.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createApp } from './app.js';
import { createApp as createPackaged } from './index.js';
import { GUEST_KEY } from './system/buffers.js';
import { releaseWorkspace } from '../../cork/src/emit/workspace.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { d3d8FramesProgram } from '../../../tools/fixtures/d3d8-frames-program.mjs';
import { framesProgram } from '../../../tools/fixtures/d3d9-frames-program.mjs';
import { gdiFramesProgram } from '../../../tools/fixtures/gdi-frames-program.mjs';
import { glFramesProgram } from '../../../tools/fixtures/gl-frames-program.mjs';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

// The tests' own workspace (`workspace.preload.js`) would stand in for each run's.
releaseWorkspace();

const FRAMES = 40;
const exits = ()=>buildExe({ imports: { 'KERNEL32.dll': ['ExitProcess'] },
    code: ({ iat })=>[0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess'))] });
/**
 * Programs whose paths each have scratch of their own; those that draw run code enough to be
 * translated on this thread. One that never ends is stopped; `held` is the package's own app,
 * kept past its end.
 * @type {Record<string, { program: () => Uint8Array, draws?: boolean, stopped?: boolean,
 *     held?: boolean }>}
 */
const PROGRAMS = {
    'that only exits': { program: exits },
    'whose app the page keeps': { program: exits, held: true },
    'of GDI': { program: gdiFramesProgram, draws: true, stopped: true },
    'of OpenGL': { program: ()=>glFramesProgram({ frames: FRAMES, draws: 50, stream: true }),
        draws: true },
    'of Direct3D 8': { program: ()=>d3d8FramesProgram({ frames: FRAMES, draws: 50 }), draws: true },
    'of Direct3D 9': { program: ()=>framesProgram({ frames: FRAMES, draws: 50, queries: 0 }),
        draws: true },
};

/** @param {() => Uint8Array} program @param {boolean} draws @param {boolean} stopped
 * @param {boolean} held */
async function played(program, draws, stopped, held){
    const gpu = draws ? createFakeDevice({ quiet: true }) : null;
    if (gpu)
    {
        Object.assign(gpu.device, { features: new Set(),
            createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    }
    const create = held ? createPackaged : createApp;
    const app = await create({ executable: program(), imagePath: 'C:\\App\\quiet.exe',
        ...(held ? { host: 'thread' } : {}),
        ...(gpu ? { device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
            canvas: gpu.canvas,
            adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' } } } : {}) });
    const run = app.run({ timeoutMs: 60_000 });
    if (stopped)
    {
        setTimeout(()=>app.stop(), 1500);
        await assert.rejects(run, (/** @type {any} */ e)=>e.reason === 'stopped');
    }
    else
    {
        await run;
    }
    await app.dispose();
    return held ? app : null;
}

for (const [name, { program, draws = false, stopped = false, held = false }]
    of Object.entries(PROGRAMS))
{
    test(`the memory of a disposed app is collected: a program ${name}`, { timeout: 120_000 },
        async()=>{
            setFlagsFromString('--expose-gc');
            const collect = /** @type {() => void} */ (runInNewContext('gc'));
            let made = 0;
            let gone = 0;
            const watched = new FinalizationRegistry(()=>{
                gone++;
            });
            const was = /** @type {any} */ (globalThis)[GUEST_KEY];
            /** @type {any} */ (globalThis)[GUEST_KEY] = {
                mark: (/** @type {object} */ memory)=>{
                    made += 2;
                    watched.register(memory, null);
                    watched.register(/** @type {any} */ (memory).buffer, null);
                } };
            try
            {
                const kept = await played(program, draws, stopped, held);
                const left = ()=>made - gone;
                for (let tries = 0; tries < 50 && left() > 0; tries++)
                {
                    collect();
                    await new Promise(resolve=>setTimeout(resolve, 20));
                }
                assert.ok(made > 0, 'the run\'s memory was seen made');
                assert.equal(gone, made, 'every memory of the run collected');
                assert.equal(kept !== null, held);
            }
            finally
            {
                /** @type {any} */ (globalThis)[GUEST_KEY] = was;
            }
        });
}
