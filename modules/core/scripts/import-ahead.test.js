/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The chunks a lazy import asks for at once (`import-ahead.mjs`, `src/ahead.js`):
 * all it would otherwise find one wait after another, and nothing the thread has.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { chunksOf } from '../src/ahead.js';
import { LIBRARY_CODE } from '../src/layers/win32/library-code.js';
import { chunksAhead, importsAhead } from './import-ahead.mjs';

const { metafile, outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../src/app.js', import.meta.url))],
    plugins: [importsAhead()], bundle: true, splitting: true, format: 'esm', write: false,
    metafile: true, outdir: 'out', chunkNames: '[name]-[hash]', logLevel: 'silent',
    external: ['node:*'],
});
const lists = chunksAhead(metafile);
/** Each chunk's name to its text. */
const texts = new Map(outputFiles.map(({ path, text })=>[path.split(/[\\/]/).at(-1), text]));

/** The chunks a text imports: at once, or later. @param {string} file @param {RegExp} how */
const named = (file, how)=>[...texts.get(file)?.matchAll(how) ?? []].map(([, one])=>one);
const AT_ONCE = /(?:^|\n)(?:import|export)\s*(?:[^;'"]*?from\s*)?"\.\/([^"]+)";/g;
const LATER = /import\("\.\/([^"]+)"\)/g;

/** All a browser fetches for some chunks, by reading them. @param {string[]} start */
function fetched(start){
    const all = new Set(start);
    for (const file of all)
    {
        named(file, AT_ONCE).forEach(one=>all.add(one));
    }
    return all;
}

test('a lazy import names every chunk it would find by itself, and none the thread has', ()=>{
    const here = fetched(['app.js']);
    const modules = Object.keys(lists.modules);
    assert.ok(modules.length > 90, `${modules.length} modules`);
    let several = 0;
    for (const module of modules)
    {
        for (const [bits, width] of /** @type {const} */ ([[32, /\.x86-/], [64, /\.x64-/]]))
        {
            const asked = chunksOf(lists, module, [bits]).map(file=>file.slice(2));
            assert.equal(new Set(asked).size, asked.length, `${module}: a chunk named twice`);
            // The module's own is the one no other chunk listed imports.
            const inner = new Set(asked.flatMap(file=>[...named(file, AT_ONCE),
                ...named(file, LATER)]));
            const own = asked.filter(file=>!inner.has(file));
            const found = fetched(own);
            const guest = [...found].flatMap(file=>named(file, LATER).filter(one=>width.test(one)));
            assert.deepEqual([...new Set([...found, ...fetched(guest)])]
                .filter(file=>!here.has(file)).sort(), asked.sort(), `${module} at ${bits}`);
            several += asked.length > 1 ? 1 : 0;
        }
    }
    assert.ok(several > 50, `${several} of them in more than one chunk`);
});

test('every library\'s code is imported through the lists', ()=>{
    const text = [...texts.values()].find(one=>one.includes('importAhead('));
    assert.ok(text);
    for (const [name, { code }] of Object.entries(LIBRARY_CODE))
    {
        for (const [, module] of String(code).matchAll(/import\('\.\/([^']+)'\)/g))
        {
            assert.ok(lists.modules[`layers/win32/${module}`], `${name}: ${module} has a list`);
            assert.ok(text.includes(`importAhead("layers/win32/${module}"`), `${name}: ${module}`);
        }
    }
});

test('a module nobody listed, or no lists, asks for nothing', ()=>{
    assert.deepEqual(chunksOf(undefined, 'layers/win32/wininet/functions.js', [32]), []);
    assert.deepEqual(chunksOf(lists, 'no/such.js', [32]), []);
});
