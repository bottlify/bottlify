/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LinkRecordRefused } from '@bottlify/cellar';
import { testPageFile } from '../../../process/page-file.fixture.js';
import { Worker } from 'node:worker_threads';
import { createFilesystemModule } from '../module.js';
import { createLinkMemory, openLink } from '@bottlify/cellar';
import { answerKey, remoteVolume, volumeHandlers } from './volume-link.js';
import { logHost } from '../../log/testing.fixture.js';
import { freshSpace, testCache } from '../../cache/testing.fixture.js';
import { Walked } from '../../../system/walked.js';

const here = (/** @type {string} */ path)=>new URL(path, import.meta.url).href;

/** @param {string} text */
const bytes = text=>new TextEncoder().encode(text);

test('a process in another thread stands on the run\'s volume: it reads and writes what this'
    + ' one does, and the sharing both agreed to holds across them', { timeout: 30000 }, async()=>{
    const run = { pageFile: await testPageFile(), drives: new Map(), volumes: new Map(),
        writables: new Map(),
        watchers: new Walked() };
    const layer = createFilesystemModule();
    const here_ = await layer.create({ volume: run }, await logHost());
    here_.createDirectory('C:\\Save');
    const kept = here_.open('C:\\Save\\a.txt', { write: true, shareRead: false,
        disposition: here_.Disposition.CREATE_NEW });
    here_.write(kept, bytes('from A'));

    const { a, b } = createLinkMemory();
    const system = openLink(a, volumeHandlers(run));
    const serving = system.serve();
    const answer = await new Promise((resolve, reject)=>{
        const worker = new Worker(`
            const { workerData, parentPort } = require('node:worker_threads');
            (async()=>{
                const [{ openLink }, { createFilesystemModule }, { remoteVolume }, { logHost }] =
                    await Promise.all([import(workerData.link), import(workerData.module),
                        import(workerData.remote), import(workerData.log)]);
                const link = openLink(workerData.end, {});
                const fs = await createFilesystemModule().create({
                    volume: remoteVolume((method, args)=>
                        link.ask('volume', method, args)) }, await logHost());
                const code = run=>{ try { run(); return null; } catch (e) { return e.code; } };
                const size = fs.stat('C:\\\\Save\\\\a.txt').size;
                const refused = code(()=>fs.open('C:\\\\Save\\\\A.TXT', { read: true }));
                const missing = code(()=>fs.open('C:\\\\Save\\\\none.txt', { read: true }));
                const mine = fs.open('C:\\\\Save\\\\b.txt', { write: true,
                    disposition: fs.Disposition.CREATE_NEW });
                fs.write(mine, new TextEncoder().encode('from B'));
                fs.close(mine);
                const names = fs.list('C:\\\\Save').map(entry=>entry.name).sort();
                parentPort.postMessage({ size, refused, missing, names });
            })().catch(e=>parentPort.postMessage({ error: String(e && e.stack || e) }));`,
        { eval: true, workerData: { end: b, link: import.meta.resolve('@bottlify/cellar'),
            module: here('../module.js'), remote: here('./volume-link.js'),
            log: here('../../log/testing.fixture.js') } });
        worker.once('message', message=>{
            worker.terminate();
            if (message.error)
            {
                reject(new Error(message.error));
            }
            else
            {
                resolve(message);
            }
        });
        worker.once('error', reject);
    });
    assert.deepEqual(answer, { size: 6, refused: 'SHARING_VIOLATION', missing: 'NOT_FOUND',
        names: ['a.txt', 'b.txt'] });
    const theirs = here_.open('C:\\Save\\b.txt', { read: true });
    assert.equal(new TextDecoder().decode(here_.read(theirs, 64)), 'from B',
        'what the other thread wrote is on the volume');
    here_.close(theirs);
    here_.close(kept);
    system.close();
    await serving;
    await layer.dispose();
});

