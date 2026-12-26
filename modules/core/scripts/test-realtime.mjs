/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The tests that time what a page hears or sees against a clock - a worklet
 * taking sound a block at a time, the engine meeting its deadlines, an
 * executor keeping its slices, and a measure whose number moves with when the
 * code compiles (a worker's garbage) - run here, one after another, where
 * nothing else takes the processor from them: beside the rest of the
 * integration tests a gap was the neighbours', not the engine's. In the
 * parallel run they are skipped, saying they run here.
 */

import { spawnSync } from 'node:child_process';

const FILES = ['src/sound-delivery.itest.js',
    'src/executors-fair.itest.js',
    'src/zero-garbage.itest.js',
    'src/layers/graphics/remote/worker-garbage.itest.js',
    'src/layers/graphics/remote/d3d9-garbage.itest.js'];
const run = spawnSync(process.execPath,
    ['--import', '../cork/src/testing/workspace.preload.js', '--test', '--test-concurrency=1', '--test-timeout=1200000', ...FILES],
    { stdio: 'inherit', env: { ...process.env, BOTTLIFY_REALTIME: '1' } });
process.exit(run.status ?? 1);
