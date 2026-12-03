/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openAccount } from '@bottlify/cellar';
import { NOT_MEASURED, withZones, zonesTable } from './memory-zones.js';
import { createRunAccount } from './layers/cache/account.js';

const MIB = 1024 * 1024;

/**
 * The run's accounts holding these, as the cpu layer reports them: each kind
 * taken from the account that names it.
 *
 * @param {Record<string, number>} kinds
 * @param {{ machineMemory?: number, tabMemory?: number }} [sizes]
 */
const metricsOf = (kinds, sizes = { machineMemory: 1024 * MIB })=>{
    const accounts = createRunAccount(sizes);
    const machine = openAccount(accounts.machine);
    const tab = openAccount(accounts.tab);
    for (const [kind, bytes] of Object.entries(kinds))
    {
        const account = accounts.machine.kinds.includes(kind) ? machine : tab;
        assert.equal(account.take(bytes, kind), true);
    }
    return { machineMemory: { ...machine.figures(), refusedGrows: 0 }, tabMemory: tab.figures() };
};

/** @param {Record<string, number | string>} kinds */
const sum = kinds=>Object.values(kinds).reduce((/** @type {number} */ total, bytes)=>total
    + /** @type {number} */ (bytes), 0);

test('each account is the sum of its kinds, each accounted zone\'s pools beside it; what no'
    + ' account counts is named, and a layer that says nothing is named not measured', ()=>{
    const accounts = metricsOf({ guest: 512 * MIB, engine: 32 * MIB, translation: 16 * MIB,
        cache: 16 * MIB });
    const table = zonesTable([
        { name: 'cpu', metrics: { ...accounts, bytesHeld: {
            guest: { heap: 500 * MIB },
            translation: { tables: 16 * MIB, modules: NOT_MEASURED } } } },
        { name: 'app', metrics: { bytesHeld: { heaps: { blockCache: 3 * MIB } } } },
        { name: 'graphics', metrics: { bytesHeld: {
            heaps: { mirror: 2 * MIB, worker: NOT_MEASURED },
            device: { textures: 100 * MIB } } } },
        { name: 'kernel', metrics: { threads: 3 } },
    ]);
    assert.equal(table.name, 'zones');
    assert.equal(table.status, 'ready');
    const { account, tab, zones, total, outside, notAccounted, limit, tabLimit } = table.metrics;
    assert.equal(limit, 1024 * MIB);
    assert.equal(tabLimit, null, 'the tab has no limit unless one is named');
    assert.deepEqual(account.kinds, { cache: 16 * MIB, guest: 512 * MIB, keeper: 0 });
    assert.deepEqual(tab.kinds, { engine: 32 * MIB, translation: 16 * MIB });
    assert.equal(sum(account.kinds), account.used, 'the machine\'s kinds sum to it');
    assert.equal(sum(tab.kinds), tab.used, 'the tab\'s kinds sum to it');
    assert.equal(zones.guest.accounted, 512 * MIB);
    assert.equal(zones.translation.accounted, 16 * MIB, 'read off the tab\'s account');
    assert.deepEqual(zones.guest.pools, { 'cpu.heap': 500 * MIB }, 'held in the account\'s sum');
    assert.deepEqual(zones.translation.notMeasured, ['cpu.modules']);
    assert.deepEqual(notAccounted, { 'app.blockCache': 3 * MIB, 'graphics.mirror': 2 * MIB,
        'graphics.worker': NOT_MEASURED, kernel: NOT_MEASURED },
    'every byte no account counts, by name; a layer that says nothing is not taken for zero');
    assert.equal(total, 576 * MIB + 5 * MIB, 'both accounts and what neither counts');
    assert.deepEqual(outside, { device: { 'graphics.textures': 100 * MIB } });
});

test('the machine is over only by what lies in it; the tab by what it and the heaps hold', ()=>{
    const machineFull = metricsOf({ guest: 60 * MIB, engine: 512 * MIB, translation: 512 * MIB },
        { machineMemory: 64 * MIB });
    const heaps = { name: 'app', metrics: { bytesHeld: { heaps: { blockCache: 8 * MIB } } } };
    const machine = zonesTable([{ name: 'cpu', metrics: machineFull }, heaps]);
    assert.equal(machine.status, 'ready', 'the engine and the translator take no room of it');
    assert.equal(machine.metrics.total, 60 * MIB + 1024 * MIB + 8 * MIB);
    const tabFull = metricsOf({ guest: 8 * MIB, engine: 60 * MIB },
        { machineMemory: 64 * MIB, tabMemory: 64 * MIB });
    const tab = zonesTable([{ name: 'cpu', metrics: tabFull }, heaps]);
    assert.equal(tab.metrics.tabLimit, 64 * MIB);
    assert.equal(tab.status, 'over', 'the tab past its own limit with the heaps');
});

test('without the accounts the total is not measured, never the pools alone', ()=>{
    const table = zonesTable([{ name: 'app',
        metrics: { bytesHeld: { heaps: { blockCache: 8 } } } }]);
    assert.equal(table.metrics.account, NOT_MEASURED);
    assert.equal(table.metrics.tab, NOT_MEASURED);
    assert.equal(table.metrics.total, NOT_MEASURED);
    assert.equal(table.metrics.zones.guest.accounted, NOT_MEASURED);
    assert.equal(table.metrics.zones.translation.accounted, NOT_MEASURED);
});

test('two processes\' tables count the run\'s cache once: one account, whichever holds it', ()=>{
    const accounts = metricsOf({ guest: 64 * MIB, cache: 32 * MIB });
    const process = withZones([
        { name: 'cpu', metrics: { ...accounts, bytesHeld: { guest: { heap: 64 } } } },
        { name: 'app', metrics: { bytesHeld: { heaps: {} } } }]);
    assert.equal(process.at(-1)?.name, 'zones');
    const page = withZones([...process,
        { name: 'cpu', metrics: { ...accounts, bytesHeld: { guest: { heap: 32 } } } },
        { name: 'system-bundle', metrics: { bytesHeld: { heaps: { blockCache: 8 } } } }]);
    assert.equal(page.filter(table=>table.name === 'zones').length, 1);
    const sums = /** @type {any} */ (page.at(-1)).metrics;
    assert.equal(sums.account.kinds.cache, 32 * MIB);
    assert.equal(sums.total, 96 * MIB + 8, 'the cache once, not once a process');
});
