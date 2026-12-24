/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a texture and a shader a program holds cost the heaps of the engine's thread and of the
 * graphics worker, as `tools/checks/check-live-heap.mjs` measures them, within its limits.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CHECK = fileURLToPath(new URL('../../../../../../tools/checks/check-live-heap.mjs',
    import.meta.url));

test('a held texture and a shader, drawn with or not, stay within each thread\'s limit', ()=>{
    const { status, stdout, stderr } = spawnSync(process.execPath, [CHECK], { encoding: 'utf8' });
    assert.equal(status, 0, `${stdout}${stderr}`);
    assert.equal([...stdout.matchAll(/bytes of heap/g)].length, 9, 'four objects on two threads, and a Direct3D 10 translation');
});
