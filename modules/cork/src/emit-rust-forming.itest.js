/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of forming in Rust (`emit-rust/form.rs`) with nothing emitted: every region of the emit
 * corpus it takes has the JavaScript's blocks, ways out and tables, and keeps the same hash,
 * pages and bytes. One it leaves names why, and it leaves no more than the count here says.
 */

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { corpus } from '../../../tools/lib/emit-corpus.mjs';
import { Answer, PLACE_BYTES, createRustEmitter } from './emit-rust.js';
import { formRegion } from './region.js';
import { integerProgram } from './testing/integer-programs.js';
import { placeTestWorkspace } from './testing/workspace.fixture.js';

/** At least so many of the corpus's regions are taken: raised with each layer, never lowered. */
const TAKEN = 1081;
const SEEDS = 1000;
const CODE_AT = 0x1234, EMITTER_AT = (2 << 20) + 0x4560;
const KINDS = ['', 'fallthrough', 'jcc', 'jump', 'call', 'indirect', 'ret', 'hlt', 'cut'];

before(placeTestWorkspace);

/** A region as the words of `told.rs`, by the format's description and not by the writer's code.
 * @param {import('./region.js').Region} region */
const wordsOf = region=>[region.entry, region.blocks.length, ...region.blocks.flatMap(
    ({ start, end, exit })=>[start, end, KINDS.indexOf(exit.kind === 'refused' ? 'cut' : exit.kind)
        | (exit.predicted ? 0x100 : 0) | (exit.quiet ? 0x200 : 0), exit.next, exit.targets.length,
    ...exit.targets, exit.table?.entries.length ?? 0, ...exit.table === undefined ? []
        : [exit.table.index, exit.table.address, ...exit.table.entries]])];

/** @param {{ code: ArrayLike<number>, at: number, entry: number }} asked */
function reference({ code, at, entry }){
    const region = formRegion(address=>code[address - at] ?? 0xf4, entry);
    const sources = /** @type {{ start: number, bytes: Uint8Array }[]} */ (region.sources);
    const pages = (/** @type {any} */ set)=>Array.from({ length: set.size }, (_, k)=>set.at(k));
    return { words: wordsOf(region), bytes: region.bytes, full: region.full === true,
        hash: region.hash, pages: pages(region.pages), reads: pages(region.reads),
        granted: pages(region.formable),
        sources: sources.flatMap(one=>[one.start, one.bytes.length]),
        sourceBytes: Buffer.concat(sources.map(one=>one.bytes)).toString('hex') };
}

/** @param {ReturnType<typeof createRustEmitter>} rust */
function answered({ words, bytes }){
    const list = (/** @type {number} */ at, by = 1)=>Array.from(new Uint32Array(bytes.buffer,
        words[at], words[at + 1] * by));
    const hex = (/** @type {number} */ at)=>words[at].toString(16).padStart(8, '0');
    return { words: list(Answer.WASM), bytes: words[Answer.BYTES], full: words[Answer.FULL] !== 0,
        hash: hex(Answer.HASH) + hex(Answer.HASH + 1), pages: list(Answer.PAGES),
        reads: list(Answer.READS), granted: list(Answer.GRANTED),
        sources: list(Answer.SOURCES, 2),
        sourceBytes: Buffer.from(bytes.subarray(words[Answer.SOURCE_BYTES],
            words[Answer.SOURCE_BYTES] + words[Answer.SOURCE_BYTES_LENGTH])).toString('hex') };
}

/** @param {Iterable<{ name: string, code: Uint8Array, at: number, entry: number }>} regions */
function compare(regions){
    const pages = Math.ceil((EMITTER_AT + PLACE_BYTES) / 65536);
    const rust = createRustEmitter(new WebAssembly.Memory({ initial: pages, maximum: pages,
        shared: true }), EMITTER_AT);
    let taken = 0;
    /** @type {Record<string, number>} */
    const left = {};
    for (const asked of regions)
    {
        rust.bytes.set(asked.code, CODE_AT);
        if (rust.exports.form_alone(CODE_AT, asked.code.length, asked.at, asked.entry) !== 0)
        {
            const why = rust.refusal().replace(/ at .*/, '');
            left[why] = (left[why] ?? 0) + 1;
            continue;
        }
        assert.deepEqual(answered(rust), reference(asked), asked.name);
        taken++;
    }
    return { taken, left };
}

test('the corpus: each region it forms is the JavaScript\'s', t=>{
    const { taken, left } = compare(corpus(32));
    t.diagnostic(`${taken} taken, left ${JSON.stringify(left)}`);
    assert.ok(taken >= TAKEN, `${taken} regions taken of the ${TAKEN} it is known to`);
    assert.deepEqual(Object.keys(left).filter(why=>/^(operation|form):/.test(why)), [],
        'one refused for what it cannot emit');
});

test('seeded integer programs: every one formed alike', ()=>{
    const { taken, left } = compare((function* (){
        for (let seed = 1; seed <= SEEDS; seed++)
        {
            yield { name: `integer${seed}`, code: integerProgram(seed), at: 0x80000,
                entry: 0x80000 };
        }
    })());
    assert.deepEqual(left, {});
    assert.equal(taken, SEEDS);
});
