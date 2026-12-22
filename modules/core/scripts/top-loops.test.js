/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * No built file has a loop at its top (`top-loops.mjs`): V8 compiles a function whose loop
 * runs warm, and a file's whole top is one function, kept compiled though it runs once.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { importsAhead } from './import-ahead.mjs';
import { loopsApart, topLoops, withLoopsApart } from './top-loops.mjs';

/** What a module's text leaves in `out`, run as a function. @param {string} text */
const outOf = text=>new Function(`const out = []; ${text}; return out;`)();

test('a loop at the top goes into a function of its own, and does what it did', ()=>{
    for (const [text, loops] of /** @type {[string, number][]} */ ([
        ['for (let i = 0; i < 3; i++) out.push(i);', 1],
        ['let n = 2\nwhile (n--)\n{ out.push(n) }\nout.push("end")', 1],
        ['for (const a of [1, 2]) for (const b of [3]) out.push(a * b);\ndo out.push(9); while (0)',
            2],
        ['if (out.length === 0) { for (const a of "xy") out.push(a); } else out.push(1);', 1],
        ['{ let sum = 0; for (const a of [1, 2]) sum += a; out.push(sum); }', 1],
        ['each: for (const a of [1, 2]) for (;;) { out.push(a); continue each; }', 1],
    ]))
    {
        assert.equal(topLoops(text).length, loops, text);
        const apart = withLoopsApart(text, 'a.js');
        assert.deepEqual(topLoops(apart), [], apart);
        assert.deepEqual(outOf(apart), outOf(text), text);
        assert.ok(outOf(text).length > 0, 'it did something');
    }
});

test('a loop inside a function or a class stays, and a text with no other is the same', ()=>{
    const text = 'const f = ()=>{ for (;;) break; };\nclass A { static { for (;;) break; } }\n'
        + 'export function g(){ while (false); }\n';
    assert.deepEqual(topLoops(text), []);
    assert.equal(withLoopsApart(text, 'a.js'), text);
});

test('a loop that would mean something else in a function is an error that names it', ()=>{
    assert.throws(()=>withLoopsApart('let a;\nfor (var i = 0; i < 2; i++);', 'x.js'), /x\.js:2.*var/);
    assert.throws(()=>withLoopsApart('for (const a of [1]) await a;', 'x.js'), /x\.js:1.*await/);
    assert.throws(()=>withLoopsApart('for await (const a of [1]);', 'x.js'), /x\.js:1.*await/);
});

test('no file of a process\'s worker has a loop at its top', async()=>{
    /** @param {import('esbuild').Plugin[]} plugins */
    const loopsWith = async plugins=>(await build({
        entryPoints: [fileURLToPath(new URL('../src/host/process.worker.js', import.meta.url))],
        plugins, bundle: true, splitting: true, format: 'esm', minify: true, write: false,
        outdir: 'out', external: ['node:*'], logLevel: 'silent',
    })).outputFiles.flatMap(file=>topLoops(file.text));
    assert.ok((await loopsWith([importsAhead()])).length > 40, 'there are such loops to take out');
    assert.deepEqual(await loopsWith([importsAhead(), loopsApart()]), []);
});
