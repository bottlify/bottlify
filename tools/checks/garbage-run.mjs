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
 * player has; the places are told by the sources' lines all the same.
 *
 *     node tools/checks/garbage-run.mjs <scenario> objects|numbers [times longer]
 */

import { setTimeout as sleep } from 'node:timers/promises';
import '../../modules/cork/src/testing/workspace.preload.js';
import { graphicsThread } from '../../modules/core/src/host/graphics-thread.fixture.js';
import { RATE } from '../fixtures/tone-program.mjs';
import { listen } from '../lib/audio-thread.mjs';
import { sceneOf } from '../lib/endless-programs.mjs';
import { makeKnown, startScene } from '../lib/garbage-scene.mjs';
import { MAIN, sampleHeaps } from '../lib/node-heaps.mjs';
import { SHIPPED_HERE, isShipped, sourceLine } from '../lib/shipped-form.mjs';
import { INTERVAL } from './check-garbage.mjs';
import { measureWindows, orders } from './garbage-windows.mjs';

/** A thread by what it does. @param {string} name */
const kindOf = name=>(name === MAIN ? 'engine' : name.startsWith('executor') ? 'executor'
    : name.startsWith('fake-graphics-worker') ? 'graphics'
        : name.startsWith('translator') ? 'translator' : name);

/** A profile's places by the lines of the sources. @param {any} node */
function toSources(node){
    const { callFrame: at } = node;
    if (SHIPPED_HERE && isShipped(at.url) && at.lineNumber >= 0)
    {
        at.lineNumber = sourceLine(at.url, at.lineNumber, at.columnNumber);
    }
    node.children.forEach(toSources);
}

const { name, what, longer } = orders(process.argv.slice(2));
const { graphics, heard, settle, ...scene } = sceneOf(name,
    new URL('../../modules/cork/src/runtime/translator.worker.js', import.meta.url).href, RATE);
const heaps = await sampleHeaps({ interval: INTERVAL });
// Cellar holds a node thread by a timer of this length while it sleeps, made and cleared at
// every wait: one that stays keeps node's queue of timer lists as it is.
setInterval(()=>{}, 1 << 30);
const mark = await startScene({ ...scene,
    openWorker: graphics ? graphicsThread({ frames: 'none' }).openWorker : undefined,
    listen: heard ? output=>listen(output, { rate: RATE, burst: 8 }) : undefined });
await sleep(settle);
const threads = await measureWindows({ mark, known: makeKnown, word: 8, begin: heaps.begin,
    end: async()=>(await heaps.end()).map(one=>{
        toSources(one.profile.head);
        return { kind: kindOf(one.name), profile: one.profile };
    }) }, { what, longer });
console.log(JSON.stringify(threads));
process.exit(0);
