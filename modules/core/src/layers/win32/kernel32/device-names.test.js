/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePath } from '../../filesystem/internal/paths.js';
import { HANDLE_STDIN, HANDLE_STDOUT } from './console.js';
import { deviceOpenedBy } from './device-names.js';

const named = (/** @type {string} */ name, writes = false)=>deviceOpenedBy(name,
    path=>parsePath(path).device, writes);

test('the null device is opened by its name in any folder and with any extension', ()=>{
    for (const name of ['NUL', 'nul', 'NUL:', 'C:\\a\\nul', 'a/b/Nul.txt', '\\\\.\\NUL', '\\\\.\\nul'])
    {
        assert.equal(named(name), 'nul', name);
    }
    for (const name of ['', 'nul1', 'annul', 'C:\\nul\\a',
        '\\\\?\\C:\\a\\nul', '\\\\.\\C:\\nul', 'COM1'])
    {
        assert.equal(named(name), null, name);
    }
});

test('the console\'s input and output are its standard handles, CON by what it is opened for', ()=>{
    assert.equal(named('CONIN$'), HANDLE_STDIN);
    assert.equal(named('C:\\a\\conout$'), HANDLE_STDOUT);
    assert.equal(named('\\\\.\\CONOUT$'), HANDLE_STDOUT);
    assert.equal(named('CON'), HANDLE_STDIN);
    assert.equal(named('con', true), HANDLE_STDOUT);
    assert.equal(named('ACONOUT$'), null);
});
