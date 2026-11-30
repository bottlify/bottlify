/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    blocksOf, signBorrowed, signRecorded, signSpecs, signSpreads, tidyObjects,
} from './sign-specs.mjs';

const FILE = 'win32/x/functions.js';

test('a signature over a spec becomes its sig, and what the signature derives goes', ()=>{
    const { text, report } = signSpecs(`const table = {
    /**
     * BOOL BitBlt(HDC hdc, LARGE_INTEGER n, LPCSTR name)
     *
     * Moves pixels.
     */
    BitBlt: {
        argBytes: 16,
        quadwords: [1],
        addresses: [3],
        handler: args=>args[0],
    },
};
`, FILE);
    assert.match(text,
        /BitBlt: \{\n {8}sig: 'BOOL BitBlt\(HDC hdc, LARGE_INTEGER n, LPCSTR name\)',\n {8}handler/);
    assert.doesNotMatch(text, /argBytes|quadwords/);
    assert.doesNotMatch(text, /\* BOOL BitBlt/);
    assert.match(text, /\/\*\* Moves pixels\. \*\//);
    // 16 bytes is HDC (4) + a LARGE_INTEGER (8) + LPCSTR (4), the address the fourth dword.
    assert.equal(report.signed, 1);
    assert.equal(report.removed, 3);
    assert.deepEqual(report.overrides, []);
});

test('a field that differs from the signature stays, said in the report', ()=>{
    const { text, report } = signSpecs(`const t = {
    /** int f(int a, int b) */
    f: { argBytes: 12, handler: ()=>0 },
};
`, FILE);
    assert.match(text, /argBytes: 12/);
    assert.deepEqual(report.overrides, [{ spec: `${FILE}:f`, field: 'argBytes', written: '12',
        derived: '8' }]);
});

test('a comment that holds two signatures of its object is left to the readers of the old table',
    ()=>{
        const { text, report } = signSpecs(`const t = {
    /**
     * int f(int a)
     * int g(int a)
     */
    f: { argBytes: 4, handler: ()=>0 },
    g: { argBytes: 4, handler: ()=>0 },
};
`, FILE);
        assert.equal(report.signed, 0);
        assert.match(text, /int g\(int a\)/);
        assert.match(report.skipped[0], /a second signature in the comment/);
    });

test('a spec a helper makes is given its signature as signed(sig, spec)', ()=>{
    const { text, report } = signRecorded(`const t = {
    /** HANDLE CreateThing(LPCSTR name, DWORD flags) */
    CreateThing: makeThing(8),
    Other: { argBytes: 4, handler: ()=>0 },
};
`, FILE);
    assert.equal(report.signed, 1);
    assert.ok(text.includes(
        'CreateThing: signed(\'HANDLE CreateThing(LPCSTR name, DWORD flags)\', makeThing(8)),'));
    assert.match(text, /import \{ signed \} from '\.\.\/\.\.\/\.\.\/system\/signature\.js';/);
    assert.doesNotMatch(text, /\/\*\*/);
});


test('a helper that makes both spellings is given one signature for both', ()=>{
    const { text, report } = signSpreads(`const t = {
    /** BOOL PathIsUNCA(LPCSTR pszPath): two separators to start with. */
    ...both('PathIsUNC', 4, body),
};
`, FILE);
    assert.equal(report.signed, 1);
    assert.ok(text.includes(
        '...signedAll(\'BOOL PathIsUNCA(LPCSTR pszPath)\', both(\'PathIsUNC\', 4, body)),'));
    assert.ok(text.includes('/** Two separators to start with. */'));
});

test('a name the old table had gets the signature whose address places it names', ()=>{
    const a = 'const t = {\n    /** BOOL Find(LPCSTR a, DWORD b, LPVOID *c) */\n'
        + '    Find: { argBytes: 12, handler: ()=>0 },\n};\n';
    const b = 'const u = {\n    Find: { argBytes: 12, handler: ()=>0 },\n'
        + '    Other: { argBytes: 4, handler: ()=>0 },\n};\n';
    const first = signSpecs(a, 'win32/a.js').text;
    const { texts, report } = signBorrowed(new Map([['win32/a.js', first], ['win32/b.js', b]]),
        { Find: [0, 2] });
    assert.equal(report.signed, 1);
    assert.ok((texts.get('win32/b.js') ?? '').includes(
        'sig: \'BOOL Find(LPCSTR a, DWORD b, LPVOID *c)\''));
    const none = signBorrowed(new Map([['win32/a.js', first], ['win32/b.js', b]]), { Find: [1] });
    assert.equal(none.report.signed, 0, 'places that are not the table\'s name no signature');
});

test('signature blocks are read through their continuation lines, a sentence after kept', ()=>{
    assert.deepEqual(blocksOf(['', 'HRESULT Open(LPCSTR a,', '    DWORD b): opens it',
        'prose (not a signature)']), [{ first: 1, last: 2, sig: 'HRESULT Open(LPCSTR a, DWORD b)',
        names: ['Open'], said: 'Opens it' }]);
});

test('an object written as `{ ` and a line break is written as a block', ()=>{
    const tidy = tidyObjects('const t = {\n    A: { \n              sig: \'int A(void)\',\n'
        + '              handler: ()=>0 },\n};\n', FILE);
    assert.ok(tidy.includes(
        'A: {\n        sig: \'int A(void)\',\n        handler: ()=>0,\n    },'));
});
