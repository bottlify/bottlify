/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../../../modules/cork/src/testing/workspace.preload.js';
import { translatedTier } from '../../../modules/cork/src/testing/corpus-tiers.js';
import { loadX86Corpus } from '../../../modules/cork/src/testing/x86-corpus.js';
import { served } from './x86-corpus.mjs';
import { WAYS, joined, runPart } from './x86-corpus.part.js';

const some = (/** @type {'x86-corpus' | 'x86-floats'} */ corpus)=>
    loadX86Corpus(corpus, index=>index % 700 === 0);
const how = { calls: 20, progress: ()=>{} };

test('a part of each corpus is as the processor has it, heated or not', async()=>{
    for (const way of WAYS)
    {
        const cases = some('x86-corpus');
        let done = 0;
        const told = await runPart(cases, way, { ...how, progress: now=>{
            done = now;
        } });
        assert.equal(told.cases, cases.length);
        assert.equal(done, cases.length);
        assert.deepEqual(told.changed, []);
        assert.ok(way === 'game' || told.diverged.length === 0);
        assert.equal(told.heated > told.cases / 2, way !== 'interpreter');
    }
});

test('a case the engine gets wrong is told whole, and a NaN\'s bits apart from it', async()=>{
    const [other, one] = loadX86Corpus('x86-floats',
        index=>index === 0 || index === 300);
    one.expected.regs[0] ^= 1;
    const nan = [...other.expected.xmm].findIndex(word=>(word & 0x7fffffff) > 0x7f800000);
    assert.ok(nan >= 0, 'the case has a NaN to answer');
    other.expected.xmm[nan] ^= 1;
    const { diverged } = await runPart([other, one], 'exact', { ...how, known: [] });
    assert.deepEqual(diverged.map(({ index, nan: alone })=>[index, alone]),
        [[0, true], [300, false]]);
    assert.match(diverged[1].differs, /^eax: 0x[\da-f]+, got 0x[\da-f]+$/);
    assert.match(diverged[1].text, /^#300 \w+ .*\n {2}eax\.\.edi .*\n {2}mxcsr 1f80 xmm0\.\.7/);
    assert.equal(joined([{ cases: 1, judged: 1, heated: 0, diverged, changed: [] },
        { cases: 2, judged: 2, heated: 1, diverged: [], changed: [] }]).cases, 3);
});

test('a region that answers otherwise at a later call is caught at that call', ()=>{
    const [one] = loadX86Corpus('x86-corpus', index=>index === 0);
    // inc dword ptr [0x90000]; mov eax, [0x90000]; hlt: of a word no call is given back.
    one.code = Uint8Array.from([0xff, 0x05, 0, 0, 9, 0, 0xa1, 0, 0, 9, 0, 0xf4]);
    const ran = /** @type {any} */ (translatedTier()(one));
    assert.equal(ran.outcome.regs[0], 1);
    const changed = ran.again(5);
    assert.deepEqual([changed.call, changed.outcome.regs[0]], [1, 2]);
    one.code = Uint8Array.from([0x40, 0xf4]);
    assert.equal(/** @type {any} */ (translatedTier()(one)).again(50), null);
});

test('the server gives the folder\'s files isolated, and keeps what the page says', async()=>{
    const out = mkdtempSync(join(tmpdir(), 'x86-corpus-test-'));
    writeFileSync(join(out, 'x86-corpus.html'), 'page');
    const server = served(out, 0);
    await new Promise(done=>server.once('listening', done));
    const at = `http://localhost:${/** @type {any} */ (server.address()).port}/`;
    try
    {
        const page = await fetch(at);
        assert.equal(await page.text(), 'page');
        assert.equal(page.headers.get('cross-origin-embedder-policy'), 'require-corp');
        assert.equal((await fetch(`${at}..%2fx`)).status, 404);
        assert.equal((await fetch(`${at}answer`, { method: 'POST', body: 'DONE' })).status, 200);
        assert.equal(readFileSync(join(out, 'answer.txt'), 'utf8'), 'DONE');
    }
    finally
    {
        server.close();
        rmSync(out, { recursive: true, force: true });
    }
});
