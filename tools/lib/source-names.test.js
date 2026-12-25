/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { codeHash, functionsOf, segmentsOf, sourceNames } from './source-names.mjs';

test('a function is hashed from its parameters to its end, as the engine keeps its text', ()=>{
    const text = 'export function add(a,b){return a+b}const f=async x=>x,o={get(k){return k}}';
    assert.deepEqual(functionsOf(text).map(({ name, code })=>[name, code]).sort(), [
        ['add', '(a,b){return a+b}'], ['f', 'x=>x'], ['get', '(k){return k}']]);
    assert.match(codeHash('(a,b){return a+b}'), /^\w{6}$/);
    assert.notEqual(codeHash('x=>x'), codeHash('x=>x', true), 'called and constructed differ');
});

test('a map\'s segments add up, those without a source left out', ()=>{
    assert.deepEqual(segmentsOf('AAAA,IACC;C,EAAD'), [[[0, 0, 0, 0], [4, 0, 1, 1]],
        [[3, 0, 1, 0]]]);
});

test('a minified function is told by its name, file and line', async t=>{
    const home = mkdtempSync(join(tmpdir(), 'source-names-'));
    t.after(()=>rmSync(home, { recursive: true }));
    mkdirSync(join(home, 'dist'));
    mkdirSync(join(home, 'shipped'));
    writeFileSync(join(home, 'one.js'), `export function firstOfAll(value){
    const doubled = value * 2;
    return [doubled].map(each => each + value);
}
export const table = { handler(event){ return event.detail; } };
`);
    const made = await build({ entryPoints: [join(home, 'one.js')], bundle: true, minify: true,
        format: 'esm', sourcemap: 'inline', sourcesContent: false,
        outfile: join(home, 'dist', 'out.js'), write: false });
    const text = made.outputFiles[0].text;
    writeFileSync(join(home, 'dist', 'out.js'), text);
    const names = sourceNames(join(home, 'dist'), home);
    const told = functionsOf(text.slice(0, text.lastIndexOf('//#'))).map(({ code })=>
        names.get(codeHash(code)));
    assert.deepEqual(told.sort(), ['(no name) one.js:3', 'firstOfAll one.js:1',
        'handler one.js:5']);
    mkdirSync(join(home, 'dist', 'low'));
    writeFileSync(join(home, 'dist', 'low', 'out.js'), text);
    rmSync(join(home, 'dist', 'out.js'));
    assert.deepEqual([...sourceNames(join(home, 'dist'), home).values()].sort(),
        [...names.values()].sort(), 'an output written lower than the map was made for');
    assert.throws(()=>sourceNames(join(home, 'shipped'), home), /no source maps/);
});
