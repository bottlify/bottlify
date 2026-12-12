/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMetrics } from './metrics.js';
import { openTable } from '@bottlify/cellar';
import { inRun, testRun } from '../testing.fixture.js';

test('a layer registers its counters once and updates them in place', ()=>{
    const metrics = createMetrics(testRun);
    const cpu = metrics.counters('cpu', ['instructions', 'eip']);
    cpu.add(0, 0, 1000);
    cpu.add(0, 0, 500);
    cpu.set(0, 1, 0x401000);

    const description = metrics.describe();
    assert.deepEqual(Object.keys(description), ['cpu']);
    assert.deepEqual(description.cpu.counters.columns, ['instructions', 'eip']);
    assert.deepEqual(openTable(description.cpu.counters).row(0),
        { instructions: 1500, eip: 0x401000 });
});

test('a name is published once: a second table under it is a mistake', ()=>{
    const metrics = createMetrics(testRun);
    metrics.table('kernel', 'threads', { rows: 4, columns: ['id'] });
    assert.throws(()=>metrics.table('kernel', 'threads', { rows: 4, columns: ['id'] }),
        /already publishes/);
});

test('a sampler runs when asked and not otherwise', ()=>{
    const metrics = createMetrics(testRun);
    let samples = 0;
    const remove = metrics.onFrame(()=>{ samples++; });
    metrics.sample();
    metrics.sample();
    remove();
    metrics.sample();
    assert.equal(samples, 2);
});

test('the tables lie in the run\'s memory, carved from one place, and go back at dispose', ()=>{
    assert.throws(()=>createMetrics(/** @type {any} */ (undefined)), /run's memory/);
    /** @type {number[]} */
    const placed = [];
    /** @type {number[]} */
    const given = [];
    const run = {
        memory: testRun.memory,
        place: (/** @type {number} */ bytes)=>{
            const at = testRun.place(bytes);
            placed.push(at);
            return at;
        },
        give: (/** @type {number} */ at)=>{
            given.push(at);
            testRun.give(at);
        },
    };
    const metrics = createMetrics(run, 64 << 10);
    const a = metrics.table('cpu', 'a', { rows: 16, columns: ['x', 'y'] });
    const b = metrics.counters('memory', ['z']);
    for (const made of [a, b])
    {
        const at = made.memory.at ?? 0;
        assert.ok(inRun(made.memory.buffer, at), 'a table is a range of the run');
        assert.ok(at >= placed[0] && at < placed[0] + (64 << 10), 'inside the registry\'s place');
    }
    assert.equal(placed.length, 1, 'two tables, one place');
    a.set(3, 1, 7);
    b.add(0, 0, 2);
    assert.equal(a.get(3, 1), 7);
    assert.equal(b.get(0, 0), 2, 'carved apart: one table\'s cells are not another\'s');

    const large = metrics.table('kernel', 'pages', { rows: 0x4000, columns: ['instructions'] });
    assert.equal(placed.length, 2, 'a table past what is left takes a place its size');
    assert.ok((large.memory.at ?? 0) >= placed[1]);

    metrics.dispose();
    assert.deepEqual(given, placed, 'every place given back with the process');
    assert.deepEqual(metrics.describe(), {});
});