test('a process on the run\'s volume from afar reports its drives as the run\'s, not by walking'
    + ' them', async()=>{
    /** @type {string[]} */
    const asked = [];
    const volume = remoteVolume((method, args)=>{
        asked.push(method === 'call' ? args[1] : method);
        return method === 'drives' ? [{ letter: 'C', readOnly: false, volume: null }] : null;
    });
    const layer = createFilesystemModule();
    await layer.create({ volume }, await logHost());
    asked.length = 0;
    const { metrics } = layer.diagnostics();
    assert.deepEqual(metrics?.volumes['C:'], { across: true });
    assert.deepEqual(asked, [], 'nothing is asked of the run for it');
    await layer.dispose();
});

test('what a process reads of a drive from afar it keeps until the drive changes, and reads'
    + ' again after', async()=>{
    const run = { pageFile: await testPageFile(), drives: new Map(), volumes: new Map(),
        writables: new Map(),
        watchers: new Walked(), revisions: new Int32Array(new SharedArrayBuffer(26 * 4)) };
    const here_ = await createFilesystemModule().create({ pageFile: await testPageFile(),
        volume: run }, await logHost());
    const file = here_.open('C:\\data.bin', { write: true,
        disposition: here_.Disposition.CREATE_NEW });
    here_.write(file, new Uint8Array(3000).fill(1));
    here_.close(file);
    const handlers = volumeHandlers(run).volume;
    /** @type {string[]} */
    const asked = [];
    const there = await createFilesystemModule().create({
        volume: remoteVolume((method, args)=>{
            asked.push(method === 'call' ? args[1] : method);
            return /** @type {any} */ (handlers)[method](...args);
        }, { revisions: run.revisions, chunks: freshSpace('volume') }) }, await logHost());
    const read = ()=>{
        const opened = there.open('C:\\data.bin', { read: true, shareWrite: true });
        const got = [];
        for (let at = 0; at < 3000; at += 512)
        {
            got.push(...there.read(opened, 512));
        }
        there.close(opened);
        return got;
    };
    asked.length = 0;
    assert.deepEqual(read(), new Array(3000).fill(1));
    const first = asked.filter(name=>name === 'read').length;
    asked.length = 0;
    read();
    assert.deepEqual(asked.filter(name=>name === 'read' || name === 'size' || name === 'stat'),
        [], 'the second time nothing is read across');
    const writing = here_.open('C:\\data.bin', { write: true, shareRead: true });
    here_.write(writing, new Uint8Array(10).fill(2));
    here_.close(writing);
    asked.length = 0;
    assert.deepEqual(read().slice(0, 12), [2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1],
        'a write here is read there');
    assert.equal(asked.filter(name=>name === 'read').length, first);
});

test('a revision change cannot reuse a chunk another process is still writing', async()=>{
    const made = await testCache();
    const chunks = made.space('volume');
    const revisions = new Int32Array(new SharedArrayBuffer(26 * 4));
    const drive = remoteVolume(method=>method === 'drives' ? [{ letter: 'C' }]
        : new Uint8Array(32).fill(2), { revisions, chunks }).drives.get('C');
    const old = made.anotherSpace('volume').room?.(['2.0', 'data.bin', '0'].join('\0'), 32);
    assert.ok(old);
    drive.read(['other.bin'], 0, 32);
    Atomics.add(revisions, 2, 1);
    const read = ()=>drive.read(['data.bin'], 0, 32);
    assert.deepEqual(read(), new Uint8Array(32).fill(2));
    old.view.fill(1);
    assert.deepEqual(read(), new Uint8Array(32).fill(2));
    assert.equal(drive.diagnostics().hits, 1);
    assert.ok(old.done(true));
});

test('room for a write from afar is made again while others are first to it, not for ever', ()=>{
    for (const { lost, made, answer } of [{ lost: 3, made: Infinity, answer: true },
        { lost: 3, made: 2, answer: false }, { lost: Infinity, made: Infinity, answer: false }])
    {
        let asked = 0;
        let runs = 0;
        const drive = remoteVolume((method, [, operation, args] = [])=>{
            if (method === 'drives')
            {
                return [{ letter: 'C' }];
            }
            assert.deepEqual([operation, args], ['makeRoom', [false]], 'held where it was made');
            return ++asked > lost;
        }).drives.get('C');
        assert.equal(drive.makeRoom(()=>++runs <= made), answer);
        assert.ok(runs <= 16, `${runs} times`);
    }
});

