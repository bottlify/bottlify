/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What lies in an executor's state page, each at its own offset: the state
 * block, the NaN record, the interrupt word, the call stack with its deepest
 * return address, the word of a run's top, and the wasm interpreter's statics past the
 * page. That word, of another use then, lay inside the call stack once: the 124th nested
 * translated call wrote over it, and the reads that went by it read anywhere.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wordsBytes } from '@bottlify/cellar';
import { RUN_TOP_WORD, STATE_BLOCK_SIZE, inRun, ownLayout } from './layout.js';
import { NanRecord } from './nan-record.js';
import { WASM_INTERPRETER_STATICS_AT } from '../interp-wasm.js';
import { CallStack } from './state-places.js';

test('the state page\'s occupants lie apart, the word of a run\'s top past the deepest call', ()=>{
    const layout = inRun(ownLayout({ ramSize: 1 << 30, ramBase: 0, stateAt: 1 << 26,
        processors: 2 }), { at: 2 ** 31, bytes: 1 << 30 });
    const state = layout.regs;
    assert.equal(/** @type {number} */ (layout.runTop) - state, RUN_TOP_WORD);
    /** @type {[string, number, number][]} */
    const occupants = [
        ['state block', 0, STATE_BLOCK_SIZE],
        ['NaN record', /** @type {number} */ (layout.nanFirst) - state, NanRecord.SIZE],
        ['time-stamp count', layout.tsc - state, 8],
        ['executor controls and waits', /** @type {number} */ (layout.interrupt) - state,
            wordsBytes({ count: 3 })],
        ['call stack', CallStack.DEPTH, CallStack.STACK + (CallStack.LIMIT + 1) * 4
            - CallStack.DEPTH],
        ['run\'s top', RUN_TOP_WORD, 4],
    ];
    occupants.sort((a, b)=>a[1] - b[1]);
    for (let i = 1; i < occupants.length; i++)
    {
        const [before, at, size] = occupants[i - 1];
        assert.ok(at + size <= occupants[i][1],
            `${before} (${at}+${size}) runs into ${occupants[i][0]} at ${occupants[i][1]}`);
    }
    const [last, at, size] = occupants[occupants.length - 1];
    assert.ok(at + size <= WASM_INTERPRETER_STATICS_AT,
        `${last} runs into the wasm interpreter's statics`);
});

test('both state layouts leave the Cellar wait count clear of the call stack', ()=>{
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        const layout = ownLayout({ bits, processors: 2, ramSize: 1 << 20 });
        const at = layout.regs + 2048;
        assert.equal(layout.interrupt, at);
        assert.equal(layout.apic, at + 4);
        assert.equal(layout.lockWord, at + 8);
        assert.ok(at + wordsBytes({ count: 3 }) <= layout.regs + CallStack.DEPTH);
    }
});
