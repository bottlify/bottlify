/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A page with no memory under it (`PageFlag.AWAY`), as code flat over its process's run
 * meets it: every access leaves where one to a page the program closed leaves, before it
 * reads or writes a byte. The corpus's cases run twice, their data's pages closed one way
 * and the other, and everything they leave is compared: a kind of access that tests one
 * flag and not the other would read what the run last held there.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestMachine } from '../testing/machine.js';
import { flatLayout } from '../runtime/layout.js';
import { PageFlag } from '../runtime/pages.js';
import { CORPUS_LAYOUT, loadX86Corpus, placeCase } from '../testing/x86-corpus.js';

const RAM = 2 << 20;
const RANGE_AT = 4 << 20;
const RUN_AT = 32 << 20;
/** The pages of the cases' data, theirs alone: the stack and the code lie on others. */
const DATA = [CORPUS_LAYOUT.DATA_AT & ~0xfff, 0x4000];

/** @param {import('../testing/x86-corpus.js').X86Case} one @param {number} flag */
function left(one, flag){
    const m = createTestMachine({ ramSize: RAM, precise: true, rangeAt: RANGE_AT, runAt: RUN_AT });
    const view = new DataView(m.memory.buffer);
    placeCase(view, flatLayout(m.layout), one);
    if (flag !== 0)
    {
        m.pages.markRange(DATA[0], DATA[1], flag);
    }
    const { kind, vector, eip, retired, unsupported } = m.runProgram(CORPUS_LAYOUT.CODE_AT,
        { budget: 100_000 });
    const bytes = new Uint8Array(m.memory.buffer);
    return { exit: { kind, vector, eip, retired, refused: [...unsupported.keys()] },
        state: Buffer.from(bytes.slice(m.layout.regs, m.layout.regs + 512)),
        ram: Buffer.from(bytes.slice(RUN_AT, RUN_AT + RAM)) };
}

test('flat code leaves a page with no memory as it leaves one the program closed', ()=>{
    const cases = loadX86Corpus().filter((_, index)=>index % 24 === 5);
    let met = 0;
    for (const one of cases)
    {
        const closed = left(one, PageFlag.INACCESSIBLE);
        const away = left(one, PageFlag.AWAY);
        assert.deepEqual(away.exit, closed.exit, one.name);
        assert.ok(away.state.equals(closed.state), `${one.name}: the registers`);
        assert.ok(away.ram.equals(closed.ram), `${one.name}: the memory`);
        met += closed.exit.kind === 4 ? 1 : 0;
    }
    assert.ok(met > cases.length / 3, `${met} of ${cases.length} cases met the page`);
});

// The corpus's copies have their source and target on one page, so a bulk path that forgets
// the source is not seen above: no emitter names the one flag but through `shut`.
test('the emitters test a page by what closes it to their code, never by INACCESSIBLE alone', ()=>{
    const here = new URL('.', import.meta.url);
    const naming = readdirSync(here).filter(name=>/^[^.]+\.js$/.test(name)
        && /^(?!\s*(\*|\/\/)).*PageFlag\.INACCESSIBLE/m.test(
            readFileSync(new URL(name, here), 'utf8')));
    assert.deepEqual(naming, []);
});