test('a long read from afar is answered in records a link gathers with no room asked, and a'
    + ' write there is no room to carry is a full disk', async()=>{
    const data = Uint8Array.from({ length: (1 << 20) + 700 }, (_, at)=>at % 251);
    /** @type {number[]} */
    const answered = [];
    const volume = remoteVolume((method, [, operation, [, offset, length] = [null, 0, 0]] = [])=>{
        if (method === 'drives')
        {
            return [{ letter: 'C:', readOnly: false, volume: null }];
        }
        if (operation === 'write')
        {
            throw new LinkRecordRefused((1 << 20) + 23, true, 1 << 20, 'no room');
        }
        const answer = data.slice(offset, offset + length);
        answered.push(answer.length);
        return answer;
    });
    const drive = volume.drives.get('C:');
    const out = new Uint8Array(data.length + 100);
    assert.equal(drive.readInto(['data.bin'], 0, out.length, (/** @type {Uint8Array} */ part,
        /** @type {number} */ at)=>out.set(part, at)), data.length);
    assert.deepEqual(out.subarray(0, data.length), data);
    assert.ok(Math.max(...answered) <= 1 << 19, `${answered}`);
    assert.throws(()=>drive.write(['data.bin'], 0, data), { code: 'DISK_FULL' });
});

test('the chunks a process reads from afar are the run cache\'s: another process reads them in'
    + ' place, and a change lets them go', async()=>{
    // Each process kept 8 MiB of chunks in a heap of its own, beside the run's cache.
    const run = { pageFile: await testPageFile(), drives: new Map(), volumes: new Map(),
        writables: new Map(),
        watchers: new Walked(), revisions: new Int32Array(new SharedArrayBuffer(26 * 4)) };
    const here_ = await createFilesystemModule().create({ pageFile: await testPageFile(),
        volume: run }, await logHost());
    const file = here_.open('C:\\data.bin', { write: true,
        disposition: here_.Disposition.CREATE_NEW });
    here_.write(file, Uint8Array.from({ length: 3 * 65536 + 5 }, (_, at)=>at % 251));
    here_.close(file);
    const handlers = volumeHandlers(run).volume;
    const chunks = freshSpace('volume');
    let reads = 0;
    const process_ = async()=>createFilesystemModule().create({
        volume: remoteVolume((method, args)=>{
            reads += method === 'call' && args[1] === 'read' ? 1 : 0;
            return /** @type {any} */ (handlers)[method](...args);
        }, { revisions: run.revisions, chunks }) }, await logHost());
    /** @param {any} there */
    const read = there=>{
        const opened = there.open('C:\\data.bin', { read: true, shareWrite: true });
        there.seek(opened, 65530);
        const got = there.read(opened, 200);
        there.close(opened);
        return [...got];
    };
    const expected = Array.from({ length: 200 }, (_, at)=>(65530 + at) % 251);
    const one = await process_();
    assert.deepEqual(read(one), expected);
    assert.equal(reads, 2, 'two chunks read across');
    const key = `2.${Atomics.load(run.revisions, 2)}\0data.bin\0`;
    assert.equal(chunks.look(`${key}0`), 'hot', 'kept in the run\'s cache');
    assert.deepEqual(read(await process_()), expected);
    assert.equal(reads, 2, 'the other process read nothing across');
    const writing = here_.open('C:\\data.bin', { write: true, shareRead: true });
    here_.write(writing, new Uint8Array([7]));
    here_.close(writing);
    assert.deepEqual(read(one), expected);
    assert.equal(reads, 4, 'a change: read across again');
    assert.equal(chunks.look(`${key}0`), null, 'what was kept before the change is let go');
});

