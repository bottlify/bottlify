/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The long-mode interpreter over cork's 64-bit state block: a program runs
 * from the block's RIP, leaves its registers in the block, stops at the trap
 * port with the value it wrote, and a fault leaves RIP at the instruction.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markSeams } from '@bottlify/cellar';
import {
    PAGE, STATE_BLOCK_SIZE_64, WRAP_SLACK, closeFramesPastRam, mmuAt, mmuBytes, ownLayout,
    pageFlagsAt, pagesFor, tablesSize,
} from './runtime/layout.js';
import { Fault } from './ir.js';
import { Kind, kindOf, eflagsOf } from './emit/flags.js';
import { blockState64, interpret64 } from './interp64.js';

const TRAP_PORT = 0xb077;
const CODE = 0x400000;
const STACK = 0x200000;

/**
 *     movabs rax, 0x1122334455667788
 *     mov ecx, 5
 * 1:  add rax, rcx
 *     dec rcx
 *     jnz 1b
 *     push rax
 *     pop r9
 *     mov qword ptr [rip + data], rax
 *     mov r11, rdx               ; the host stub's way of keeping the second argument
 *     mov edx, 0xb077
 *     mov eax, 7
 *     out dx, eax
 *     hlt
 * data: .quad 0
 */
const PROGRAM = '48b88877665544332211b9050000004801c848ffc975f85041594889050f0000004989d3'
    + 'ba77b00000b807000000eff40000000000000000';
const DATA = CODE + PROGRAM.length / 2 - 8;

/** A machine of 16 MiB with the program at CODE and RSP at STACK. */
function machine(){
    const layout = ownLayout({ ramSize: 16 << 20, ramBase: 0, bits: 64 });
    const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
    const bytes = new Uint8Array(memory.buffer);
    bytes.set(Buffer.from(PROGRAM, 'hex'), CODE);
    const view = new DataView(memory.buffer);
    view.setBigUint64(layout.regs + 4 * 8, BigInt(STACK), true);
    view.setBigUint64(layout.regs + 2 * 8, 0xfeedfacecafebeefn, true);
    view.setBigUint64(layout.eip, BigInt(CODE), true);
    view.setUint32(layout.eflags, 0x202, true);
    view.setUint32(layout.mxcsr, 0x1f80, true);
    const state = blockState64({ memory, layout, ports: { trapPort: TRAP_PORT,
        read: ()=>0, write: ()=>{} } });
    return { layout, memory, view, state };
}

test('the 64-bit state block holds every field inside its 1024 bytes', ()=>{
    const layout = ownLayout({ ramSize: 1 << 20, ramBase: 0, bits: 64 });
    assert.equal(layout.bits, 64);
    for (const name of /** @type {const} */ (['regs', 'eip', 'eflags', 'x87', 'xmm', 'mxcsr',
        'fsBase', 'gsBase', 'counter', 'origin']))
    {
        const at = /** @type {number} */ (layout[name]) - layout.regs;
        assert.ok(at >= 0 && at < STATE_BLOCK_SIZE_64, name);
    }
    // Quadword fields sit on quadword boundaries, as a BigUint64Array reads them.
    for (const name of /** @type {const} */ (['regs', 'eip', 'fsBase', 'gsBase']))
    {
        assert.equal(/** @type {number} */ (layout[name]) % 8, 0, name);
    }
    assert.equal(layout.xmm + 16 * 16 <= layout.mxcsr, true);
    assert.notEqual(layout.id, ownLayout({ ramSize: 1 << 20, ramBase: 0 }).id);
});

test('a long-mode interpreter handoff consumes the translated flag record once', ()=>{
    const { layout, view, state } = machine();
    // A translated dec edi left 1. The interpreter reads ZF, then decrements to zero.
    const at = /** @type {number} */ (layout.flagRecord);
    view.setUint32(at, kindOf(Kind.DEC, 4), true);
    view.setBigUint64(at + 8, 1n, true);
    view.setBigUint64(at + 16, 2n, true);
    view.setUint32(layout.eflags, 0x242, true);
    view.setBigUint64(layout.regs + 7 * 8, 1n, true);
    new Uint8Array(view.buffer).set([0x0f, 0x94, 0xc0, 0xff, 0xcf, 0xf4], CODE);
    state.syncIn();
    interpret64(state, 3);
    state.syncOut();
    assert.equal(view.getUint8(layout.regs), 0, 'setz read the translated result');
    assert.equal(eflagsOf(view, layout) & 0x44, 0x44, 'the last dec set ZF and PF');
});

