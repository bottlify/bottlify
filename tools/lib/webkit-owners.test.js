/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { byOwner, nameOf, ownerOf } from './webkit-owners.mjs';

test('a frame\'s name is its function\'s own, not a type\'s among its arguments or results', ()=>{
    for (const [frame, name] of [
        ['WTF::fastMalloc(unsigned long) (FastMalloc.cpp:541)', 'WTF::fastMalloc'],
        ['JSC::Wasm::BBQPlan::BBQPlan(JSC::VM&, WTF::Ref<JSC::Wasm::ModuleInformation, '
            + 'WTF::RawPtrTraits<JSC::Wasm::ModuleInformation> >) (WasmBBQPlan.cpp:60)',
        'JSC::Wasm::BBQPlan::BBQPlan'],
        ['std::unique_ptr<JSC::Wasm::InternalFunction> JSC::Wasm::FunctionParser<'
            + 'JSC::Wasm::IPIntGenerator>::parseBody() const (WasmFunctionParser.h:9)',
        'JSC::Wasm::FunctionParser::parseBody'],
        ['WTF::Vector<int, 0ul>::operator=(WTF::Vector<int, 0ul>&&) (Vector.h:1)',
            'WTF::Vector::operator='],
        ['JSC::GetByVariant::operator<<(int) (A.h:?)', 'JSC::GetByVariant::operator_'],
        ['JSC::DFG::(anonymous namespace)::Allocation::add(int) (B.cpp:3)',
            'JSC::DFG::anon::Allocation::add'],
        ['malloc', 'malloc'], ['?? (??:0)', '??']])
    {
        assert.equal(nameOf(frame), name);
    }
});

/** Stacks of the engine's own functions (2.52.6), the nearest frame first. */
const ALLOCATORS = ['pas_try_allocate_common_primitive (pas.h:1)', 'WTF::fastMalloc(unsigned long)',
    'WTF::VectorBufferBase<char, WTF::FastMalloc>::allocateBuffer(unsigned long) (Vector.h:1)'];
/** @type {[string, string[]][]} */
const STACKS = [
    ['wasm: interpreter, a function\'s metadata', [
        'JSC::Wasm::FunctionIPIntMetadataGenerator::addLength(unsigned long) (W.cpp:1)',
        'JSC::Wasm::IPIntPlan::compileFunction(unsigned int) (P.cpp:1)']],
    ['wasm: BBQ, a compile\'s own', ['JSC::Wasm::BBQJITImpl::BBQJIT::addCall(unsigned int) (B:1)',
        'JSC::Wasm::parseAndCompileBBQ(JSC::Wasm::CompilationContext&) (B.cpp:1)']],
    ['wasm: BBQ, kept of a function', ['JSC::Wasm::BBQCallee::addJumpTable(unsigned int) (C:1)',
        'JSC::Wasm::BBQPlan::compileFunction(JSC::Wasm::BBQCallee&) (B.cpp:1)']],
    // One compiler's work for two owners, told apart far out.
    ['wasm: OMG, a compile\'s own', ['JSC::B3::Air::Code::addBlock(double) (AirCode.cpp:1)',
        'JSC::B3::generateToAir(JSC::B3::Procedure&) (B3Generate.cpp:1)',
        'JSC::Wasm::OMGPlan::work() (O.cpp:1)']],
    ['JavaScript: FTL, a compile\'s own', ['JSC::B3::Air::Code::addBlock(double) (AirCode.cpp:1)',
        'JSC::B3::generateToAir(JSC::B3::Procedure&) (B3Generate.cpp:1)',
        'JSC::FTL::compile(JSC::FTL::State&) (F.cpp:1)', 'JSC::DFG::Plan::compileInThread()']],
    // What it leaves is told from what it works with.
    ['wasm: BBQ, machine code', ['JSC::LinkBuffer::allocate(JSC::MacroAssembler&) (L.cpp:1)',
        'JSC::Wasm::BBQPlan::work() (B.cpp:1)']],
    ['JavaScript: baseline, machine code', ['JSC::LinkBuffer::linkCode(JSC::JIT&) (L.cpp:1)',
        'JSC::JIT::link(JSC::LinkBuffer&) (J.cpp:1)']],
    ['wasm: thunks in and out', ['JSC::LinkBuffer::linkCode(JSC::MacroAssembler&) (L.cpp:1)',
        'JSC::Wasm::wasmToJS(unsigned int) (W.cpp:1)',
        'JSC::Wasm::EntryPlan::generateWasmToJSStubs() (E.cpp:1)'].slice(1)],
    ['JavaScript: the heap\'s cells', ['JSC::FastMallocAlignedMemoryAllocator::'
        + 'tryAllocateAlignedMemory(unsigned long, unsigned long) (F.cpp:1)',
    'JSC::MarkedBlock::tryCreate(JSC::Heap&) (M.cpp:1)', 'JSC::Wasm::Table::grow(int)']],
    ['the page (WebCore, WebKit)', ['WebCore::Page::Page() (Page.cpp:1)']],
];

test('the owner is the nearest frame that means something, a compiler\'s work its plan\'s', ()=>{
    for (const [owner, frames] of STACKS)
    {
        assert.equal(ownerOf([...ALLOCATORS, ...frames]), owner);
    }
});

test('a stack no rule knows says so by its nearest name, never another\'s', ()=>{
    assert.equal(ownerOf([...ALLOCATORS, 'Foo::bar(JSC::Heap&) (f.cpp:1)', 'main (m.c:1)']),
        'unknown: Foo::bar');
    assert.equal(ownerOf(['malloc', 'start_thread']), 'unknown: malloc');
    assert.equal(ownerOf([]), 'unknown: ');
});

test('a record by owner loses no byte, the most first, with the places that ask for it', ()=>{
    const stacks = STACKS.map(([, frames], at)=>({ bytes: 1000 * (at + 1), pieces: 1,
        resident: 10, frames: [...ALLOCATORS, ...frames] }));
    const rows = byOwner([...stacks, stacks[0]]);
    assert.equal(rows.reduce((sum, one)=>sum + one.bytes, 0),
        stacks.reduce((sum, one)=>sum + one.bytes, 1000));
    assert.deepEqual(rows.map(one=>one.bytes), rows.map(one=>one.bytes).toSorted((a, b)=>b - a));
    const first = rows.find(one=>one.owner === STACKS[0][0]);
    assert.deepEqual([first?.bytes, first?.pieces, first?.resident], [2000, 2, 20]);
    assert.deepEqual(first?.places, [['JSC::Wasm::FunctionIPIntMetadataGenerator::addLength'
        + ' < JSC::Wasm::IPIntPlan::compileFunction', 2000]]);
});
