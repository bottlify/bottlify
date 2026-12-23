/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The interlocked lists' x86-64 (`slist-long.js`) against their handlers
 * (`slist.js`), call by call over seeded lists: the answer, every byte of the
 * header and the entries, and the registers a callee keeps.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { createSListFunctions } from './slist.js';
import { SLIST_LONG } from './slist-long.js';
import { random } from '../../../../scripts/guest-code/equivalence.mjs';
import { CODE_64, KEPT_64, STACK_64, argumentOf, callLong, longMachine }
    from '../../../../scripts/guest-code/long.mjs';

const RETURN = 0x0f00;
const DATA = 0x10000;
const SPAN = 0x400;
const ENTRIES = 12;
/** Entries lie 32 bytes apart past the header. @param {number} index */
const entryAt = index=>DATA + 0x40 + index * 32;

test('each call answers and writes at 64 bits as its handler, over entries of any bytes', ()=>{
    const next = random(3);
    const m = longMachine();
    m.write(RETURN, [0xf4]);
    const names = /** @type {(keyof typeof SLIST_LONG)[]} */ (Object.keys(SLIST_LONG));
    names.forEach((name, i)=>m.write(CODE_64 + i * 0x100, SLIST_LONG[name]));
    const bytes = new Uint8Array(DATA + SPAN);
    for (let i = DATA; i < bytes.length; i++)
    {
        bytes[i] = next();
    }
    m.write(DATA, bytes.subarray(DATA));
    const fns = /** @type {any} */ (createSListFunctions({ guest: guestOver(bytes, 8),
        pointerSize: 8, allocate: ()=>0 }));
    const handlers = /** @type {Record<string, any>} */ ({ ...fns,
        ...fns.InterlockedPushEntrySList.natives });
    /** Entries on no list, and how often each call was made. */
    let free = Array.from({ length: ENTRIES }, (_, i)=>entryAt(i));
    const made = /** @type {Record<string, number>} */ ({});
    /** @param {keyof typeof SLIST_LONG} name @param {number[]} args */
    const call = (name, ...args)=>{
        made[name] = (made[name] ?? 0) + 1;
        const answer = handlers[name].handler(args);
        const { entry, halted } = callLong(m, CODE_64 + names.indexOf(name) * 0x100, {
            args: args.map((value, i)=>(name.endsWith('Ex') && i === 3 ? argumentOf(value, i)
                : BigInt(value))), returnTo: RETURN });
        assert.ok(halted && m.rip() === RETURN + 1, `${name} returns`);
        if (name !== 'InitializeSListHead')
        {
            assert.equal(m.reg('rax'), BigInt(answer), `${name}(${args.map(a=>a.toString(16))})`);
        }
        assert.equal(m.reg('rsp'), BigInt(STACK_64 + 8));
        KEPT_64.forEach(kept=>assert.equal(m.reg(kept), entry[kept], `${name} keeps ${kept}`));
        assert.deepEqual(Buffer.from(m.read(DATA, SPAN)), Buffer.from(bytes.subarray(DATA)), name);
        return answer;
    };
    const view = new DataView(bytes.buffer);
    call('InitializeSListHead', DATA);
    for (let i = 0; i < 1500; i++)
    {
        const kind = next() % 8;
        if (kind < 3 && free.length > 0)
        {
            const [entry] = free.splice(next() % free.length, 1);
            call('InterlockedPushEntrySList', DATA, entry);
        }
        else if (kind === 3 && free.length > 2)
        {
            // A chain the caller linked; its count is taken as given, a WORD's worth.
            const [first, last] = free.splice(0, 2);
            view.setBigUint64(first, BigInt(last), true);
            m.setQuad(first, BigInt(last));
            call('RtlInterlockedPushListSListEx', DATA, first, last, [2, 2, 0x10002][next() % 3]);
        }
        else if (kind < 7)
        {
            const popped = call('InterlockedPopEntrySList', DATA);
            free.push(...popped ? [popped] : []);
        }
        else if (next() % 4 === 0)
        {
            for (let at = call('InterlockedFlushSList', DATA); at !== 0;
                at = Number(view.getBigUint64(at, true)))
            {
                free.push(at);
            }
        }
        call('QueryDepthSList', DATA);
        assert.equal(new Set(free).size, free.length, 'no entry comes off twice');
        assert.equal(view.getUint16(DATA, true), ENTRIES - free.length, 'the depth counts them');
    }
    // A depth at its end carries into the sequence, at both alike.
    call('InterlockedFlushSList', DATA);
    free = [entryAt(0), entryAt(1)];
    call('RtlInterlockedPushListSListEx', DATA, free[0], free[0], 0xffff);
    call('InterlockedPushEntrySList', DATA, free[1]);
    names.forEach(name=>assert.ok(made[name] > 0, `${name} was called`));
    assert.ok(made.InterlockedPopEntrySList > 300 && made.InterlockedFlushSList > 20);
});
