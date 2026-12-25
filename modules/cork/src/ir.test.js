/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../tools/fixtures/allocation.mjs';
import { decode } from './decode/decoder.js';
import { AF, CF, OF, PF, SF, ZF } from './decode/flag-bits.js';
import { Fault, addFlags, condition, createState, evaluate, logicFlags, subFlags } from './ir.js';

/** A little machine: 64 KiB of memory, the stack near the top. */
function machine(){
    const ram = new Uint8Array(0x10000);
    const view = new DataView(ram.buffer);
    const memory = {
        /** @param {number} address @param {number} size */
        read: (address, size)=>size === 1 ? ram[address]
            : size === 2 ? view.getUint16(address, true) : view.getUint32(address, true),
        /** @param {number} address @param {number} size @param {number} value */
        write: (address, size, value)=>{
            if (size === 1)
            {
                ram[address] = value;
            }
            else if (size === 2)
            {
                view.setUint16(address, value, true);
            }
            else
            {
                view.setUint32(address, value, true);
            }
        },
    };
    const state = createState(memory, { eip: 0x1000, esp: 0xf000 });
    return { ram, view, state };
}

/**
 * Runs a byte sequence from 0x1000 until it runs off the end.
 *
 * @param {number[]} bytes @param {(state: import('./ir.js').EvalState) => void} [prepare]
 */
function run(bytes, prepare){
    const m = machine();
    m.ram.set(bytes, 0x1000);
    prepare?.(m.state);
    const end = 0x1000 + bytes.length;
    while (m.state.eip < end && !m.state.halted)
    {
        const decoded = decode(address=>m.ram[address], m.state.eip);
        if ('refused' in decoded)
        {
            throw new Error(`refused ${decoded.opcode}`);
        }
        evaluate(decoded, m.state);
    }
    return m;
}

/** The six arithmetic flags of a state as a readable object. @param {number} flags */
const arith = flags=>({
    CF: (flags & CF) !== 0, PF: (flags & PF) !== 0, AF: (flags & AF) !== 0,
    ZF: (flags & ZF) !== 0, SF: (flags & SF) !== 0, OF: (flags & OF) !== 0,
});

test('the flag algebra on the architecture\'s defining cases', ()=>{
    assert.deepEqual(addFlags(0x7fffffff, 1, 0, 4),
        { result: 0x80000000, flags: OF | SF | AF | PF });
    assert.deepEqual(arith(addFlags(0xff, 0x01, 0, 1).flags),
        { CF: true, PF: true, AF: true, ZF: true, SF: false, OF: false });
    assert.deepEqual(arith(addFlags(0xffffffff, 1, 0, 4).flags),
        { CF: true, PF: true, AF: true, ZF: true, SF: false, OF: false });
    assert.deepEqual(addFlags(5, 5, 1, 4), { result: 11, flags: 0 },
        '11 has three bits: odd parity');
    assert.deepEqual(arith(subFlags(0x80000000, 1, 0, 4).flags),
        { CF: false, PF: true, AF: true, ZF: false, SF: false, OF: true });
    assert.deepEqual(arith(subFlags(3, 3, 0, 4).flags),
        { CF: false, PF: true, AF: false, ZF: true, SF: false, OF: false });
    assert.deepEqual(arith(subFlags(0, 1, 0, 2).flags),
        { CF: true, PF: true, AF: true, ZF: false, SF: true, OF: false });
    assert.equal(subFlags(0, 1, 0, 2).result, 0xffff);
    assert.deepEqual(arith(logicFlags(0, 4)),
        { CF: false, PF: true, AF: false, ZF: true, SF: false, OF: false });
    assert.deepEqual(arith(logicFlags(0x80000001, 4)),
        { CF: false, PF: false, AF: false, ZF: false, SF: true, OF: false });
    assert.equal(logicFlags(0x7, 1) & PF, 0, 'three bits: odd parity');
    assert.equal(condition(4, ZF), true, 'je');
    assert.equal(condition(5, ZF), false, 'jne');
    assert.equal(condition(12, SF), true, 'jl: SF != OF');
    assert.equal(condition(12, SF | OF), false);
    assert.equal(condition(15, SF | OF), true, 'jg: ZF clear and SF == OF');
    assert.equal(condition(6, CF), true, 'jbe');
    assert.equal(condition(7, 0), true, 'ja');
});

test('arithmetic on registers, with the sizes and the carry chain', ()=>{
    const m = run([
        0xb8, 0xff, 0xff, 0xff, 0x7f, // mov eax, 0x7fffffff
        0xbb, 0x01, 0x00, 0x00, 0x00, // mov ebx, 1
        0x01, 0xd8,                   // add eax, ebx
    ]);
    assert.equal(m.state.reg[0], 0x80000000);
    assert.deepEqual(arith(m.state.eflags),
        { CF: false, PF: true, AF: true, ZF: false, SF: true, OF: true });

    const carry = run([
        0xb8, 0xff, 0xff, 0xff, 0xff, // mov eax, -1
        0x83, 0xc0, 0x01,             // add eax, 1   -> CF
        0xb9, 0x05, 0x00, 0x00, 0x00, // mov ecx, 5
        0x83, 0xd1, 0x00,             // adc ecx, 0   -> 6
        0x66, 0x83, 0xe9, 0x07,       // sub cx, 7    -> 0xffff, CF
        0x80, 0xdd, 0x00,             // sbb ch, 0    -> 0xfe
    ]);
    assert.equal(carry.state.reg[0], 0);
    assert.equal(carry.state.reg[1], 0xfeff);
});

