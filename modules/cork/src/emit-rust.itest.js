/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the trial emitter in Rust: for every region of the emit corpus it takes, and for
 * seeded integer programs, the module's bytes, the summary and what forming keeps are the
 * JavaScript's. A region it leaves is one it names a reason for, and it leaves no more than
 * the counts here say.
 */

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { corpus, HOST } from '../../../tools/lib/emit-corpus.mjs';
import { digestOf, placesOf, tablesOf } from '../scripts/build-emit-rust.mjs';
import { emitRegion } from './emit/region.js';
import { finishModule, prepareModule } from './emit/module.js';
import { Answer, PLACE_BYTES, createRustEmitter } from './emit-rust.js';
import { loadRustEmitter } from './emit-rust-file.js';
import { BUILDS, SOURCE_SHA256 } from './emit-rust.built.js';
import { formRegion } from './region.js';
import { ownLayout } from './runtime/layout.js';
import { integerProgram } from './testing/integer-programs.js';
import { placeTestWorkspace } from './testing/workspace.fixture.js';
import { ModuleBuilder } from './wasm/encoder.js';

const MODULE = await loadRustEmitter();

const RAM = 16 << 20;
/** The corpus regions of integer and SSE instructions alone, at least so many of which it takes. */
const TAKEN = 341;
const SEEDS = 4000;
/** Long ones: so many, of so many instructions at most. */
const LONG = 150, LONGEST = 900;

/** Where the code lies in the memory, and the emitter past it: at no round place. */
const CODE_AT = 0x1234, EMITTER_AT = (2 << 20) + 0x4560;
const guestMemory = ()=>{
    const pages = Math.ceil((EMITTER_AT + PLACE_BYTES) / 65536);
    return new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
};

before(placeTestWorkspace);

/** @param {string} text  an opcode as the decoder names one: `0f b6`, `81 /4` */
function opcodeOf(text){
    const [head, row] = text.split(' /');
    const bytes = head.split(' ').map(byte=>parseInt(byte, 16));
    return (bytes.length > 1 ? 256 | bytes[1] : bytes[0])
        | (row === undefined ? 0 : Number(row) + 1 << 9);
}

/** The JavaScript's region: its module and all the emitter says of it.
 * @param {{ code: ArrayLike<number>, at: number, entry: number }} asked */
function reference({ code, at, entry }){
    const region = formRegion(address=>code[address - at] ?? 0xf4, entry);
    const m = new ModuleBuilder();
    const context = prepareModule(m, ownLayout({ ramSize: RAM }), HOST, {}, {});
    const made = emitRegion(context, region, { entryTop: 0, checked: true });
    finishModule(context, [made.functionIndex]);
    m.exportFunction('region', made.functionIndex);
    assert.equal(made.unsupported.size + made.refusals.size + made.cut.size + made.closed.size, 0);
    assert.equal(made.entryTop + made.x87Guards + made.x87RelaxedReads, 0);
    const sources = /** @type {{ start: number, bytes: Uint8Array }[]} */ (region.sources);
    const pages = (/** @type {any} */ set)=>Array.from({ length: set.size }, (_, k)=>set.at(k));
    return {
        wasm: Buffer.from(m.toBytes()),
        summary: {
            function: made.functionIndex, copies: made.copiesIndex, labels: made.labels,
            instructions: made.instructions, loops: made.loops, folds: made.folds,
            stackProofs: made.stackProofs, fused: made.fusedCompares,
            relaxed: [...made.relaxedReads].map(([text, times])=>[opcodeOf(text), times]).flat(),
            blocks: region.blocks.flatMap(block=>[block.start, block.instructions.length]),
            bytes: region.bytes, full: region.full === true, hash: region.hash,
            pages: pages(region.pages), reads: pages(region.reads),
            granted: pages(region.formable),
            sources: sources.flatMap(one=>[one.start, one.bytes.length]),
            sourceBytes: Buffer.concat(sources.map(one=>one.bytes))
                .toString('hex'),
        },
    };
}

