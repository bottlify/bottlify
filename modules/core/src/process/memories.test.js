/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NoRoom, RoomRefused, openAccount } from '@bottlify/cellar';
import { memoryRefused, processMemories } from './memories.js';
import { testAccount } from '../layers/cpu/testing.fixture.js';

const MIB = 1 << 20;

test('a typed Cellar refusal or machine account failure means out of memory', ()=>{
    assert.equal(memoryRefused(new NoRoom('file', 4096, 'held')), true);
    assert.equal(memoryRefused(Object.assign(Error('no room'), { name: 'NoRoom' })), false);
    assert.equal(memoryRefused(new RoomRefused('no pages', 'none')), true);
    assert.equal(memoryRefused({ code: 'MACHINE_MEMORY' }), true);
    assert.equal(memoryRefused(Object.assign(Error('no pages'), { name: 'RoomRefused' })), false);
    assert.equal(memoryRefused(new RangeError('RoomRefused')), false);
    assert.equal(memoryRefused(null), false);
});

test('a process with every memory holder held is refused, not counted on the run', ()=>{
    const memoryBudget = testAccount();
    const { claimHolder, dropHolder } =
        processMemories({ options: { memoryBudget } });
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

test('a process gone gives back all it held of both accounts, where the run claimed its holder',
    ()=>{
        const memoryBudget = testAccount();
        const { claimHolder, holderOf, processGone } = processMemories({
            options: { memoryBudget } });
        const own = { name: 'own' };
        const lent = { name: 'lent' };
        const holder = claimHolder();
        holderOf.set(own, { holder, own: true });
        openAccount(memoryBudget.machine, { holder }).take(4 * MIB, 'guest');
        openAccount(memoryBudget.tab, { holder }).take(MIB, 'engine');
        const parents = claimHolder();
        holderOf.set(lent, { holder: parents, own: false });
        openAccount(memoryBudget.machine, { holder: parents }).take(MIB, 'guest');
        processGone(own);
        processGone(lent);
        assert.equal(openAccount(memoryBudget.machine).figures().used, MIB,
            'its own given back, the one its parent claimed left to the parent');
        assert.equal(openAccount(memoryBudget.tab).figures().used, 0);
        assert.equal(holderOf.size, 0);
    });

test('a holder claimed in one account past the run\'s claim is said, not shared', ()=>{
    const memoryBudget = testAccount();
    const { claimHolder } =
        processMemories({ options: { memoryBudget } });
    openAccount(memoryBudget.machine).claim();
    assert.throws(()=>claimHolder(), /holders 2, 1, 1 of the machine, the tab and the code/);
});

test('each process pays only for actual pages and its own engine', ()=>{
    const memoryBudget = testAccount({ machineMemory: 48 * MIB, tabMemory: 64 * MIB });
    const { roomForProcess, claimHolder, dropHolder } =
        processMemories({ options: { memoryBudget } });
    const first = claimHolder();
    const child = claimHolder();
    const machine = openAccount(memoryBudget.machine, { holder: first });
    for (const holder of [first, child])
    {
        roomForProcess(holder);
        assert.equal(machine.figures().used, 0);
        assert.equal(openAccount(memoryBudget.tab, { holder }).heldBy('engine'), 32 * MIB);
    }
    assert.ok(machine.take(16 * MIB, 'guest'));
    assert.equal(machine.take(33 * MIB, 'guest'), false);
    dropHolder(child);
    assert.equal(machine.figures().used, 16 * MIB);
    dropHolder(first);
    assert.equal(machine.figures().used, 0);
    assert.equal(openAccount(memoryBudget.tab).figures().used, 0);
});

test('refusing the tab retains no guest or engine bytes', ()=>{
    const memoryBudget = testAccount({ machineMemory: 48 * MIB, tabMemory: 16 * MIB });
    const { roomForProcess, claimHolder, dropHolder } =
        processMemories({ options: { memoryBudget } });
    const holder = claimHolder();
    assert.throws(()=>roomForProcess(holder), { code: 'MACHINE_MEMORY' });
    assert.equal(openAccount(memoryBudget.machine).figures().used, 0);
    assert.equal(openAccount(memoryBudget.tab).figures().used, 0);
    dropHolder(holder);
});

test('a full machine refuses the actual frame and the next holder can use it once returned', ()=>{
    const memoryBudget = testAccount({ machineMemory: MIB, tabMemory: 64 * MIB });
    const { roomForProcess, claimHolder, dropHolder } =
        processMemories({ options: { memoryBudget } });
    const machine = openAccount(memoryBudget.machine);
    assert.ok(machine.take(MIB, 'guest'));
    const holder = claimHolder();
    roomForProcess(holder);
    const process = openAccount(memoryBudget.machine, { holder });
    assert.equal(process.take(65536, 'guest'), false);
    machine.give(MIB, 'guest');
    assert.ok(process.take(65536, 'guest'));
    dropHolder(holder);
    assert.equal(machine.figures().used, 0);
    assert.equal(openAccount(memoryBudget.tab).figures().used, 0);
});

test('closing a space never puts the whole run on the next process spare list', ()=>{
    const memoryBudget = testAccount();
    const parts =
        processMemories({ options: { memoryBudget } });
    const process = { wasmMemory: ()=>assert.fail('never collect the memory of the run') };
    const holder = parts.claimHolder();
    parts.holderOf.set(process, { holder, own: true });
    parts.processGone(process);
    assert.equal(parts.holderOf.size, 0);
    assert.equal(parts.claimHolder(), holder);
    assert.equal('keepSpare' in parts, false);
    parts.dropHolder(holder);
});
