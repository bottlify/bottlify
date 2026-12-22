/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The log's worker reads what a run writes: it loads none of what writes it. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/** Everything a module of this package loads at once. @param {string} entry */
function loaded(entry){
    const all = new Set([new URL(entry, import.meta.url).href]);
    for (const url of all)
    {
        for (const [, path] of readFileSync(new URL(url), 'utf8')
            .matchAll(/^(?:import|export)\s[^'"]*?from\s+'(\.[^']+)';/gm))
        {
            all.add(new URL(path, url).href);
        }
    }
    return [...all];
}

test('the log worker loads the reader of the numbers, not their registry', ()=>{
    const urls = loaded('./log.worker.js');
    assert.ok(urls.some(url=>url.endsWith('/log/internal/reader.js')), 'the reader is seen');
    assert.deepEqual(urls.filter(url=>/\/log\/(module|internal\/metrics)\.js$/.test(url)), []);
});
