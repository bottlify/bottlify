/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Files made of one another's bytes (`copyWithin`), which share the store's pieces till either is
 * written, against a model that copies them: seeded writes, cuts, growths, removals, moves and more
 * copies of all of them after, those that are a source's still among them, with so little room for
 * pieces at work that they are put away and brought back between.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testPageFile } from '../../../process/page-file.fixture.js';
import { createMemoryStore } from './memory-store.fixture.js';
import { PIECE_SIZE } from './memory-store.js';
import { createPageFileStore } from './page-file.js';
import { createOverlay } from './tree.js';

const NAMES = ['a', 'b', 'c', 'd', 'e'];
/** About a piece's edges, and small. */
const PLACES = [0, 1, 100, 5000, PIECE_SIZE - 3, PIECE_SIZE, PIECE_SIZE + 9, 2 * PIECE_SIZE + 77];

/** @param {number} seed */
const drawsOf = seed=>{
    let state = seed * 7919 + 1;
    return (/** @type {number} */ below)=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / 2 ** 32 * below);
    };
};
/** @param {number} length @param {number} salt */
const patterned = (length, salt)=>Buffer.from(Uint8Array.from({ length },
    (_, i)=>(i * 7 >> 4) + i + salt));

test('files that share pieces after a copy are each written, cut and removed alone', async()=>{
    const totals = { copies: 0, checked: 0 };
    for (let seed = 1; seed <= 6; seed++)
    {
        const draw = drawsOf(seed);
        const pageFile = await testPageFile({ budget: 48 << 20, segmentBytes: 4 << 20,
            disk: false });
        const of = { a: patterned(2 * PIECE_SIZE + 500, 1), b: patterned(700, 2) };
        const source = createMemoryStore({ a: new Uint8Array(of.a), b: new Uint8Array(of.b) });
        const store = createPageFileStore(pageFile);
        const tree = /** @type {any} */ (createOverlay({ source, writable: store }));
        /** @type {Map<string, Buffer>} */
        const model = new Map(Object.entries(of));
        /** @type {string[]} */
        const done = [];
        const check = ()=>{
            for (const name of NAMES)
            {
                const its = model.get(name);
                const stat = tree.stat([name]);
                assert.equal(stat?.size, its?.length, `${seed}: ${name} after ${done.slice(-6)}`);
                its && assert.ok(Buffer.compare(tree.read([name], 0, its.length), its) === 0,
                    `${seed}: the bytes of ${name} after ${done.slice(-6)}`);
                totals.checked++;
            }
        };
        for (let turn = 0; turn < 120; turn++)
        {
            const there = NAMES.filter(name=>model.has(name));
            const name = there[draw(there.length)] ?? 'a';
            const other = NAMES[draw(NAMES.length)];
            const what = there.length === 0 ? 'make' : ['copy', 'copy', 'copy', 'write', 'write',
                'write', 'cut', 'cut', 'remove', 'move', 'make'][draw(11)];
            done.push(`${what} ${name} ${other}`);
            const held = model.get(name) ?? Buffer.alloc(0);
            if (what === 'copy' && name !== other)
            {
                model.has(other) || tree.createFile([other]);
                assert.equal(tree.copyWithin([name], [other]), true);
                model.set(other, Buffer.from(held));
                totals.copies++;
            }
            else if (what === 'write')
            {
                const bytes = patterned([1, 40, 3000, PIECE_SIZE, PIECE_SIZE + 5][draw(5)], turn);
                const at = PLACES[draw(PLACES.length)];
                tree.write([name], at, bytes);
                const next = Buffer.alloc(Math.max(held.length, at + bytes.length));
                held.copy(next);
                bytes.copy(next, at);
                model.set(name, next);
            }
            else if (what === 'cut')
            {
                const size = PLACES[draw(PLACES.length)];
                tree.truncate([name], size);
                const next = Buffer.alloc(size);
                held.copy(next);
                model.set(name, next);
            }
            else if (what === 'remove')
            {
                tree.removeFile([name]);
                model.delete(name);
            }
            else if (what === 'move' && !model.has(other))
            {
                tree.moveFile([name], [other]);
                model.set(other, held);
                model.delete(name);
            }
            else if (what === 'make' && !model.has(other))
            {
                tree.createFile([other]);
                model.set(other, Buffer.alloc(0));
            }
            turn % 6 === 5 && check();
        }
        check();
        const { shared, sharedBytes, copiedBytes } = pageFile.diagnostics();
        assert.ok(shared > 20 && sharedBytes > copiedBytes, `${shared} shared, ${sharedBytes}`
            + ` bytes, ${copiedBytes} of them copied after`);
        NAMES.forEach(name=>model.has(name) && tree.removeFile([name]));
        assert.equal(pageFile.diagnostics().keptPieces + pageFile.diagnostics().workingPieces, 0,
            'every piece let go of with its last file');
    }
    assert.ok(totals.copies > 100, JSON.stringify(totals));
});