test('a long-mode program runs over the block and stops at the trap port', ()=>{
    const { layout, view, state } = machine();
    state.syncIn();
    const retired = interpret64(state, 1000);
    state.syncOut();
    assert.deepEqual(state.trapped, [7]);
    // mov, mov, five turns of three, push, pop, store, mov, mov, mov, out.
    assert.equal(retired, 2 + 15 + 7);
    const sum = 0x1122334455667788n + 5n + 4n + 3n + 2n + 1n;
    assert.equal(view.getBigUint64(layout.regs + 9 * 8, true), sum, 'r9 popped');
    assert.equal(view.getBigUint64(DATA, true), sum, 'stored RIP-relative');
    assert.equal(view.getBigUint64(layout.regs + 11 * 8, true), 0xfeedfacecafebeefn,
        'r11 kept rdx');
    // A dword write zero-extends: the upper half of the sum is gone from rax.
    assert.equal(view.getBigUint64(layout.regs, true), 7n);
    assert.equal(view.getBigUint64(layout.regs + 4 * 8, true), BigInt(STACK));
    assert.equal(view.getBigUint64(layout.eip, true), BigInt(CODE + PROGRAM.length / 2 - 9),
        'past the out, at the hlt');
});

test('a fault leaves RIP at the faulting instruction and the registers as they were', ()=>{
    const { layout, view, state } = machine();
    // mov rax, [rcx] with rcx past the window.
    new Uint8Array(view.buffer).set([0x48, 0x8b, 0x01], CODE);
    view.setBigUint64(layout.regs + 8, 1n << 40n, true);
    state.syncIn();
    assert.throws(()=>interpret64(state, 10), error=>error instanceof Fault && error.vector === 13);
    assert.equal(state.rip, BigInt(CODE));
    assert.equal(view.getBigUint64(layout.regs + 8, true), 1n << 40n);
});

test('a jump begins a run the host is asked about', ()=>{
    const { state } = machine();
    /** @type {[number, boolean][]} */
    const steps = [];
    let asked = 0;
    state.syncIn();
    interpret64(state, 1000, {
        shouldStop: ()=>++asked > 3,
        onStep: (at, jumped)=>{
            steps.push([at - CODE, jumped]);
        },
    });
    // The first run, then the loop's back edge taken twice before the host says stop.
    assert.deepEqual(steps, [[0, false], [15, true], [15, true]]);
});

for (const space of [2 ** 33, 2 ** 36])
{
    test(`a ${space / 2 ** 30} GiB space: code, stack and data past 4 GiB, through its frames`,
        ()=>{
        // Where a 64-bit image without relocations asks to be (0x140000000), the stack past it;
        // their frames at the first two of the RAM's, which lies below them.
            const code = 0x140001000;
            const stack = 0x150000000;
            const data = code + PROGRAM.length / 2 - 8;
            const ramSize = 4 * PAGE;
            const layout = ownLayout({ ramSize, ramBase: 0, bits: 64, space, stateAt: ramSize });
            const memory = new WebAssembly.Memory({
                initial: pagesFor(layout, tablesSize(layout)) });
            closeFramesPastRam(memory, layout);
            const table = new Uint32Array(memory.buffer, mmuAt(layout), mmuBytes(layout) / 4);
            const flags = new Uint8Array(memory.buffer, pageFlagsAt(layout), space / 4096);
            const frames = [[Math.floor(code / PAGE) * PAGE, 0], [stack - PAGE, PAGE]];
            for (const [address, place] of frames)
            {
                table[address / PAGE] = (place - address) % 2 ** 32 >>> 0;
                markSeams(table, address / PAGE - 1, address / PAGE);
                flags.fill(0, address / 4096, address / 4096 + 16);
            }
            /** Where an address of the two frames lies in the memory. @param {number} address */
            const place = address=>address % PAGE + (address >= stack - PAGE ? PAGE : 0);
            const bytes = new Uint8Array(memory.buffer);
            bytes.set(Buffer.from(PROGRAM, 'hex'), place(code));
            const view = new DataView(memory.buffer);
            view.setBigUint64(layout.regs + 4 * 8, BigInt(stack), true);
            view.setBigUint64(layout.eip, BigInt(code), true);
            view.setUint32(layout.eflags, 0x202, true);
            view.setUint32(layout.mxcsr, 0x1f80, true);
            const state = blockState64({ memory, layout, ports: { trapPort: TRAP_PORT,
                read: ()=>0, write: ()=>{} } });
            state.syncIn();
            assert.equal(interpret64(state, 1000), 2 + 15 + 7);
            state.syncOut();
            assert.deepEqual(state.trapped, [7]);
            const sum = 0x1122334455667788n + 5n + 4n + 3n + 2n + 1n;
            assert.equal(view.getBigUint64(layout.regs + 9 * 8, true), sum, 'pushed and popped');
            assert.equal(view.getBigUint64(place(data), true), sum, 'RIP-relative');
            assert.equal(view.getBigUint64(place(stack - 8), true), sum, 'the stack');
            // An instruction fetched from a page closed past 4 GiB: the fault names the whole
            // address, where the host looks the page up again (`reopened`).
            flags[code / 4096] = 1;
            view.setBigUint64(layout.eip, BigInt(code), true);
            state.syncIn();
            assert.throws(()=>interpret64(state, 10), error=>error instanceof Fault
                && /** @type {any} */ (error).address === code, 'the whole address of the fetch');
            flags[code / 4096] = 0;
            for (const [at, why] of /** @type {[number, string][]} */ ([
                [stack + 8, 'a frame not backed, its pages closed'], [space - 4, 'across its end'],
                [space, 'past the space']]))
            {
            // mov rax, [rcx]
                bytes.set([0x48, 0x8b, 0x01], place(code));
                view.setBigUint64(layout.regs + 8, BigInt(at), true);
                view.setBigUint64(layout.eip, BigInt(code), true);
                state.syncIn();
                assert.throws(()=>interpret64(state, 10),
                    error=>error instanceof Fault && error.vector === 13, why);
            }
        });
}

