/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkSources, wideCharacter } from './check-source-characters.mjs';

/** A checkout of these files, checked. @param {Record<string, string>} files */
function checked(files, known = new Map()){
    const root = mkdtempSync(join(tmpdir(), 'source-characters-'));
    try
    {
        for (const [name, text] of Object.entries(files))
        {
            mkdirSync(dirname(join(root, name)), { recursive: true });
            writeFileSync(join(root, name), text);
        }
        return checkSources(root, known);
    }
    finally
    {
        rmSync(root, { recursive: true, force: true });
    }
}

test('a wide character fails in a comment and in data, with its line; Latin-1 does not', ()=>{
    const { files, faults } = checked({
        'modules/a/src/comment.js': '// one\n// a \u2014 b\n',
        'modules/a/src/deep/data.mjs': "export const a = '\u{1f600}';\n",
        'modules/b/src/latin.js': "// \u00a9\nexport const b = '\u00ff';\n",
        'modules/b/src/escaped.js': "export const c = '\\u2026';\n",
    });
    assert.equal(files, 4);
    assert.deepEqual(faults.map(fault=>fault.split(' makes ')[0]).sort(), [
        'modules/a/src/comment.js:2: U+2014', 'modules/a/src/deep/data.mjs:1: U+1F600']);
});

test('tests and fixtures may hold what they like', ()=>{
    const wide = "export const a = '\u2026';\n";
    assert.deepEqual(checked({ 'modules/a/src/a.js': '', 'modules/a/src/a.test.js': wide,
        'modules/a/src/a.itest.js': wide, 'modules/a/src/a.fixture.js': wide }),
    { files: 1, faults: [] });
});

test('a known file passes while it is wide, and fails once it is not', ()=>{
    const known = new Map([['modules/a/src/a.js', 'a reason']]);
    assert.deepEqual(checked({ 'modules/a/src/a.js': '// \u2192\n' }, known).faults, []);
    assert.match(checked({ 'modules/a/src/a.js': '// ->\n' }, known).faults.join(),
        /a\.js: listed in KNOWN and no longer wide/);
});

test('a tree with no source is a fault, not a pass', ()=>{
    assert.deepEqual(checked({ 'modules/a/src/a.md': '' }).faults, ['no source file found']);
});

test('the first wide character is told by its place', ()=>{
    assert.deepEqual(wideCharacter('ab\nc\u0100'), { index: 4, line: 2, code: 'U+0100' });
    assert.equal(wideCharacter('\u00ff'), null);
});
