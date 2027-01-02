/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readList, writeList } from './pipeline-list.mjs';

test('a run\'s list lies beside its bottle and is given to the next run', ()=>{
    const bottle = mkdtempSync(join(tmpdir(), 'bottle-'));
    assert.equal(readList(bottle), undefined);
    for (const bytes of [[1, 2, 255], [7]])
    {
        const list = Buffer.from(bytes).toString('base64');
        assert.match(writeList(bottle, list), /^pipelines: \/.*pipelines$/);
        assert.deepEqual([...readFileSync(join(bottle, 'pipelines'))], bytes);
        assert.equal(readList(bottle), list);
    }
    assert.deepEqual(readdirSync(bottle), ['pipelines']);
    assert.match(writeList(bottle, null), /none to list/);
    assert.equal(readList(bottle), Buffer.from([7]).toString('base64'), 'the one there stays');
});

test('a list that cannot be written is said and throws nothing', ()=>{
    assert.match(writeList(join(tmpdir(), 'no-such-bottle', 'at-all'), 'AQI='), /NOT WRITTEN/);
});
