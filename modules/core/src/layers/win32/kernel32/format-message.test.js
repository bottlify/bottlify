/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatMessageText } from './format-message.js';

const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;

/** Strings by the address a slot holds for them. */
const STRINGS = new Map([[0x100, 'test'], [0x104, 't'], [0x108, 'eaten'], [0x10c, 'unused']]);

/**
 * @param {string} source
 * @param {{ args?: (number | bigint)[] | null, array?: boolean, width?: number,
 *           ignore?: boolean, room?: number, slot?: 4 | 8 }} [options]
 *           slot: an argument's bytes, a 32-bit caller's unless given
 */
const format = (source, options = {})=>formatMessageText(source, {
    wide: true,
    ignoreInserts: options.ignore ?? false,
    width: options.width ?? 0,
    args: options.args === null || options.args === undefined ? null
        : { array: options.array ?? false, width: options.slot ?? 4,
            read: slot=>BigInt(options.args?.[slot] ?? 0) },
    readString: address=>STRINGS.get(address) ?? '',
    room: options.room,
});

/** @param {string} source @param {Parameters<typeof format>[1]} [options] */
const text = (source, options)=>{
    const formatted = format(source, options);
    assert.equal(formatted.error, 0, source);
    return formatted.text;
};

test('the escapes: %0 ends, %n %r %t, and %, ., !, space and any other character as itself', ()=>{
    // Wine's format_msg.c test_message_from_string.
    assert.equal(text('test%0test'), 'test');
    assert.equal(text('yah%!%0   '), 'yah!');
    assert.equal(text('% %   '), '    ');
    assert.equal(text(' %%%% '), ' %% ');
    assert.equal(text(' %.%.  ', { args: [] }), ' ..  ');
    assert.equal(text('%n%r%t'), '\r\n\r\t');
    assert.equal(text('hi\n'), 'hi\r\n');
    assert.equal(text('\r\r\n'), '\r\n\r\n');
    assert.equal(format('test%').error, ERROR_INVALID_PARAMETER);
    assert.equal(format('test%').text, 'test', 'what was formatted before the error');
    assert.equal(format('%1').error, ERROR_INVALID_PARAMETER, 'an insert with no arguments');
});

test('with IGNORE_INSERTS only %0, %n, %r and %t are escapes', ()=>{
    assert.equal(text('test%1%2!*.*s!%99', { ignore: true }), 'test%1%2!*.*s!%99');
    assert.equal(text('%%% %.%!', { ignore: true }), '%%% %.%!');
    assert.equal(text('%n%r%t%0x', { ignore: true }), '\r\n\r\t');
});

test('inserts: strings, characters and numbers as printf writes them', ()=>{
    assert.equal(text('%1!s!', { args: [0x100] }), 'test');
    assert.equal(text('%1', { args: [0x100] }), 'test');
    assert.equal(text('%1', { args: [0] }), '(null)');
    assert.equal(text('%1%3%2%1', { args: [0x104, 0x100, 0x108] }), 'teatentestt');
    assert.equal(text('%1!c!%2!lc!%3!C!', { args: [0x74, 0x65, 0x73] }), 'tes');
    assert.equal(text('%1!4d!|%1!-4d!|%2!4X!|%2!#x!', { args: [1, 0x1ab] }),
        '   1|1   | 1AB|0x1ab');
    assert.equal(text('%1!4.2u!', { args: [3] }), '  03');
    assert.equal(text('%1!3s!', { args: [0x104] }), '  t');
    assert.equal(text('%1!I64u!', { args: [0xffffffff, 0xffffffff] }), '18446744073709551615');
    assert.equal(text('%1!I64d!', { args: [0xffffffff, 0xffffffff] }), '-1');
});

test('a 64-bit caller\'s arguments are quadwords: an I64 is one, a narrower one its low half', ()=>{
    const slot = /** @type {const} */ (8);
    assert.equal(text('%1!I64u! %2!I64x! %3!u!', { slot, args: [2n ** 64n - 1n, 2n ** 32n,
        0xcccccccc_00000022n] }), '18446744073709551615 100000000 34');
    assert.equal(text('%3!I64x! %1!d!', { slot, args: [0xcccccccc_ffffffffn, 2, 3n << 32n] }),
        '300000000 -1', 'the ones skipped a slot each');
    assert.equal(text('%1!p! %1!Ix!', { slot, args: [0x1_4000_1000n] }),
        '0000000140001000 140001000');
    assert.equal(text('%1!*s!', { slot, args: [0xcccccccc_00000004n, 0x104] }), '   t');
    assert.equal(text('%1!p!', { args: [0x1000] }), '00001000');
});

