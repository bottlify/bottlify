/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordingGuest } from '../common/guest.fixture.js';
import { privilegedAt } from './machine-status.js';
import { createSeh } from './seh.js';

/** @param {number[]} code */
const at = code=>(/** @type {number} */ address, /** @type {number} */ length)=>
    Uint8Array.from({ length }, (_, index)=>code[address - 0x401000 + index] ?? 0);

/** A guest whose code at 0x401000 is `code`. @param {number[]} code */
const codeAt = code=>{
    const memory = recordingGuest();
    memory.plant(0x401000, code);
    return memory.guest;
};

const registers = { eax: 0x12345678, ecx: 0xaaaabbbb, edx: 0, ebx: 0, esp: 0x60000,
    ebp: 0, esi: 0, edi: 0, eip: 0x401000, eflags: 0x202 };

test('port I/O, CLI, STI, HLT and the system loads are privileged; the machine stores are not',
    ()=>{
        const privileged = (/** @type {number[]} */ code)=>privilegedAt(at(code), 0x401000);
        // PECompact2's stub runs into "PECompact2" when its write to address
        // 0 does not fault: OUTSD, which Windows reports as privileged.
        assert.equal(privileged([0x6f]), true, 'outsd');
        assert.equal(privileged([0xf3, 0x6e]), true, 'rep outsb');
        assert.equal(privileged([0xec]), true, 'in al, dx');
        assert.equal(privileged([0xfa]), true, 'cli');
        assert.equal(privileged([0xf4]), true, 'hlt');
        assert.equal(privileged([0x0f, 0x20, 0xc0]), true, 'mov eax, cr0');
        assert.equal(privileged([0x0f, 0x32]), true, 'rdmsr');
        assert.equal(privileged([0x0f, 0x01, 0x10]), true, 'lgdt [eax]');
        assert.equal(privileged([0x0f, 0x01, 0xf0]), true, 'lmsw ax');
        assert.equal(privileged([0x0f, 0x01, 0xe0]), false, 'smsw eax');
        assert.equal(privileged([0x0f, 0x01, 0x00]), false, 'sgdt [eax]');
        assert.equal(privileged([0x0f, 0x01, 0xf9]), false, 'rdtscp');
        assert.equal(privileged([0x0f, 0x0b]), false, 'ud2');
        assert.equal(privileged([0x90]), false, 'nop');
        assert.equal(privileged([0x48, 0x0f, 0x22, 0xc0]), false, 'dec eax, then another');
        const long = (/** @type {number[]} */ code)=>privilegedAt(at(code), 0x401000, true);
        assert.equal(long([0x48, 0x0f, 0x22, 0xc0]), true, 'mov cr0, rax with REX.W');
        assert.equal(long([0xfb]), true, 'sti');
        assert.equal(long([0x48, 0x90]), false, 'nop with REX.W');
    });

test('a fault on a privileged instruction is STATUS_PRIVILEGED_INSTRUCTION, not an illegal one',
    async()=>{
        /** @type {string[]} */
        const said = [];
        const seh = createSeh(/** @type {any} */ ({
            guest: codeAt([0x6f]), isMapped: ()=>true, writable: ()=>true, teb: ()=>0,
            registers: ()=>({ ...registers }), answerWith: (/** @type {number} */ value)=>value,
            callGuest: async()=>assert.fail('no handler runs'),
            trace: (/** @type {string} */ text)=>said.push(text),
        }));
        await seh.onFault({ vector: 6, eip: 0x401000, errorCode: null }, registers);
        assert.ok(said.some(line=>line.startsWith('exception 0xc0000096')), said.join(' / '));
    });
