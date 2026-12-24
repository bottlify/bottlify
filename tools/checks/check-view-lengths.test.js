/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { viewLengths } from './check-view-lengths.mjs';

/** The lines of `text` the check names. @param {string[]} text */
function named(text){
    const name = '/sample.js';
    const options = { allowJs: true, checkJs: true, noEmit: true, strict: true,
        target: ts.ScriptTarget.ESNext, lib: ['lib.esnext.d.ts', 'lib.dom.d.ts'] };
    const host = ts.createCompilerHost(options);
    const own = host.getSourceFile;
    host.getSourceFile = (file, version)=>(file === name
        ? ts.createSourceFile(file, text.join('\n'), version, true) : own(file, version));
    host.fileExists = file=>file === name || ts.sys.fileExists(file);
    return viewLengths(ts.createProgram([name], options, host), file=>file === name)
        .map(({ line })=>text[line - 1].trim());
}

const MEMORY = [
    '/** @param {WebAssembly.Memory} memory @param {number} held */',
    'export function run(memory, held){',
];

test('a view of a memory asked for its length is named, however it is reached', ()=>{
    const bad = [
        // The RAM's bytes, taken again as it grows: what kept a game's code as zeros.
        'const inRam = (at)=>at < ram.length;',
        'const inWords = (at)=>at < words.length;',
        'const inAnswered = (at)=>at < whole().length;',
        'const inGiven = (/** @type {Uint8Array} */ view, at = 0)=>at < view.length;',
        'const inReached = (at)=>at < reached.length;',
        // As a translation worker is told of it.
        'const inTold = (at)=>at < told.length;',
    ];
    assert.deepEqual(named([...MEMORY,
        'let ram = new Uint8Array(memory.buffer, 64, held);',
        'const grow = ()=>{ const { buffer } = memory; ram = new Uint8Array(buffer, 64, held); };',
        'const words = new Uint16Array(memory.buffer);',
        'const whole = ()=>new Uint8Array(memory.buffer);',
        '/** @type {(memory: WebAssembly.Memory) => ArrayBufferLike} */',
        'const reaching = one=>one.buffer;',
        'const reached = new Uint8Array(reaching(memory));',
        '/** @type {{ buffer: ArrayBufferLike, at: number }} */',
        'const place = { buffer: memory.buffer, at: 0 };',
        'const told = new Uint8Array(place.buffer);',
        ...bad, 'inGiven(ram);', 'return [grow, inRam, inWords, inAnswered, inReached,',
        'inTold]; }']), bad);
});

test('byteLength, a number of its own, a table, a record and an array are not', ()=>{
    assert.deepEqual(named([...MEMORY,
        'const ram = new Uint8Array(memory.buffer);',
        'const table = new Int32Array(memory.buffer, 0, held / 65536);',
        'const key = new Uint8Array(memory.buffer, 16, held % 16);',
        'const words = new Int32Array(memory.buffer);',
        'const beside = new Uint8Array(key.buffer, 0, 16);',
        'const made = new Uint8Array(held);',
        'return [beside.length, words.length,',
        'ram.byteLength, held, table.length, key.length,',
        'made.length, [1].length]; }']), []);
});
