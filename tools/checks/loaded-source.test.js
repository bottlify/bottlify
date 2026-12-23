/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { REPO_ROOT } from '../lib/common.mjs';
import { KNOWN } from './check-source-characters.mjs';
import { THREADS, closure, weigh } from './loaded-source.mjs';

/** @param {string[]} entries */
const files = entries=>closure(entries.map(entry=>resolve(REPO_ROOT, entry)))
    .map(one=>relative(REPO_ROOT, one.path).split('\\').join('/'));

test('a static import is followed, a dynamic one is not, a wide file is held twice', ()=>{
    const dir = mkdtempSync(join(tmpdir(), 'loaded-source-'));
    try
    {
        writeFileSync(join(dir, 'entry.js'),
            "import { a } from './a.js';\nexport { b } from './b.js';\nawait import('./lazy.js');\n");
        writeFileSync(join(dir, 'a.js'), 'export const a = 1;\n');
        writeFileSync(join(dir, 'b.js'), "export const b = '\u2192';\n");
        writeFileSync(join(dir, 'lazy.js'), 'export const lazy = 1;\n');
        const modules = closure([join(dir, 'entry.js')]);
        assert.deepEqual(modules.map(one=>relative(dir, one.path)), ['entry.js', 'a.js', 'b.js']);
        assert.deepEqual(modules[0].lazy, [join(dir, 'lazy.js')]);
        const weight = weigh(modules);
        assert.equal(weight.wide, 1);
        assert.equal(weight.wideHeld, modules[2].chars * 2);
        assert.equal(weight.held, modules[0].chars + modules[1].chars + modules[2].chars * 2);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('the test page in worker mode loads no engine', ()=>{
    const loaded = files(THREADS['page (worker mode)']);
    assert.ok(loaded.length > 1, 'the page was read');
    for (const engine of ['modules/core/src/app.js', 'modules/core/src/layers/index.js'])
    {
        assert.ok(!loaded.includes(engine), `${engine} is the worker's, not the page's`);
    }
});

test('no thread loads a file held at two bytes a character past those known', ()=>{
    const wide = new Set();
    for (const entries of Object.values(THREADS))
    {
        for (const one of closure(entries.map(entry=>resolve(REPO_ROOT, entry))))
        {
            if (one.wide)
            {
                wide.add(relative(REPO_ROOT, one.path).split('\\').join('/'));
            }
        }
    }
    assert.deepEqual([...wide].filter(path=>!KNOWN.has(path)), []);
});
