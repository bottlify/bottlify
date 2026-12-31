/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modulesOf, placesIn } from './check-wasm-places.mjs';

const wasm = (/** @type {string} */ text)=>Buffer.from(`\0asm\x01\0\0\0${text}\0`, 'latin1');

test('a place of a machine is found, and a name the build told anew is not', ()=>{
    for (const place of ['/opt/x/library/core/src/slice/iter.rs', 'C:\\r\\core\\src\\mod.rs',
        'D:/tree/lib.rs', 'x/.cargo/registry/a.rs', '/rustc/library/core/src/a.rs'])
    {
        assert.deepEqual(placesIn(wasm(`\x05${place}`)), [place]);
    }
    assert.deepEqual(placesIn(wasm('\x05integer.rs\0/rustc/20ddd01/library/core/src/a.rs\0a/b.rs')),
        []);
});

test('a module kept as text is read as one kept as bytes, and one not read is an error', ()=>{
    const module = wasm('/opt/x/a.rs');
    const text = `export const MODULE_BASE64 = [\n    '${module.toString('base64')
        .match(/.{1,8}/g)?.join('\',\n    \'')}',\n].join('');\n`;
    assert.deepEqual(modulesOf('a.bytes.js', ()=>Buffer.from(text)), [module]);
    assert.deepEqual(modulesOf('a.bytes.js', ()=>Buffer.from(
        `export const a = new Uint8Array([\n    ${[...module].join(', ')},\n]);\n`)).map(placesIn),
    [['/opt/x/a.rs']]);
    assert.deepEqual(modulesOf('a.wasm', ()=>module), [module]);
    assert.deepEqual(modulesOf('a.js', ()=>assert.fail()), []);
    assert.throws(()=>modulesOf('a.bytes.js', ()=>Buffer.from('other')), /no module to read/);
});
