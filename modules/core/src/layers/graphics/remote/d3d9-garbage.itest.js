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
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BENCH = fileURLToPath(new URL('../../../../../../tools/bench/d3d9-ring-draws.mjs',
    import.meta.url));

/**
 * The engine's bytes a frame of 600 draws, at most, its write watch on: 346 to 347 KB on
 * d61680c, 56 to 57 on fe2499441, 34 to 35 now.
 */
const ENGINE_KB = 45;

/**
 * The frames before the bench measures are thirty: until then an arena more comes into use
 * now and then, whose draws' records are made once and kept.
 */
const WARM = ['--warm', '30', '--frames', '78'];

/**
 * The worker's: 1494 to 1496 KB on d61680c, 740 to 783 on dc3df6295, 170 to 175 on fe2499441,
 * 88 to 89 on b0d617ba6 in two runs of three and 70 in the third, 73 to 74 on 5ba6eda76,
 * 52 to 55 now.
 */
const WORKER_KB = 62;

const REALTIME = process.env.BOTTLIFY_REALTIME === '1';
const ALONE = 'runs alone, where nothing else takes the processor: npm run test:realtime';

/**
 * Sites a frame once allocated at, at every draw or run, and the most each makes a frame
 * now. On d61680c, the engine's: the setters' closures in the ring's `make` 155 KB,
 * `drawnStreams` and its iterator 71, `commandObjects` 38, `unwrap` 15, `shipPending`'s
 * iterator 8; the worker's: `samplerEntriesOf` 144, `samplerBindingsOf` 86, `overTaken`'s
 * views 87, `writtenSpans` 81, the wire's `value` 29, `blockFor`'s boxed numbers 201,
 * `countLighting` 38, `formatsOf` 36. On dc3df6295, the renderer's: `prepareProgram` 139 and
 * its map's `set` 10, `bufferFor` 98, `drawIndexedPrimitive` 84, the arena's `take` 74,
 * `prepareDraw` 34, `replayInto` 31, `replay`'s iterator 24, `shaderVertexBlocks` 19,
 * `record` 18, `pipelineKey` 22. `keep` and `namedRange` are one site, as V8 inlines the
 * first into the second in one run of some: 12 on daa38ef9e. `clock` 18 on b0d617ba6, or none
 * in a run whose compiler kept its numbers off the heap. The bench rounds a site's bytes a
 * frame to whole KB, and a limit is the most it may read, that included; one sample alone
 * reads as 1 KB, so a site that makes nothing is held at 3.
 * @type {Record<'worker' | 'engine', [RegExp, number][]>}
 */
const CUT = {
    engine: [[/^make commands\.js/, 3], [/drawnStreams /, 3], [/commandObjects /, 4],
        [/unwrap replay\.js/, 3], [/shipPending /, 3], [/namedRange /, 3],
        [/keep drawn\.js/, 3], [/scanIndices /, 3], [/lendWhole /, 3]],
    worker: [[/samplerEntriesOf /, 3], [/samplerBindingsOf /, 3], [/overTaken /, 3],
        [/takenView /, 3], [/copyOf in-place/, 3], [/writtenSpans /, 8], [/value wire\.js/, 3],
        [/^make commands\.js/, 3], [/^blockFor /, 3], [/countLighting /, 3], [/formatsOf /, 3],
        [/extraSurfacesOf /, 3], [/prepareProgram /, 3], [/bufferFor /, 3],
        [/drawIndexedPrimitive /, 3], [/<- take render\.js/, 3], [/prepareDraw /, 3],
        [/shaderVertexBlocks /, 3], [/record render\.js/, 3], [/replayInto /, 4],
        [/next :0 <- replay /, 3], [/pipelineKey /, 3], [/keepBounded /, 3],
        [/constantBlocks /, 3], [/noteRead /, 3], [/^clock render\.js/, 11],
        [/^play replay\.js/, 3], [/samplerFlagsOf /, 3], [/allSettled /, 3]],
};

test('a Direct3D 9 frame leaves under a bound of garbage on each side of the graphics worker\'s'
    + ' command path', { skip: REALTIME ? false : ALONE }, ()=>{
    const out = execFileSync(process.execPath, [BENCH, '--runs', '1', '--sites', '400',
        ...WARM], { encoding: 'utf8' });
    const total = /allocated a frame, sampled: engine (\d+) KB, worker (\d+) KB/.exec(out);
    assert.ok(total, `the bench said what each side allocated:\n${out.slice(-2000)}`);
    assert.ok(Number(total[1]) <= ENGINE_KB,
        `the engine made ${total[1]} KB a frame, past ${ENGINE_KB}`);
    assert.ok(Number(total[2]) <= WORKER_KB,
        `the worker made ${total[2]} KB a frame, past ${WORKER_KB}`);
    for (const side of /** @type {const} */ (['engine', 'worker']))
    {
        const sites = [...out.matchAll(new RegExp(`^ {2}${side} +(\\d+) KB {2}(.+)$`, 'gm'))]
            .map(match=>/** @type {[string, number]} */ ([match[2], Number(match[1])]));
        assert.ok(sites.length > 0, `the bench listed the ${side}'s sites`);
        for (const [site, kb] of sites)
        {
            const most = CUT[side].find(([pattern])=>pattern.test(site))?.[1] ?? Infinity;
            assert.ok(kb <= most, `${side} ${site}: ${kb} KB a frame, ${most} at most`);
        }
    }
});

/**
 * What a draw through one shader and one fixed stage, or none, fills its blocks with: on
 * 0dea0158d `stageTransforms` made 12 KB a frame of forty such cases and its lists 3,
 * `inverseRotation` 6 and 5, `hybridBlocks` 6 and its iterator 4, the eye 4, the points 4;
 * on b0d617ba6 `samplerFlagsOf` 32, and `play` 30. On fb3c7cf16 a draw through a texture
 * written since was prepared anew, `pipelineStateOf` 22, `builtDraw` 17, `stageCascade` 15.
 */
const FILLED = new RegExp('(stageTransforms|inverseRotation|hybridBlocks|prepareMixed|eyePosition'
    + '|viewerDirection|samplerFlagsOf|stageFlags|putPointLimits|boundBindings|multiplyMatrices) '
    + '|(get stageProcessing|builtDraw|pipelineStateOf|stageCascade|decodeFvf) |^play replay');

/** The worker's KB a frame of them: 458 on 0dea0158d, 383 on b0d617ba6, 308 on fb3c7cf16, 125 now. */
const CASES_KB = 145;

test('a frame of fixed-function and half-shaded draws fills its blocks with nothing made for'
    + ' each', { skip: REALTIME ? false : ALONE }, ()=>{
    const out = execFileSync(process.execPath, [BENCH, '--runs', '1', '--sites', '400',
        '--cases', '40', '--warm', '25', '--frames', '50'], { encoding: 'utf8' });
    const sites = [...out.matchAll(/^ {2}worker +(\d+) KB {2}(.+)$/gm)];
    assert.ok(sites.length > 0 && /^ {2}engine .* drawCases /m.test(out), 'such draws were made');
    const total = Number(/allocated a frame, .* worker (\d+) KB/.exec(out)?.[1]);
    assert.ok(total <= CASES_KB, `the worker made ${total} KB a frame, past ${CASES_KB}`);
    for (const [, kb, site] of sites)
    {
        assert.ok(!FILLED.test(site) || Number(kb) <= 2, `${site}: ${kb} KB a frame`);
    }
});
