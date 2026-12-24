/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildTriangleExe } from './make-pe.mjs';

test('the triangle\'s program in the repository is the one its source makes', ()=>{
    const kept = readFileSync(new URL('../../modules/core/test/fixtures/triangle.exe',
        import.meta.url));
    assert.ok(kept.equals(Buffer.from(buildTriangleExe())),
        'node tools/fixtures/make-pe.mjs modules/core/test/fixtures/triangle.exe triangle');
});
