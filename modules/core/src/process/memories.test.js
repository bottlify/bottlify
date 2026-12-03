/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openAccount } from '@bottlify/cellar';
import { processMemories } from './memories.js';
import { createRunAccount } from '../layers/cache/account.js';

const MIB = 1 << 20;

/** A gone process's memory of `mib` MiB, as far as keeping it goes. @param {number} mib */
const spare = mib=>/** @type {any} */ ({ memory: { buffer: { byteLength: mib * MIB } } });

test('a run keeps gone processes\' memories up to 2 GiB of length in all, oldest out first', ()=>{
    const { keepSpare, spareMemories } = processMemories({
        options: { memoryBudget: createRunAccount() } });
    const [a, b, c] = [spare(1024), spare(512), spare(768)];
    keepSpare(a);
    keepSpare(b);
    assert.deepEqual(spareMemories, [a, b], '1.5 GiB kept');
    keepSpare(c);
    assert.deepEqual(spareMemories, [b, c], 'past 2 GiB the oldest went');
    keepSpare(spare(4096));
    assert.deepEqual(spareMemories, [], 'a memory of 4 GiB is never kept, and it pushed the rest');
});

test('a process with every memory holder held is refused, not counted on the run', ()=>{
    const memoryBudget = createRunAccount();
    const { claimHolder, dropHolder } = processMemories({ options: { memoryBudget } });
    const held = [];
    for (let i = 0; i < 127; i++)
    {
        held.push(claimHolder());
    }
    assert.ok(held.every(holder=>holder > 0), 'each its own holder');
    assert.throws(()=>claimHolder(), /every holder of the machine's memory is held/);
    openAccount(memoryBudget.tab, { holder: held[0] }).take(MIB, 'translation');
    dropHolder(held[0]);
    assert.equal(openAccount(memoryBudget.tab).figures().used, 0,
        'what it held of the tab went with it');
    assert.equal(claimHolder(), held[0], 'one that ended makes room for the next');
});

test('a holder claimed in one account past the run\'s claim is said, not shared', ()=>{
    const memoryBudget = createRunAccount();
    const { claimHolder } = processMemories({ options: { memoryBudget } });
    openAccount(memoryBudget.machine).claim();
    assert.throws(()=>claimHolder(), /holder 2 of the machine is 1 of the tab/);
});
