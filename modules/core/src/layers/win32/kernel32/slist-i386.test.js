/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The interlocked lists' i386 (`slist-i386.js`) against their handlers (`slist.js`), call by call
 * over seeded lists, the header at a multiple of 8 and at 4 past one: the answer, every byte of
 * the header and the entries, and what a callee owes its caller.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { createSListFunctions } from './slist.js';
import { SLIST_I386 } from './slist-i386.js';
import { CODE, HALT, KEPT, random } from '../../../../scripts/guest-code/equivalence.mjs';
import { createTestMachine } from '../../../../../cork/src/testing/machine.js';

const DATA = 0x10000;
const SPAN = 0x200;
const STACK = 0x7fff0;
const ENTRIES = 12;
const NAMES = /** @type {(keyof typeof SLIST_I386)[]} */ (Object.keys(SLIST_I386));

for (const past of [0, 4])
{
    test(`each call answers and writes as its handler, its header at ${past} past 8`, ()=>{
        const next = random(5 + past);
        const header = DATA + past;
        const entryAt = (/** @type {number} */ index)=>DATA + 0x20 + index * 12;
        const m = createTestMachine();
        m.write(HALT, [0xf4]);
        NAMES.forEach((name, i)=>m.write(CODE + i * 0x100, Array.from(SLIST_I386[name])));
        const bytes = new Uint8Array(DATA + SPAN);
        for (let i = DATA; i < bytes.length; i++)
        {
            bytes[i] = next();
        }
        m.write(DATA, Array.from(bytes.subarray(DATA)));
        const fns = /** @type {any} */ (createSListFunctions({ guest: guestOver(bytes) }));
        const handlers = /** @type {Record<string, any>} */ ({ ...fns,
            ...fns.InterlockedPushEntrySList.natives });
        let free = Array.from({ length: ENTRIES }, (_, i)=>entryAt(i));
        const made = /** @type {Record<string, number>} */ ({});
        /** @param {keyof typeof SLIST_I386} name @param {number[]} args */
        const call = (name, ...args)=>{
            made[name] = (made[name] ?? 0) + 1;
            const answer = handlers[name].handler(args);
            // The one __fastcall: its first two arguments in ECX and EDX.
            const [ecx, edx, ...stack] = name === 'RtlInterlockedPushListSList' ? args
                : [0xc5c5c5c5, 0xd5d5d5d5, ...args];
            [HALT, ...stack].forEach((word, i)=>m.writeU32(STACK + i * 4, word >>> 0));
            Object.entries({ eax: 0xa5a5a5a5, ecx, edx, esp: STACK, ...KEPT }).forEach(
                ([reg, value])=>m.setReg(reg, value >>> 0));
            m.runProgram(CODE + NAMES.indexOf(name) * 0x100);
            assert.equal(m.eip(), HALT + 1, `${name} returns`);
            assert.equal(m.reg('eax') >>> 0, answer, `${name}(${args.map(a=>a.toString(16))})`);
            assert.equal(m.reg('esp') >>> 0, STACK + 4 + stack.length * 4, `${name} pops them`);
            Object.entries(KEPT).forEach(([reg, value])=>
                assert.equal(m.reg(reg) >>> 0, value, `${name} keeps ${reg}`));
            assert.deepEqual(Buffer.from(m.read(DATA, SPAN)), Buffer.from(bytes.subarray(DATA)),
                name);
            return answer;
        };
        const view = new DataView(bytes.buffer);
        fns.InitializeSListHead.handler([header]);
        m.write(header, new Array(8).fill(0));
        const lists = /** @type {const} */ (['RtlInterlockedPushListSList',
            'RtlInterlockedPushListSListEx']);
        for (let i = 0; i < 1500; i++)
        {
            const kind = next() % 8;
            if (kind < 3 && free.length > 0)
            {
                const [entry] = free.splice(next() % free.length, 1);
                call('InterlockedPushEntrySList', header, entry);
            }
            else if (kind === 3 && free.length > 2)
            {
                // A chain the caller linked; its count is taken as given, a WORD's worth.
                const [first, last] = free.splice(0, 2);
                view.setUint32(first, last, true);
                m.writeU32(first, last);
                call(lists[next() % 2], header, first, last, [2, 2, 0x10002][next() % 3]);
            }
            else if (kind < 7)
            {
                const popped = call('InterlockedPopEntrySList', header);
                free.push(...popped ? [popped] : []);
            }
            else if (next() % 4 === 0)
            {
                for (let at = call('InterlockedFlushSList', header); at !== 0;
                    at = view.getUint32(at, true))
                {
                    free.push(at);
                }
            }
            call('QueryDepthSList', header);
            assert.equal(new Set(free).size, free.length, 'no entry comes off twice');
            assert.equal(view.getUint16(header + 4, true), ENTRIES - free.length);
        }
        // A depth at either end stays its own word: the sequence takes no carry of it.
        call('InterlockedFlushSList', header);
        free = [entryAt(0), entryAt(1)];
        call('RtlInterlockedPushListSListEx', header, free[0], free[0], 0xffff);
        call('InterlockedPushEntrySList', header, free[1]);
        call('InterlockedPopEntrySList', header);
        NAMES.forEach(name=>assert.ok(made[name] > 0, `${name} was called`));
        assert.ok(made.InterlockedPopEntrySList > 300 && made.InterlockedFlushSList > 20);
    });
}
