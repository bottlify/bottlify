/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { walkedLoops } from './check-walked-loops.mjs';
import { listsByNumber } from '../../modules/core/scripts/lists-by-number.mjs';

test('a loop is walked where its type is no array, and may be where the type may', ()=>{
    const code = `
        const list = [1], set = new Set(list), map = new Map([[1, 2]]), bytes = new Uint8Array(1);
        /** @type {any} */ const any = list;
        const either = list.length > 1 ? list : set;
        function* made(){ yield 1; }
        for (const x of list) ;
        for (const x of bytes) ;
        for (const x of any) ;
        for (const x of map.values()) ;
        for (const x of Object.keys(list)) ;
        for (const x of set) ;
        for (const [k] of map) ;
        for (const x of either) ;
        for (const x of made()) ;
        for (const x of 'text') ;`;
    const options = { target: ts.ScriptTarget.ES2022, allowJs: true, checkJs: true, noEmit: true };
    const host = ts.createCompilerHost(options);
    const { getSourceFile } = host;
    host.getSourceFile = (name, ...rest)=>(name === 'one.js'
        ? ts.createSourceFile(name, code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS)
        : getSourceFile.call(host, name, ...rest));
    assert.deepEqual(walkedLoops(ts.createProgram(['one.js'], options, host),
        name=>(name === 'one.js' ? name : null)),
    { 'one.js': ["'text'", 'either', 'made()', 'map', 'set'] });
});

test('the build leaves a listed loop as it is, by its file and what it goes through', ()=>{
    const list = JSON.parse(readFileSync(new URL(
        '../../modules/core/scripts/walked-loops.json', import.meta.url), 'utf8'));
    const [file, [walked]] = /** @type {[string, string[]]} */ (Object.entries(list)[0]);
    const loop = `for (const one of ${walked}) use(one);`;
    assert.equal(listsByNumber(loop, `/x/modules/${file}`), loop);
    assert.notEqual(listsByNumber(loop, '/x/modules/core/src/none.js'), loop, 'of another file');
    assert.notEqual(listsByNumber('for (const one of others) use(one);', `/x/modules/${file}`),
        'for (const one of others) use(one);');
});
