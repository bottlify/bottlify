/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The guest code of critical sections and SRW locks at both widths, run on cork's
 * test machines over every state a lock's word has while others wait for it: what it
 * leaves in the lock, what it answers, and which of the host's calls it makes, held
 * to what the host's own half does with the same lock.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestMachine } from '../../../../../cork/src/testing/machine.js';
import {
    CODE_64, STACK_64, callLong, longMachine,
} from '../../../../scripts/guest-code/long.mjs';
import { linkedAt } from '../../../system/x86.js';
import { guestOver } from '../common/guest.fixture.js';
import { createCriticalSections } from './critical.js';
import { COUNTERS, LOCK, SRW, CRITICAL_SECTION, sectionCode, srwCode } from './lock-code.js';
import { createSlimSync } from './slimsync.js';

const CODE_32 = 0x10000;
const STACK_32 = 0x7fff0;
const BACK = 0x20f00;
const TRAPS = 0x20e00;
const AT = 0x30000;
const COUNTERS_AT = 0x31000;
const ME = 7;

/** @param {number} value @returns {number[]} */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/**
 * @typedef {{ stopped: () => number, call: { lock: number, again: number },
 *     answer: (eax: number) => void, eax: () => number,
 *     read: (address: number) => number }} Stopped
 */

/**
 * The routine called over a lock laid out by `fields`, each call of the host noted
 * and answered by `again`, whether the caller said it lost: 0 to the first wait, 1
 * to the next.
 *
 * @param {boolean} long
 * @param {import('../../../system/x86.js').Routine} routine
 * @param {[number, number][]} fields  offset and dword
 */
function run(long, routine, fields){
    const names = [...new Set(routine.jumps.map(jump=>jump.trap))];
    const targets = Object.fromEntries(names.map((name, i)=>[name, TRAPS + i * 8]));
    const m = /** @type {any} */ (long ? longMachine() : createTestMachine());
    const at = long ? CODE_64 : CODE_32;
    m.write(at, linkedAt(routine, at, targets));
    names.forEach((_, i)=>m.write(TRAPS + i * 8, [0xf4]));
    m.write(BACK, [0xf4]);
    m.write(long ? 0x48 : 0x24, u32(ME));
    fields.forEach(([offset, value])=>m.write(AT + offset, u32(value)));
    /** @param {number} address */
    const read = address=>{
        const bytes = long ? m.read(address, 4)
            : [0, 1, 2, 3].map(i=>m.readU32(address) >>> i * 8 & 0xff);
        return bytes[0] | bytes[1] << 8 | bytes[2] << 16 | bytes[3] << 24;
    };
    /** @type {{ trap: string, again: number }[]} */
    const calls = [];
    const done = (/** @type {number} */ eax)=>({ calls, eax, read });
    if (long)
    {
        let ran = callLong(m, at, { args: [BigInt(AT)], returnTo: BACK });
        for (let step = 0; step < 8 && ran.halted; step++)
        {
            const stopped = m.rip() - 1;
            const rsp = Number(m.reg('rsp'));
            if (stopped === BACK)
            {
                assert.equal(rsp, STACK_64 + 8, 'past its return address');
                return done(Number(m.reg('rax') & 0xffffffffn));
            }
            assert.equal(Number(m.reg('rcx')), AT, 'the lock');
            const again = Number(m.reg('rdx') & 0xffffffffn);
            calls.push({ trap: names[(stopped - TRAPS) / 8], again });
            ran = m.call(Number(m.quad(rsp)), { rax: BigInt(again), rcx: 0xdeadn, rdx: 0xdeadn,
                rsp: BigInt(rsp + 8) });
        }
        return assert.fail('the routine did not return');
    }
    m.writeU32(STACK_32, BACK);
    m.writeU32(STACK_32 + 4, AT);
    m.setReg('esp', STACK_32);
    for (let step = 0, from = at; step < 8; step++)
    {
        assert.equal(m.runProgram(from).kind, 3, 'a halt');
        const stopped = m.eip() - 1;
        const esp = m.reg('esp');
        if (stopped === BACK)
        {
            assert.equal(esp, STACK_32 + 8, 'stdcall: its argument');
            return done(m.reg('eax'));
        }
        const trap = names[(stopped - TRAPS) / 8];
        assert.equal(m.readU32(esp + 4), AT, 'the lock');
        const waits = trap.startsWith('wait');
        const again = waits ? m.readU32(esp + 8) : 0;
        calls.push({ trap, again });
        m.setReg('eax', again);
        m.setReg('ecx', 0xdead);
        m.setReg('edx', 0xdead);
        from = m.readU32(esp);
        m.setReg('esp', esp + (waits ? 12 : 8));
    }
    return assert.fail('the routine did not return');
}

/** @param {{ calls: { trap: string }[] }} ran */
const called = ran=>ran.calls.map(({ trap })=>trap);