test('an access over a 4 GiB boundary faults at its first missing byte, and stores nothing', ()=>{
    // The two sides lie in two blocks of the space, where the access goes a byte at a time.
    const boundary = 2 ** 32;
    const code = boundary - PAGE;
    const ramSize = 4 * PAGE;
    const layout = ownLayout({ ramSize, ramBase: 0, bits: 64, space: 2 ** 33, stateAt: ramSize });
    const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
    closeFramesPastRam(memory, layout);
    const table = new Uint32Array(memory.buffer, mmuAt(layout), mmuBytes(layout) / 4);
    const flags = new Uint8Array(memory.buffer, pageFlagsAt(layout), 2 ** 33 / 4096);
    // The frame below the boundary at the RAM's first, the one above at its second.
    table[code / PAGE] = -code >>> 0;
    table[boundary / PAGE] = PAGE;
    markSeams(table, code / PAGE - 1, boundary / PAGE);
    flags.fill(0, code / 4096, boundary / 4096 + 16);
    const bytes = new Uint8Array(memory.buffer);
    const view = new DataView(memory.buffer);
    const state = blockState64({ memory, layout, ports: { trapPort: TRAP_PORT,
        read: ()=>0, write: ()=>{} } });
    const held = Uint8Array.from({ length: 16 }, (_, i)=>0x10 + i);
    /**
     * What the access of [rcx] at `from` past the boundary does, by which side is closed.
     *
     * @param {number[]} access @param {number} from @param {boolean[]} closed
     */
    const run = (access, from, [below, above])=>{
        bytes.set(access, 0);
        bytes.set(held, PAGE - 8);
        flags[boundary / 4096 - 1] = below ? 1 : 0;
        flags[boundary / 4096] = above ? 1 : 0;
        view.setBigUint64(layout.regs, 0x1122334455667788n, true);
        view.setBigUint64(layout.regs + 8, BigInt(boundary + from), true);
        view.setBigUint64(layout.regs + 7 * 8, BigInt(boundary + from), true);
        bytes.fill(0xff, layout.xmm + 16, layout.xmm + 32);
        view.setBigUint64(layout.eip, BigInt(code), true);
        view.setUint32(layout.eflags, 0x202, true);
        view.setUint32(layout.mxcsr, 0x1f80, true);
        state.syncIn();
        /** @type {number | null} */
        let at = null;
        try
        {
            interpret64(state, 1);
        }
        catch (e){
            assert.ok(e instanceof Fault);
            at = /** @type {any} */ (e).address - boundary;
        }
        state.syncOut();
        return { at, held: [...bytes.subarray(PAGE - 8, PAGE + 8)],
            rax: view.getBigUint64(layout.regs, true) };
    };
    for (const [name, access] of /** @type {[string, number[]][]} */ ([
        ['mov rax, [rcx]', [0x48, 0x8b, 0x01]], ['mov [rcx], rax', [0x48, 0x89, 0x01]],
        ['add [rcx], rax', [0x48, 0x01, 0x01]], ['lock add [rcx], rax', [0xf0, 0x48, 0x01, 0x01]],
        ['movups xmm0, [rcx]', [0x0f, 0x10, 0x01]], ['movups [rcx], xmm0', [0x0f, 0x11, 0x01]],
        // [rdi], in no operand of the instruction's.
        ['maskmovdqu xmm0, xmm1', [0x66, 0x0f, 0xf7, 0xc1]]]))
    {
        for (const from of [-7, -4, -1])
        {
            for (const [closed, first] of /** @type {[boolean[], number][]} */ ([
                [[true, false], from], [[false, true], 0], [[true, true], from]]))
            {
                const seen = run(access, from, closed);
                assert.deepEqual(seen, { at: first, held: [...held], rax: 0x1122334455667788n },
                    `${name} at ${from}, closed ${closed}`);
            }
        }
    }
    assert.deepEqual(run([0x48, 0x8b, 0x01], -4, [false, false]),
        { at: null, held: [...held], rax: 0x1b1a191817161514n }, 'open, it reads over both');
    assert.deepEqual(run([0x48, 0x89, 0x01], -4, [false, false]).held.slice(4, 12),
        [0x88, 0x77, 0x66, 0x55, 0x44, 0x33, 0x22, 0x11]);
    run([0x0f, 0x10, 0x01], -8, [false, false]);
    assert.deepEqual([...new Uint8Array(memory.buffer, layout.xmm, 16)], [...held],
        'a vector over both');
    bytes.fill(0xee, layout.xmm, layout.xmm + 16);
    assert.deepEqual(run([0x66, 0x0f, 0xf7, 0xc1], -8, [false, false]).held,
        Array.from({ length: 16 }, ()=>0xee), 'a masked store over both');
});