test('a * from a va_list is the next argument read; an insert seen before is what it was', ()=>{
    assert.equal(text('%1!*s!', { args: [4, 0x104] }), '   t');
    assert.equal(text('%1!*.*u!,%1!*.*u!', { args: [5, 3, 1, 4, 2] }), '  001, 0002');
    assert.equal(text('%1!*.*u!,%3!*.*u!', { args: [5, 3, 1, 6, 4, 2] }), '  001,  0002');
});

test('a * from an array is the insert\'s slot, then the slots after the last one used', ()=>{
    const args = [6, 4, 2, 5, 3, 1];
    assert.equal(text('%1!*.*u!,%1!*.*u!', { args, array: true }), '  0002, 00003');
    assert.equal(text('%1!*.*u!,%4!*.*u!', { args, array: true }), '  0002,  001');
});

test('a width breaks a line before it, at its last space, or where it is full', ()=>{
    // Wine's format_msg.c test_message_wrap.
    const cases = /** @type {[number, string, string][]} */ ([
        [20, 'short long line', 'short long line'],
        [11, 'short long line', 'short long\r\nline'],
        [20, 'short long long line', 'short long long\r\nline'],
        [10, 'short long line', 'short\r\nlong line'],
        [16, 'short long    line', 'short long\r\nline'],
        [12, 'short long    line', 'short long\r\n  line'],
        [12, 'short long    wordlongerthanaline', 'short long\r\n\r\nwordlongerth\r\nanaline'],
        [11, '   shortlong line', '\r\nshortlong\r\nline'],
        [5, '                ', '\r\n\r\n\r\n '],
        [8, 'shortlon', 'shortlon\r\n'],
        [8, 'shortlongline', 'shortlon\r\ngline'],
        [11, 'short\nlong line', 'short long\r\nline'],
        [8, 'short%rlong line', 'short\rlong\r\nline'],
        [11, 'short long\tline', 'short\r\nlong\tline'],
        [0xff, 'hi\r\n', 'hi '],
        [0xff, '\r\r\n', '  '],
    ]);
    for (const [width, source, expected] of cases)
    {
        assert.equal(text(source, { width }), expected, `${width}: ${JSON.stringify(source)}`);
    }
});

test('a text longer than the room stops before the next argument is read', ()=>{
    const formatted = format('%1!s! %2!s!', { args: [0x108, 0x10c], room: 0 });
    assert.equal(formatted.error, ERROR_INSUFFICIENT_BUFFER);
    assert.equal(formatted.reads, 1);
});

test('a va_list read out of order: the arguments skipped are read at the insert\'s size', ()=>{
    // Wine's rtlstr.c test_RtlFormatMessage, as 32-bit Windows answers it.
    assert.equal(text('%1!#I64x! %2!x!', { args: [0x1234, 0x5678, 0xbeef] }),
        '0x567800001234 beef');
    assert.equal(text('%3!#I64x! %4!#I64x! %3!x! %1!x!', { args: [1, 2, 3, 4, 0x33334444,
        0x11112222, 0x77778888, 0x55556666, 0xbeef] }),
    '0x1111222233334444 0x5555666677778888 33334444 1');
    assert.equal(text('%2!x! %1!I64x!', { args: [0x1234, 0x5678, 0xbeef] }), '5678 1234');
    assert.equal(text('%2!*.*I64x! %1!u! %4!u! %2!u!', { args: [19, 17, 15, 13, 11, 9, 7] }),
        '  000090000000b 19 7 15');
});

test('a specification is printf\'s: ll and h sizes, what follows the conversion, and none', ()=>{
    assert.equal(text('%1!#llx!%2!#x!%1!#hx!', { args: [0x123456, 0x789abc] }),
        '0x1234560x789abc0x3456', 'll is a long; h a short');
    assert.equal(text('%1!Saa!', { args: [0x100] }), 'testaa');
    assert.equal(text('ab%1!!cd', { args: [0x100] }), 'abcd');
    assert.equal(text('%1!**u!', { args: [34] }), '*u');
    assert.equal(text('%1!0.3+*u!', { args: [34] }), '+*u');
    assert.equal(format('aa%1!***u!', { args: [34] }).error, 87, 'three stars');
    assert.equal(text('abc%1!#.000000000000000000000000000x!', { args: [34] }), 'abc0x22');
    assert.equal(format('abc%1!#.0000000000000000000000000000x!', { args: [34] }).error, 87,
        'longer than thirty characters');
});