for (const long of [false, true])
{
    const bits = long ? 64 : 32;
    const cs = CRITICAL_SECTION.at(long ? 8 : 4);

    test(`a section others wait for is entered, tried and left as the host does it (${bits} bits)`,
        ()=>{
            const code = sectionCode(long, COUNTERS_AT);
            // Held or free, nobody to three waiting, one more on its way or none.
            for (const word of [0, 1, 2, 3].flatMap(waiting=>[0, 1, 2, 3].map(low=>
                (LOCK.WAITER * (waiting + 1)) | low)))
            {
                const free = (word & LOCK.FREE) !== 0;
                for (const name of /** @type {const} */ (['enter', 'tryEnter', 'leave']))
                {
                    if (name === 'leave' && free)
                    {
                        continue;
                    }
                    const fields = /** @type {[number, number][]} */ ([[cs.LockCount, word],
                        [cs.RecursionCount, free ? 0 : 1], [cs.OwningThread, free ? 0 : ME]]);
                    const ran = run(long, code[name], fields);
                    const what = `${name} over ${word}`;

                    const bytes = new Uint8Array(0x40000);
                    const guest = guestOver(bytes);
                    fields.forEach(([offset, value])=>guest.set32(AT + offset, value));
                    const host = createCriticalSections({ guest, allocate: ()=>COUNTERS_AT,
                        pointerSize: long ? 8 : 4, currentThread: ()=>({ id: ME }), now: ()=>0,
                        block: ()=>assert.fail(what), wake: ()=>assert.fail(what),
                        park: ()=>assert.fail(what) });
                    /** @type {string[]} */
                    const wakes = [];
                    host.wake = ()=>wakes.push('wake');
                    const answer = host[name](AT);
                    for (const at of [AT + cs.LockCount, AT + cs.RecursionCount,
                        AT + cs.OwningThread, COUNTERS_AT + COUNTERS.ENTERED,
                        COUNTERS_AT + COUNTERS.LEFT])
                    {
                        assert.equal(ran.read(at), guest.i32(at), `${what}: 0x${at.toString(16)}`);
                    }
                    assert.deepEqual(called(ran), wakes, what);
                    if (name === 'tryEnter')
                    {
                        assert.equal(ran.eax, answer, what);
                    }
                }
            }
        });

    test(`a section another holds is waited for until it is the caller's (${bits} bits)`, ()=>{
        const code = sectionCode(long, COUNTERS_AT);
        const theirs = /** @type {[number, number][]} */ ([[cs.LockCount, -6],
            [cs.RecursionCount, 1], [cs.OwningThread, 99]]);
        const waited = run(long, code.enter, theirs);
        assert.deepEqual(waited.calls, [{ trap: 'wait', again: 0 }, { trap: 'wait', again: 1 }]);
        assert.equal(waited.read(AT + cs.LockCount), -6, 'the word is the host\'s to change');
        assert.equal(waited.read(COUNTERS_AT + COUNTERS.ENTERED), 1, 'one entry');
        const tried = run(long, code.tryEnter, theirs);
        assert.deepEqual([tried.eax, tried.calls], [0, []]);
    });

    test(`an SRW lock others wait for is taken, let go of and woken for (${bits} bits)`, ()=>{
        const code = srwCode(long);
        for (const flags of [0, SRW.WAITING, SRW.WAKING, SRW.WAITING | SRW.WAKING])
        {
            const waited = (flags & SRW.WAITING) !== 0;
            const owed = flags === SRW.WAITING ? ['wake'] : [];
            const writer = SRW.HELD | flags;
            const readers = (/** @type {number} */ n)=>SRW.HELD | n * SRW.SHARED | flags;
            const exclusively = ['waitExclusive', 'waitExclusive'];
            const shared = ['waitShared', 'waitShared'];
            /** The word before, the routine, the word after, what it called, what a try said. */
            const cases = /** @type {[number, keyof typeof code, number, string[], number?][]} */ ([
                [flags, 'acquireExclusive', writer, []], [flags, 'acquireShared', readers(1), []],
                [flags, 'tryExclusive', writer, [], 1], [flags, 'tryShared', readers(1), [], 1],
                [writer, 'acquireExclusive', writer, exclusively],
                [writer, 'acquireShared', writer, shared],
                [writer, 'tryExclusive', writer, [], 0], [writer, 'tryShared', writer, [], 0],
                [writer, 'releaseExclusive', flags, owed],
                [readers(1), 'acquireExclusive', readers(1), exclusively],
                [readers(1), 'tryExclusive', readers(1), [], 0],
                [readers(1), 'acquireShared', readers(waited ? 1 : 2), waited ? shared : []],
                [readers(1), 'tryShared', readers(waited ? 1 : 2), [], waited ? 0 : 1],
                [readers(1), 'releaseShared', flags, owed],
                [readers(2), 'releaseShared', readers(1), []],
                [readers(3), 'releaseShared', readers(2), []],
                // Let go of as what it is not: the host's to answer.
                [readers(1), 'releaseExclusive', readers(1), ['releaseExclusive']],
                [writer, 'releaseShared', writer, ['releaseShared']]]);
            for (const [before, name, after, calls, answer] of cases)
            {
                const what = `${name} over 0x${before.toString(16)}`;
                const ran = run(long, code[name], [[0, before]]);
                assert.equal(ran.read(AT), after, what);
                assert.deepEqual(called(ran), calls, what);
                if (answer !== undefined)
                {
                    assert.equal(ran.eax, answer, what);
                }
                if (calls.length === 0)
                {
                    assert.deepEqual(hostOver(before, name), [after, answer ?? 0],
                        `the host: ${what}`);
                }
            }
        }
    });
}

/**
 * What the host's half makes of the same word: the word after, and a try's answer.
 *
 * @param {number} before @param {string} name
 */
function hostOver(before, name){
    const bytes = new Uint8Array(0x40000);
    const guest = guestOver(bytes);
    guest.set32(AT, before);
    const fns = /** @type {Record<string, any>} */ (createSlimSync(/** @type {any} */ ({ guest,
        kernel: { onTimeout: ()=>{} }, currentThread: ()=>({ id: ME }) }), ()=>0));
    const exported = name.replace(/^(try|acquire|release)(.*)$/, (_, verb, how)=>
        `${{ try: 'TryAcquire', acquire: 'Acquire', release: 'Release' }[/** @type {'try'} */ (verb)]}`
            + `SRWLock${how}`);
    const answer = fns[exported].handler([AT]);
    return [guest.u32(AT), name.startsWith('try') ? answer : 0];
}
