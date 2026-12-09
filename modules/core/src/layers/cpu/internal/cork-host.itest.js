/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The cork host runs over its own memory and the engine loaded by URL. Step
 * 5.2 wires the interpreter tier in, so an address the translator has no entry
 * for runs on cork's own decoder and evaluator; an instruction the evaluator has no model for is an
 * invalid-opcode fault, and a fault becomes the host's fault record.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCorkHost } from './cork-host.js';
import * as engine from '../../../../../cork/src/index.js';
import { createMemory } from '@bottlify/cellar';
import { testAccount } from '../testing.fixture.js';

const ENTRY_VECTOR = 0x7000;

/**
 * A host over the engine module, its slices ended by their instruction count
 * alone: an interpreted slice otherwise ends once it has taken its time
 * (`sliceMs`), and with eight busy loops beside the suite one ended at the
 * trap, short of the hlt after it.
 */
function host(){
    return createCorkHost({ memoryBudget: testAccount(),
        engine,
        memorySize: 1 << 20,
        trapPort: 0x1234,
        entryVector: ENTRY_VECTOR,
        initialStack: 0x300000,
        cork: { sliceMs: Infinity },
    });
}

/**
 * Writes a program and points the entry vector at it.
 *
 * @param {ReturnType<typeof host>} h @param {number} at @param {number[]} bytes
 */
function load(h, at, bytes){
    h.writePhysical(at, Uint8Array.from(bytes));
    const vector = new Uint8Array(4);
    new DataView(vector.buffer).setUint32(0, at, true);
    h.writePhysical(ENTRY_VECTOR, vector);
}

test('the interpreter tier runs what the translator has no entry for', ()=>{
    const h = host();
    // mov eax, 0x1234; inc eax; hlt
    load(h, 0x11000, [0xb8, 0x34, 0x12, 0, 0, 0x40, 0xf4]);
    assert.equal(h.runSlice(100), 3);
    assert.equal(h.readReg32('eax') >>> 0, 0x1235);
    assert.equal(h.readReg32('eip') >>> 0, 0x11007);
    assert.equal(h.haltedFlag(), 1);
});

test('an instruction with no model is an invalid-opcode fault the program can take', ()=>{
    const h = host();
    // lar eax, [eax], which no user program runs and the model has no case for.
    load(h, 0x11000, [0x0f, 0x02, 0x00]);
    h.runSlice(1);
    assert.equal(h.fault()?.vector, 6, '#UD');
});

test('the fault and the diagnostics name the instruction met, not the range it started at',
    ()=>{
        const h = host();
        // Three nops then lar eax, [eax]: the run starts at 0x11000, the instruction
        // with no model is at 0x11003.
        load(h, 0x11000, [0x90, 0x90, 0x90, 0x0f, 0x02, 0x00, 0xf4]);
        h.runSlice(100);
        assert.equal(h.fault()?.eip, 0x11003);
        assert.deepEqual(h.corkDiagnostics().untiered, ['0x0f (0f 02) at 0x00011003']);
    });

test('an interpreted trap reaches the call channel', ()=>{
    const h = host();
    // mov edx, trap port; mov eax, 0x1234; out dx, eax; hlt -- a write to any
    // other port is a device's.
    load(h, 0x11000, [0xba, 0x34, 0x12, 0, 0, 0xb8, 0x34, 0x12, 0, 0, 0xef, 0xf4]);
    /** @type {number[]} */
    const traps = [];
    /** @param {number} value */
    const onTrap = value=>traps.push(value);
    h.onTrap(onTrap);
    h.runSlice(100);
    assert.deepEqual(traps, [0x1234]);
    assert.equal(h.trapCrossings(), 1);
    assert.equal(h.haltedFlag(), 1);
});

test('a fault becomes the fault record and stops the machine', ()=>{
    const h = host();
    // xor edx, edx; xor eax, eax; div edx  -- divide by zero, #DE.
    load(h, 0x11000, [0x31, 0xd2, 0x31, 0xc0, 0xf7, 0xf2]);
    h.runSlice(10);
    const fault = h.fault();
    assert.ok(fault, 'a fault record was built');
    assert.equal(fault.vector, 0);
    assert.equal(h.haltedFlag(), 1);
});