test('fxsave writes sixteen vector registers in long mode, and fxrstor reads them back', ()=>{
    // fninit; fld1; fxsave [rsi]; fninit; xorps xmm15, xmm15; ldmxcsr [rsi + 512]; fxrstor [rsi]
    const IMAGE = 0x300000;
    const code = [0xdb, 0xe3, 0xd9, 0xe8, 0x0f, 0xae, 0x06, 0xdb, 0xe3, 0x45, 0x0f, 0x57, 0xff,
        0x0f, 0xae, 0x96, 0, 2, 0, 0, 0x0f, 0xae, 0x0e];
    /** @param {number} at */
    const machineAt = at=>{
        const { layout, memory, view, state } = machine();
        const bytes = new Uint8Array(memory.buffer);
        bytes.set(code, CODE);
        for (let i = 0; i < 16; i++)
        {
            bytes.fill(0x10 + i, layout.xmm + 16 * i, layout.xmm + 16 * i + 16);
        }
        view.setUint32(IMAGE + 512, 0x1fbf, true);
        view.setBigUint64(layout.regs + 6 * 8, BigInt(at), true);
        state.syncIn();
        return { layout, bytes, view, state };
    };
    const { layout, bytes, view, state } = machineAt(IMAGE);
    const before = bytes.slice(layout.xmm, layout.xmm + 256);
    interpret64(state, 7);
    state.syncOut();
    assert.deepEqual(bytes.slice(IMAGE + 160, IMAGE + 416), before, 'XMM0 to XMM15');
    assert.equal(view.getBigUint64(IMAGE + 32, true), 0x8000000000000000n, 'ST(0), its mantissa');
    assert.deepEqual(bytes.slice(layout.xmm, layout.xmm + 256), before, 'and back');
    assert.equal(view.getUint32(layout.mxcsr, true), 0x1f80);
    const off = machineAt(IMAGE + 8);
    assert.throws(()=>interpret64(off.state, 7), e=>e instanceof Fault && e.vector === 13,
        'an image off sixteen bytes');
});

test('a masked store goes where rdi says, whatever the instruction before it reached', ()=>{
    // movdqu xmm0, [rsi]; pcmpeqd xmm1, xmm1 (mm1); maskmovdqu xmm0, xmm1 (maskmovq mm1, mm1)
    const [HIGHER, LOWER] = [0x500000, 0x300000];
    for (const [name, size, code] of /** @type {[string, number, number[]][]} */ ([
        ['maskmovdqu', 16,
            [0xf3, 0x0f, 0x6f, 0x06, 0x66, 0x0f, 0x76, 0xc9, 0x66, 0x0f, 0xf7, 0xc1]],
        ['maskmovq', 8, [0xf3, 0x0f, 0x6f, 0x06, 0x0f, 0x76, 0xc9, 0x0f, 0xf7, 0xc9]]]))
    {
        const { layout, memory, view, state } = machine();
        const bytes = new Uint8Array(memory.buffer);
        bytes.fill(0xff, HIGHER, HIGHER + 16);
        bytes.set(code, CODE);
        view.setBigUint64(layout.regs + 6 * 8, BigInt(HIGHER), true);
        view.setBigUint64(layout.regs + 7 * 8, BigInt(LOWER), true);
        view.setBigUint64(layout.eip, BigInt(CODE), true);
        state.syncIn();
        interpret64(state, 3);
        assert.deepEqual([...bytes.subarray(LOWER, LOWER + 17)],
            Array.from({ length: 17 }, (_, i)=>(i < size ? 0xff : 0)), name);
    }
});

