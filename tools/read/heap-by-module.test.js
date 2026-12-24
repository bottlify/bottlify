/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getHeapSnapshot } from 'node:v8';
import { Session } from 'node:inspector';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { heapByModule, modulesOf } from './heap-by-module.mjs';

const CHUNK = `// src/a.js
var table = Array.from({ length: 30000 }, (_, i) => i + 0.5);
function early() { return table; }

// src/deep/b.js
var words = Array.from({ length: 20000 }, (_, i) => ({ at: i }));
var hidden = (() => { const kept = new Array(40000).fill(0.5); return () => kept; })();
function late() { return words; }

export { table, early, words, hidden, late };
`;

test('a module holds its functions, what it exports and what its closures keep', async t=>{
    const dir = mkdtempSync(join(tmpdir(), 'bottlify-heap-'));
    t.after(()=>rmSync(dir, { recursive: true }));
    const url = pathToFileURL(join(dir, 'chunk.mjs')).href;
    writeFileSync(join(dir, 'chunk.mjs'), CHUNK);
    const held = await import(url);
    const session = new Session();
    session.connect();
    /** @type {Record<string, string>} */
    const scripts = {};
    session.on('Debugger.scriptParsed', ({ params })=>{
        scripts[params.scriptId] = params.url;
    });
    session.post('Debugger.enable');
    session.disconnect();
    let text = '';
    for await (const part of getHeapSnapshot())
    {
        text += part;
    }
    const chunk = modulesOf(CHUNK);
    const { modules } = heapByModule(JSON.parse(text), (_, id)=>
        (scripts[id] === url ? chunk : null));
    const [a, b] = ['src/a.js', 'src/deep/b.js'].map(name=>modules.get(name)?.data ?? 0);
    assert.ok(a > 30000 * 8 && a < 30000 * 8 * 1.6, `its table of doubles: ${a}`);
    assert.ok(b > 20000 * 12 + 40000 * 8 && b < (20000 * 24 + 40000 * 8) * 1.6,
        `its objects, and the array a closure alone has: ${b}`);
    assert.ok(held.late() && held.hidden());
    assert.ok((modules.get('(none)')?.data ?? 0) > 0, 'node\'s own is nobody\'s');
});
