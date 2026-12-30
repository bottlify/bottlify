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
import { fileURLToPath } from 'node:url';
import { chunksOf } from '../src/ahead.js';
import { LIBRARY_CODE } from '../src/layers/win32/library-code.js';
import { buildFamily } from './families.mjs';
import { importsAhead } from './import-ahead.mjs';

const AT_ONCE = /(?:^|\n)(?:import|export)\s*(?:[^;'"]*?from\s*)?"\.\/([^"]+)";/g;
const LATER = /import\("\.\/([^"]+)"\)/g;
/** A lazy import with its files, as built: the files, and the module's own. */
const ASKING = /importAhead\((\{"32":[^}]*\}), \(\) => import\("\.\/([^"]+)"\)\)/g;

/** A family's files, by name. @param {string} name @param {Record<string, string>} layers */
const built = (name, layers)=>buildFamily({ name, layers: Object.fromEntries(
    Object.entries(layers).map(([layer, path])=>
        [layer, [fileURLToPath(new URL(`../src/${path}`, import.meta.url))]])), options: {
    plugins: [importsAhead()], bundle: true, format: 'esm', external: ['node:*'] } });
const program = await built('core', { engine: 'host/engine.worker.js',
    program: 'host/process.worker.js' });

for (const [thread, texts, entry, least, inSeveral] of /** @type {const} */ ([
    ['a process\'s worker', program, 'process.worker.js', 90, 50],
    ['the engine\'s worker', program, 'engine.worker.js', 1, 1],
    ['the graphics worker', await built('core-graphics', { worker: 'host/graphics.worker.js' }),
        'graphics.worker.js', 3, 1]]))
{
    test(`in ${thread} a lazy import names every file it would find`, ()=>{
        const named = (/** @type {string} */ file, /** @type {RegExp} */ how)=>
            [...texts.get(file)?.matchAll(how) ?? []].map(([, one])=>one);
        /** All a browser fetches for some files, by reading them. @param {string[]} start */
        const fetched = start=>{
            const all = new Set(start);
            for (const file of all)
            {
                named(file, AT_ONCE).forEach(one=>all.add(one));
            }
            return all;
        };
        const here = fetched([entry]);
        const all = [...texts.keys()].filter(file=>file.endsWith('.worker.js')).map(file=>
            fetched([file]));
        const asked = [...here].flatMap(file=>[...texts.get(file)?.matchAll(ASKING) ?? []])
            // A process's worker has the machine's layers and says so (`haveMachine`).
            .filter(([, , module])=>entry !== 'process.worker.js' || !module.includes('machine'))
            // The drawing APIs are asked for by a machine's graphics, once that is loaded.
            .filter(([, , module])=>entry !== 'engine.worker.js' || !module.includes('-parts-'));
        assert.ok(asked.length >= least, `${asked.length} imports`);
        let several = 0;
        for (const [, files, module] of asked)
        {
            for (const [bits, width] of /** @type {const} */ ([[32, /\.x86-/], [64, /\.x64-/]]))
            {
                const names = chunksOf(JSON.parse(files), [bits]).map(file=>file.slice(2));
                assert.ok(!names.includes(module), module + ' must be imported only by load()');
                if (!here.has(module))
                {
                    names.push(module);
                }
                assert.equal(new Set(names).size, names.length, `${module}: a file named twice`);
                const found = fetched([module]);
                const guest = [...found].filter(file=>!here.has(file)).flatMap(file=>
                    named(file, LATER).filter(one=>width.test(one)));
                const wanted = [...found, ...fetched(guest)].filter(file=>!here.has(file));
                assert.deepEqual(wanted.filter(file=>!names.includes(file)), [],
                    `${module} at ${bits}: all it would find is named`);
                assert.deepEqual(names.filter(file=>!wanted.includes(file) && !here.has(file)
                    && ![...here].some(own=>named(own, LATER).includes(file))), [],
                `${module} at ${bits}: and nothing that is no use to it`);
                assert.ok(!names.some(file=>all.every(has=>has.has(file))),
                    `${module} at ${bits}: what every worker has from its start is not named`);
                several += names.length > 1 ? 1 : 0;
            }
        }
        assert.ok(several >= inSeveral, `${several} of them in more than one file`);
    });
}

test('every library\'s code is imported with its files', ()=>{
    const all = [...program.values()].join('\n');
    assert.ok(!all.includes('@chunks-behind') && !all.includes('@family@'), 'no place left empty');
    const asked = [...all.matchAll(ASKING)].map(([, , module])=>module);
    let later = 0;
    for (const [name, { code }] of Object.entries(LIBRARY_CODE))
    {
        for (const [, module] of String(code).matchAll(/import\('\.\/([^']+)\.js'\)/g))
        {
            const called = `core-${module.split('/').slice(-2).join('-')}-`;
            const one = asked.find(file=>file.startsWith(called));
            // One every process has from its start is in the family's file, and in none beside.
            assert.ok(one ? program.has(one) : ![...program.keys()].some(file=>
                file.startsWith(called)), `${name}: ${module}`);
            later += one ? 1 : 0;
        }
    }
    assert.ok(later > 70, `${later} come later`);
});