test('pcmpistri leaves its index in rcx, zero-extended, as a dword written in long mode', ()=>{
    const { layout, view, state } = machine();
    const set = 0x500000;
    const text = 0x500100;
    new Uint8Array(view.buffer).set(Buffer.from('b\0'), set);
    new Uint8Array(view.buffer).set(Buffer.from('aab\0'), text);
    // mov rcx, 0xdeadbeefffffffff; movdqu xmm0, [rdi]; pcmpistri xmm0, [rsi], 0 (equal
    // any, bytes): the first byte of [rsi] in xmm0's set is at 2; hlt
    new Uint8Array(view.buffer).set([0x48, 0xb9, 0xff, 0xff, 0xff, 0xff, 0xef, 0xbe, 0xad, 0xde,
        0xf3, 0x0f, 0x6f, 0x07, 0x66, 0x0f, 0x3a, 0x63, 0x06, 0x00, 0xf4], CODE);
    view.setBigUint64(layout.regs + 7 * 8, BigInt(set), true);
    view.setBigUint64(layout.regs + 6 * 8, BigInt(text), true);
    state.syncIn();
    interpret64(state, 10);
    state.syncOut();
    assert.equal(view.getBigUint64(layout.regs + 8, true), 2n);
});

test('crc32 over a quadword and a byte is CRC-32C: "123456789" checks to 0xE3069283', ()=>{
    const { layout, view, state } = machine();
    const data = 0x500000;
    new Uint8Array(view.buffer).set(Buffer.from('123456789'), data);
    // mov eax, -1; crc32 rax, qword [rsi]; crc32 eax, byte [rsi + 8]; not eax; hlt
    new Uint8Array(view.buffer).set([0xb8, 0xff, 0xff, 0xff, 0xff,
        0xf2, 0x48, 0x0f, 0x38, 0xf1, 0x06, 0xf2, 0x0f, 0x38, 0xf0, 0x46, 0x08,
        0xf7, 0xd0, 0xf4], CODE);
    view.setBigUint64(layout.regs + 6 * 8, BigInt(data), true);
    state.syncIn();
    interpret64(state, 10);
    state.syncOut();
    assert.equal(view.getBigUint64(layout.regs, true), 0xe3069283n);
});

test('a memory that grew between two runs is read where it grew', ()=>{
    // A 64-bit process's memory grows as its program takes more: what the
    // interpreter reads next lies past where the memory ended at its last run.
    // Shared, as a process's is: the buffer of before stays whole and short.
    const MIB = 1 << 20;
    const layout = ownLayout({ ramSize: 64 * MIB, ramBase: 0, bits: 64, tablesAt: 4 * MIB,
        ramFloor: 8 * MIB });
    const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)),
        maximum: (64 * MIB + WRAP_SLACK) / PAGE, shared: true });
    const view = ()=>new DataView(memory.buffer);
    view().setUint32(/** @type {number} */ (layout.wrap), 8 * MIB - 1, true);
    view().setUint32(layout.eflags, 0x202, true);
    view().setUint32(layout.mxcsr, 0x1f80, true);
    const state = blockState64({ memory, layout, ports: { trapPort: TRAP_PORT,
        read: ()=>0, write: ()=>{} } });
    /** mov eax, [rbx]; hlt - run with RBX at `address`. @param {number} address */
    const read = address=>{
        new Uint8Array(memory.buffer).set([0x8b, 0x03, 0xf4], CODE);
        view().setBigUint64(layout.regs + 3 * 8, BigInt(address), true);
        view().setBigUint64(layout.eip, BigInt(CODE), true);
        state.syncIn();
        state.halted = false;
        interpret64(state, 4);
        state.syncOut();
        return Number(view().getBigUint64(layout.regs, true));
    };
    view().setUint32(0x500000, 0x11111111, true);
    assert.equal(read(0x500000), 0x11111111);
    memory.grow((64 * MIB + WRAP_SLACK - memory.buffer.byteLength) / PAGE);
    view().setUint32(/** @type {number} */ (layout.wrap), 64 * MIB - 1, true);
    view().setUint32(0x2180000, 0x33333333, true);
    assert.equal(read(0x2180000), 0x33333333);
});
