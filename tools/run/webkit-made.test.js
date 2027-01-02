/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { namesOf } from './webkit-holds.mjs';
import { buildMadeLedger, namelessLibrary, placeOf, readMade } from './webkit-made.mjs';

const missing = process.platform !== 'linux' || process.arch !== 'x64' ? 'x64 Linux alone'
    : ['gcc', 'llvm-symbolizer', 'readelf'].find(tool=>spawnSync(tool, ['--version']).error);

/** A heap's `didAllocate` with the engine's own first bytes, which keeps a sum; and two that
 * tell it: 1000 times 64 bytes, and once a MB. */
const PROGRAM = `
#include <stdint.h>
#include <unistd.h>
#define APART __attribute__((noinline))
void _ZN3JSC4Heap11didAllocateEm(uint64_t *heap, uint64_t bytes);
__asm__(".text\\n.globl _ZN3JSC4Heap11didAllocateEm\\n"
    ".type _ZN3JSC4Heap11didAllocateEm,@function\\n"
    "_ZN3JSC4Heap11didAllocateEm:\\n endbr64\\n push %rbp\\n mov %rsp,%rbp\\n push %r15\\n"
    " push %r14\\n push %rbx\\n sub $0x28,%rsp\\n add %rsi,(%rdi)\\n add $0x28,%rsp\\n pop %rbx\\n"
    " pop %r14\\n pop %r15\\n pop %rbp\\n ret\\n");
static uint64_t heap;
APART void small(void){ for (int i = 0; i < 1000; i++) _ZN3JSC4Heap11didAllocateEm(&heap, 64);
    __asm__(""); }
APART void large(void){ _ZN3JSC4Heap11didAllocateEm(&heap, 1 << 20); __asm__(""); }
int main(void){ small(); large(); write(1, heap == 64000 + (1 << 20) ? "right" : "wrong", 5);
    pause(); return 0; }
`;

const built = (/** @type {import('node:test').TestContext} */ t, /** @type {string} */ program)=>{
    const home = mkdtempSync(join(tmpdir(), 'webkit-made-'));
    t.after(()=>rmSync(home, { recursive: true }));
    writeFileSync(join(home, 'known.c'), program);
    execFileSync('gcc', ['-O1', '-g', '-fno-omit-frame-pointer', '-rdynamic', '-o',
        join(home, 'known'), join(home, 'known.c')]);
    const child = spawn(join(home, 'known'), [], { stdio: ['ignore', 'pipe', 'inherit'],
        env: { ...process.env, LD_PRELOAD: buildMadeLedger(home), MADE_LEDGER: home,
            MADE_LEDGER_ONLY: 'known' } });
    t.after(()=>child.kill('SIGKILL'));
    return { child, file: join(home, `made-${child.pid}`) };
};

test('each time a heap is told is kept with who told it, and the heap is told all the same',
    { skip: missing ? `not run: ${missing}` : false }, async t=>{
        const { child, file } = built(t, PROGRAM);
        assert.equal(String((await once(child.stdout, 'data'))[0]), 'right');
        const rows = readMade(readFileSync(file));
        const names = namesOf(rows.flatMap(({ at })=>at),
            readFileSync(`/proc/${child.pid}/smaps`, 'utf8'), null);
        const by = (/** @type {string} */ maker)=>rows.filter(({ at })=>
            names.get(at[0])?.some(name=>name.startsWith(`${maker} `)));

        assert.deepEqual([by('small').length, by('large').length, rows.length], [1000, 1, 1001]);
        assert.equal(by('large')[0].bytes, 1 << 20);
        assert.ok(by('small').every(({ bytes, thread })=>bytes === 64 && thread === child.pid));
        assert.ok(rows.every(({ ns }, index)=>index === 0 || ns >= rows[index - 1].ns));
    });

