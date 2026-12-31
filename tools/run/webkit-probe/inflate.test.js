/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { INFLATE_32 } from '../../../modules/core/src/system/inflate.bytes.js';

test('the unpacker inflate.html times is the engine\'s', async()=>{
    const page = await readFile(new URL('./inflate.html', import.meta.url), 'utf8');
    const [, bytes] = /id="module">\n([^<]*)/.exec(page) ?? [];
    assert.ok(Buffer.from(bytes, 'base64').equals(Buffer.from(INFLATE_32)),
        'put the base64 of INFLATE_32 there');
});
