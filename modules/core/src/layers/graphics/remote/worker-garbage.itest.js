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

/**
 * The worker's bytes a frame of 690 draws, at most: 68 to 72 KB (the tree made 137 to 144,
 * then 85 to 87). Counted after twelve frames, once compiling has settled: counted after
 * three, the code tiered later beside other work and the number moved with the load.
 */
const FRAME_KB = 78;

const REALTIME = process.env.BOTTLIFY_REALTIME === '1';
const ALONE = 'runs alone, where nothing else takes the processor: npm run test:realtime';

/**
 * Sites a draw once allocated at, and the most each makes a frame now: `uniformsOf` made
 * 12 KB and its iterator 8, `slotsOf`, `allBuffers`, `clearWith`, `noteWritten` 4 to 6 each,
 * `lentWhole` 3 and `setBindings` 5. One sample alone reads as 1 KB, so a site that makes
 * nothing is held under 2.
 * @type {[RegExp, number][]}
 */
const CUT = [[/^uniformsOf /, 6], [/^next :0 <- uniformsOf /, 2], [/^next :0 <- allBuffers /, 2],
    [/^slotsOf /, 2], [/^clearWith /, 2], [/^noteWritten /, 2], [/^keepUnits /, 2],
    [/^lentWhole /, 2], [/^setBindings /, 2], [/^colourAttachmentsOf /, 2]];

test('a graphics worker plays a frame of Doom 3\'s shape leaving under a bound of garbage',
    { skip: REALTIME ? false : ALONE }, ()=>{
        const out = execFileSync(process.execPath, [BENCH, '--runs', '0', '--frames', '36',
            '--warm', '12', '--sites', '400', '--dynamic', '--models', '8'],
        { encoding: 'utf8' });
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