test('what a process was answered of a drive from afar lies in the run\'s cache: another process'
    + ' is answered from there, and a change lets it go', async()=>{
    // Each process kept its answers in a Map of its own, beside the run's cache.
    const run = { pageFile: await testPageFile(), drives: new Map(), volumes: new Map(),
        writables: new Map(),
        watchers: new Walked(), revisions: new Int32Array(new SharedArrayBuffer(26 * 4)) };
    const here_ = await createFilesystemModule().create({ pageFile: await testPageFile(),
        volume: run }, await logHost());
    here_.createDirectory('C:\\Data');
    const file = here_.open('C:\\Data\\a.bin', { write: true,
        disposition: here_.Disposition.CREATE_NEW });
    here_.write(file, new Uint8Array(300));
    here_.close(file);
    const handlers = volumeHandlers(run).volume;
    const chunks = freshSpace('volume');
    /** @type {string[]} */
    const asked = [];
    const process_ = async()=>createFilesystemModule().create({
        volume: remoteVolume((method, args)=>{
            asked.push(method === 'call' ? args[1] : method);
            return /** @type {any} */ (handlers)[method](...args);
        }, { revisions: run.revisions, chunks }) }, await logHost());
    /** @param {any} there */
    const look = there=>[there.stat('C:\\Data\\a.bin')?.size, there.stat('C:\\Data\\none.bin'),
        there.list('C:\\Data').map((/** @type {any} */ entry)=>[entry.name, entry.size])];
    const one = await process_();
    const two = await process_();
    asked.length = 0;
    const seen = look(one);
    assert.deepEqual(seen, [300, null, [['a.bin', 300]]]);
    const first = asked.filter(name=>name === 'stat' || name === 'list').length;
    assert.ok(first > 0, 'the first asks across');
    const word = Atomics.load(run.revisions, 2);
    assert.equal(chunks.look(`2.${word}\0?${answerKey('stat', [['Data', 'a.bin']])}`), 'hot',
        'kept in the run\'s cache');
    asked.length = 0;
    assert.deepEqual(look(two), seen, 'the other process is answered the same');
    assert.deepEqual(asked.filter(name=>name === 'stat' || name === 'list'), [],
        'from the run\'s cache, nothing asked across');
    const answer = two.stat('C:\\Data\\a.bin');
    answer.size = 1;
    assert.equal(two.stat('C:\\Data\\a.bin')?.size, 300, 'an answer is the caller\'s own');

    const writing = here_.open('C:\\Data\\a.bin', { write: true, shareRead: true });
    here_.write(writing, new Uint8Array(400));
    here_.close(writing);
    asked.length = 0;
    assert.deepEqual(look(one), [400, null, [['a.bin', 400]]], 'a change here is seen there');
    assert.equal(asked.filter(name=>name === 'stat' || name === 'list').length, first);
    assert.equal(chunks.look(`2.${word}\0?${answerKey('stat', [['Data', 'a.bin']])}`), null,
        'what was kept before the change is let go');
});

// A chunk's name carries its drive's word: once the word moves no process asks for it again.
// A process that goes leaves what it read for the others; the first to see the word move drops
// every chunk under the word it saw, whoever put it, so none is left holding the run's room.
test('the chunks a process put outlive it for the others, and go with their word', async()=>{
    const run = { pageFile: await testPageFile(), drives: new Map(), volumes: new Map(),
        writables: new Map(),
        watchers: new Walked(), revisions: new Int32Array(new SharedArrayBuffer(26 * 4)) };
    const here_ = await createFilesystemModule().create({ pageFile: await testPageFile(),
        volume: run }, await logHost());
    const file = here_.open('C:\\data.bin', { write: true,
        disposition: here_.Disposition.CREATE_NEW });
    here_.write(file, new Uint8Array(65536 + 5).fill(3));
    here_.close(file);
    const handlers = volumeHandlers(run).volume;
    const chunks = freshSpace('volume');
    const process_ = async()=>createFilesystemModule().create({
        volume: remoteVolume((method, args)=>/** @type {any} */ (handlers)[method](...args),
            { revisions: run.revisions, chunks }) }, await logHost());
    /** @param {any} there */
    const readAll = there=>{
        const opened = there.open('C:\\data.bin', { read: true, shareWrite: true });
        const length = there.read(opened, 65536 + 5).length;
        there.close(opened);
        return length;
    };
    const gone = await process_();
    assert.equal(readAll(gone), 65536 + 5);
    const key = `2.${Atomics.load(run.revisions, 2)}\0data.bin\0`;
    assert.equal(chunks.look(`${key}0`), 'hot', 'kept for the others after it went');
    assert.equal(chunks.look(`${key}1`), 'hot');
    const writing = here_.open('C:\\data.bin', { write: true, shareRead: true });
    here_.write(writing, new Uint8Array([7]));
    here_.close(writing);
    assert.equal(readAll(await process_()), 65536 + 5);
    assert.equal(chunks.look(`${key}0`), null, 'dropped by the first to see the word move');
    assert.equal(chunks.look(`${key}1`), null);
});

