/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CORPUS_LAYOUT, loadX86Corpus, outcomeOf, placeCase } from '../testing/x86-corpus.js';
import { features } from '../wasm/features.js';
import { ownLayout, pagesFor, tablesSize } from './layout.js';
import { createCorkRuntime } from './cork-runtime.js';

for (const part of [0, 1])
{
    test(`a checked transfer enters every hardware corpus case (${part + 1} of 2)`,
        { skip: !features().tailCalls }, async t=>{
            const layout = ownLayout({ ramSize: 2 << 20, hashSlots: 1 << 16 });
            const memory = new WebAssembly.Memory(
                { initial: pagesFor(layout, tablesSize(layout)) });
            const bytes = new Uint8Array(memory.buffer, layout.ramBase);
            const view = new DataView(memory.buffer);
            const runtime = createCorkRuntime({
                // Precision varies at this address. An entry guard could retire it between runs.
                memory, layout, config: { checkTransfers: true, precise: true, relinkAfter: 0,
                    volatileAfter: 1000000, wideFirst: false },
                read: address=>bytes[address],
                imports: { trap: ()=>0, rdtsc: ()=>0 },
            });
            const caller = 0x20000;
            const target = CORPUS_LAYOUT.CODE_AT - 1;
            bytes.set([0xff, 0x25, 0, 0x10, 2, 0], caller); // jmp [0x21000]
            view.setUint32(layout.ramBase + 0x21000, target, true);
            // Give even a case whose first instruction needs the interpreter a translated entry.
            bytes[target] = 0x90;
            runtime.noteHot(caller);
            await runtime.translatePending();
            const cases = loadX86Corpus().filter((_, index)=>index % 2 === part);
            assert.ok(cases.length > 0);
            /** @param {import('../testing/x86-corpus.js').X86Case} one @param {number} start */
            const run = (one, start)=>{
                const entry = runtime.entryOf(start, one.start.x87.top);
                assert.ok(entry >= 0, one.name);
                view.setUint32(layout.eip, start, true);
                const before = runtime.counters().transferChecks;
                assert.ok(before);
                const tails = before.checked.tail;
                // The runtime reuses its exit record. Give the target the same budget in both runs.
                const exit = { ...runtime.run(entry, start === caller ? 100001 : 100000) };
                const eip = view.getUint32(layout.eip, true);
                const state = outcomeOf(view, layout, { halted: exit.kind === 'halt',
                    fault: exit.kind === 'fault' ? { vector: exit.vector, eip } : null });
                const checks = runtime.counters().transferChecks;
                assert.ok(checks);
                assert.deepEqual(checks.first, [], one.name);
                assert.equal(checks.mismatches, 0, one.name);
                return { exit, eip, state, checked: checks.checked.tail - tails };
            };
            for (const one of cases)
            {
                runtime.invalidatePage(target >>> 12);
                runtime.invalidatePage(CORPUS_LAYOUT.CODE_AT >>> 12);
                placeCase(view, layout, one);
                runtime.noteHot(target, one.start.x87.top);
                await runtime.translatePending();
                const direct = run(one, target);
                placeCase(view, layout, one);
                const jumped = run(one, caller);
                // Transfers inside the case are common to both runs. Only the jump is extra.
                assert.equal(jumped.checked, direct.checked + 1, one.name);
                assert.deepEqual(jumped.exit, { ...direct.exit, retired: direct.exit.retired + 1 },
                    one.name);
                assert.equal(jumped.eip, direct.eip, one.name);
                assert.deepEqual(jumped.state, direct.state, one.name);
            }
            const checks = runtime.diagnostics().transferChecks;
            assert.ok(checks);
            assert.deepEqual(checks, runtime.counters().transferChecks);
            t.diagnostic(`${cases.length} pairs, ${checks.checked.tail} checked tails`);
        });
}
