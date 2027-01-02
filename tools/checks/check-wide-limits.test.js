/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../../modules/core/src/layers/win32/common/guest.fixture.js';
import { READERS, argumentsAt, findCharacterLimits, inBytes } from './check-wide-limits.mjs';

test('the readers looked at are the guest\'s, and take their limit in bytes', ()=>{
    const guest = /** @type {Record<string, any>} */ (guestOver(new Uint8Array(0x100)));
    guest.W.write(0x10, 'abcdef');
    for (const [name, place] of READERS)
    {
        assert.equal(typeof guest[name], 'function', `${name} is a reader no more`);
        const answer = guest[name](0x10, ...place === 2 ? [true] : [], 6);
        assert.equal(typeof answer === 'number' ? answer / 2 : answer.length, 3, name);
    }
});

test('a limit passes when it says bytes', ()=>{
    for (const limit of ['MAX_PATH * 2', '(MAX_ATOM_NAME + 1) * 2', 'MAX_WIDE_BYTES', '0x10000',
        '2 << 20', 'WHOLE', 'limit', 'maxLength', 'wide ? MAX_NAME * 2 : MAX_NAME',
        'MAX_TEXT * unit', '2 * MAX_TEXT'])
    {
        assert.ok(inBytes(limit), limit);
    }
    for (const limit of ['MAX_PATH', '260', 'MAX_NAME', '0x400', 'length', 'MAX_TEXT'])
    {
        assert.ok(!inBytes(limit), limit);
    }
    assert.ok(inBytes('LONGEST', 'const LONGEST = 0x10000;'), 'a bound of the file\'s own');
    assert.ok(!inBytes('MAX_NAME', 'const MAX_NAME = 260;'), 'a size is none');
});

test('the arguments of a call are split at its own commas only', ()=>{
    const code = 'guest.wstr(read(at, 4), Math.min(a, b) * 2);';
    assert.deepEqual(argumentsAt(code, code.indexOf('(')), ['read(at, 4)', 'Math.min(a, b) * 2']);
});

test('a read in characters is found with its line, one of a narrow string is not', ()=>{
    const code = [
        'const a = guest.wstr(name, MAX_PATH);',
        'const b = guest.wstr(name, MAX_PATH * 2);',
        'const c = guest.text(name, false, MAX_PATH);',
        'const d = guest.text(at, wide,',
        '    MAX_NAME);',
        'const e = guest.text(at, wide, length, true);',
        'const f = guest.wstr(name);',
    ].join('\n');
    assert.deepEqual(findCharacterLimits(code), { reads: 3, found: [
        { line: 1, limit: 'MAX_PATH' }, { line: 4, limit: 'MAX_NAME' }] });
});
