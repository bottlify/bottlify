/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One scenario of the garbage gate (`check-garbage.mjs`) in node: a program that runs one path
 * of the engine for ever (`lib/garbage-scene.mjs`), left to settle, then three windows under V8's
 * sampling heap profiler on every thread. Prints, a thread, each window's steps and its sites
 * with the bytes of objects, or of boxed numbers.
 *
 * Run with `--import ./tools/lib/shipped-form.mjs`, as the gate does, it measures the code a
 * player has.
 *
 *     node tools/checks/garbage-run.mjs <scenario> objects|numbers [times longer]
 *     node --import ./tools/fixtures/count-sleeps.mjs tools/checks/garbage-run.mjs <scenario> sleeps
 *
 * The last weighs nothing: each thread's sleeps on its event loop, by the same windows.
 */

import { setTimeout as sleep } from 'node:timers/promises';
import '../../modules/cork/src/testing/workspace.preload.js';
import { graphicsThread } from '../../modules/core/src/host/graphics-thread.fixture.js';
import { RATE } from '../fixtures/tone-program.mjs';
import { listen } from '../lib/audio-thread.mjs';
import { sceneOf } from '../lib/endless-programs.mjs';
import { makeKnown, startScene } from '../lib/garbage-scene.mjs';
import { sampleHeaps } from '../lib/node-heaps.mjs';
import { kindOf } from '../lib/thread-kinds.mjs';
import { INTERVAL } from './check-garbage.mjs';
import { measureWindows, orders, sleepWindows } from './garbage-windows.mjs';

const { name, what, longer } = orders(process.argv.slice(2));
const { graphics, heard, settle, ...scene } = sceneOf(name, RATE);
const heaps = what === 'sleeps' ? null : await sampleHeaps({ interval: INTERVAL,
    // One out of work is let go of seconds into a run, and makes nothing by then.
    mayEnd: thread=>kindOf(thread) === 'translator' });
// Cellar holds a node thread by a timer of this length while it sleeps, made and cleared at
// every wait: one that stays keeps node's queue of timer lists as it is.
setInterval(()=>{}, 1 << 30);
const mark = await startScene({ ...scene,
    openWorker: graphics ? graphicsThread({ frames: 'none' }).openWorker : undefined,
    listen: heard ? output=>listen(output, { rate: RATE, burst: 8 }) : undefined });
await sleep(settle);
const threads = heaps === null ? await sleepWindows({ mark,
    counts: (await import('../fixtures/count-sleeps.mjs')).sleepsNow }, { longer })
    : await measureWindows({ mark, known: makeKnown, word: 8, begin: heaps.begin,
        end: async()=>(await heaps.end()).map(one=>({ kind: kindOf(one.name),
            profile: one.profile })) }, { what: /** @type {'objects' | 'numbers'} */ (what), longer });
console.log(JSON.stringify(threads));
process.exit(0);
