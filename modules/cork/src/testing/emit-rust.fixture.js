/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What the gates of the Rust emitter inside the JavaScript one share: the option sets as a batch
 * is given them, and the emitter's room. */

import assert from 'node:assert/strict';
import { OPTIONS, RUN_OPTIONS } from '../../../../tools/lib/emit-corpus.mjs';
import { PLACE_BYTES } from '../emit-rust.js';
import { FrameFallback } from '../emit/region.js';
import { flatLayout, inRun, ownLayout, PAGE, placedLayout, sharedLayout }
    from '../runtime/layout.js';

const RAM = 16 << 20;
/** Of the regions of an option set, the share the Rust is known to take. */
export const LEAST = 0.3;

/** A process of one executor, as a game's: placed, its state in its own range. */
export const ALONE = [0, FrameFallback.TABLE, FrameFallback.STACK, FrameFallback.FIXED]
    .map(frameFallback=>({ ...RUN_OPTIONS[0], frameFallback, placed: true, alone: true }));
/** After its first fault on a closed page: every read is tested. */
const READS_CHECKED = [RUN_OPTIONS[2], ...ALONE].map(set=>({ ...set, checkReads: true }));
/** Several executors, their code flat and by the frame table; and a watch kept of what is
 * written, which a run of one has. */
const SEVERAL = [0, FrameFallback.TABLE].map(frameFallback=>({ ...RUN_OPTIONS[2], frameFallback,
    processors: 3, atomic: true }));
const WATCHED = [OPTIONS[1], ALONE[0]].map(set=>({ ...set, watchWrites: true }));
export const RUNS = [...RUN_OPTIONS, ...ALONE, ...READS_CHECKED, ...SEVERAL, ...WATCHED];
export const SETS = /** @type {any[]} */ ([...OPTIONS, ...RUNS]);

/** What a set of the corpus's options is to a batch: its layout and its translator's options.
 * @param {any} set */
export function batchOptions({ run, placed, alone, processors = 1, frameFallback = 0,
    checked = true, hostFeatures, ...options })
{
    const own = run === undefined ? ownLayout({ ramSize: RAM, processors, ramBase: PAGE })
        : ownLayout({ ramSize: RAM, processors, ramBase: 0, stateAt: RAM });
    const flat = run === undefined ? own : flatLayout(inRun(own, run));
    const layout = placed ? placedLayout(alone ? flat : sharedLayout(flat)) : flat;
    assert.equal(layout.placed === true, placed === true);
    return { layout, features: hostFeatures,
        options: { ...options, flat: run !== undefined }, job: { frameFallback, checked } };
}

const pages = Math.ceil(PLACE_BYTES / 65536) + 1;
/** The emitter's room, from 1024 on. */
export const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