test('logic, inc/dec keeping CF, neg, not, and the compares', ()=>{
    const m = run([
        0xb8, 0x0f, 0x00, 0x00, 0x00, // mov eax, 0xf
        0x83, 0xe0, 0x03,             // and eax, 3   -> 3
        0x35, 0xf0, 0x00, 0x00, 0x00, // xor eax, 0xf0 -> 0xf3
        0x0d, 0x00, 0x01, 0x00, 0x00, // or eax, 0x100 -> 0x1f3
        0xf9,                         // stc
        0x40,                         // inc eax      -> 0x1f4, CF kept
    ]);
    assert.equal(m.state.reg[0], 0x1f4);
    assert.equal(m.state.eflags & CF, CF);
    const neg = run([0xb8, 0x05, 0, 0, 0, 0xf7, 0xd8, 0xf7, 0xd0]); // mov eax,5; neg eax; not eax
    assert.equal(neg.state.reg[0], 4);
    // mov eax, 3; cmp eax, 5; setl cl
    const cmp = run([0xb8, 0x03, 0, 0, 0, 0x83, 0xf8, 0x05, 0x0f, 0x9c, 0xc1]);
    assert.equal(cmp.state.reg[1] & 0xff, 1);
    assert.equal(cmp.state.reg[0], 3, 'cmp leaves its operand alone');
    const tested = run([0xb8, 0x80, 0, 0, 0, 0xa9, 0x80, 0, 0, 0]); // test eax, 0x80
    assert.equal(tested.state.eflags & ZF, 0);
});

test('shifts and rotates by one and by count, with their flags', ()=>{
    /** @param {number[]} bytes @param {number} eax */
    const shifted = (bytes, eax)=>run([
        0xb8, eax & 0xff, eax >>> 8 & 0xff, eax >>> 16 & 0xff, eax >>> 24 & 0xff, ...bytes,
    ]);
    let m = shifted([0xd1, 0xe0], 0x40000001); // shl eax, 1
    assert.equal(m.state.reg[0], 0x80000002);
    assert.deepEqual([!!(m.state.eflags & CF), !!(m.state.eflags & OF)], [false, true]);
    m = shifted([0xc1, 0xe0, 0x1f], 1); // shl eax, 31
    assert.equal(m.state.reg[0], 0x80000000);
    m = shifted([0xd1, 0xe8], 0x80000000); // shr eax, 1
    assert.equal(m.state.reg[0], 0x40000000);
    assert.equal(m.state.eflags & OF, OF, 'shr by one: OF is the old sign');
    m = shifted([0xd1, 0xf8], 0xfffffff8); // sar eax, 1
    assert.equal(m.state.reg[0], 0xfffffffc);
    assert.equal(m.state.eflags & CF, 0);
    m = shifted([0xc1, 0xc0, 0x04], 0xf0000001); // rol eax, 4
    assert.equal(m.state.reg[0], 0x0000001f);
    assert.equal(m.state.eflags & CF, CF);
    m = shifted([0xc1, 0xc8, 0x08], 0x000000ff); // ror eax, 8
    assert.equal(m.state.reg[0], 0xff000000);
    m = shifted([0xf9, 0xd1, 0xd0], 0x80000000); // stc; rcl eax, 1
    assert.equal(m.state.reg[0], 1);
    assert.equal(m.state.eflags & CF, CF);
    m = shifted([0xf9, 0xd1, 0xd8], 1); // stc; rcr eax, 1
    assert.equal(m.state.reg[0], 0x80000000);
    assert.equal(m.state.eflags & CF, CF);
    m = shifted([0xc1, 0xe0, 0x20], 0x12345678); // shl eax, 32 -> count masked to 0: no change
    assert.equal(m.state.reg[0], 0x12345678);
    m = run([0xb0, 0x81, 0xc0, 0xc0, 0x09]); // mov al, 0x81; rol al, 9 -> rol by 1
    assert.equal(m.state.reg[0] & 0xff, 0x03);
});

test('multiplication and division in every width, and the divide fault', ()=>{
    // mov eax, 0x10000; mov ebx, 0x10000; mul ebx
    let m = run([0xb8, 0x00, 0x00, 0x01, 0x00, 0xbb, 0x00, 0x00, 0x01, 0x00, 0xf7, 0xe3]);
    assert.deepEqual([m.state.reg[0], m.state.reg[2]], [0, 1]);
    assert.equal(m.state.eflags & (CF | OF), CF | OF);
    m = run([0xb8, 0xfe, 0xff, 0xff, 0xff, 0x6b, 0xc0, 0x03]); // imul eax, eax, 3 -> -6
    assert.equal(m.state.reg[0], 0xfffffffa);
    assert.equal(m.state.eflags & (CF | OF), 0);
    m = run([0xb8, 0x00, 0x00, 0x00, 0x40, 0x6b, 0xc0, 0x04]); // imul 0x40000000 * 4 overflows
    assert.equal(m.state.eflags & (CF | OF), CF | OF);
    m = run([0xb0, 0x0a, 0xb3, 0x03, 0xf6, 0xeb]); // mov al,10; mov bl,3; imul bl -> ax = 30
    assert.equal(m.state.reg[0] & 0xffff, 30);
    m = run([0xb8, 0x07, 0, 0, 0, 0x31, 0xd2, 0xbb, 0x02, 0, 0, 0, 0xf7, 0xf3]); // 7 / 2
    assert.deepEqual([m.state.reg[0], m.state.reg[2]], [3, 1]);
    m = run([0xb8, 0xf9, 0xff, 0xff, 0xff, 0x99, 0xbb, 0x02, 0, 0, 0, 0xf7, 0xfb]); // -7 idiv 2
    assert.deepEqual([m.state.reg[0], m.state.reg[2]], [0xfffffffd, 0xffffffff]);
    assert.throws(()=>run([0x31, 0xdb, 0xf7, 0xf3]),
        (/** @type {any} */ e)=>e instanceof Fault && e.vector === 0);
    assert.throws(()=>run([0xb8, 0, 0, 0, 0x80, 0x99, 0xbb, 0xff, 0xff, 0xff, 0xff, 0xf7, 0xfb]),
        (/** @type {any} */ e)=>e instanceof Fault && e.vector === 0, 'INT_MIN / -1 overflows');
});

