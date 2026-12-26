/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Nothing reads or writes a texture, a level, a buffer object or a copy of one on the device once
 * it was let go of for the next to be filled out of, as a gate: the tests that delete, attach,
 * view, share and draw run in a process where one let go of is poisoned (`spares.js`), and throws
 * where it is met. There a stale name is an error, and not a texel of another texture.
 *
 * What is kept in a WeakMap by such an object is not seen so: it has to be the object's own
 * field, or be asked for with its version.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HERE = new URL('./', import.meta.url);
const CORE = fileURLToPath(new URL('../../../../', HERE));
/** The seeded programs that make, share and delete, beside every unit test of the layer; the
 * long gates of the rings would take minutes with every object made anew. */
const PROGRAMS = ['level-homes', 'last-context', 'stores-away', 'texture-answers', 'far-memory']
    .map(name=>`${name}.itest.js`);
/** They count what is made, or let go of objects themselves. */
const APART = /^(draw-garbage|filled-again)\./;

test('no test of the layer meets an object let go of', { timeout: 600_000 }, ()=>{
    const units = readdirSync(HERE).filter(name=>name.endsWith('.test.js') && !APART.test(name));
    const files = [...units, ...PROGRAMS].map(name=>fileURLToPath(new URL(name, HERE)));
    const { status, stdout } = spawnSync(process.execPath, ['--import',
        new URL('./poisoned.fixture.js', HERE).href, '--import',
        '../cork/src/testing/workspace.preload.js', '--test', '--test-concurrency=2', ...files], {
        cwd: CORE, encoding: 'utf8', maxBuffer: 1 << 28,
        // A test runner in a test runner reports to it and not here.
        env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    });
    const met = [...new Set(stdout.match(/^.*let go of was (?:read|written).*$/gm) ?? [])];
    assert.deepEqual(met, []);
    assert.equal(status, 0, stdout.slice(-4000));
    assert.match(stdout, /^\S+ pass [1-9]\d{3}/m);
});