test('a fault is offered to the handler first, and one it takes goes on where it says', ()=>{
    const h = host();
    // mov edx, 7; xor eax, eax; mov ecx, eax; div ecx -- #DE with edx and the stack known.
    load(h, 0x11000, [0xba, 7, 0, 0, 0, 0x31, 0xc0, 0x89, 0xc1, 0xf7, 0xf1]);
    // At 0x12000: mov eax, 0x55; hlt -- where the handler sends it.
    h.writePhysical(0x12000, Uint8Array.from([0xb8, 0x55, 0, 0, 0, 0xf4]));
    /** @type {any[]} */
    const offered = [];
    h.onFault((/** @type {any} */ fault)=>{
        offered.push(fault);
        h.writeReg32('eip', 0x12000);
        return true;
    });

    h.runSlice(10);
    assert.equal(offered.length, 1);
    assert.equal(offered[0].vector, 0);
    assert.equal(offered[0].eip, 0x11009, 'at the divide');
    assert.equal(offered[0].edx, 7, 'with the registers a ROM stub would have saved');
    assert.equal(offered[0].stack, 0x300000, 'and the faulting code\'s own stack');
    assert.equal(h.fault(), null, 'a fault the handler took is not the machine\'s');

    h.runSlice(10);
    assert.equal(h.readReg32('eax') >>> 0, 0x55, 'the thread went on where the handler put it');
});

test('a fault the handler declines stops the machine as before', ()=>{
    const h = host();
    load(h, 0x11000, [0x31, 0xd2, 0x31, 0xc0, 0xf7, 0xf2]);
    h.onFault(()=>false);
    h.runSlice(10);
    assert.equal(h.fault()?.vector, 0);
    assert.equal(h.haltedFlag(), 1);
});

test('an interpreted access beyond RAM is a page fault at the instruction, with its address', ()=>{
    const h = host();
    // mov eax, [eax]; hlt -- eax points past the 1 MiB of guest RAM.
    load(h, 0x11000, [0x8b, 0x00, 0xf4]);
    h.writeReg32('eax', 0x200000);
    h.runSlice(10);
    const fault = h.fault();
    assert.ok(fault, 'a fault record was built');
    assert.equal(fault.vector, 14, 'as Windows raises an access violation: #PF');
    assert.equal(fault.address, 0x200000, 'the address it could not reach');
    assert.equal(fault.errorCode, 0, 'a read of a page not present');
    assert.equal(fault.eip, 0x11000, 'at the faulting instruction');
    assert.equal(h.haltedFlag(), 1);
});

test('an interpreted store into a translated page invalidates the region', async()=>{
    const h = host();
    const runtime = h.cork();
    // A region at 0x11000: mov eax, 1; hlt.
    h.writePhysical(0x11000, Uint8Array.from([0xb8, 1, 0, 0, 0, 0xf4]));
    runtime.noteHot(0x11000);
    assert.equal(await runtime.translatePending(), 1, 'the region was formed');
    assert.equal(runtime.holdsPage(0x11000 >>> 12), true);
    // At 0x12000 the interpreter stores into the region's page and halts. The
    // write goes through the same page-flag check a translated store uses.
    load(h, 0x12000, [0xb8, 0, 0x10, 0x01, 0, 0x89, 0x00, 0xf4]);
    h.runSlice(100);
    assert.equal(runtime.holdsPage(0x11000 >>> 12), false, 'the region was dropped');
});

test('eight bytes copied through the x87 arrive whole however the slices cut the copy', ()=>{
    // A Delphi program's Move copies eight bytes at a time by fild qword and
    // fistp qword; a quadword is exact on the processor, and a slice -- or a
    // run of either interpreter -- ending between the load and the store must
    // not round it through a double. "C:\I" and ".exe" as UTF-16 have more
    // bits than a double keeps.
    const words = [0x0049005c003a0043n, 0x006500780065002en];
    for (const slice of [1, 2, 3, 1000])
    {
        const h = host();
        const data = new Uint8Array(16);
        words.forEach((word, i)=>new DataView(data.buffer).setBigUint64(i * 8, word, true));
        h.writePhysical(0x12000, data);
        // fild qword [0x12000]; fild qword [0x12008]; fistp qword [0x13008];
        // fistp qword [0x13000]; hlt
        load(h, 0x11000, [0xdf, 0x2d, 0, 0x20, 0x01, 0, 0xdf, 0x2d, 8, 0x20, 0x01, 0,
            0xdf, 0x3d, 8, 0x30, 0x01, 0, 0xdf, 0x3d, 0, 0x30, 0x01, 0, 0xf4]);
        for (let guard = 0; !h.haltedFlag() && guard < 100; guard++)
        {
            h.runSlice(slice);
        }
        const read = h.readPhysical(0x13000, 16);
        const out = new DataView(read.buffer, read.byteOffset, 16);
        assert.deepEqual([out.getBigUint64(0, true), out.getBigUint64(8, true)], words,
            `slices of ${slice}`);
    }
});

