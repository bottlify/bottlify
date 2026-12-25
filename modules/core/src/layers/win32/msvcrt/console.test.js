/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createConsoleFunctions } from './console.js';
import { EINVAL } from './globals.js';
import { guestWindow } from './guest-window.fixture.js';

for (const { letter, end, texts } of /** @type {const} */ ([
    { letter: '', end: -1, texts: ['_cgets', '_cputs'] },
    { letter: 'w', end: 0xffff, texts: ['_cgetws', '_cputws'] }]))
{
    test(`a console with no keys, ${letter === '' ? 'narrow' : 'wide'}`, ()=>{
        const guest = guestWindow(new Uint8Array(0x400).fill(0xcc));
        /** @type {string[]} */
        const shown = [];
        /** @type {number[]} */
        const errno = [];
        const table = createConsoleFunctions({ guest, errno: code=>void errno.push(code),
            put: bytes=>void shown.push(String.fromCharCode(...bytes)) });
        const call = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
            table[name.replace('@', letter)].handler(args);
        const [gets, puts] = texts;

        assert.equal(call('_get@ch'), end);
        assert.equal(call('_get@che'), end);
        assert.deepEqual(shown, [], 'no end of input is echoed');
        assert.equal(call('_unget@ch', 0x41), 0x41);
        assert.equal(call('_unget@ch', 0x42), end, 'one key alone is kept');
        assert.equal(call('_kbhit'), letter === '' ? 1 : 0);
        assert.equal(call('_get@che'), 0x41);
        assert.equal(call('_get@ch'), end);
        assert.equal(call('_put@ch', 0x43), 0x43);
        if (letter === '')
        {
            guest.writeAnsi(0x100, 'text');
        }
        else
        {
            guest.writeWide(0x100, 'text');
        }
        assert.equal(call(puts, 0x100), 0);
        assert.deepEqual(shown, ['A', 'C', 'text']);
        assert.equal(call(puts, 0), -1);

        assert.equal(call(gets, 0x200), 0);
        assert.equal(call(`${gets}_s`, 0x200, 8, 0x300), 0);
        assert.deepEqual([guest.u8(0x200), guest.u32(0x300)], [0, 0], 'an empty line');
        assert.equal(call(`${gets}_s`, 0x200, 0, 0x300), EINVAL);
        assert.deepEqual(errno, [EINVAL, EINVAL]);
    });
}
