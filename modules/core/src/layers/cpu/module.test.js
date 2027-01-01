/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../tools/fixtures/allocation.mjs';
import { roomy } from '../cache/testing.fixture.js';
import { CPU_COUNTERS, closedRow, cpuModule, executorRow, workBeside } from './module.js';
import { Word } from './internal/executor-channel.js';
import { openAccount, openTable } from '@bottlify/cellar';
import { createLogReader } from '../log/reader.js';
import { testLog } from '../log/testing.fixture.js';
import { testAccount } from './testing.fixture.js';

test('the cpu registers its counters with the log layer and samples them once a frame',
    async()=>{
        const log = await testLog();
        const metrics = log.metrics;
        await cpuModule.create({ memoryBudget: testAccount() }, /** @type {any} */ ({
            requireApi: (/** @type {string} */ name)=>(name === 'cache' ? roomy.api : log),
            provide: ()=>{},
        }));
        const table = metrics.describe().cpu.counters;
        assert.deepEqual(table.columns, CPU_COUNTERS);
        assert.ok(CPU_COUNTERS.includes('instructions'));

        // Before boot there is no machine to read; a frame closing then must
        // not throw and must leave the row as it was.
        metrics.sample();
        assert.equal(openTable(table).row(0).instructions, 0);
        await cpuModule.dispose();
    });

test('the cpu names the run\'s accounts where they lie, and its heaps as not measured until'
    + ' they are', async()=>{
    const log = await testLog();
    const budget = testAccount();
    await cpuModule.create({ memoryBudget: budget }, /** @type {any} */ ({
        requireApi: (/** @type {string} */ name)=>(name === 'cache' ? roomy.api : log),
        provide: ()=>{},
    }));
    const memory = log.memory();
    assert.equal(memory.accounts?.cpu?.machine, budget.machine, 'the account itself, not a copy');
    assert.equal(memory.accounts?.cpu?.tab, budget.tab);
    const zones = createLogReader({ memory }).zones();
    const machine = openAccount(budget.machine);
    assert.equal(zones.guest.bytes, machine.figures().kinds.guest.bytes);
    // No executor past the process's own: they hold nothing. The rest are walked
    // only when a report is asked for.
    assert.equal(zones.heaps.pools['cpu.executors'], 0);
    assert.deepEqual(zones.heaps.notMeasured, ['cpu.translationState', 'cpu.translationStore']);
    assert.deepEqual(CPU_COUNTERS.slice(-2), ['executorReports', 'executorReportsRefused']);
    await cpuModule.dispose();
});

test('an executor\'s report its link refused is said in its row and counted, and the row'
    + ' keeps the answer before it', async()=>{
    // As a game's executor answered once its report outgrew what its link carries.
    const refusal = Object.assign(new RangeError('link: a record of more than 524244 bytes,'
        + ' longer than the 65536 the other side gathers one in'), { name: 'LinkRecordRefused' });
    const answers = [refusal, { retired: 7, regions: 3 }, refusal];
    const remote = { index: 1, retired: ()=>9, diagnostics: ()=>{
        const answer = answers.shift();
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    } };
    /** @type {number[]} */
    const counted = [];
    const instance = { figures: { add: (/** @type {number} */ _, /** @type {number} */ at)=>{
        counted.push(at);
    } }, remoteFigures: new Map(), remoteAnswered: new Map(),
    remoteUnanswered: new Map(),
    remoteAsked: new Map() };
    const settled = ()=>new Promise(resolve=>setTimeout(resolve, 0));
    const asked = CPU_COUNTERS.indexOf('executorReports');
    const refused = CPU_COUNTERS.indexOf('executorReportsRefused');

    assert.equal(executorRow(instance, remote).answer,
        'not answered yet: asked now, for the first time, no slice out on it');
    await settled();
    const unanswered = executorRow(instance, remote);
    assert.equal(unanswered.waiting, false, 'refused is answered');
    assert.equal(unanswered.answer, `not answered: ${refusal.name}: ${refusal.message}`);
    assert.equal(unanswered.instructions, 9, 'what it retired is the process\'s to say');
    await settled();
    const answered = executorRow(instance, remote);
    assert.equal(answered.regions, 3);
    assert.equal(answered.unanswered, null);
    await settled();
    const after = executorRow(instance, remote);
    assert.equal(after.regions, 3, 'the answer before stays');
    assert.match(String(after.unanswered), /^not answered: LinkRecordRefused: link: a record/);
    assert.deepEqual(counted, [asked, refused, asked, asked, refused, asked]);
});

