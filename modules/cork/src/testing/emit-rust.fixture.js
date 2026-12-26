/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What the gates of the Rust emitter inside the JavaScript one share: the option sets as a batch
 * is given them, and the emitter's room. */

import assert from 'node:assert/strict';
import { HOST, OPTIONS, RUN_OPTIONS } from '../../../../tools/lib/emit-corpus.mjs';
import { PLACE_BYTES } from '../emit-rust.js';
import { FrameFallback } from '../emit/module-options.js';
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
/** Several executors, their code flat and by the frame table, placed as a game's too;
 * and a watch kept of what is written, which a run of one has. */
const SEVERAL = [false, true].flatMap(placed=>[0, FrameFallback.TABLE].map(frameFallback=>({
    ...RUN_OPTIONS[2], frameFallback, placed, processors: 3, atomic: true })));
const WATCHED = [OPTIONS[1], ALONE[0]].map(set=>({ ...set, watchWrites: true }));
/** After a frame with a closed page was met; after windows of several accesses failed often. */
const FRAMES = [
    { ...ALONE[1], frameFallback: FrameFallback.TABLE | FrameFallback.CLOSED },
    { ...ALONE[2], frameFallback: FrameFallback.STACK | FrameFallback.CLOSED, checkReads: true },
    { ...ALONE[1], ownWindows: true },
];
/** Every transfer between regions told of, as a run under observation has it. */
const OBSERVED = [RUN_OPTIONS[0], ALONE[0]].map(set=>({ ...set, checkTransfers: true }));
/** Classes of instructions left to the interpreter, one and all. */
const LEAVING = [['sse'], ['x87', 'mmx', 'sse']].map(leaveOut=>({ ...ALONE[0], leaveOut }));
export const RUNS = [...RUN_OPTIONS, ...ALONE, ...READS_CHECKED, ...SEVERAL, ...WATCHED,
    ...FRAMES, ...OBSERVED, ...LEAVING];
/** The same on a phone's or a Mac's processor, whose page flags lie at a whole megabyte where
 * the memory is a frame short of one: the address is then joined to the index. */
const ARM = [OPTIONS[1], RUN_OPTIONS[0], RUN_OPTIONS[1], ALONE[0]].map(options=>({ ...options,
    ramSize: RAM - PAGE, hostFeatures: { ...HOST, armHost: true, defaultNaNNegative: false } }));
/** Nothing relaxed, on hosts whose own NaN is the processor's and is not. */
const PRECISE = [OPTIONS[1], RUN_OPTIONS[0], RUN_OPTIONS[1], ALONE[0], SEVERAL[0]].map((set, k)=>
    ({ ...set, precise: true, hostFeatures: { ...HOST, defaultNaNNegative: k % 2 === 0 } }));
export const SETS = /** @type {any[]} */ ([...OPTIONS, ...RUNS, ...ARM, ...PRECISE]);

/** What a set of the corpus's options is to a batch: its layout and its translator's options.
 * @param {any} set */
export function batchOptions({ run, placed, alone, processors = 1, frameFallback = 0, ramSize = RAM,
    checked = true, ownWindows = false, hostFeatures, ...options })
{
    const own = run === undefined ? ownLayout({ ramSize, processors, ramBase: PAGE })
        : ownLayout({ ramSize, processors, ramBase: 0, stateAt: ramSize });
    const flat = run === undefined ? own : flatLayout(inRun(own, run));
    const layout = placed ? placedLayout(alone ? flat : sharedLayout(flat)) : flat;
    assert.equal(layout.placed === true, placed === true);
    return { layout, features: hostFeatures,
        options: { ...options, flat: run !== undefined },
        job: { frameFallback, checked, ownWindows } };
}

const pages = Math.ceil(PLACE_BYTES / 65536) + 1;
/** The emitter's room, from 1024 on. */
export const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
