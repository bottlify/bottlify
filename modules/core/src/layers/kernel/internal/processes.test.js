/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createMemory, openTable } from '@bottlify/cellar';
import { test } from 'node:test';
import { ProcessDirectory } from '../../../system/process-directory.js';
import assert from 'node:assert/strict';
import { STILL_ACTIVE, createProcessTable } from './processes.js';

test('a record holds everything a child needs before it exists', ()=>{
    const table = createProcessTable();
    const child = table.create({
        imagePath: 'C:\\App\\setup.exe',
        commandLine: '"C:\\App\\setup.exe" /S',
    });

    assert.equal(child.imagePath, 'C:\\App\\setup.exe');
    assert.equal(child.commandLine, '"C:\\App\\setup.exe" /S');
    assert.equal(child.suspended, false);
    assert.equal(child.exitCode, STILL_ACTIVE,
        'nobody can ever observe a child as finished, so it is always running');
    assert.equal(child.handle, 0, 'a handle is the caller\'s to open');
});

test('a process id is never a thread id and never repeats', ()=>{
    const table = createProcessTable();
    const first = table.create({ imagePath: 'a.exe', commandLine: 'a' });
    const second = table.create({ imagePath: 'b.exe', commandLine: 'b' });

    const ids = [first.id, first.threadId, second.id, second.threadId];
    assert.equal(new Set(ids).size, 4, 'four distinct ids for two processes');
});

test('a suspended child is started too, and one started is pending no more', ()=>{
    // CREATE_SUSPENDED is the parent saying it has not finished with the
    // child: the child is made, to be written into, its first thread waiting
    // for ResumeThread -- not left unmade until then.
    const table = createProcessTable();
    const child = table.create({
        imagePath: 'C:\\App\\child.exe', commandLine: 'child', suspended: true,
    });

    assert.equal(table.pending(), child);
    table.started(child);
    assert.equal(table.pending(), null);
});

test('the first child asked for is the first started', ()=>{
    const table = createProcessTable();
    const first = table.create({ imagePath: 'first.exe', commandLine: 'first' });
    table.create({ imagePath: 'second.exe', commandLine: 'second' });

    assert.equal(table.pending(), first);
});

test('diagnostics name what is waiting to run', ()=>{
    const table = createProcessTable();
    table.create({ imagePath: 'held.exe', commandLine: 'held', suspended: true });
    table.create({ imagePath: 'ready.exe', commandLine: 'ready' });

    assert.deepEqual(table.diagnostics(),
        { created: 2, suspended: 1, completed: 0, pending: 'ready.exe' });
});

test('a completed child is never what this process hands over to', ()=>{
    const table = createProcessTable();
    const done = table.create({
        imagePath: 'dotnetfx35.exe', commandLine: 'dotnetfx35.exe', completed: true,
    });
    const ready = table.create({ imagePath: 'game.exe', commandLine: 'game' });

    assert.equal(done.exitCode, 0, 'it exited cleanly');
    assert.equal(table.finished(done), true);
    assert.equal(table.finished(ready), false);
    assert.equal(table.pending(), ready, 'the ordinary child is the one to replace with');
    assert.deepEqual(table.diagnostics(),
        { created: 2, suspended: 0, completed: 1, pending: 'game.exe' });

    // Even resumed, a completed child does not become pending: there is nothing
    // to run.
    table.create({
        imagePath: 'dotnetfx35.exe', commandLine: 'dotnetfx35.exe',
        suspended: true, completed: true,
    });
    assert.equal(table.pending(), ready);
});

test('a child started beside its parent is no longer the one waiting to take its place', ()=>{
    const table = createProcessTable();
    const first = table.create({ imagePath: 'a.exe', commandLine: 'a' });
    const second = table.create({ imagePath: 'b.exe', commandLine: 'b' });
    table.started(first);
    assert.equal(table.pending(), second);
    assert.equal(table.finished(first), false, 'started is not exited');
    table.started(second);
    assert.equal(table.pending(), null);
});

/** Where every span asked of the run lay, in order. @param {any} place */
const placed = place=>place.mock.calls.map((/** @type {any} */ call)=>call.result).sort();
/** Where every span given back lay, in order. @param {any} give */
const given = give=>give.mock.calls.map((/** @type {any} */ call)=>call.arguments[0]).sort();

test('the run keeps a child through disposal and replacement of its parent', async t=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    t.after(()=>run.close());
    const place = t.mock.method(run, 'place');
    const give = t.mock.method(run, 'give');
    const directory = new ProcessDirectory(run);
    const ids = { process: 0x2000 };
    const parent = createProcessTable(ids, run, directory);
    const child = parent.create({ imagePath: 'a', commandLine: 'a', suspended: true });
    parent.started(child);
    parent.dispose();
    assert.equal(directory.get(child.id), child);
    const next = createProcessTable(ids, run, directory);
    const other = next.create({ imagePath: 'b', commandLine: 'b' });
    assert.notEqual(other.id, child.id);
    // Any thread of the run opens the rows where they lie.
    const slots = openTable(directory.rows.pages[0].table.memory);
    const row = slots.slot(slots.owned(child.id)[0]);
    assert.equal(slots.get(row, 3), 1);
    assert.equal(slots.get(row, 5), 1);
    child.completed = true;
    child.exitCode = 0xffffffff;
    child.handle = 0x80;
    child.threadHandle = 0x84;
    assert.equal(slots.get(row, 6), 0xffffffff);
    assert.equal(slots.get(row, 7), 0x80);
    assert.equal(slots.get(row, 8), 0x84);
    slots.set(row, 6, 123);
    assert.equal(directory.get(child.id).exitCode, 123);
    assert.equal(structuredClone(child).exitCode, 123, 'enumeration preserves process fields');
    next.dispose();
    assert.equal(give.mock.callCount(), 0);
    directory.clear();
    directory.clear();
    assert.deepEqual(given(give), placed(place), 'all of it is the run\'s again');
    assert.throws(()=>child.exitCode, /released/);
});

test('a process listed by its worker retains object identity, its row\'s page there to the end',
    async t=>{
        const run = await createMemory({ memory: { hot: 8 << 20 } });
        t.after(()=>run.close());
        const place = t.mock.method(run, 'place');
        const give = t.mock.method(run, 'give');
        const directory = new ProcessDirectory(run);
        for (let id = 1; id <= 17; id++)
        {
            const record = { id, threadId: id + 1, started: true, completed: false,
                exitCode: STILL_ACTIVE };
            directory.set(id, record);
            assert.equal(directory.get(id), record);
            record.exitCode = id;
            assert.equal(directory.get(id).exitCode, id);
        }
        assert.equal(directory.delete(17), true);
        assert.equal(give.mock.callCount(), 1, 'its path alone: a reader may stand in the page');
        assert.equal(directory.delete(17), false);
        directory.clear();
        assert.deepEqual(given(give), placed(place), 'all of it is the run\'s again');
    });

test('a standalone process table returns all of its own rows', async t=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    t.after(()=>run.close());
    const give = t.mock.method(run, 'give');
    const table = createProcessTable(undefined, run);
    table.create({ imagePath: 'a', commandLine: 'a' });
    table.dispose();
    table.dispose();
    assert.equal(give.mock.callCount(), 1);
});
