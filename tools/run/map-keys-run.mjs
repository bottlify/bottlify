/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A scene of the garbage gate run for the counter of keys (`map-keys.mjs`), which is loaded in
 * each of its threads: the steps it made while they counted, and keys put into a Map and taken
 * out on purpose, that a counter which sees nothing is found out.
 *
 *     node --import ./map-keys.preload.mjs tools/run/map-keys-run.mjs <scenario>
 */

import { setTimeout as sleep } from 'node:timers/promises';
import '../../modules/cork/src/testing/workspace.preload.js';
import { graphicsThread } from '../../modules/core/src/host/graphics-thread.fixture.js';
import { RATE } from '../fixtures/tone-program.mjs';
import { listen } from '../lib/audio-thread.mjs';
import { sceneOf } from '../lib/endless-programs.mjs';
import { startScene } from '../lib/garbage-scene.mjs';

const { MAP_KEYS_FROM, MAP_KEYS_UNTIL, MAP_KEYS_KNOWN } = process.env;
const { graphics, heard, ...scene } = sceneOf(process.argv[2],
    new URL('../../modules/cork/src/runtime/translator.worker.js', import.meta.url).href, RATE);
const mark = await startScene({ ...scene,
    openWorker: graphics ? graphicsThread({ frames: 'none' }).openWorker : undefined,
    listen: heard ? output=>listen(output, { rate: RATE, burst: 8 }) : undefined });
const untilThen = (/** @type {string | undefined} */ at)=>
    sleep(Math.max(0, Number(at) - Date.now()));

/** @param {Map<number, number>} into @param {number} count */
function churnKnown(into, count){
    for (let n = 0; n < count; n++)
    {
        into.set(n, n);
        into.delete(n);
    }
}

// Taken outside what is counted: a layer's figures fill maps of their own.
await untilThen(String(Number(MAP_KEYS_FROM) - 300));
const before = await mark();
await untilThen(MAP_KEYS_FROM);
churnKnown(new Map(), Number(MAP_KEYS_KNOWN));
await untilThen(MAP_KEYS_UNTIL);
const after = await mark();
// The threads tell at their first look after it.
await sleep(1000);
const share = (Number(MAP_KEYS_UNTIL) - Number(MAP_KEYS_FROM)) / (after.at - before.at);
console.log(JSON.stringify({ steps: (after.steps - before.steps) * share, ended: after.ended }));
process.exit(0);
