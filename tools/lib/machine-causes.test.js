/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { causesOf } from './machine-causes.mjs';

const WHERE = { state: new Set([0, 8, 0x18, 0x130, 0x300]), flags: 0x10000, end: 0xffc,
    frames: 0x620000 };
/** @param {[string, string][]} told  each instruction and its cause */
const holds = told=>assert.deepEqual(causesOf(told.map(([code])=>code), WHERE),
    told.map(([, cause])=>cause));

test('a function\'s entry: the state block\'s fields, those parked, and those the code uses', ()=>{
    holds([
        ['mov r11,QWORD PTR [r8+r12*1+0x18]', 'state block'],
        ['vmovdqu xmm0,XMMWORD PTR [r8+r12*1+0x130]', 'state block'],
        ['mov QWORD PTR [rbp-0x148],r11', 'state parked on the stack'],
        ['mov rcx,QWORD PTR [r8+r12*1]', 'state block'],
        ['mov edx,DWORD PTR [r8+r12*1+0xffc]', 'look: run\'s end'],
        ['mov QWORD PTR [rbp-0x20],rax', 'stack slots'],
    ]);
    holds([
        ['mov rdi,QWORD PTR [rbp-0x178]', 'state parked on the stack'],
        ['mov QWORD PTR [rax+r12*1+0x18],rdi', 'state block'],
    ]);
});

test('an access: its address, its looks, and the memory itself', ()=>{
    holds([
        ['lea ecx,[r9+0xc]', 'address of an access'],
        ['vmovss xmm1,DWORD PTR [r15+rcx*1]', 'guest memory'],
        ['lea r11,[rsi-0xffe0]', 'look: run\'s end'],
        ['cmp r9,r11', 'look: run\'s end'],
        ['jbe 0x4ecf12', 'look: run\'s end'],
        ['mov rax,QWORD PTR [rdi+rsi*1+0x8000000]', 'guest memory'],
        ['test dil,0xf', 'look: alignment'],
        ['jne 0x4ec7a0', 'look: alignment'],
        ['shr r12d,0xc', 'look: page flags'],
        ['movzx r11d,WORD PTR [r11+r12*1+0x10000]', 'look: page flags'],
        ['mov eax,ebx', 'registers moved'],
        ['lea edx,[rbx+0x1]', 'arithmetic'],
        ['test r11d,0x81818181', 'look: page flags'],
        ['jne 0x4ec7a0', 'look: page flags'],
        ['cmp eax,ebx', 'compares and branches'],
        ['jbe 0x10', 'compares and branches'],
        ['mov rax,rbx', 'registers moved'],
        ['vaddss xmm0,xmm0,xmm1', 'vectors and floats'],
        ['sub rax,0x18', 'arithmetic'],
    ]);
});

test('a look for a frame, the way of a marked one, and the delta it gives', ()=>{
    holds([
        ['mov r14,rax', 'registers moved'],
        ['shr r14,0xe', 'look: frame'],
        ['mov r14d,r14d', 'look: frame'],
        ['and r14d,0x7fffc', 'look: frame'],
        ['mov r14d,DWORD PTR [rdi+r14*1+0x620000]', 'look: frame'],
        ['test r14b,0x3', 'look: frame'],
        ['je 0x4ec7a0', 'look: frame'],
    ]);
    holds([
        ['mov r9,rax', 'look: marked frame'],
        ['shl r9d,0x10', 'look: marked frame'],
        ['cmp r9d,0xfff80000', 'look: marked frame'],
        ['seta r9b', 'look: marked frame'],
        ['test r14b,0x1', 'look: marked frame'],
        ['jne 0x4ec7a0', 'look: marked frame'],
    ]);
    holds([
        ['add r14d,eax', 'frame\'s delta'],
        ['mov rax,QWORD PTR [rdi+r14*1]', 'guest memory'],
        ['add rcx,rdx', 'arithmetic'],
        ['cmp rcx,0xfffffffff', 'compares and branches'],
    ]);
});