test('the ledger takes no memory of the tab it watches',
    { skip: missing ? `not run: ${missing}` : false }, async t=>{
        const { child, file } = built(t, PROGRAM.replace('i < 1000', 'i < 200000')
            .replace('64000', '12800000'));
        assert.equal(String((await once(child.stdout, 'data'))[0]), 'right');
        assert.equal(readMade(readFileSync(file)).length, 200001);
        const maps = readFileSync(`/proc/${child.pid}/smaps`, 'utf8');
        const resident = Number(/^Rss: +(\d+)/m.exec(maps.slice(maps.indexOf(file)))?.[1]);
        assert.ok(resident < 1024, `${resident} KB of 4800`);
    });

test('an engine whose didAllocate begins otherwise is left alone, and said not to be measured',
    { skip: missing ? `not run: ${missing}` : false }, async t=>{
        const { child, file } = built(t, PROGRAM.replaceAll('0x28', '0x38'));
        assert.equal(String((await once(child.stdout, 'data'))[0]), 'right');
        assert.equal(existsSync(file), false);
        assert.throws(()=>readMade(Buffer.alloc(0)), /another build of the engine/);
    });

test('a place is the three nearest functions of ours, a kind what the engine was asked for', ()=>{
    assert.deepEqual(placeOf(['JSC::LocalAllocator::allocateSlowCase',
        'JSC::JSArrayIterator::createWithInitialValues', 'js> DFG: walk#C1', 'js> FTL: #D2',
        'JSC::x', 'js> Baseline: run#E3', 'js> Baseline: far#F4']),
    { kind: 'iterator', place: 'walk < (no name) < run' });
    assert.equal(placeOf(['js> DFG: e#aB3dE6', 'js> FTL: t#aB3dE7'], new Map([['aB3dE6',
        'walk modules/one.js:3']])).place, 'walk modules/one.js:3 < t', 'a letter by its source');
    assert.deepEqual(placeOf(['JSC::JSFinalObject::create', 'operationNewObject (x.cpp:1)']),
        { kind: 'object', place: '(not compiled yet: operationNewObject)' });
    const waits = 'JSC::JSValue JSC::atomicsWaitImpl<int, JSC::JSGenericTypedArrayView<'
        + 'JSC::Int32Adaptor>>';
    assert.equal(placeOf(['JSC::constructEmptyObject', 'JSC::WaiterListManager::waitAsync', waits,
        'js> FTL: wait#A']).kind, 'object', 'what a view is waited on with is no view');
    assert.equal(placeOf(['JSC::JSPromise::create', 'JSC::WaiterListManager::waitAsync', waits,
        'js> FTL: wait#A']).kind, 'promise');
    assert.equal(placeOf(['JSC::Heap::reportExtraMemoryAllocated', 'setJITCode',
        'JSC::CodeBlock::setupWithUnlinkedBaselineCode', 'JSC::JIT::finalizeOnMainThread',
        'JSC::ScriptExecutable::prepareForExecutionImpl(JSC::VM&, JSC::JSFunction*)',
        'js> DFG: f#A']).kind, 'compiled code', 'not a function made');
    assert.equal(placeOf(['JSC::Heap::addReference',
        'JSC::JSArrayBufferView::slowDownAndWasteMemory', 'js> DFG: f#A']).kind,
    'a count alone', 'a view asked for its buffer');
    assert.equal(placeOf(['JSC::Heap::addReference', 'JSC::JSWebAssemblyMemory::buffer',
        'js> DFG: f#A']).kind, 'a count alone', 'the memory wrapped after it grew');
    assert.notEqual(placeOf(['JSC::Heap::addReference', 'JSC::constructArrayBuffer']).kind,
        'a count alone', 'a buffer made');
});

test('a library without its symbols is named, a stray address of one with them is not', ()=>{
    const named = Array.from({ length: 30 }, (_, at)=>[at, ['JSC::Heap::collect']]);
    const lost = (/** @type {number} */ count)=>Array.from({ length: count }, (_, at)=>
        [100 + at, ['? in libwebkitgtk-6.0.so.4.18.1']]);
    const of = (/** @type {any[]} */ list)=>namelessLibrary(new Map(list));
    assert.equal(of([...named, ...lost(20)]), 'libwebkitgtk-6.0.so.4.18.1');
    assert.equal(of([...named, ...lost(2), [900, ['[machine code]']]]), null);
});