test('long mode on the shared runtime steps a self-patching routine an instruction at a time',
    ()=>{
        const h = createCorkHost({ memoryBudget: testAccount(),
            engine, memorySize: 16 << 20, trapPort: 0x1234,
            entryVector: ENTRY_VECTOR, initialStack: 0x300000, bits: 64,
            cork: { sliceMs: Infinity } });
        // At 0x11000: for ebx in 0..2999, r12d += scale(edi = ebx, esi = ebx & 3); hlt.
        // At 0x12000, scale: cmp [add's imm], esi; je; mov [add's imm], esi;
        // imul eax, edi, 0x12345678; add eax, imm; ret -- a store into its own page
        // three calls in four, so its region is dropped and each patch is a forced step.
        load(h, 0x11000, hex('31db4531e489de83e60389dfe8ef0f00004101c4ffc381fbb80b000075e7f4'));
        h.writePhysical(0x12000,
            Uint8Array.from(hex('39350f000000740689350700000069c7785634120545230100c3')));
        h.runSlice(100_000);
        while (!h.halted())
        {
            h.cork().translatePending().catch(()=>{});
            h.runSlice(100_000);
        }
        let sum = 0;
        for (let i = 0; i < 3000; i++)
        {
            sum = (sum + Math.imul(i, 0x12345678) + (i & 3)) >>> 0;
        }
        assert.equal(Number(h.readReg64('r12') & 0xffffffffn), sum);
        // A forced step that ran on to the next entry interpreted the caller's loop
        // whole after each patch, tens of instructions a call.
        const script = h.corkDiagnostics().interpretedByScript;
        assert.ok(script < 3000, `${script} instructions interpreted by the script`);
    });

test('long mode\'s writes to the trap port run translated on the shared runtime', async()=>{
    const h = createCorkHost({ memoryBudget: testAccount(),
        engine, memorySize: 16 << 20, trapPort: 0x1234,
        entryVector: ENTRY_VECTOR, initialStack: 0x300000, bits: 64,
        cork: { sliceMs: Infinity } });
    // For ebx in 0..1999: mov edx, port; mov eax, ebx; out dx, eax; add r12, rax; hlt.
    load(h, 0x11000, hex('31dbba3412000089d8ef4901c4ffc381fbd007000075ebf4'));
    let calls = 0;
    // The handler answers in rax, as a host call's does.
    h.onTrap((/** @type {number} */ value)=>{
        calls++;
        h.writeReg64('rax', BigInt(value) * 3n);
    });
    // A slice of a few hundred instructions, the region formed before the next.
    h.runSlice(300);
    while (!h.halted())
    {
        await h.cork().translatePending();
        h.runSlice(300);
    }
    assert.equal(calls, 2000);
    assert.equal(h.readReg64('r12'), 3n * 1999000n);
    const { interpreted } = h.corkDiagnostics();
    assert.ok(interpreted < 1000, `${interpreted} instructions interpreted`);
});

test('long mode over a 4 GiB memory that grows: RAM past 2 GiB held when given, used translated,'
    + ' the window\'s last page the engine\'s', async()=>{
    const MIB = 1 << 20;
    const h = createCorkHost({ memoryBudget: testAccount(),
        engine, memorySize: 2 ** 32, trapPort: 0x1234,
        entryVector: ENTRY_VECTOR, initialStack: 0x300000, bits: 64,
        engineArea: { at: 0x08000000 - 28 * MIB, span: 28 * MIB },
        cork: { sliceMs: Infinity } });
    assert.equal(h.growing(), true, 'a 64-bit process\'s memory grows as a 32-bit one\'s does');
    assert.equal(h.ramHeld(), 128 * MIB, 'its floor, not the whole 4 GiB');
    const far = 0xc0001000;
    h.writeData(far, Uint8Array.of(0, 0, 0, 0));
    assert.equal(h.ramHeld(), 2 ** 32, 'given RAM past 3 GiB, it holds it');
    // For ecx in 0..4999: mov eax, far; mov [rax], ecx; add ebx, [rax]; hlt -- an address
    // past 2 GiB whose upper half is zero, as a 32-bit operation leaves it.
    load(h, 0x11000, hex('31c931dbb8001000c089080318ffc181f98813000075edf4'));
    // A slice of a few hundred instructions, the region formed before the next.
    h.runSlice(300);
    while (!h.halted())
    {
        await h.cork().translatePending();
        h.runSlice(300);
    }
    assert.equal(Number(h.readReg64('rbx') & 0xffffffffn), (4999 * 5000 / 2) >>> 0);
    assert.equal(h.readU32(far), 4999);
    const { interpreted } = h.corkDiagnostics();
    assert.ok(interpreted < 1000, `${interpreted} instructions interpreted`);

    // mov eax, 0xfffff000; mov dword [rax], 1; hlt: the window's last page faults.
    const last = createCorkHost({ memoryBudget: testAccount(),
        engine, memorySize: 2 ** 32, trapPort: 0x1234,
        entryVector: ENTRY_VECTOR, initialStack: 0x300000, bits: 64,
        engineArea: { at: 0x08000000 - 28 * MIB, span: 28 * MIB },
        cork: { sliceMs: Infinity } });
    load(last, 0x11000, hex('b800f0ffffc70001000000f4'));
    last.growTo(2 ** 32);
    last.runSlice(1000);
    assert.ok(last.fault() !== null, 'a store into the window\'s last page faults');
    assert.equal(last.readU32(0xfffff000), 0, 'and writes nothing');
    last.writeData(0xfffff000, Uint8Array.of(1, 2, 3, 4));
    assert.equal(last.readU32(0xfffff000), 0,
        'the host\'s writes go around it, as an engine range');
});

