/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeRuns, standQueue } from './phone-stand.mjs';
import { accountOf } from '../../modules/core/src/process/accounts.js';
import { formatsOf, ledgerOf, readSince, sumOf } from './phone-stand/ledger.js';
import { serveStatic } from '../lib/server.mjs';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MB = 1048576;
const ASKED = [{ name: 'plain', build: 'a', bundle: 'game', times: 2, seconds: 30 },
    { name: 'small', build: 'b', bundle: 'game', app: { memorySize: 1 }, address: 'x=1' }];
/** Asks for the next and begins it. @param {ReturnType<typeof standQueue>} queue */
const begin = queue=>{
    const next = /** @type {any} */ (queue.next());
    queue.line(next.run, { t: 5, stage: 'page', begin: next });
    return next;
};

test('each run is played as often as asked, in order, and then there is none', ()=>{
    const queue = standQueue(ASKED);
    const names = [];
    for (let next = begin(queue); next.run !== null; next = begin(queue))
    {
        names.push([next.run, next.name, next.build, next.time, next.seconds]);
        assert.equal(queue.line(next.run, { t: 9, stage: 'level', end: 'done' }), true);
        if (next.name === 'small')
        {
            assert.deepEqual([next.app, next.address], [{ memorySize: 1 }, 'x=1']);
            break;
        }
    }
    assert.deepEqual(names, [[0, 'plain', 0, 1, 30], [1, 'plain', 0, 2, 30],
        [2, 'small', 1, 1, 60]]);
    assert.equal(/** @type {any} */ (queue.next()).run, null);
});

test('asked for the next with no end told, the run fell after its last line', ()=>{
    const queue = standQueue(ASKED);
    begin(queue);
    queue.line(0, { t: 41000, stage: 'first frame', second: 41,
        ledger: { committed: 300 * MB, textures: 100 * MB } });
    queue.line(0, { t: 41500, stage: 'first frame', wrong: 'a loss' });
    assert.equal(begin(queue).time, 2);
    assert.deepEqual(queue.runs.map(({ end })=>end), ['fallen', null]);
    assert.match(describeRuns(ASKED, queue.runs), /^plain 1: fallen, first frame at 42 s; told 400 MB: memory 300 /);
    // A line that was on its way as the tab fell changes nothing.
    assert.equal(queue.line(0, { t: 42000, stage: 'level' }), false);
});

test('a run that fell says what its last second did', ()=>{
    const queue = standQueue(ASKED);
    begin(queue);
    const second = (/** @type {number} */ regions, /** @type {number} */ mib,
        /** @type {Record<string, number>} */ read)=>queue.line(0, { t: 1000, stage: 'run',
        ledger: { committed: mib * MB, regions, modules: 3 }, read }, 1000);
    second(100, 300, { 'a.pk4': 9 * MB });
    second(140, 310, { 'b.pk4': 2 * MB, 'c.cfg': 1024 });
    queue.next(3500);
    assert.match(describeRuns(ASKED, queue.runs), new RegExp('; its last second: read b.pk4 2.0 MB,'
        + ' c.cfg 0.0 MB, 40 regions more, 0 modules, told 10.0 MB more;'
        + ' the page was back 2.5 s after its last line$'));
});

test('files are told by what was read of them since, formats only where a build has them', ()=>{
    const told = (/** @type {Record<string, string>} */ byPath)=>[{ name: 'filesystem',
        metrics: { handles: { byPath } } }];
    const before = new Map();
    assert.deepEqual(readSince(told({ a: '1 opens, 10 bytes' }), before), { a: 10 });
    assert.deepEqual(readSince(told({ a: '2 opens, 10 bytes', b: '1 opens, 5 bytes' }), before),
        { b: 5 });
    assert.deepEqual(readSince([], before), {});
    assert.equal(formatsOf([{ name: 'graphics', metrics: { worker: { gpuMemory: null } } }]),
        undefined);
    assert.deepEqual(formatsOf([{ name: 'graphics', metrics: { worker: { gpuMemory: {
        textureFormats: ['x > y: 1 1.0 MB'] } } } }]), ['x > y: 1 1.0 MB']);
});

test('a run of the Rust emitter says what it took, over every executor; one without it none', ()=>{
    const told = (/** @type {number} */ regions)=>({ emitters: {
        taken: { regions, bytes: 100, ms: 1 },
        left: { regions: 1, bytes: 100, ms: 2 }, why: { sse: 1 }, layers: { x87: 1 } } });
    const { emitters } = accountOf(4, 'C:\\a.exe', 'ended', [{ name: 'cpu', metrics: {
        cork: told(3), executors: [{ cork: told(5) }, { cork: {} }] } }]).sum;
    const queue = standQueue(ASKED);
    begin(queue);
    queue.line(0, { t: 9, stage: 'level', emitters });
    queue.line(0, { t: 10, stage: 'level', end: 'done' });
    assert.match(describeRuns(ASKED, queue.runs), /\n {4}emitted by the Rust: 8 of 10 regions .*50\.0 %/);
    assert.match(describeRuns(ASKED, queue.runs), /first refusal: sse 2/);
    assert.equal(accountOf(4, '', 'ended', [{ name: 'cpu', metrics: { cork: {} } }]).sum.emitters,
        undefined);
});

