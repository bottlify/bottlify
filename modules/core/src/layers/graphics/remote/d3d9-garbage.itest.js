/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a Direct3D 9 frame leaves for the collector on each side of the graphics worker's
 * command path, measured by `tools/bench/d3d9-ring-draws.mjs` (V8's sampling heap
 * profiler, garbage included, the fake GPU's own left out): the engine's thread records
 * the device's command ring and ships it, the worker plays it. Sites that once allocated
 * at every draw or run are held under a sample's noise; each side's total under a bound
 * above what the tree makes now and below what it made before.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { garbageOf, garbageSitesOf } from './ring-garbage.fixture.js';

const BENCH = fileURLToPath(new URL('../../../../../../tools/bench/d3d9-ring-draws.mjs',
    import.meta.url));

/** The engine's KB a frame of 600 draws, at most, its write watch on: 6 to 7 now, and
 * 30 in a run in six whose compiler kept its numbers on the heap. */
const ENGINE_KB = 40;

/** The renderer a package has, in Rust. The frames before the bench measures are thirty: until
 * then an arena more comes into use now and then, whose records are made once and kept. */
const WARM = ['--rust', '--warm', '30', '--frames', '78'];

/** The worker's: 15 to 16 KB on b0f9c427e1, 12 to 13 now. */
const WORKER_KB = 18;

const REALTIME = process.env.BOTTLIFY_REALTIME === '1';
const ALONE = 'runs alone, where nothing else takes the processor: npm run test:realtime';

/**
 * Sites a frame once allocated at, at every draw or run, and the most KB each makes a frame now.
 * The bench rounds a site's bytes to whole KB, and one sample alone reads as 1, so a site that
 * makes nothing is held at 3.
 * @type {Record<'worker' | 'engine', [RegExp, number][]>}
 */
const CUT = {
    engine: [[/^make commands\.js/, 3], [/drawnStreams /, 3], [/commandObjects /, 4],
        [/unwrap replay\.js/, 3], [/shipPending /, 3], [/namedRange /, 3],
        [/keep drawn\.js/, 3], [/scanIndices /, 3], [/lendWhole /, 3]],
    worker: [[/(draw|replay|writeBuffer|mergeDirty|stageColor|temporary|bindings) adapter\.mjs/, 3],
        [/ pass-adapter\.mjs/, 3], [/ kept-commands\.mjs/, 3], [/ renamed-buffers\.mjs/, 3],
        [/(write|binding|surface) image-adapter\.mjs/, 3], [/putBytes /, 3], [/overTaken /, 3],
        [/takenView /, 3], [/copyOf in-place/, 3], [/writtenSpans /, 8], [/value wire\.js/, 3],
        [/^make commands\.js/, 3], [/^play replay\.js/, 3]],
};

/** @param {string} side @param {string} site */
const mostOf = (side, site)=>CUT[/** @type {'worker' | 'engine'} */ (side)]
    .find(([pattern])=>pattern.test(site))?.[1] ?? Infinity;

test('a Direct3D 9 frame leaves under a bound of garbage on each side of the graphics worker\'s'
    + ' command path', { skip: REALTIME ? false : ALONE }, ()=>{
    const total = garbageOf(BENCH, ['--runs', '1', ...WARM]);
    assert.ok(total.engine <= ENGINE_KB,
        `the engine made ${total.engine} KB a frame, past ${ENGINE_KB}`);
    assert.ok(total.worker <= WORKER_KB,
        `the worker made ${total.worker} KB a frame, past ${WORKER_KB}`);
    for (const { side, site, kb } of garbageSitesOf(BENCH, ['--runs', '1', ...WARM]))
    {
        const most = mostOf(side, site);
        assert.ok(kb <= most, `${side} ${site}: ${kb} KB a frame, ${most} at most`);
    }
});

/** The worker's KB a frame with forty cases of a draw through one shader and one fixed stage, or
 * none: 21 to 23 now. */
const CASES_KB = 30;

const PLAIN = ['--rust', '--runs', '1', '--warm', '25', '--frames', '50'];
const CASES = [...PLAIN, '--cases', '40'];

test('a frame of fixed-function and half-shaded draws fills its blocks with nothing made for'
    + ' each', { skip: REALTIME ? false : ALONE }, ()=>{
    const total = garbageOf(BENCH, CASES);
    assert.ok(total.worker <= CASES_KB,
        `the worker made ${total.worker} KB a frame, past ${CASES_KB}`);
    // Each case is a draw or two past the frame's others.
    const plain = garbageOf(BENCH, PLAIN);
    assert.ok(total.drawn >= plain.drawn + 40, `such draws were made: ${total.drawn} a frame,`
        + ` ${plain.drawn} without them`);
    for (const { side, site, kb } of garbageSitesOf(BENCH, CASES))
    {
        assert.ok(kb <= mostOf(side, site), `${side} ${site}: ${kb} KB a frame`);
    }
});

test('a draw with a depth bias keeps no fraction of it on the heap, whatever compiles it',
    { skip: REALTIME ? false : ALONE }, ()=>{
        // Compiled by neither optimizer: those hide such a number here, and not in a game's draw.
        const sites = garbageSitesOf(BENCH, [...PLAIN, '--decals'],
            ['--no-turbofan', '--no-maglev']);
        const made = sites.filter(({ side, site })=>side === 'worker'
            && /^(pipeline|draw|wantedAre) adapter\.mjs/.test(site));
        assert.deepEqual(made.filter(({ kb })=>kb > 3), []);
    });

test('a frame of buffers filled between its draws is sent in no more parts than JavaScript\'s',
    { skip: REALTIME ? false : ALONE }, ()=>{
        const args = ['--runs', '1', '--warm', '10', '--frames', '30', '--stream', 'appended',
            '--batch', '4'];
        const [core, reference] = [['--rust', ...args], args].map(one=>garbageOf(BENCH, one));
        assert.ok((core.submits ?? NaN) <= (reference.submits ?? NaN)
            && (core.passes ?? NaN) <= (reference.passes ?? NaN),
        `${core.submits} submits and ${core.passes} passes a frame, ${reference.submits} and ${
            reference.passes} by JavaScript`);
    });
