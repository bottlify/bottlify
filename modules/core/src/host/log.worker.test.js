/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The log keeper, on a thread that did not write the journal.
 *
 * The engine only ever writes into its ring; the keeper is what drains it
 * before it laps, keeps the history a live view reads back and answers the
 * reads the page makes on the run's link. A replacement does not
 * restart it: it is handed the next block, and a cursor taken from the one
 * before still resolves.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createLinkMemory, linkBytes, openLink } from '@bottlify/cellar';
import { journalPlaces } from './journal-places.js';
import { createJournal, Level } from '../layers/log/internal/journal.js';
import { createLogModule } from '../layers/log/module.js';
import { createMetrics } from '../layers/log/internal/metrics.js';
import { testRun } from '../layers/log/testing.fixture.js';
import { SAMPLE_TABLE, createSampleTable, creditSample }
    from '../layers/cpu/internal/samples.js';
import { THREAD_COLUMNS } from '../layers/kernel/internal/threads.js';
import { REGION_COLUMNS } from '../layers/memory/module.js';
import { publishFigures } from '../layers/graphics/figures.js';

/**
 * The keeper under `worker_threads`, driven the way a page drives it. The
 * worker script adapts `parentPort` to the port shape `serveKeeper` wants, so
 * the real keeper code runs in a real worker, exactly as `shared-journal.test`
 * runs its reader on another thread.
 *
 * @param {Object} [options]
 */