test('a run whose seconds stopped coming before its end says its figures are old', ()=>{
    const queue = standQueue(ASKED);
    begin(queue);
    queue.line(0, { t: 31000, stage: 'run', second: 30, ledger: { committed: MB } });
    queue.line(0, { t: 32000, stage: 'run', wrong: 'a loss' });
    assert.doesNotMatch(describeRuns(ASKED, queue.runs), /STOPPED/);
    queue.line(0, { t: 73000, stage: 'level', end: 'done' });
    assert.match(describeRuns(ASKED, queue.runs), /ITS SECONDS STOPPED COMING 42 s BEFORE/);
});

test('a page asking twice before it begins a run has played none', ()=>{
    const queue = standQueue(ASKED);
    assert.deepEqual(queue.next(), queue.next());
    assert.equal(queue.runs.length, 0);
});

test('left by hand or closed in the background is no fall, and is played again', ()=>{
    const queue = standQueue(ASKED);
    begin(queue);
    queue.line(0, { t: 10, stage: 'run', end: 'left' });
    assert.equal(begin(queue).time, 1);
    queue.line(1, { t: 10, stage: 'run', visible: false });
    queue.line(1, { t: 11, stage: 'run', second: 1 });
    assert.equal(begin(queue).time, 1);
    queue.line(2, { t: 10, stage: 'run', visible: false });
    queue.line(2, { t: 12, stage: 'run', visible: true });
    assert.equal(begin(queue).time, 2);
    assert.deepEqual(queue.runs.map(({ end })=>end), ['left', 'left', 'fallen', null]);
});

test('a stand begun again goes on where it was', ()=>{
    const first = standQueue(ASKED);
    begin(first);
    first.line(0, { t: 10, stage: 'level', end: 'done' });
    begin(first);
    const second = standQueue(ASKED, JSON.parse(JSON.stringify(first.runs)));
    assert.equal(begin(second).name, 'small');
    assert.deepEqual(second.runs.map(({ end })=>end), ['done', 'fallen', null]);
});

test('a ledger has what the engine told and leaves out what it did not', ()=>{
    const told = ledgerOf([
        { name: 'zones', metrics: { account: { used: 7, kinds: { cache: 3, guest: 4 } },
            tab: { used: 5, kinds: { translation: 5 } } } },
        { name: 'cpu', metrics: { cork: { modules: 2, moduleBytes: 11 } } },
        { name: 'graphics', metrics: { worker: { deviceBytes: { buffers: { bytes: 13 },
            textures: { bytes: 17 } }, gpuMemory: null } } },
        { name: 'kernel', metrics: { handles: { open: 6 } } }], 1000);
    assert.deepEqual(told, { committed: 1000, modules: 2, moduleBytes: 11, buffers: 13,
        textures: 17, handles: 6, machine: 7, 'machine cache': 3, 'machine guest': 4, tab: 5,
        'tab translation': 5 });
    assert.equal(sumOf(told), 1041);
    assert.deepEqual(ledgerOf([{ name: 'graphics', metrics: { worker: { gpuMemory: { holders: {
        staging: { count: 1, bytes: 8 } } } } } }], null), { 'card staging': 8 });
});

test('a server says what its tool has at an address, isolated, and its files beside', async t=>{
    const root = mkdtempSync(join(tmpdir(), 'stand-'));
    writeFileSync(join(root, 'page.html'), 'the page');
    const server = await serveStatic({ sandboxDir: root, srcDir: root, coi: true,
        answer: ({ pathname }, body)=>(pathname === '/told' ? { json: { body } }
            : pathname === '/run/3' ? { file: join(root, 'page.html') } : null) });
    t.after(()=>server.close());
    const at = `http://127.0.0.1:${server.port}`;
    assert.deepEqual(await (await fetch(`${at}/told`, { method: 'POST', body: 'x' })).json(),
        { body: 'x' });
    const page = await fetch(`${at}/run/3?a=1`);
    assert.equal(await page.text(), 'the page');
    assert.equal(page.headers.get('cross-origin-embedder-policy'), 'require-corp');
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    assert.equal(await (await fetch(`${at}/sandbox/page.html`)).text(), 'the page');
    assert.equal((await fetch(`${at}/none`)).status, 404);
});
