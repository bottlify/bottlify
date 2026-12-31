/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { heldDigests, heldRows } from './held-rows.js';

/** @param {any} record */
const recordOf = record=>/** @type {import('./state.js').RegionRecord} */ (record);

test('a live region\'s row says what it holds, its share of its module and what forming was told',
    ()=>{
        const second = ()=>{};
        /** @type {any} */
        const whole = { exports: { r0: ()=>{}, r2: second } };
        /** @type {any} */
        const held = { instance: whole, bytes: 4000, functions: 4, records: new Set() };
        const one = recordOf({ entry: 0x1000, hash: 'a', entryTop: 3, held, moduleKey: 'm',
            targets: [[0x1008, [0x3000]]], stops: [0x2000], bases: [[0x1010, 7]], floats: true,
            narrow: true });
        const cut = recordOf({ entry: 0x1200, hash: 'c', entryTop: 0, anyTop: true,
            moduleKey: 'm',
            held: { instance: {}, bytes: 90, functions: 1, records: new Set([1]) } });
        const other = recordOf({ entry: 0x1100, hash: 'b', entryTop: 0, anyTop: true, held });
        held.records.add(one).add(other);
        /** @type {Map<unknown, [number, number][]>} */
        const spans = new Map([[one, [[0x1000, 0x1010], [0x1020, 0x1040]]],
            [other, [[0x1100, 0x1110]]], [cut, [[0x1200, 0x1210]]]]);
        const keyOf = (/** @type {unknown} */ instance)=>(instance === whole ? 'm' : undefined);
        assert.deepEqual(heldRows([one, other, cut], record=>spans.get(record) ?? [], keyOf, {
            fnOf: record=>(record === one ? second : undefined),
            ageOf: record=>(record === one ? 'older' : '0') }), [
            // Two of the module's four functions have no region: half its bytes, by 48 to 16.
            { entry: 0x1000, hash: 'a', top: 3, form: 'narrow floats', wasm: 1500, module: 'm',
                cutFrom: null, in: 0, name: 'r2', age: 'older',
                spans: [0x1000, 0x1010, 0x1020, 0x1040],
                targets: [[0x1008, [0x3000]]],
                stops: [0x2000], bases: [[0x1010, 7]] },
            { entry: 0x1100, hash: 'b', top: -1, form: '', wasm: 500, module: 'm', cutFrom: null,
                in: 0, name: null, age: '0', spans: [0x1100, 0x1110], targets: [],
                stops: [], bases: [] },
            { entry: 0x1200, hash: 'c', top: -1, form: '', wasm: 90, module: null,
                cutFrom: 'm', in: 1, name: null, age: '0', spans: [0x1200, 0x1210],
                targets: [], stops: [], bases: [] },
        ]);
        // The digests are of the same rows, and the modules whole, dead functions with them.
        assert.deepEqual(heldDigests([held, /** @type {any} */ (cut.held)].map(module=>
            (module === held ? held : { ...module, records: new Set([cut]) })), keyOf,
        record=>spans.get(record) ?? []), { modules: [['m', 4000], ['', 90]],
            regions: [['1000/a/3', 1500], ['1100/b/-1', 500], ['1200/c/-1', 90]] });
    });
