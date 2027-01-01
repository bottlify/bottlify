/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The tests that time what a page hears or sees against a clock - a worklet
 * taking sound a block at a time, the engine meeting its deadlines, an executor keeping its
 * slices and telling whose their time is, and a measure whose number moves with when the code
 * compiles (a worker's garbage) - run here, one after another, where nothing else takes the
 * processor from them: beside the rest
 * of the integration tests a gap was the neighbours', not the engine's. In the parallel run they
 * are skipped, saying they run here.
 *
 *     npm run test:realtime -w @bottlify/core [-- --part 2/4]
 *
 * `--part`: one of so many runs that need nothing of each other, each short. The scenarios of the
 * garbage gate, most of the time, are dealt over all; the first part has the other files too.
 */

import { spawnSync } from 'node:child_process';

const FILES = ['src/sound-delivery.itest.js',
    'src/executors-fair.itest.js',
    'src/layers/cpu/internal/slice-time.test.js',
    'src/zero-garbage.itest.js',
    'src/layers/graphics/remote/worker-garbage.itest.js',
    'src/layers/graphics/remote/d3d9-garbage.itest.js'];
const at = process.argv.indexOf('--part');
const part = at < 0 ? undefined : process.argv[at + 1] ?? '';
const files = part === undefined || part.startsWith('1/') ? FILES
    : FILES.filter(file=>file.endsWith('zero-garbage.itest.js'));
const run = spawnSync(process.execPath,
    ['--import', '../cork/src/testing/workspace.preload.js', '--test', '--test-concurrency=1', '--test-timeout=1200000',
        ...files],
    { stdio: 'inherit', env: { ...process.env, BOTTLIFY_REALTIME: '1',
        ...part === undefined ? {} : { BOTTLIFY_GARBAGE_PART: part } } });
process.exit(run.status ?? 1);