test('memory operands, the stack, calls and returns', ()=>{
    const m = run([
        0xc7, 0x05, 0x00, 0x20, 0x00, 0x00, 0x78, 0x56, 0x34, 0x12, // mov dword [0x2000], imm
        0x8b, 0x1d, 0x00, 0x20, 0x00, 0x00,                         // mov ebx, [0x2000]
        0x53,                                                       // push ebx
        0x58,                                                       // pop eax
        0x0f, 0xb6, 0x0d, 0x01, 0x20, 0x00, 0x00,                   // movzx ecx, byte [0x2001]
        0x0f, 0xbe, 0x15, 0x03, 0x20, 0x00, 0x00,                   // movsx edx, byte [0x2003]
        0x8d, 0x34, 0x4b,                                           // lea esi, [ebx+ecx*2]
        0xe8, 0x01, 0x00, 0x00, 0x00,                               // call +1
        0xf4,                                                       // hlt (skipped)
        0xc3,                                                       // ret -> to the hlt
    ]);
    assert.equal(m.state.reg[0], 0x12345678);
    assert.equal(m.state.reg[1], 0x56);
    assert.equal(m.state.reg[2], 0x12);
    assert.equal(m.state.reg[6], 0x12345678 + 0x56 * 2);
    assert.equal(m.state.reg[4], 0xf000, 'the stack is balanced after call and ret');
    assert.equal(m.state.halted, true);
});

test('the string instructions with rep, repne and the direction flag', ()=>{
    const m = run([
        0xbe, 0x00, 0x20, 0x00, 0x00, // mov esi, 0x2000
        0xbf, 0x00, 0x30, 0x00, 0x00, // mov edi, 0x3000
        0xb9, 0x04, 0x00, 0x00, 0x00, // mov ecx, 4
        0xf3, 0xa5,                   // rep movsd
        0xb8, 0x41, 0x00, 0x00, 0x00, // mov eax, 'A'
        0xb9, 0x08, 0x00, 0x00, 0x00, // mov ecx, 8
        0xbf, 0x00, 0x40, 0x00, 0x00, // mov edi, 0x4000
        0xf3, 0xaa,                   // rep stosb
        0xbf, 0x00, 0x40, 0x00, 0x00, // mov edi, 0x4000
        0xb9, 0x10, 0x00, 0x00, 0x00, // mov ecx, 16
        0xb0, 0x00,                   // mov al, 0
        0xf2, 0xae,                   // repne scasb -> finds the 0 after eight 'A's
    ], state=>{
        for (let i = 0; i < 16; i++)
        {
            state.memory.write(0x2000 + i, 1, i + 1);
        }
    });
    assert.deepEqual([...m.ram.subarray(0x3000, 0x3010)], [...m.ram.subarray(0x2000, 0x2010)]);
    assert.equal(m.state.reg[6], 0x2010);
    assert.deepEqual([...m.ram.subarray(0x4000, 0x4009)], [65, 65, 65, 65, 65, 65, 65, 65, 0]);
    assert.equal(m.state.reg[7], 0x4009, 'edi is one past the match');
    assert.equal(m.state.reg[1], 16 - 9);
    assert.equal(m.state.eflags & ZF, ZF);

    // std; mov edi, 0x2003; mov al, 7; mov ecx, 4; rep stosb; cld
    const backwards = run([
        0xfd, 0xbf, 0x03, 0x20, 0x00, 0x00, 0xb0, 0x07, 0xb9, 0x04, 0, 0, 0, 0xf3, 0xaa, 0xfc,
    ]);
    assert.deepEqual([...backwards.ram.subarray(0x2000, 0x2004)], [7, 7, 7, 7]);
    assert.equal(backwards.state.reg[7], 0x1fff);
});