/** The Rust's last answer in the same form. @param {ReturnType<typeof createRustEmitter>} rust */
function answered(rust){
    const { words, bytes } = rust;
    const list = (/** @type {number} */ at, by = 1)=>Array.from(new Uint32Array(bytes.buffer,
        4 * words[at], words[at + 1] * by));
    const hex = (/** @type {number} */ at)=>words[at].toString(16).padStart(8, '0');
    return {
        wasm: Buffer.from(rust.wasm()),
        summary: {
            function: words[Answer.FUNCTION], copies: words[Answer.COPIES] | 0,
            labels: list(Answer.LABELS), instructions: words[Answer.INSTRUCTIONS],
            loops: words[Answer.LOOPS], folds: words[Answer.FOLDS],
            stackProofs: words[Answer.STACK_PROOFS] | 0, fused: words[Answer.FUSED],
            relaxed: list(Answer.RELAXED, 2),
            blocks: list(Answer.BLOCKS), bytes: words[Answer.BYTES],
            full: words[Answer.FULL] !== 0, hash: hex(Answer.HASH) + hex(Answer.HASH + 1),
            pages: list(Answer.PAGES), reads: list(Answer.READS), granted: list(Answer.GRANTED),
            sources: list(Answer.SOURCES, 2),
            sourceBytes: Buffer.from(bytes.subarray(4 * words[Answer.SOURCE_BYTES],
                4 * words[Answer.SOURCE_BYTES] + words[Answer.SOURCE_BYTES_LENGTH]))
                .toString('hex'),
        },
    };
}

/** @param {Iterable<{ name: string, code: Uint8Array, at: number, entry: number }>} regions */
function compare(regions){
    const memory = guestMemory();
    const rust = createRustEmitter(memory, EMITTER_AT, MODULE);
    let loaded = null;
    let taken = 0;
    /** @type {{ name: string, why: string }[]} */
    const left = [];
    for (const asked of regions)
    {
        if (loaded !== asked.code)
        {
            rust.bytes.set(asked.code, CODE_AT);
            loaded = asked.code;
        }
        if (rust.emit(CODE_AT, asked.code.length, asked.at, asked.entry, RAM) !== 0)
        {
            left.push({ name: asked.name, why: rust.refusal() });
            continue;
        }
        const own = answered(rust);
        const wanted = reference(asked);
        assert.deepEqual(own.summary, wanted.summary, `${asked.name}: the summary`);
        assert.ok(own.wasm.equals(wanted.wasm), `${asked.name}: the module`);
        taken++;
    }
    return { taken, left };
}

test('the module is built from the sources beside it, its tables from the decoder\'s', ()=>{
    assert.equal(readFileSync(new URL('./emit-rust/tables.rs', import.meta.url), 'utf8'),
        tablesOf().text, 'decode/table.js or helpers.js changed: run build-emit-rust.mjs');
    assert.equal(readFileSync(new URL('./emit-rust/places.rs', import.meta.url), 'utf8'),
        placesOf(), 'runtime/layout.js or what it names changed: run build-emit-rust.mjs');
    assert.equal(SOURCE_SHA256, digestOf(), 'emit-rust/ changed: run build-emit-rust.mjs');
    for (const { wide, sha256 } of BUILDS)
    {
        const name = `emit-rust${wide ? '64' : ''}.wasm`;
        assert.equal(createHash('sha256').update(readFileSync(new URL(name, import.meta.url)))
            .digest('hex'), sha256, `${name} is another build's`);
    }
    assert.ok(WebAssembly.Module.imports(MODULE).every(({ kind })=>
        kind !== 'function'), 'it calls nothing outside');
});

test('the corpus: each region it takes is the JavaScript\'s, byte for byte', ()=>{
    const { taken, left } = compare(corpus(32));
    assert.ok(taken >= TAKEN, `${taken} regions taken of the ${TAKEN} it is known to`);
    assert.deepEqual(left.filter(({ why })=>!/^shape /.test(why)), []);
});

test('seeded integer programs: every one taken, byte for byte', ()=>{
    const { taken, left } = compare((function* (){
        for (let seed = 1; seed <= SEEDS; seed++)
        {
            yield { name: `integer${seed}`, code: integerProgram(seed), at: 0x80000,
                entry: 0x80000 };
        }
    })());
    assert.deepEqual(left, []);
    assert.equal(taken, SEEDS);
});

test('long seeded programs: byte for byte, none left but for its size', ()=>{
    const { taken, left } = compare((function* (){
        for (let seed = 1; seed <= LONG; seed++)
        {
            yield { name: `long${seed}`, at: 0x80000, entry: 0x80000,
                code: integerProgram(seed, Math.ceil(seed * LONGEST / LONG)) };
        }
    })());
    assert.deepEqual(left.filter(({ why })=>!/^(room|forming) at/.test(why)), []);
    assert.ok(taken >= LONG * 0.8, `${taken} of ${LONG} taken`);
});
