/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * copy-inventory.mjs's reading of one file: each kind it names, by the types
 * the compiler gives, and what it leaves - a slice of a string, a set on a Map,
 * a snapshot handed an array to read into.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { inventory } from './copy-inventory.mjs';

/** @param {string} code */
function kindsOf(code){
    const dir = mkdtempSync(join(tmpdir(), 'copy-inventory-'));
    try
    {
        const file = join(dir, 'sample.js');
        writeFileSync(file, code);
        const program = ts.createProgram([file], { allowJs: true, checkJs: true, noEmit: true,
            target: ts.ScriptTarget.ES2022 });
        return inventory(program, name=>name.replaceAll('\\', '/') === file.replaceAll('\\', '/'))
            .map(site=>`${site.fn}: ${site.kind}`);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
}

test('each kind of copy is named, in the function it is in', ()=>{
    const code = [
        '/** @param {any} guest @param {Uint8Array} bytes @param {Uint8Array} other',
        ' * @param {WebAssembly.Memory} memory */',
        'export function sample(guest, bytes, other, memory){',
        '    guest.readMemory(16, 4);',
        '    guest.readBytes(16, 4).slice();',
        '    guest.writeMemory(16, bytes);',
        '    guest.wstr(16);',
        '    bytes.slice(0, 2);',
        '    bytes.set(other, 0);',
        '    Uint8Array.from(bytes);',
        '    Array.from(bytes);',
        '    new Uint32Array(bytes);',
        '    new Uint32Array(memory.buffer, 0, 4);',
        '    new Uint8Array(memory.buffer);',
        '    [...bytes];',
        '    structuredClone(bytes);',
        '}',
    ].join('\n');
    assert.deepEqual(kindsOf(code), [
        'sample: guest -> host (readMemory)',
        'sample: guest -> host, then copied again',
        'sample: host -> guest (writeMemory)',
        'sample: guest -> host, string',
        'sample: block copied (.slice)',
        'sample: block into block (.set)',
        'sample: block copied (TypedArray.from)',
        'sample: block into a JS array (Array.from)',
        'sample: block copied (new TypedArray)',
        'sample: block into a JS array ([...])',
        'sample: cloned (structuredClone)',
    ]);
});

test('a string sliced, a map set, a length made and a snapshot into an array are not copies', ()=>{
    const code = [
        '/** @param {any} guest @param {string} text @param {Map<number, number>} map',
        ' *  @param {Uint8Array} into */',
        'export const sample = (guest, text, map, into)=>{',
        '    text.slice(1);',
        '    map.set(1, 2);',
        '    new Uint8Array(16);',
        '    guest.snapshot(16, 4, into);',
        '};',
    ].join('\n');
    assert.deepEqual(kindsOf(code), []);
});
