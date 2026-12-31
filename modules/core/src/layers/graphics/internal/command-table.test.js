/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A renderer in Rust plays a ring only with the numbers the ring writes its calls by. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stamped } from '../../../../scripts/stamped.mjs';
import { ofTable, stampOf } from './command-table.js';
import { GL_COMMANDS } from '../opengl/commands.js';
import { COMMANDS, commandSlot } from '../d3d9/commands.js';

/** @type {[string, Parameters<typeof stampOf>[0], string][]} */
const BUILT = [['OpenGL', GL_COMMANDS, '../opengl-core/live/renderer.wasm'],
    ['Direct3D 9', { COMMANDS, commandSlot }, '../d3d9-core/d3d9.wasm']];

for (const [name, set, file] of BUILT)
{
    test(`${name}: the module in the tree was built with the ring's own table, and is refused`
        + ' beside one a call was added to', ()=>{
        const module = new WebAssembly.Module(readFileSync(new URL(file, import.meta.url)));
        assert.equal(ofTable(module, stampOf(set)), module);
        const more = stampOf({ COMMANDS: { added: {}, ...set.COMMANDS },
            commandSlot: called=>(called === 'added' ? 0 : set.commandSlot(called) + 1) });
        assert.throws(()=>ofTable(module, more), /another command table/);
    });
}

test('the same calls in another order have another stamp, and a module with none is refused', ()=>{
    /** @param {string[]} names */
    const over = names=>stampOf({ COMMANDS: Object.fromEntries(names.map(name=>[name, {}])),
        commandSlot: name=>names.indexOf(name) });
    assert.notEqual(over(['Clear', 'Draw']), over(['Draw', 'Clear']));
    const bare = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
    assert.throws(()=>ofTable(new WebAssembly.Module(bare), '1:0'), /none/);
    const module = new WebAssembly.Module(stamped(bare, '1:0'));
    assert.equal(ofTable(module, '1:0'), module);
});