test('bit tests, scans, bswap, xchg, xadd, cmpxchg, cwde/cdq, setcc, cmovcc, jcc', ()=>{
    // mov eax, 8; bt eax, 3; setb cl
    let m = run([0xb8, 0x08, 0, 0, 0, 0x0f, 0xba, 0xe0, 0x03, 0x0f, 0x92, 0xc1]);
    assert.equal(m.state.reg[1] & 0xff, 1);
    // mov eax, 8; btr eax, 3; bts eax, 0
    m = run([0xb8, 0x08, 0, 0, 0, 0x0f, 0xba, 0xf0, 0x03, 0x0f, 0xba, 0xe8, 0x00]);
    assert.equal(m.state.reg[0], 1);
    // mov eax, 0x100; bsf ecx, eax; bsr edx, eax
    m = run([0xb8, 0x00, 0x01, 0, 0, 0x0f, 0xbc, 0xc8, 0x0f, 0xbd, 0xd0]);
    assert.deepEqual([m.state.reg[1], m.state.reg[2]], [8, 8]);
    m = run([0x31, 0xc0, 0xb9, 0x07, 0, 0, 0, 0x0f, 0xbc, 0xc8]); // bsf of zero leaves ecx, sets ZF
    assert.equal(m.state.reg[1], 7);
    assert.equal(m.state.eflags & ZF, ZF);
    m = run([0xb8, 0x78, 0x56, 0x34, 0x12, 0x0f, 0xc8]); // bswap eax
    assert.equal(m.state.reg[0], 0x78563412);
    m = run([0xb8, 1, 0, 0, 0, 0xbb, 2, 0, 0, 0, 0x93]); // xchg eax, ebx
    assert.deepEqual([m.state.reg[0], m.state.reg[3]], [2, 1]);
    m = run([0xb8, 1, 0, 0, 0, 0xbb, 2, 0, 0, 0, 0x0f, 0xc1, 0xd8]); // xadd eax, ebx
    assert.deepEqual([m.state.reg[0], m.state.reg[3]], [3, 1]);
    // mov eax, 5; mov ecx, 5; mov edx, 9; cmpxchg ecx, edx
    m = run([0xb8, 5, 0, 0, 0, 0xb9, 5, 0, 0, 0, 0xba, 9, 0, 0, 0, 0x0f, 0xb1, 0xd1]);
    assert.equal(m.state.reg[1], 9);
    assert.equal(m.state.eflags & ZF, ZF);
    m = run([0xb8, 5, 0, 0, 0, 0xb9, 6, 0, 0, 0, 0xba, 9, 0, 0, 0, 0x0f, 0xb1, 0xd1]);
    assert.deepEqual([m.state.reg[0], m.state.reg[1]], [6, 6]);
    // mov eax, -1; mov ecx, -1; xor edx, edx; cmpxchg ecx, edx: a free LockCount
    m = run([0xb8, 0xff, 0xff, 0xff, 0xff, 0xb9, 0xff, 0xff, 0xff, 0xff,
        0x31, 0xd2, 0x0f, 0xb1, 0xd1]);
    assert.equal(m.state.reg[1], 0);
    assert.equal(m.state.eflags & ZF, ZF);
    m = run([0xb8, 0x80, 0xff, 0xff, 0xff, 0x98, 0x99]); // cwde; cdq
    assert.deepEqual([m.state.reg[0], m.state.reg[2]], [0xffffff80, 0xffffffff]);
    // mov eax, 1; mov ebx, 2; cmp eax, ebx; cmovl eax, ebx
    m = run([0xb8, 1, 0, 0, 0, 0xbb, 2, 0, 0, 0, 0x39, 0xd8, 0x0f, 0x4c, 0xc3]);
    assert.equal(m.state.reg[0], 2);
    m = run([0xb9, 3, 0, 0, 0, 0x49, 0x75, 0xfd, 0xb8, 7, 0, 0, 0]); // dec ecx; jnz -3; mov eax, 7
    assert.deepEqual([m.state.reg[0], m.state.reg[1]], [7, 0]);
    m = run([0xb9, 3, 0, 0, 0, 0x40, 0xe2, 0xfd]); // inc eax; loop
    assert.equal(m.state.reg[0], 3);
});

test('pushf/popf, lahf/sahf, the flag instructions, enter/leave, pushad/popad', ()=>{
    let m = run([0xf9, 0x9c, 0x58]); // stc; pushf; pop eax
    assert.equal(m.state.reg[0] & CF, CF);
    assert.equal(m.state.reg[0] & 2, 2, 'bit 1 reads set');
    m = run([0xb8, 0x46, 0x02, 0, 0, 0x50, 0x9d]); // push 0x246; popf -> ZF PF
    assert.equal(m.state.eflags & (ZF | PF), ZF | PF);
    m = run([0xf9, 0x9f]); // stc; lahf
    assert.equal(m.state.reg[0] >>> 8 & 0xff, 0x03);
    m = run([0xb4, 0x40, 0x9e]); // mov ah, 0x40; sahf -> ZF
    assert.equal(m.state.eflags & ZF, ZF);
    m = run([0xf9, 0xf5, 0xfd]); // stc; cmc; std
    assert.equal(m.state.eflags & CF, 0);
    assert.equal(m.state.eflags & 0x400, 0x400);
    m = run([0xc8, 0x10, 0x00, 0x00, 0xc9]); // enter 16, 0; leave
    assert.deepEqual([m.state.reg[4], m.state.reg[5]], [0xf000, 0]);
    // mov eax, 1; mov ebx, 2; pushad; xor eax, eax; xor ebx, ebx; popad
    m = run([0xb8, 1, 0, 0, 0, 0xbb, 2, 0, 0, 0, 0x60, 0x31, 0xc0, 0x31, 0xdb, 0x61]);
    assert.deepEqual([m.state.reg[0], m.state.reg[3], m.state.reg[4]], [1, 2, 0xf000]);
});

