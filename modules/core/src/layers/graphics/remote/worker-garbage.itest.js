/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a graphics worker leaves for the collector a frame of Doom 3's shape, measured by
 * `tools/bench/gl-ring-draws.mjs` (V8's sampling heap profiler, garbage included, the fake
 * GPU's own left out): a phone's browser cannot afford a worker that makes a frame's worth
 * of objects to throw away. The bound is above what the tree makes now, below what it made
 * when every built uniform block walked an iterator and every layout change made a record.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BENCH = fileURLToPath(new URL('../../../../../../tools/bench/gl-ring-draws.mjs',
    import.meta.url));

/** The worker's bytes a frame of 690 draws, at most (the tree made 137 to 144 KB, now 90). */
const FRAME_KB = 112;

/**
 * Sites a draw once allocated at, and the most each makes a frame now: `uniformsOf` made
 * 12 KB and its iterator 8, `slotsOf`, `allBuffers`, `clearWith`, `noteWritten` 4 to 6 each.
 * @type {[RegExp, number][]}
 */
const CUT = [[/^uniformsOf /, 6], [/^next :0 <- uniformsOf /, 1], [/^next :0 <- allBuffers /, 1],
    [/^slotsOf /, 1], [/^clearWith /, 1], [/^noteWritten /, 1], [/^keepUnits /, 1]];

test('a graphics worker plays a frame of Doom 3\'s shape leaving under a bound of garbage',
    ()=>{
        const out = execFileSync(process.execPath, [BENCH, '--runs', '0', '--frames', '24',
            '--sites', '400', '--dynamic', '--models', '8'], { encoding: 'utf8' });
        const total = /allocated a frame, sampled: engine \d+ KB, worker (\d+) KB/.exec(out);
        assert.ok(total, `the bench said what the worker allocated:\n${out.slice(-2000)}`);
        assert.ok(Number(total[1]) <= FRAME_KB,
            `the worker made ${total[1]} KB a frame, past ${FRAME_KB}`);
        /** @type {[string, number][]} */
        const sites = [...out.matchAll(/^ {2}worker +(\d+) KB {2}(.+)$/gm)]
            .map(match=>[match[2], Number(match[1])]);
        assert.ok(sites.length > 0, 'the bench listed the worker\'s sites');
        for (const [site, kb] of sites)
        {
            const most = CUT.find(([pattern])=>pattern.test(site))?.[1] ?? Infinity;
            assert.ok(kb < most, `${site}: ${kb} KB a frame, ${most} at most`);
        }
    });