function openKeeper(options = {}){
    const url = new URL('./keeper.js', import.meta.url).href;
    const worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        import(workerData.url).then(({ serveKeeper }) => {
            let handler = null;
            const port = {
                postMessage: message => parentPort.postMessage(message),
                set onmessage(fn){ handler = fn; },
                get onmessage(){ return handler; },
            };
            serveKeeper(port, workerData.options);
            parentPort.on('message', data => {
                if (handler) handler({ data });
            });
        });
    `, { eval: true, workerData: { url, options } });

    // The run's link to the keeper, as the engine places it in the run's memory:
    // the page's end here, the keeper's handed with the join.
    const memory = createLinkMemory({ memory: testRun.memory, at: testRun.place(linkBytes({})) });
    const link = openLink(memory.a, {});
    link.serve().catch(()=>{});
    worker.postMessage({ type: 'join', link: memory.b });
    /**
     * @param {any} block @param {number} sequenceBase
     */
    const attach = (block, sequenceBase)=>
        link.call('keeper', 'attach', [journalPlaces(block), sequenceBase]);
    /** @param {string} name @param {unknown[]} [args] */
    const ask = (name, args = [])=>link.call('keeper', 'request', [name, args]);
    /**
     * Runs one poll on the keeper and resolves once it has finished, so a test
     * says when the block is read instead of waiting for a timer to land.
     */
    const poll = ()=>link.call('keeper', 'poll', []);

    /** @param {number} id @param {any} block  null as it goes */
    const process = (id, block)=>
        link.call('keeper', 'process', [id, block && journalPlaces(block)]);

    return { attach, ask, poll, process, stop: ()=>{
        link.close();
        return worker.terminate();
    } };
}

test('the keeper answers reads on the run\'s link, and a failed one with its failure', async t=>{
    // No timer: every poll below is the test's own, so nothing here races a
    // clock under load.
    const keeper = openKeeper({ follow: false, capacity: 64 });
    t.after(()=>keeper.stop());

    const journal = createJournal({ run: testRun, now: ()=>0, capacity: 64 });
    journal.write(Level.INFO, 'boot', 'one');
    journal.write(Level.WARN, 'call.cpu', 'two');
    journal.write(Level.INFO, 'boot', 'three');
    await keeper.attach({ journal: journal.memory() }, 0);
    await keeper.poll();

    assert.deepEqual((await keeper.ask('recent', [10])).map(/** @param {any} r */ r=>r.text),
        ['one', 'two', 'three']);
    const first = await keeper.ask('drain', [0, 10]);
    assert.equal(first.next, 3);
    assert.equal(first.lost, 0);
    assert.equal(await keeper.ask('lost'), 0);
    assert.deepEqual(await keeper.ask('drain', [first.next, 10]),
        { records: [], from: 3, next: 3, lost: 0 });

    // A failed read answers with its failure.
    await assert.rejects(keeper.ask('nothing'), /no such read: nothing/);
});

test('a read catches the current block up, so a tail since the last poll is not missed', async t=>{
    const keeper = openKeeper({ follow: false, capacity: 64 });
    t.after(()=>keeper.stop());

    // The block's own ring is larger than the keeper's mirror, as an engine sized
    // for a capture of a call area leaves it.
    const journal = createJournal({ run: testRun, now: ()=>0, capacity: 512 });
    journal.write(Level.INFO, 'boot', 'one');
    await keeper.attach({ journal: journal.memory() }, 0);
    await keeper.poll();

    // The program writes its last lines and exits; no poll runs for them. A
    // read is the last look, so it must see them without a timer.
    journal.write(Level.INFO, 'boot', 'crash-a');
    journal.write(Level.ERROR, 'boot', 'crash-b');

    const tail = await keeper.ask('recent', [10]);
    assert.deepEqual(tail.map(/** @param {any} r */ r=>r.text),
        ['one', 'crash-a', 'crash-b']);

    const drained = await keeper.ask('drain', [0, 10]);
    assert.deepEqual(drained.records.map(/** @param {any} r */ r=>r.text),
        ['one', 'crash-a', 'crash-b']);
    assert.equal(drained.lost, 0);

    // A tail longer than the mirror is the block's own: a capture of a
    // few frames of a call area outruns any live view's history.
    for (let i = 0; i < 200; i++)
    {
        journal.write(Level.INFO, 'boot', `line-${i}`);
    }
    const whole = await keeper.ask('recent', [1000]);
    assert.ok(whole.length > 64, `${whole.length} records, more than the mirror holds`);
    assert.equal(whole[whole.length - 1].text, 'line-199');
});

test('a tail or a drain longer than the link gathers comes in parts, whole and in order', async t=>{
    const keeper = openKeeper({ follow: false, capacity: 512 });
    t.after(()=>keeper.stop());
    const journal = createJournal({ run: testRun, now: ()=>0, capacity: 512 });
    await keeper.attach({ journal: journal.memory() }, 0);
    const texts = Array.from({ length: 400 }, (_, i)=>`${i} ${'\u0436'.repeat(900)}`);
    for (const text of texts)
    {
        journal.write(Level.INFO, 'boot', text);
    }
    /** @type {any[]} */
    let tail = [];
    let asked = 0;
    for (let more = await keeper.ask('recent', [300]); more.length > 0;
        more = await keeper.ask('recent', [300 - tail.length, tail[0].sequence]))
    {
        tail = [...more, ...tail];
        asked++;
    }
    assert.ok(asked > 1, `${asked} answers`);
    assert.deepEqual(tail.map(record=>record.text), texts.slice(100));
    /** @type {string[]} */
    const drained = [];
    for (let from = 0; ;)
    {
        const part = await keeper.ask('drain', [from, 1000]);
        if (part.records.length === 0)
        {
            break;
        }
        assert.equal(part.lost, 0);
        drained.push(...part.records.map((/** @type {any} */ record)=>record.text));
        from = part.next;
    }
    assert.deepEqual(drained, texts);
});

test('a read by what is no number of records is refused, not answered with all there is', async t=>{
    const keeper = openKeeper({ follow: false, capacity: 64 });
    t.after(()=>keeper.stop());
    await assert.rejects(keeper.ask('recent', [{ limit: 4 }]), /by a number of records/);
    await assert.rejects(keeper.ask('drain', [0, 'many']), /by a number of records/);
});

test('a second block attached continues the first, and a cursor from it resolves', async t=>{
    const keeper = openKeeper({ follow: false, capacity: 64 });
    t.after(()=>keeper.stop());

    const first = createJournal({ run: testRun, now: ()=>0, capacity: 64 });
    first.write(Level.INFO, 'boot', 'one');
    await keeper.attach({ journal: first.memory() }, 0);
    await keeper.poll();
    /** A cursor a live view would be holding before the handover. */
    const cursor = 0;
    const base = first.diagnostics().written;

    const second = createJournal({ run: testRun, now: ()=>0, capacity: 64,
        sequenceBase: base });
    second.write(Level.INFO, 'child', 'eight');
    second.write(Level.INFO, 'child', 'nine');
    assert.equal(base, 1);

    // Its tables cross with it, each place a range of the link's memory.
    const registry = createMetrics(testRun);
    t.after(()=>registry.dispose());
    registry.counters('child', ['n']).set(0, 0, 7);
    // Not waited for: a read sent after the block is answered from it, as the page's is.
    await keeper.attach({ journal: second.memory(), tables: registry.describe() }, base);
    assert.deepEqual((await keeper.ask('table', ['child', 'counters']))?.rows, [{ n: 7 }],
        'answered from the block handed before the read');
    await keeper.poll();

    const across = await keeper.ask('drain', [cursor, 100]);
    assert.deepEqual(across.records.map(/** @param {any} r */ r=>[r.sequence, r.text]),
        [[0, 'one'], [1, 'eight'], [2, 'nine']],
        'the history spans the two blocks in sequence order');
    assert.equal(across.lost, 0, 'a cursor from the first block is not a gap');
    assert.equal(await keeper.ask('lost'), 0);

    // Reading from where the second block begins returns only its records.
    const onlySecond = await keeper.ask('drain', [base, 100]);
    assert.deepEqual(onlySecond.records.map(/** @param {any} r */ r=>r.text), ['eight', 'nine']);
    assert.equal(onlySecond.lost, 0);
});

test('a live view is answered by the keeper from what the layers published', async t=>{
    // What the overlay follows: published by each layer where it keeps the
    // figure, the frame's samplers run once, and read back on the keeper's
    // thread -- the engine's side is asked nothing.
    const keeper = openKeeper({ follow: false });
    t.after(()=>keeper.stop());
    const logModule = createLogModule();
    let time = 0;
    const log = await logModule.create({ run: testRun, now: ()=>time, wallClock: ()=>time });
    t.after(()=>logModule.dispose());
    const { metrics } = log;

    const cpu = metrics.counters('cpu', ['running', 'instructions']);
    cpu.set(0, 1, 5_000_000);
    const samples = createSampleTable(metrics.table('cpu', 'samples', SAMPLE_TABLE));
    creditSample(samples, 0x401000, 300);
    creditSample(samples, 0x402000, 900);
    creditSample(samples, 0x401010, 200);

    const threads = metrics.table('kernel', 'threads', { rows: 4, columns: THREAD_COLUMNS });
    threads.set(0, THREAD_COLUMNS.indexOf('name'), log.intern('main'));
    threads.set(0, THREAD_COLUMNS.indexOf('instructions'), 4_000_000);
    threads.set(0, THREAD_COLUMNS.indexOf('state'), 1);
    threads.use(1);
    const regions = metrics.table('memory', 'regions', { rows: 4, columns: REGION_COLUMNS });
    regions.set(0, 0, log.intern('game.exe'));
    regions.set(0, 1, 0x400000);
    regions.set(0, 2, 0x10000);
    regions.use(1);
    const hooks = metrics.table('bridge', 'hooks',
        { rows: 4, columns: ['name', 'calls', 'hookNs'] });
    hooks.set(0, 0, log.intern('memcpy'));
    hooks.set(0, 1, 40);
    hooks.set(0, 2, 1.5e6);
    hooks.use(1);

    let device = /** @type {any} */ (null);
    metrics.onFrame(publishFigures({
        metrics, intern: log.intern,
        shown: ()=>({ count: 12, by: { 'd3d9 target': 12 } }),
        figures: ()=>device,
        worker: ()=>null,
    }));
    log.beginFrame();
    log.begin('trap');
    time = 3;
    log.end('trap');
    time = 4;
    log.endFrame();
    await keeper.attach(log.memory(), 0);
    await keeper.poll();

    const first = await keeper.ask('live');
    assert.equal(first.instructions, 5_000_000);
    assert.deepEqual(first.phases.map(/** @param {any} p */ p=>[p.name, p.selfMs]), [['trap', 3]]);
    assert.deepEqual(first.samples, [{ address: 0x402000, instructions: 900 },
        { address: 0x401000, instructions: 500 }], 'ranked by the keeper, by bucket');
    assert.deepEqual(first.threads, [{ id: 0, name: 'main', instructions: 4_000_000,
        state: 'running' }]);
    assert.deepEqual(first.regions, [{ name: 'game.exe', base: 0x400000, size: 0x10000 }]);
    assert.deepEqual(first.hooks, [{ name: 'memcpy', calls: 40, ms: 1.5 }]);
    assert.equal(first.graphics.shown, 12);
    assert.deepEqual(first.graphics.shownBy, { 'd3d9 target': 12 });
    assert.equal(first.graphics.device, null, 'no device said anything: not measured, not zero');
    assert.equal(first.graphics.lastFrame, null);
    assert.equal(first.graphics.worker, null);

    device = { draws: 300, gpuFrames: 10, gpuMs: 42, last: { index: 9, draws: 30,
        offscreenDraws: 2, offscreenTargets: 1, clears: 1, clearColor: 0xff000000,
        viewportX: 0, viewportY: 0, viewportWidth: 800, viewportHeight: 600,
        targetWidth: 800, targetHeight: 600 } };
    log.beginFrame();
    log.endFrame();
    const second = await keeper.ask('live');
    assert.deepEqual(second.graphics.device, { draws: 300, gpuFrames: 10, gpuMs: 42 });
    assert.deepEqual(second.graphics.lastFrame, device.last);
});

test('the keeper follows the journal as records arrive, with no clock: it drains a ring'
    + ' before the writer laps it', async t=>{
    // On this thread, so a turn of the event loop is what the doorbell's wake takes.
    const { serveKeeper } = await import('./keeper.js');
    /** @type {any} */
    const port = { postMessage: ()=>{}, onmessage: null };
    const serving = serveKeeper(port, { capacity: 64 });
    const memory = createLinkMemory({ memory: testRun.memory, at: testRun.place(linkBytes({})) });
    const link = openLink(memory.a, {});
    link.serve().catch(()=>{});
    t.after(()=>{
        serving.close();
        link.close();
    });
    const journal = createJournal({ run: testRun, now: ()=>0, capacity: 16 });
    port.onmessage({ data: { type: 'join', link: memory.b } });
    await link.call('keeper', 'attach', [journalPlaces({ journal: journal.memory() }), 0]);
    // Bursts of most of the ring, a few turns of the event loop apart: far less than
    // any clock's tick, enough for a reader the journal's doorbell wakes.
    for (let burst = 0; burst < 8; burst++)
    {
        for (let line = 0; line < 12; line++)
        {
            journal.write(Level.INFO, 'boot', `b${burst}-${line}`);
        }
        for (let turn = 0; turn < 20; turn++)
        {
            await new Promise(resolve=>setImmediate(resolve));
        }
    }
    // A read polls last: what the keeper had not followed is lapped by now.
    const drained = await link.call('keeper', 'request', ['drain', [0, 200]]);
    assert.equal(await link.call('keeper', 'request', ['lost', []]), 0, 'nothing lapped');
    assert.equal(drained.records.length, 64, 'its history full of what it followed');
});

test('a read waiting on the link when its block arrives is answered from it', async t=>{
    // A page asks as soon as it hands the block; the keeper's thread may take the
    // message later, and serving the link answers what waits in it at once.
    const { serveKeeper } = await import('./keeper.js');
    /** @type {any} */
    const port = { postMessage: ()=>{}, onmessage: null };
    const serving = serveKeeper(port, { follow: false, capacity: 64 });
    const memory = createLinkMemory({ memory: testRun.memory, at: testRun.place(linkBytes({})) });
    const link = openLink(memory.a, {});
    link.serve().catch(()=>{});
    t.after(()=>{
        serving.close();
        link.close();
    });
    const journal = createJournal({ run: testRun, now: ()=>0, capacity: 64 });
    journal.write(Level.INFO, 'boot', 'one');
    const ready = link.call('keeper', 'attach', [journalPlaces({ journal: journal.memory() }), 0]);
    const asked = link.call('keeper', 'request', ['recent', [10]]);
    port.onmessage({ data: { type: 'join', link: memory.b } });
    await ready;
    assert.deepEqual((await asked).map(/** @param {any} r */ r=>r.text), ['one']);
});

test('the zones are summed over the processes, and one whose memory is another\'s now is let go'
    + ' of', async t=>{
    const keeper = openKeeper({ follow: false });
    t.after(()=>keeper.stop());
    const journal = createJournal({ run: testRun, now: ()=>0, capacity: 64 });
    await keeper.attach({ journal: journal.memory() }, 0);
    /** @param {number} bytes @param {number} instructions */
    const processOf = (bytes, instructions)=>{
        const own = createJournal({ run: testRun, now: ()=>0, capacity: 64 });
        const registry = createMetrics(testRun);
        registry.counters('cpu', ['instructions']).set(0, 0, instructions);
        const held = registry.held('cpu', 'heaps', ['store', 'other']);
        held.set('store', bytes);
        return { registry, block: { journal: own.memory(), tables: registry.describe() } };
    };
    const [one, two] = [processOf(100, 5), processOf(20, 7)];
    await keeper.process(8, one.block);
    await keeper.process(16, two.block);
    const { heaps } = await keeper.ask('zones');
    assert.deepEqual(heaps, { bytes: 120, pools: { 'cpu.store': 120, 'cpu.other': 'not measured' },
        notMeasured: ['cpu.other'] });
    assert.equal((await keeper.ask('live')).instructions, 7, 'the one started last');

    // Its worker crashed: the run has its places back before anyone could say so.
    const { at = 0 } = two.block.tables.cpu.counters;
    two.registry.dispose();
    new Uint8Array(/** @type {any} */ (testRun.memory.buffer)).fill(0x5a, at, at + 64);
    assert.equal((await keeper.ask('live')).instructions, 5);
    assert.equal((await keeper.ask('zones')).heaps.bytes, 100);
    one.registry.dispose();
});