/** @param {string} text */
function hex(text){
    return (text.match(/../g) ?? []).map(byte=>parseInt(byte, 16));
}

/** A 64-bit space of 8 GiB over a run's memory of 64 MiB (Cellar's `createMemory`). */
const space64 = async(/** @type {Record<string, any>} */ more = {})=>createCorkHost({
    memoryBudget: testAccount(), engine, memorySize: 64 << 20, space: 2 ** 33,
    run: await createMemory({ memory: { hot: 64 << 20 } }), trapPort: 0x1234,
    entryVector: ENTRY_VECTOR, initialStack: 0x300000, bits: 64, codeBase: 2 ** 32,
    ...more, cork: { sliceMs: Infinity, hashSlots: 1 << 16 } });

test('long mode over an 8 GiB space: an image at 0x140000000 runs translated, its data past 4 GiB',
    async()=>{
        const code = 0x140001000;
        const h = await space64();
        assert.equal(h.back(0x140000000, 0x140010000), true);
        // 1: add qword ptr [rip + data], 3; dec ecx; jnz 1b; mov rax, [rip + data]; hlt -- the
        // data on the next page, a store into the code's page being a store into code.
        const program = hex('488305f80f000003ffc975f4488b05ed0f0000f4');
        const data = code + 0x1000;
        h.writePhysical(code, Uint8Array.from(program));
        h.writePhysical(data, Uint8Array.from(hex('0000000001000000')));
        h.writeReg64('rcx', 300_000n);
        h.writeReg64('rip', BigInt(code));
        for (let guard = 0; !h.halted() && guard < 10_000; guard++)
        {
            await h.cork().translatePending().catch(()=>{});
            h.runSlice(5000);
        }
        assert.equal(h.readReg64('rax'), 0x100000000n + 900_000n,
            'the loop added into its quadword');
        assert.equal(h.readReg64('rip'), BigInt(code + program.length), 'past the hlt, whole');
        const quad = h.readPhysical(data, 8);
        assert.equal(new DataView(quad.buffer, quad.byteOffset, 8).getBigUint64(0, true),
            0x100000000n + 900_000n, 'past 4 GiB, where its frame lies');
        const script = h.corkDiagnostics().interpretedByScript;
        assert.ok(script < 90_000, `${script} of 900 000 interpreted: the rest translated`);
    });

test('in a space past 4 GiB the host reaches the image through its low dword', async()=>{
    const image = 0x140000000;
    const h = await space64({ hostAlias: { at: 0x40000000, size: 0x20000 } });
    assert.equal(h.back(image, image + 0x30000), true);
    assert.equal(h.back(0x40020000, 0x40030000), true);
    // A string in the image, where a handler handed `args[i] >>> 0` reads it.
    h.writePhysical(image + 0x1100, Uint8Array.from([0x6b, 0x33, 0x32, 0]));
    assert.deepEqual([...h.readPhysical(0x40001100, 4)], [0x6b, 0x33, 0x32, 0]);
    assert.equal(h.readU32(0x40001100), 0x0032336b);
    // A handler's answer written through the low half lands in the image.
    h.writeData(0x40001200, Uint8Array.from([1, 2, 3, 4]));
    assert.deepEqual([...h.readPhysical(image + 0x1200, 4)], [1, 2, 3, 4]);
    // Past the span the low space is its own.
    h.writeData(0x40020000, Uint8Array.from([9]));
    assert.equal(h.readPhysical(image + 0x20000, 1)[0], 0, 'the image untouched past its span');
    assert.equal(h.readPhysical(0x40020000, 1)[0], 9);
    assert.equal(h.ramView(), null, 'no view in place to miss the alias');
});