test('an executor that does not answer says since when and what it does, and one closed leaves its'
    + ' row', async()=>{
    const instance = { figures: null, remoteFigures: new Map(), remoteAnswered: new Map(),
        remoteUnanswered: new Map(),
        remoteAsked: new Map() };
    /** @type {((value: any) => void)[]} */
    const answers = [];
    const remote = { index: 2, retired: ()=>40, busy: ()=>true, answerWaitMs: ()=>12.5,
        diagnostics: ()=>new Promise(resolve=>answers.push(resolve)) };
    assert.equal(executorRow(instance, remote).waiting, true);
    await new Promise(resolve=>setTimeout(resolve, 30));
    const [, ms] = /^not answered yet: asked (\d+) ms ago, a slice out on it$/.exec(
        String(executorRow(instance, remote).answer)) ?? [];
    assert.ok(Number(ms) >= 20, `since it was asked: ${ms} ms`);
    assert.equal(answers.length, 1, 'not asked again before it answered');
    assert.equal(executorRow(instance, remote).answerWaitMs, 12.5, 'its own word, with no answer');
    assert.deepEqual(closedRow(instance, remote), { index: 2, closed: true, answerWaitMs: 12.5,
        instructions: 40, said: null, answer: 'closed, no thread on it any more;'
            + ' never answered a report' });
    assert.match(closedRow(instance, remote, 'its worker went (memory)').answer,
        /^its worker went \(memory\); never answered a report$/);
    answers.forEach(answer=>answer({ retired: 30, spent: { traps: 1 } }));
    await new Promise(resolve=>setTimeout(resolve, 0));
    const row = closedRow(instance, remote);
    assert.deepEqual([row.retired, row.spent.traps, row.unanswered], [30, 1,
        'closed, no thread on it any more; its last report is from before']);
});

test('an executor asked again says that its figures are from before, how old they are, and that it'
    + ' is waited for', async()=>{
    // As a game's report: asked as the run began, when nothing had run there, and at its end.
    const instance = { figures: null, remoteFigures: new Map(), remoteAnswered: new Map(),
        remoteUnanswered: new Map(),
        remoteAsked: new Map() };
    /** @type {((value: any) => void)[]} */
    const answers = [];
    const remote = { index: 1, retired: ()=>40, busy: ()=>true,
        diagnostics: ()=>new Promise(resolve=>answers.push(resolve)) };
    const settled = ()=>new Promise(resolve=>setTimeout(resolve, 0));
    executorRow(instance, remote);
    answers[0]({ retired: 0, regions: 0 });
    await new Promise(resolve=>setTimeout(resolve, 30));
    const first = executorRow(instance, remote);
    assert.deepEqual([first.retired, first.waiting, first.unanswered], [0, false, null]);
    assert.ok(Number(first.answeredMsAgo) >= 20, `${first.answeredMsAgo} ms old`);
    const old = executorRow(instance, remote);
    assert.deepEqual([old.retired, old.waiting], [0, true]);
    assert.match(String(old.unanswered), /^not answered yet: asked \d+ ms ago, a slice out on it$/);
    answers[1]({ retired: 40, regions: 3 });
    await settled();
    const now = executorRow(instance, remote);
    assert.deepEqual([now.retired, now.regions, now.unanswered], [40, 3, null]);
});

test('the work of every executor is one sum, which no executor closed or lost takes from', ()=>{
    /** @param {number} modules */
    const remote = modules=>({ work: (/** @type {number} */ kind)=>
        (kind === Word.MODULES ? modules : 100) });
    const instance = { remotes: [remote(2), remote(3)], lostRemotes: [remote(5)],
        workClosed: new Map([[Word.MODULES, 7]]) };
    assert.equal(workBeside(instance, Word.MODULES), 17);
    assert.equal(workBeside(instance, Word.EXITS), 300);
    assert.equal(workBeside({ ...instance, remotes: [{ index: 1 }], lostRemotes: [] },
        Word.INTERPRETED), 0, 'one that tells nothing adds nothing');
});

/** A cpu instance over a log of its own, for tests that never boot the machine. */
async function open(){
    const log = await testLog();
    return cpuModule.create({ memoryBudget: testAccount() }, /** @type {any} */ ({
        requireApi: (/** @type {string} */ name)=>(name === 'cache' ? roomy.api : log),
        provide: ()=>{},
    }));
}