// A fault is precise: an instruction whose access faults - its first or a later one, a
// frame not back or a page closed - leaves every register as it found them, so the host
// may make it again from its start or hand the program its context.
test('an access that faults leaves the registers as the instruction found them', ()=>{
    /**
     * Name, bytes, the registers it starts with, the range whose accesses fault, and
     * whether only stores fault there.
     *
     * @type {Array<[string, number[], Record<number, number>, [number, number], boolean]>}
     */
    const cases = [
        ['push ebx', [0x53], { 4: 0xf000 }, [0, 0xf000], false],
        ['push bx', [0x66, 0x53], { 4: 0xf000 }, [0, 0xf000], false],
        ['pushfd', [0x9c], { 4: 0xf000 }, [0, 0xf000], false],
        ['call', [0xe8, 0, 0, 0, 0], { 4: 0xf000 }, [0, 0xf000], false],
        ['push dword [ebx]', [0xff, 0x33], { 3: 0x2000, 4: 0xf000 }, [0, 0xf000], false],
        ['pushad, its fifth store', [0x60], { 4: 0xf000 }, [0, 0xeff0], false],
        ['popad, its fifth load', [0x61], { 4: 0xeff0 }, [0xf000, 0x10000], false],
        ['enter 8, 2, its last store', [0xc8, 0x08, 0x00, 0x02], { 4: 0xf000, 5: 0xf100 },
            [0, 0xeff8], false],
        ['leave', [0xc9], { 4: 0xe000, 5: 0xf000 }, [0xf000, 0x10000], false],
        ['xadd [ebx], ecx', [0x0f, 0xc1, 0x0b], { 1: 5, 3: 0x2000 }, [0x2000, 0x2004], true],
    ];
    for (const [name, bytes, registers, [from, to], storesOnly] of cases)
    {
        const m = machine();
        m.ram.set(bytes, 0x1000);
        for (const [index, value] of Object.entries(registers))
        {
            m.state.reg[Number(index)] = value;
        }
        const { read, write } = m.state.memory;
        const closed = (/** @type {number} */ address, /** @type {number} */ size)=>{
            if (address < to && address + size > from)
            {
                throw new Fault(14, 0x1000);
            }
        };
        m.state.memory.read = (address, size)=>{
            if (!storesOnly)
            {
                closed(address, size);
            }
            return read(address, size);
        };
        m.state.memory.write = (address, size, value)=>{
            closed(address, size);
            write(address, size, value);
        };
        const before = [...m.state.reg, m.state.eflags];
        const decoded = decode(address=>m.ram[address], 0x1000);
        assert.ok(!('refused' in decoded));
        assert.throws(()=>evaluate(decoded, m.state), Fault, `${name} faults`);
        assert.deepEqual([...m.state.reg, m.state.eflags], before, `${name} moved no register`);
    }
});

test('the memory-only SSE forms and movnti have a model', ()=>{
    // cvttss2si eax, dword [0x2000] with 42.5 there: the source is memory, so
    // the xmm test alone would miss it and the model would refuse it.
    let m = run([0xf3, 0x0f, 0x2c, 0x05, 0x00, 0x20, 0, 0, 0xf4],
        state=>state.memory.write(0x2000, 4, 0x42290000));
    assert.equal(m.state.reg[0], 42);

    // stmxcsr [0x2000], the reset MXCSR.
    m = run([0x0f, 0xae, 0x1d, 0x00, 0x20, 0, 0, 0xf4]);
    assert.equal(m.view.getUint32(0x2000, true), 0x1f80);

    // movnti [0x2000], eax: a store with no flags.
    m = run([0xb8, 0x78, 0x56, 0x34, 0x12, 0x0f, 0xc3, 0x05, 0x00, 0x20, 0, 0, 0xf4]);
    assert.equal(m.view.getUint32(0x2000, true), 0x12345678);
});

test('int3, int n and the trap port', ()=>{
    assert.throws(()=>run([0xcc]),
        (/** @type {any} */ e)=>e instanceof Fault && e.vector === 3 && e.eip === 0x1001);
    assert.throws(()=>run([0xcd, 0x21]),
        (/** @type {any} */ e)=>e instanceof Fault && e.vector === 0x21);
    // mov dx, port; mov eax, 7; out dx, eax
    const m = run([0x66, 0xba, 0x77, 0xb0, 0xb8, 0x07, 0, 0, 0, 0xef]);
    assert.deepEqual(m.state.trapped, [7]);
    assert.equal(m.state.retired, 3);
});

test('with the machine\'s ports, only the trap port traps and the rest are devices', ()=>{
    /** @type {string[]} */
    const seen = [];
    const ports = {
        trapPort: 0xb077,
        read: (/** @type {number} */ port, /** @type {number} */ size)=>{
            seen.push(`in ${port.toString(16)}/${size}`);
            return 0x34;
        },
        write: (/** @type {number} */ port, /** @type {number} */ size, /** @type {number} */ value)=>{
            seen.push(`out ${port.toString(16)}/${size}=${value}`);
        },
    };
    // xor eax, eax; out 0x43, al; mov dx, 0x40; in al, dx; mov dx, 0xb077; out dx, eax
    const m = run([0x31, 0xc0, 0xe6, 0x43, 0x66, 0xba, 0x40, 0x00, 0xec,
        0x66, 0xba, 0x77, 0xb0, 0xef], state=>{
        state.ports = ports;
    });
    assert.deepEqual(seen, ['out 43/1=0', 'in 40/1']);
    assert.equal(m.state.reg[0], 0x34, 'the device\'s byte in al');
    assert.deepEqual(m.state.trapped, [0x34], 'and the trap port still the host\'s');
});

test('arpl raises the RPL and sets ZF, or leaves both', ()=>{
    // mov ax, 0x10; mov cx, 3; arpl ax, cx
    let m = run([0x66, 0xb8, 0x10, 0, 0x66, 0xb9, 0x03, 0, 0x63, 0xc8]);
    assert.equal(m.state.reg[0] & 0xffff, 0x13);
    assert.equal(m.state.eflags & ZF, ZF);
    m = run([0x66, 0xb8, 0x13, 0, 0x66, 0xb9, 0x01, 0, 0x63, 0xc8]);
    assert.equal(m.state.reg[0] & 0xffff, 0x13);
    assert.equal(m.state.eflags & ZF, 0);
});

test('daa, aam, aad and aad clearing AH', ()=>{
    const daa = run([0xb0, 0x9a, 0x27]); // mov al, 0x9a; daa
    assert.equal(daa.state.reg[0] & 0xff, 0);
    assert.equal(daa.state.eflags & (CF | AF | ZF), CF | AF | ZF);
    const aam = run([0xb0, 44, 0xd4, 10]); // mov al, 44; aam 10
    assert.equal(aam.state.reg[0] & 0xffff, 0x0404);
    // mov ax, 0x0404; aad 10 leaves 44 in AL and zero in AH.
    const aad = run([0x66, 0xb8, 0x04, 0x04, 0xd5, 10]);
    assert.equal(aad.state.reg[0] & 0xffff, 44);
    // aad 0 must still clear AH: mov ax, 0x1b04; aad 0 -> 0x0004.
    const base0 = run([0x66, 0xb8, 0x04, 0x1b, 0xd5, 0]);
    assert.equal(base0.state.reg[0] & 0xffff, 4);
    assert.throws(()=>run([0xd4, 0x00]),
        (/** @type {any} */ e)=>e instanceof Fault && e.vector === 0);
});

