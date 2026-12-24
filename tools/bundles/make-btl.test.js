/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What `make-btl.mjs pack` refuses before it writes anything. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUNDLES_DIR } from '../lib/common.mjs';

const TOOL = new URL('./make-btl.mjs', import.meta.url).pathname;

test('a block that is no whole number of frames is refused', async t=>{
    const root = await mkdtemp(join(tmpdir(), 'make-btl-'));
    t.after(()=>rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'data.bin'), new Uint8Array(100));
    const id = `refused-block-${process.pid}`;
    for (const block of ['100000', '32768', '0', 'much'])
    {
        const ran = spawnSync(process.execPath, [TOOL, 'pack', root, id, `--block=${block}`],
            { encoding: 'utf8' });
        assert.notEqual(ran.status, 0, `--block=${block}`);
        assert.match(ran.stderr, /multiple of 65536/);
    }
    assert.equal(existsSync(join(BUNDLES_DIR, id)), false, 'and nothing is written');
});