test('a thread finds its executor by number without making a search predicate', async t=>{
    const cpu = await open();
    const remotes = cpu.executors();
    let seen = 0;
    let calls = 0;
    const ran = ()=>calls++;
    for (const index of [1, 3])
    {
        remotes.push({ index, onBlock: (/** @type {() => void} */ work)=>{
            seen = index;
            work();
        } });
    }
    t.after(()=>{
        remotes.length = 0;
        return cpuModule.dispose();
    });
    let count = 0;
    const made = await bytesPerCall(()=>{
        count++;
        cpu.onExecutor(3, ran);
    });
    assert.equal(calls, count);
    assert.equal(seen, 3);
    assert.throws(()=>cpu.onExecutor(2, ran), /no executor 2/);
    assert.ok(made < 24, `${made} bytes an executor selection`);
});

test('a second instance in one realm does not take the first one\'s state', async()=>{
    // Booting a real machine is an integration concern (module.itest.js has
    // the tests of `boot()` itself); this pins the same
    // class of bug on the state a fresh, unbooted instance already owns --
    // the fault record -- which used to live at module scope alongside `host`.
    const first = await open();
    first.raiseFault({ name: 'first-fault', detail: 'x', eip: 0x1000 });

    const second = await open();

    assert.ok(first.fault(), 'the first instance keeps its own fault');
    assert.equal(first.fault().name, 'first-fault');
    assert.equal(second.fault(), null, 'and the second starts with none of its own');

    await cpuModule.dispose();
});

test('a disposed cpu answers harmlessly rather than throwing', async()=>{
    const api = await open();
    api.raiseFault({ name: 'x', detail: 'y', eip: 0x1000 });

    await cpuModule.dispose();

    assert.equal(api.booted(), false);
    assert.equal(api.fault(), null);
    api.raiseFault({ name: 'late', detail: 'z', eip: 0x2000 });
    assert.equal(api.fault(), null, 'raiseFault is a no-op once disposed');
    api.stop();
    assert.throws(()=>api.run(), /cpu: boot\(\) must be called before the guest can run/,
        'every method that needs a running machine answers as a never-booted instance does');
    assert.throws(()=>api.runSlice(1),
        /cpu: boot\(\) must be called before the guest can run/);
    assert.throws(()=>api.readPhysical(0, 4),
        /cpu: boot\(\) must be called before the guest can run/);
});

test('diagnostics answers for the live instance', async()=>{
    await open();
    const second = await open();
    second.raiseFault({ name: 'second-only', detail: 'x', eip: 0x1000 });

    assert.equal(cpuModule.diagnostics().status, 'created',
        'unbooted either way, but the second (most recently created) instance is the one asked');
    assert.equal(second.fault().name, 'second-only');

    await cpuModule.dispose();
});

test('a resume can carry the registers the code it enters reads first', async()=>{
    // An exception handler's block addresses its function's locals through EBP
    // from its first instruction; ESP and EAX keep their own rules.
    const api = await open();
    const context = { eip: 0, inHlt: 1, reg32: new Int32Array(8) };

    api.resumeContextAt(context, {
        eip: 0x401000, returnValue: 7, esp: 0x2ff000,
        registers: { ebp: 0x2ff100, ebx: 0x11, esi: 0x22, edi: 0x33, esp: 0x1, unknown: 9 },
    });

    assert.equal(context.eip, 0x401000);
    assert.deepEqual([...context.reg32], [7, 0, 0, 0x11, 0x2ff000, 0x2ff100, 0x22, 0x33],
        'EAX from the return value, ESP from its own argument, the rest from the set given');
    assert.equal(context.inHlt, 0);
    await cpuModule.dispose();
});

test('a resume can carry the flags word the code it enters starts with', async()=>{
    // An exception handler starts with DF clear whatever the faulting code
    // had, and the context it continues from gives the flags back.
    const api = await open();
    const block = new Uint8Array(512);
    const view = new DataView(block.buffer);
    view.setUint32(40, 0x8d7, true);
    view.setUint32(44, 3, true); // the record of a region's last arithmetic
    const context = { block, layout: { bits: 32, regs: 0, eflags: 40, flagRecord: 44 }, eip: 0,
        inHlt: 1, reg32: new Int32Array(8) };

    api.resumeContextAt(context, { eip: 0x401000, returnValue: 0, registers: { eflags: 0x202 } });

    assert.equal(view.getUint32(40, true), 0x202);
    assert.equal(view.getUint32(44, true), 0, 'the word is whole, no record folds over it');
    assert.deepEqual([...context.reg32], [0, 0, 0, 0, 0, 0, 0, 0], 'and it is no register');
    await cpuModule.dispose();
});