test('xlat reads [ebx + al]', ()=>{
    const m = run([0xd7], state=>{
        state.reg[3] = 0x2000;
        state.reg[0] = 5;
        state.memory.write(0x2005, 1, 0xab);
    });
    assert.equal(m.state.reg[0] & 0xff, 0xab);
});

test('call through a memory operand relative to esp reads the target before the push', ()=>{
    // call dword [esp+8]: the slot two above the return address the call
    // writes; read after the push it would be [esp+4], a different dword.
    const m = run([0xff, 0x54, 0x24, 0x08], state=>{
        state.memory.write(0xf008, 4, 0x2000);
        state.memory.write(0xf004, 4, 0x3000);
    });
    assert.equal(m.state.eip, 0x2000, 'the target is the caller slot [esp+8]');
    assert.equal(m.state.reg[4], 0xeffc, 'the return address was pushed');
    assert.equal(m.state.memory.read(0xeffc, 4), 0x1004);
});

test('cpuid and rdtsc answer without a crossing', ()=>{
    const m = run([0xb8, 1, 0, 0, 0, 0x0f, 0xa2, 0x0f, 0x31]);
    assert.equal(m.state.reg[0], 0); // rdtsc after cpuid, no counter given
    assert.equal(m.state.reg[2], 0);
    const clocked = run([0x0f, 0x31], state=>{
        state.rdtsc = ()=>0x1f_ffff_fedc_ba98;
    });
    assert.equal(clocked.state.reg[0], 0xfedcba98, 'the counter\'s low word in eax');
    assert.equal(clocked.state.reg[2], 0x1fffff, 'and its high word in edx');
    const leaf = run([0xb8, 1, 0, 0, 0, 0x0f, 0xa2]);
    assert.equal(leaf.state.reg[0], 0x000106a5);
    assert.equal(leaf.state.reg[1], 0x00982201);
    assert.equal(leaf.state.reg[2], 0x0788a979);
    assert.equal(leaf.state.reg[3], 0x00010800);
});

test('cpuid describes the processors of the state\'s layout, as translated code does', ()=>{
    const pinned = run([0xb8, 1, 0, 0, 0, 0x0f, 0xa2], state=>{
        state.layout = { processors: 4, processor: 2 };
    });
    assert.equal(pinned.state.reg[3], 0x02040800, 'four processors, APIC id 2');
    assert.equal(pinned.state.reg[2], 0x1788a979, 'HTT set');
    const cores = run([0xb8, 4, 0, 0, 0, 0xb9, 1, 0, 0, 0, 0x0f, 0xa2], state=>{
        state.layout = { processors: 4, processor: 2 };
    });
    assert.equal(cores.state.reg[0], 0x0c000122, 'three more cores in the package');
});

test('cpuid reads a subleaf from ecx; rdrand fills a register and sets CF alone', ()=>{
    const sub = run([0xb8, 4, 0, 0, 0, 0xb9, 1, 0, 0, 0, 0x0f, 0xa2]); // leaf 4, subleaf 1
    assert.equal(sub.state.reg[0], 0x122);
    assert.equal(sub.state.reg[1], 0x7f);
    const values = new Set();
    for (let i = 0; i < 4; i++)
    {
        // mov eax, -1; add eax, eax (CF, SF, AF set); rdrand ecx
        const m = run([0xb8, 0xff, 0xff, 0xff, 0xff, 0x01, 0xc0, 0x0f, 0xc7, 0xf1]);
        assert.equal(m.state.eflags & (CF | PF | AF | ZF | SF | OF), CF,
            'CF set, the other five clear');
        values.add(m.state.reg[1]);
    }
    assert.ok(values.size > 1, 'the values differ from one to the next');
    assert.throws(()=>run([0x0f, 0xc7, 0x30]), // rdrand [eax]: #UD
        (/** @type {any} */ fault)=>fault instanceof Fault && fault.vector === 6);
});

test('lea with an fs: override computes the offset alone, as the processor does', ()=>{
    // lea eax, fs:[ebx+0x18]
    const m = run([0x64, 0x8d, 0x43, 0x18], state=>{
        state.reg[3] = 0x100;
        state.fsBase = 0x7000;
    });
    assert.equal(m.state.reg[0], 0x118);
});

test('an extended load keeps an infinity, a NaN\'s sign, and flags only a signalling NaN', ()=>{
    /** @param {bigint} mantissa @param {number} signExponent */
    const through = (mantissa, signExponent)=>{
        // fld tword [0x2000]; fstp qword [0x2010]
        const m = run([0xdb, 0x2d, 0x00, 0x20, 0, 0, 0xdd, 0x1d, 0x10, 0x20, 0, 0], state=>{
            state.memory.write(0x2000, 4, Number(mantissa & 0xffffffffn));
            state.memory.write(0x2004, 4, Number(mantissa >> 32n));
            state.memory.write(0x2008, 2, signExponent);
        });
        return { bits: m.view.getBigUint64(0x2010, true), ie: m.state.status & 1 };
    };
    assert.equal(through(0x8000000000000000n, 0xffff).bits, 0xfff0000000000000n, '-inf');
    assert.equal(through(0x8000000000000000n, 0x7fff).bits, 0x7ff0000000000000n, '+inf');
    const negativeNaN = through(0xc000000000000000n, 0xffff);
    assert.equal(negativeNaN.bits >> 63n, 1n, 'a negative NaN keeps its sign');
    assert.ok((negativeNaN.bits & 0x7ff0000000000000n) === 0x7ff0000000000000n
        && (negativeNaN.bits & 0xfffffffffffffn) !== 0n, 'and is a NaN');
    assert.equal(negativeNaN.ie, 0, 'a quiet NaN raises nothing');
    assert.equal(through(0xc000000000000001n, 0x7fff).ie, 0, 'nor one with a payload');
    assert.equal(through(0x8000000000000001n, 0x7fff).ie, 1, 'a signalling one raises IE');
});

