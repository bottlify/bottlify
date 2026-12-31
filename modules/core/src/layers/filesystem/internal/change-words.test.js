/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHANGE_KINDS, CHANGE_WORDS } from '../../../system/change-kinds.js';
import { changeKindOf, createChangeWords } from './change-words.js';
import { createMemoryStore } from './memory-store.fixture.js';
import { createOverlay } from './tree.js';
import { volumeHandlers } from './volume-link.js';

/** A drive with a file, and which of a process's words each change of it raised. */
function drive(){
    const changes = createChangeWords();
    const words = new Int32Array(CHANGE_WORDS);
    changes.lend(1, words);
    const tree = /** @type {any} */ (createOverlay({ writable: createMemoryStore(), changes }));
    /** @param {() => void} change @returns {number[]} */
    const raised = change=>{
        words.fill(0);
        change();
        return [...words.keys()].filter(kind=>words[kind] !== 0);
    };
    return { changes, tree, raised, words };
}
const ALL = Array.from({ length: CHANGE_WORDS }, (_, word)=>word);

test('a change of what a file holds raises its own word, by any name; a name\'s, them all', ()=>{
    const { tree, raised, changes } = drive();
    assert.deepEqual(raised(()=>tree.createFile(['A.bin'])), [], 'a new file is in no window');
    const kind = [changeKindOf('a.BIN')];
    assert.ok(kind[0] < CHANGE_KINDS);
    assert.deepEqual(raised(()=>tree.write(['a.bin'], 0, new Uint8Array(9))), kind);
    assert.deepEqual(raised(()=>tree.truncate(['a.bin'], 9)), [], 'as long as it was');
    assert.deepEqual(raised(()=>tree.truncate(['a.bin'], 8)), kind);
    assert.deepEqual(raised(()=>tree.setModified(['a.bin'], 5)), []);
    assert.deepEqual(raised(()=>tree.link(['a.bin'], ['b.bin'])), ALL);
    assert.deepEqual(raised(()=>tree.write(['b.bin'], 0, new Uint8Array(1))),
        [changeKindOf(tree.stat(['a.bin']).identity)], 'by its other name');
    assert.deepEqual(raised(()=>tree.moveFile(['b.bin'], ['c.bin'])), ALL);
    assert.deepEqual(raised(()=>tree.removeFile(['c.bin'])), ALL);
    assert.deepEqual(raised(()=>assert.throws(()=>tree.write(['none'], 0, new Uint8Array(1)))),
        ALL, 'one that failed may have changed any');
    changes.leave(1);
    assert.deepEqual(raised(()=>tree.write(['a.bin'], 0, new Uint8Array(1))), []);
});

test('a process across a link has its words raised where they lie, until it leaves', ()=>{
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const { changes, tree } = drive();
    /** @type {Set<number>} */
    const lent = new Set();
    const { volume } = volumeHandlers({ drives: new Map(), volumes: new Map(), changes, memory },
        lent);
    volume.lend(7, 4096);
    tree.createFile(['a']);
    tree.write(['a'], 0, new Uint8Array(1));
    const words = new Int32Array(memory.buffer, 4096, CHANGE_WORDS);
    assert.equal(words[changeKindOf('a')], 1);
    assert.deepEqual([...lent], [7]);
    volume.leave(7);
    tree.write(['a'], 0, new Uint8Array(1));
    assert.equal(words[changeKindOf('a')], 1, 'its memory is another\'s');
    assert.deepEqual([...lent], []);
});
