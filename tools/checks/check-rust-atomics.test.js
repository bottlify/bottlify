/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asksAtomics, atomicsOf, sourcesOfRoot } from '../lib/wasm-atomics.mjs';
import { lostAtomics, main } from './check-rust-atomics.mjs';

/** A module of one function with no locals. @param {number[]} code */
const moduleOf = code=>Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2,
    1, 0, 5, 4, 1, 3, 1, 1, 10, code.length + 4, 1, code.length + 2, 0, ...code, 0x0b);
/** i32.const 0; i32.atomic.load; drop. */
const ATOMIC = moduleOf([0x41, 0, 0xfe, 0x10, 2, 0, 0x1a]);
/** i32.const 0; i32.load; drop, and a constant whose bytes are those of an atomic load. */
const PLAIN = moduleOf([0x41, 0, 0x28, 2, 0, 0x1a, 0x41, 0xfe, 0x90, 2, 0x1a]);

test('an atomic operation is told from the bytes of a number, and a fence is none', ()=>{
    assert.ok(WebAssembly.validate(ATOMIC) && WebAssembly.validate(PLAIN));
    assert.equal(atomicsOf(ATOMIC), 1);
    assert.equal(atomicsOf(PLAIN), 0);
    assert.equal(atomicsOf(moduleOf([0x43, 0xfe, 0x10, 2, 0, 0x1a])), 0, 'in a float');
    assert.equal(atomicsOf(moduleOf([0xfe, 3, 0])), 0);
});

test('a source asks for them by an order or a change, not by a relaxed load', ()=>{
    const use = 'use core::sync::atomic::{AtomicU32, Ordering};\n';
    assert.ok(asksAtomics(`${use}word.load(Ordering::SeqCst)`));
    assert.ok(asksAtomics(`${use}word.fetch_add(1, Ordering::Relaxed)`));
    assert.ok(asksAtomics('wasm::memory_atomic_notify(word, 1)'));
    assert.equal(asksAtomics(`${use}word.load(Ordering::Relaxed)`), false);
    assert.equal(asksAtomics('"atomicCompSwap" => fetch_max'), false, 'a shader\'s');
});

const FILES = /** @type {Record<string, string>} */ ({
    'a/lib.rs': '#[path = "../b/shared.rs"]\n#[rustfmt::skip]\nmod shared;\npub(crate) mod one;',
    'a/one.rs': 'mod two;', 'a/one/two.rs': 'use core::sync::atomic::*; w.store(1, SeqCst)',
    'b/shared.rs': '', 'a/other.rs': '' });
const read = (/** @type {string} */ path)=>FILES[path] ?? null;

test('a module has the sources its root names, and is told where it lost what they ask', async()=>{
    assert.deepEqual(sourcesOfRoot('a/lib.rs', read),
        ['a/lib.rs', 'b/shared.rs', 'a/one.rs', 'a/one/two.rs']);
    const told = (/** @type {Uint8Array} */ bytes, built = { 'm.wasm': 'a/lib.rs' })=>lostAtomics({
        sources: Object.keys(FILES), read, built, modules: async()=>[['', bytes]] });
    assert.deepEqual(await told(ATOMIC), []);
    assert.match((await told(PLAIN)).join(), /m\.wasm: none of the atomic operations of a\/one\/two/);
    assert.match((await told(ATOMIC, { 'm.wasm': 'a/other.rs' })).join(), /two\.rs: .*no module/);
    assert.match((await told(ATOMIC, { 'm.wasm': 'a/gone.rs' })).join(), /root .* does not know/);
});

test('the modules as they are have lost none', async()=>assert.equal(await main(), 0));