test('addsubps subtracts the even lanes and adds the odd', ()=>{
    const m = machine();
    const instruction = decode(
        address=>[0xf2, 0x0f, 0xd0, 0xc1][address - 0x1000] ?? 0, 0x1000);
    if ('refused' in instruction)
    {
        throw new Error('addsubps refused');
    }
    new Float32Array(m.state.xmm.buffer, 0, 4).set([1, 2, 3, 4]);
    new Float32Array(m.state.xmm.buffer, 16, 4).set([10, 20, 30, 40]);
    evaluate(instruction, m.state);
    assert.deepEqual([...new Float32Array(m.state.xmm.buffer, 0, 4)], [-9, 22, -27, 44]);
});

test('fbstp writes the packed BCD and its sign', ()=>{
    // fld qword [0x2000]; fbstp [0x2010] with -1.5 there.
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setFloat64(0, -1.5, true);
    const m = run([0xdd, 0x05, 0x00, 0x20, 0, 0, 0xdf, 0x35, 0x10, 0x20, 0, 0], state=>{
        for (let i = 0; i < 8; i++)
        {
            state.memory.write(0x2000 + i, 1, bytes[i]);
        }
    });
    assert.deepEqual([...m.ram.slice(0x2010, 0x201a)],
        [2, 0, 0, 0, 0, 0, 0, 0, 0, 0x80]);
});

test('a quadword fild stored by a quadword fistp or fisttp copies all eight bytes', ()=>{
    // As the translator does: an exchange and a register copy carry the
    // quadword with its value, and a write rounds it through the double.
    const FILD = [0xdf, 0x2d, 0x00, 0x20, 0, 0];     // fild qword [0x2000]
    const FISTP = [0xdf, 0x3d, 0x08, 0x20, 0, 0];    // fistp qword [0x2008]
    const FISTTP = [0xdd, 0x0d, 0x08, 0x20, 0, 0];   // fisttp qword [0x2008]
    const between = {
        nothing: [],
        'fld1; fxch st1': [0xd9, 0xe8, 0xd9, 0xc9],
        'fld st0; fstp st1': [0xd9, 0xc0, 0xdd, 0xd9],
        'fnstsw ax': [0xdf, 0xe0],
    };
    /** @param {number[]} bytes @param {bigint} value */
    const quad = (bytes, value)=>run(bytes, state=>{
        state.memory.write(0x2000, 4, Number(BigInt.asUintN(32, value)));
        state.memory.write(0x2004, 4, Number(BigInt.asUintN(64, value) >> 32n));
    });
    for (const value of [0x7fffffffffffffffn, 0x0123456789abcdefn, (1n << 53n) + 1n,
        -((1n << 60n) + 3n), -0x8000000000000000n])
    {
        for (const [name, middle] of Object.entries(between))
        {
            for (const store of [FISTP, FISTTP])
            {
                const m = quad([...FILD, ...middle, ...store], value);
                assert.equal(m.view.getBigInt64(0x2008, true), value,
                    `${value} with ${name} between`);
                assert.equal(m.state.status & 1, 0, 'no invalid operation');
            }
        }
    }
    const written = quad([...FILD, 0xd9, 0xe0, 0xd9, 0xe0, ...FISTP], 0x0123456789abcdefn);
    assert.equal(written.view.getBigInt64(0x2008, true), 0x0123456789abcdf0n, 'fchs twice rounds');
});

test('fprem and fprem1 leave the exact remainder, and the quotient\'s low bits in C0 C3 C1', ()=>{
    // [ST0, ST1, fprem's remainder and quotient mod 8, fprem1's], worked out
    // in integers; the translator's test holds it to the same.
    /** @type {[number, number, number, number, number, number][]} */
    const cases = [
        [3736.3244596153145, 7.049668791727009, 7.04966879172678, 1, -2.291500322826323e-13, 2],
        [1e17, 7, 5, 5, -2, 6],
        [-1e17, 7, -5, 5, 2, 6],
        [2 ** 63 + 2 ** 11, 3, 1, 5, 1, 5],
        [100, 2 * Math.PI, 5.7522203923062065, 7, -0.5309649148733797, 0],
    ];
    /** @param {number} low */
    const bits = low=>((low & 4) !== 0 ? 0x100 : 0) | ((low & 2) !== 0 ? 0x4000 : 0)
        | ((low & 1) !== 0 ? 0x200 : 0);
    for (const [a, c, rem, low, rem1, low1] of cases)
    {
        for (const [opcode, want, quotient] of [[0xf8, rem, low], [0xf5, rem1, low1]])
        {
            // fld qword [0x2000]; fld qword [0x2008]; fprem/fprem1; fstp qword [0x2010]
            const m = run([0xdd, 0x05, 0x00, 0x20, 0, 0, 0xdd, 0x05, 0x08, 0x20, 0, 0, 0xd9, opcode,
                0xdd, 0x1d, 0x10, 0x20, 0, 0], state=>{
                const bytes = new DataView(new ArrayBuffer(16));
                bytes.setFloat64(0, c, true);
                bytes.setFloat64(8, a, true);
                for (let i = 0; i < 16; i++)
                {
                    state.memory.write(0x2000 + i, 1, bytes.getUint8(i));
                }
            });
            const name = `${opcode === 0xf8 ? 'fprem' : 'fprem1'}(${a}, ${c})`;
            assert.equal(m.view.getFloat64(0x2010, true), want, name);
            assert.equal(m.state.status & 0x4700, bits(quotient), `${name}: C0 C1 C2 C3`);
        }
    }
});

