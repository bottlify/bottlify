/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { corpus, OPTIONS } from '../../../../tools/lib/emit-corpus.mjs';
import { regionModule } from '../region-module.js';
import { guardTables, wordTable, closeTables, openTables } from './workspace.js';

let asked = 0;

/** @param {string | symbol} key @param {number} length @param {string} what */
function own(key, length, what){
    asked++;
    const at = Number(key);
    if (!Number.isInteger(at) || at < 0 || at >= length)
    {
        throw new RangeError(`${what} ${String(key)} of a table of ${length} words`);
    }
}

/** A table that says so where it is asked for what is not its own.
 * @param {import('./workspace.js').Words} view @param {number} length */
const watched = (view, length)=>new Proxy(/** @type {Record<string, any>} */ (view), {
    get(table, key){
        own(key, length, 'read');
        return table[/** @type {string} */ (key)];
    },
    set(table, key, value){
        own(key, length, 'write');
        table[/** @type {string} */ (key)] = value;
        return true;
    },
});

test('the guard sees a word past a table\'s own, read or written, and a question of its view',
    t=>{
        openTables();
        t.after(()=>{
            guardTables(null);
            closeTables();
        });
        guardTables(watched);
        const table = wordTable(33, 4);
        assert.equal(table[32], 4);
        assert.throws(()=>table[33], /read 33 of a table of 33/);
        assert.throws(()=>{
            table[33] = 1;
        }, /write 33 of a table of 33/);
        assert.throws(()=>/** @type {any} */ (table).length, /read length/);
    });

for (const bits of /** @type {const} */ ([32, 64]))
{
    // A view goes on past its table into another's words: once such an access was lost, and now
    // it would change them, or answer with them, and say nothing.
    test(`emitting ${bits}-bit regions asks no table past its own words`, t=>{
        t.after(()=>guardTables(null));
        let regions = 0;
        asked = 0;
        for (const { name, code, at, entry } of corpus(bits, 6, 40))
        {
            for (const options of OPTIONS)
            {
                const module = ()=>regionModule({ code, at, entry, bits, ...options }).wasm;
                guardTables(null);
                const expected = module();
                guardTables(watched);
                assert.deepEqual(module(), expected, name);
                regions++;
            }
        }
        assert.ok(regions > 200 && asked > 100 * regions, `${asked} words asked of ${regions}`);
    });
}
