/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQueue } from './queue.js';
import { runtimeSettings } from './settings.js';

test('a block\'s steps are timed where timings are kept, and read no clock without', t=>{
    const clock = t.mock.method(performance, 'now');
    for (const timings of [false, true])
    {
        const settings = { ...runtimeSettings({}), timings };
        const queue = createQueue({ settings, counts: {}, codePages: new Map() });
        queue.exitTargets.add(0x2000, 0);
        const before = clock.mock.callCount();
        queue.noteWay(0x2000, 'taken');
        queue.noteWay(0x2000, 'batch', 7);
        queue.noteWay(0x2000, 'published');
        assert.equal(clock.mock.callCount() > before, timings);
        const way = queue.exitWays.get(0x2000);
        assert.deepEqual(way && Object.keys(way), timings ? ['taken', 'batch', 'published']
            : undefined);
        assert.equal(way?.batch, timings ? 7 : undefined);
    }
});