test('the x87 memory forms by words: single precision, a negative quadword, a signalling NaN', ()=>{
    // fld qword [0x2000]; fmul qword [0x2008]; fistp qword [0x2010] under
    // single precision: the product rounded to 24 bits, stored whole.
    const a = -(2 ** 40 + 1.7);
    const b = 3.3;
    const product = run([0xdd, 0x05, 0x00, 0x20, 0, 0, 0xdc, 0x0d, 0x08, 0x20, 0, 0,
        0xdf, 0x3d, 0x10, 0x20, 0, 0], state=>{
        state.control = 0x07f;
        const bytes = new DataView(new ArrayBuffer(16));
        bytes.setFloat64(0, a, true);
        bytes.setFloat64(8, b, true);
        for (let i = 0; i < 16; i++)
        {
            state.memory.write(0x2000 + i, 1, bytes.getUint8(i));
        }
    });
    assert.equal(product.view.getBigInt64(0x2010, true), BigInt(Math.fround(a * b)));
    // fld dword [0x2000]; fstp qword [0x2008] of a signalling NaN: IE, and
    // the value stored quieted with its payload.
    const nan = run([0xd9, 0x05, 0x00, 0x20, 0, 0, 0xdd, 0x1d, 0x08, 0x20, 0, 0], state=>{
        state.memory.write(0x2000, 4, 0x7f800001);
    });
    assert.equal(nan.state.status & 1, 1);
    assert.equal(nan.view.getBigUint64(0x2008, true), 0x7ff8000020000000n);
});

test('x87 loads, moves, sign changes and extended stores keep a signalling NaN\'s bits,'
    + ' however often they run', ()=>{
    // fld tword [0x2020] (a signalling NaN); fld st0; fchs; fxch st1; fxch st1;
    // fabs; fchs; fst st2; fstp tword [0x2008]; fcmove st0, st1; frndint;
    // fucomi st0, st1; fstp qword [0x2000]. The processor moves and changes
    // the sign of a signalling NaN without quieting it; frndint and a double store
    // quiet it. Rounds enough for the engine to optimize the steps: V8 14's Maglev
    // quiets a signalling NaN a JavaScript number stores.
    const code = [0xdb, 0x2d, 0x20, 0x20, 0, 0, 0xd9, 0xc0, 0xd9, 0xe0, 0xd9, 0xc9, 0xd9, 0xc9,
        0xd9, 0xe1, 0xd9, 0xe0, 0xdd, 0xd2, 0xdb, 0x3d, 0x08, 0x20, 0, 0, 0xda, 0xc9, 0xd9, 0xfc,
        0xdb, 0xe9, 0xdd, 0x1d, 0x00, 0x20, 0, 0];
    /** @type {string[]} */
    const wrong = [];
    for (let round = 0; round < 3000 && wrong.length < 4; round++)
    {
        const m = run(code, state=>{
            state.memory.write(0x2024, 4, 0xa0000000);
            state.memory.write(0x2028, 2, 0x7fff);
            state.eflags |= 0x40;
        });
        const seen = [m.state.f80bits[7], m.state.f80bits[0], m.view.getBigInt64(0x2000, true),
            m.view.getBigInt64(0x2008, true), BigInt(m.view.getUint16(0x2010, true)),
            BigInt(m.state.status & 1), BigInt(m.state.eflags & 0x45)]
            .map(word=>BigInt.asUintN(64, word).toString(16)).join(' ');
        if (seen !== 'fffc000000000000 fff4000000000000 fffc000000000000 a000000000000000 ffff'
            + ' 1 45')
        {
            wrong.push(`round ${round}: ${seen}`);
        }
    }
    assert.deepEqual(wrong, []);
});

for (const [kind, code] of Object.entries({
    integer: ['01c8', '31d0', '89c3', '01d8', '39d0', '83c101'],
    shifts: ['8d4101', 'd1e0', '0fafc1', '0fc1c8'],
    packed: ['0f74c1', '660fdcc1', '0f60c1', '660f3800c1'],
    SIMD: ['0f28c1', '0f58c1', '0f59c1', 'f30f10d0', '0f57d1', '660ffec1', '0fc6c11b'],
}))
{
    test(`decoded ${kind} instructions reuse their operands and results`, async()=>{
        const { state } = machine();
        state.xmm.fill(0x3f800000);
        const instructions = code.map(hex=>{
            const bytes = Buffer.from(hex, 'hex');
            const instruction = decode(at=>bytes[at], 0);
            assert.ok(!('refused' in instruction));
            return instruction;
        });
        const step = ()=>{
            for (let i = 0; i < instructions.length; i++)
            {
                evaluate(instructions[i], state);
            }
        };
        for (let i = 0; i < 50000; i++)
        {
            step();
        }
        const bytes = await bytesPerCall(step, { calls: 8000 });
        assert.ok(state.retired >= 58000 * instructions.length);
        assert.ok(bytes < 40 * instructions.length, `${bytes.toFixed(1)} bytes a sequence`);
    });
}

test('a fault that nobody answers says what it was and where, by itself', ()=>{
    const fault = new Fault(13, 0x401166);
    assert.equal(String(fault), 'fault #13 at 0x401166');
    assert.equal(`${fault.name}: ${fault.message}`, 'Fault: fault #13 at 0x401166');
});