test('a process on the run\'s volume from afar links a file as one standing on it does: one file'
    + ' under both names, for both of them', async()=>{
    const run = { pageFile: await testPageFile(), drives: new Map(), volumes: new Map(),
        writables: new Map(),
        watchers: new Walked() };
    const layer = createFilesystemModule();
    const local = await layer.create({ volume: run }, await logHost());
    const handlers = volumeHandlers(run);
    const farLayer = createFilesystemModule();
    const far = await farLayer.create({ volume: remoteVolume((method, args)=>
        /** @type {any} */ (handlers.volume)[method](...args)) }, await logHost());
    const made = far.open('C:\\a.txt', { write: true, disposition: far.Disposition.CREATE_NEW });
    far.write(made, bytes('one'));
    far.close(made);
    far.link('C:\\b.txt', 'C:\\a.txt');
    assert.deepEqual(far.namesOf('C:\\b.txt'), local.namesOf('C:\\b.txt'));
    assert.deepEqual(local.namesOf('C:\\b.txt').sort(), ['C:\\a.txt', 'C:\\b.txt']);
    assert.equal(far.stat('C:\\b.txt').links, 2);
    assert.equal(far.stat('C:\\a.txt').identity, local.stat('C:\\b.txt').identity);
    await farLayer.dispose();
    await layer.dispose();
});

test('a process on the run\'s volume from afar makes a junction the run\'s volume holds', async()=>{
    // fusion in a setup's process of its own makes the GAC folder a junction
    // to WinSxS; under concurrency that process stands on the volume from afar.
    const run = { pageFile: await testPageFile(), drives: new Map(), volumes: new Map(),
        writables: new Map(),
        watchers: new Walked() };
    const layer = createFilesystemModule();
    const local = await layer.create({ volume: run }, await logHost());
    const handlers = volumeHandlers(run);
    const farLayer = createFilesystemModule();
    const far = await farLayer.create({ volume: remoteVolume((method, args)=>
        /** @type {any} */ (handlers.volume)[method](...args)) }, await logHost());
    far.createDirectory('C:\\Store');
    const made = far.open('C:\\Store\\a.dll',
        { write: true, disposition: far.Disposition.CREATE_NEW });
    far.write(made, bytes('lib'));
    far.close(made);
    far.createDirectory('C:\\Cache');
    far.setReparse('C:\\Cache', { tag: 0xa0000003, data: null, target: 'C:\\Store' });
    assert.equal(local.stat('C:\\Cache').junction, 'Store');
    assert.equal(far.stat('C:\\Cache\\a.dll')?.size, 3, 'read through it from afar');
    await farLayer.dispose();
    await layer.dispose();
});

test('a read kept from afar is keyed by everything JSON told apart', ()=>{
    const asks = [
        ['stat', [['a', 'b']]], ['size', [['a', 'b']]], ['stat', [['a\b']]], ['stat', [['ab']]],
        ['stat', [['a', 'b', '']]], ['stat', [[]]], ['stat', [['']]], ['list', [['a']]],
        ['list', [['a'], '*']], ['list', [['a'], '']], ['list', [['a'], '*.txt']], ['list', []],
        ['stat', ['a']], ['stat', [1]], ['stat', ['1']],
    ];
    const keys = asks.map(([operation, args])=>answerKey(/** @type {string} */ (operation),
        /** @type {any[]} */ (args)));
    assert.equal(new Set(keys).size, asks.length, keys.join('\n'));
    assert.equal(new Set(asks.map(([operation, args])=>`${operation}\0${JSON.stringify(args)}`))
        .size, asks.length);
    assert.equal(answerKey('list', [['a', 'b'], '*']), answerKey('list', [['a', 'b'], '*']));
});
