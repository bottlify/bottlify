/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { createMetrics } from './metrics.js';
import { NoRoom, openTable, tableBytes } from '@bottlify/cellar';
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

test('a sampler can leave without skipping the next layer or removing a second registration', ()=>{
    const metrics = createMetrics(testRun);
    let samples = 0;
    const publish = ()=>{ samples++; };
    const leave = metrics.onFrame(()=>leave());
    const remove = metrics.onFrame(publish);
    metrics.onFrame(publish);
    metrics.sample();
    assert.equal(samples, 2);
    remove();
    remove();
    metrics.sample();
    assert.equal(samples, 3);
});

test('sampling the layers needs no iterator per frame', async()=>{
    const metrics = createMetrics(testRun);
    let samples = 0;
    for (let i = 0; i < 6; i++)
    {
        metrics.onFrame(()=>{ samples++; });
    }
    const made = await bytesPerCall(metrics.sample);
    assert.ok(samples > 0);
    assert.equal(samples % 6, 0);
    assert.ok(made < 4, `${made} bytes a frame`);
});

test('the tables lie in the run\'s memory, one place grown by each, and go back at dispose',
    ()=>{
        assert.throws(()=>createMetrics(/** @type {any} */ (undefined)), /run's memory/);
        /** @type {number[]} */
        const placed = [];
        /** @type {number[]} */
        const sizes = [];
        /** @type {number[]} */
        const given = [];
        /** Whether the place's next grow finds the pages after it held. */
        let held = false;
        const run = {
            memory: testRun.memory,
            place: (/** @type {number} */ bytes)=>{
                const at = testRun.place(bytes);
                placed.push(at);
                sizes.push(bytes);
                return at;
            },
            grow: (/** @type {number} */ at, /** @type {number} */ bytes)=>{
                if (held)
                {
                    throw new NoRoom('a place', bytes, 'after', { what: 'memory', detail: 'held' });
                }
                sizes[placed.indexOf(at)] = bytes;
                return testRun.grow(at, bytes);
            },
            give: (/** @type {number} */ at)=>{
                given.push(at);
                testRun.give(at);
            },
        };
        const metrics = createMetrics(run);
        const aShape = { rows: 16, columns: ['x', 'y'] };
        const a = metrics.table('cpu', 'a', aShape);
        assert.deepEqual(sizes, [tableBytes(aShape)], 'placed at its size, nothing ahead');
        const b = metrics.counters('memory', ['z']);
        assert.equal(placed.length, 1, 'two tables, one place');
        assert.deepEqual(sizes, [tableBytes(aShape) + tableBytes({ rows: 1, columns: ['z'] })],
            'grown by the second');
        for (const made of [a, b])
        {
            const at = made.memory.at ?? 0;
            assert.ok(inRun(made.memory.buffer, at), 'a table is a range of the run');
            assert.ok(at >= placed[0] && at < placed[0] + sizes[0], 'inside the registry\'s place');
        }
        a.set(3, 1, 7);
        b.add(0, 0, 2);
        assert.equal(a.get(3, 1), 7);
        assert.equal(b.get(0, 0), 2, 'one after another: one table\'s cells are not another\'s');

        held = true;
        const pagesShape = { rows: 0x4000, columns: ['instructions'] };
        const large = metrics.table('kernel', 'pages', pagesShape);
        assert.equal(placed.length, 2, 'a place that cannot grow: the table starts the next');
        assert.equal(large.memory.at, placed[1]);
        assert.equal(sizes[1], tableBytes(pagesShape));
        held = false;
        const c = metrics.counters('cpu', ['w']);
        assert.equal(placed.length, 2, 'and the next grows that one');
        assert.equal(c.memory.at, placed[1] + tableBytes(pagesShape));

        metrics.dispose();
        assert.deepEqual(given, placed, 'every place given back with the process');
        assert.deepEqual(metrics.describe(), {});
    });

test('a figure a table cannot hold is said once a cell and the writer goes on', ()=>{
    /** @type {string[]} */
    const said = [];
    const metrics = createMetrics(testRun, detail=>void said.push(detail));
    const table = metrics.table('graphics', 'refused', { rows: 2, columns: ['ms', 'count'] });
    table.set(0, 0, 5);
    // A difference of two counters one of which fell, in millionths: past 2^53.
    table.set(0, 0, -11406539974 * 1e6);
    table.set(0, 0, -11406539974 * 1e6);
    table.add(1, 1, Number.NaN);
    assert.equal(table.get(0, 0), 5, 'the cell keeps what it had');
    assert.equal(said.length, 2, 'once a cell');
    assert.match(said[0], /graphics refused: ms \(row 0\) refused -11406539974000000/);
    table.set(1, 0, 7);
    assert.equal(table.get(1, 0), 7, 'and writes on');
});
