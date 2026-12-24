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
import { chunksBehind, importsAhead, withChunks } from './import-ahead.mjs';

const source = (/** @type {string} */ path)=>
    fileURLToPath(new URL(`../src/${path}`, import.meta.url));
const { metafile, outputFiles } = await build({
    entryPoints: { process: source('host/process.worker.js'),
        engine: source('host/engine.worker.js'), graphics: source('host/graphics.worker.js') },
    plugins: [importsAhead()], bundle: true, splitting: true, format: 'esm', write: false,
    metafile: true, outdir: 'out', chunkNames: '[name]-[hash]', logLevel: 'silent',
    external: ['node:*'],
});
const behind = chunksBehind(metafile);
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

for (const [thread, entry, least, inSeveral] of /** @type {const} */ ([
    ['a process\'s worker', 'process.js', 90, 50], ['the engine\'s worker', 'engine.js', 1, 2],
    ['the graphics worker', 'graphics.js', 3, 6]]))
{
    test(`in ${thread} a lazy import names every chunk it would find, and none it has`, ()=>{
        const here = fetched([entry]);
        const modules = [...behind].filter(([output])=>
            here.has(/** @type {string} */ (output.split('/').at(-1))))
            .flatMap(([, own])=>[...own])
            // A process's worker has the machine's layers and says so (`haveMachine`).
            .filter(([module])=>entry !== 'process.js' || module !== 'layers/machine.js')
            // The drawing APIs are asked for by a machine's graphics, once it is loaded.
            .filter(([module])=>entry === 'process.js'
                || !module.startsWith('layers/graphics/parts/'));
        assert.ok(modules.length >= least, `${modules.length} modules`);
        let several = 0;
        for (const [module, files] of modules)
        {
            for (const [bits, width] of /** @type {const} */ ([[32, /\.x86-/], [64, /\.x64-/]]))
            {
                const asked = chunksOf(files, [bits]).map(file=>file.slice(2));
                assert.equal(new Set(asked).size, asked.length, `${module}: a chunk named twice`);
                // The module's own is the one no other chunk listed imports.
                const inner = new Set(asked.flatMap(file=>[...named(file, AT_ONCE),
                    ...named(file, LATER)]));
                const found = fetched(asked.filter(file=>!inner.has(file)));
                const guest = [...found].flatMap(file=>
                    named(file, LATER).filter(one=>width.test(one)));
                assert.deepEqual([...new Set([...found, ...fetched(guest)])]
                    .filter(file=>!here.has(file)).sort(), asked.sort(), `${module} at ${bits}`);
                several += asked.length > 1 ? 1 : 0;
            }
        }
        assert.ok(several >= inSeveral, `${several} of them in more than one chunk`);
    });
}

test('every library\'s code is imported with its files', ()=>{
    const [output, own] = /** @type {[string, Map<string, any>]} */ (
        [...behind].find(([, each])=>each.has('layers/win32/wininet/functions.js')));
    const text = texts.get(output.split('/').at(-1));
    assert.ok(text);
    const placed = withChunks(text, own);
    assert.ok(!placed.includes('@chunks-behind'), 'no place left empty');
    for (const [name, { code }] of Object.entries(LIBRARY_CODE))
    {
        for (const [, module] of String(code).matchAll(/import\('\.\/([^']+)'\)/g))
        {
            const files = own.get(`layers/win32/${module}`);
            assert.ok(files, `${name}: ${module} has its files`);
            assert.ok(placed.includes(`importAhead(${JSON.stringify(files)}`),
                `${name}: ${module}`);
        }
    }
});

test('a place nothing is known of is an error', ()=>{
    assert.throws(()=>withChunks('f("@chunks-behind:no/such.js@")', new Map()), /no\/such\.js/);
});
