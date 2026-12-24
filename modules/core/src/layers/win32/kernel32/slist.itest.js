/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The interlocked lists in whole programs of both widths: an entry's Next is
 * written as wide as a pointer, and threads on several executors taking
 * entries off one list and putting them back lose none and count them right.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, held, run, widthProgram } from '../../../../../../tools/fixtures/width-program.mjs';

const FOREVER = 0xffffffff;
const CROSSED = /SList/;
/** @param {number[]} answers */
const folded = answers=>answers.reduce((sum, one)=>(Math.imul(sum, 31) + one) >>> 0, 0);

test('a 64-bit program pushes a chain by either of ntdll\'s names, whose arguments are the same',
    { timeout: 60_000 }, async()=>{
        const executable = widthProgram(64, {
            imports: { 'KERNEL32.dll': ['InitializeSListHead', 'InterlockedPopEntrySList',
                'QueryDepthSList', 'ExitProcess'],
            'ntdll.dll': ['RtlInterlockedPushListSList', 'RtlInterlockedPushListSListEx'] },
            data: { head: 32, one: 16, two: 16, first: 8, wanted: 8 },
        }, w=>{
            w.call('InitializeSListHead', [at('head')]);
            w.call('RtlInterlockedPushListSList', [at('head'), at('one'), at('one'), 1]);
            w.fold();
            w.call('RtlInterlockedPushListSListEx', [at('head'), at('two'), at('two'), 1]);
            w.keep('first');
            w.address('one');
            w.keep('wanted');
            w.foldSame('first', 'wanted');
            w.call('QueryDepthSList', [at('head')]);
            w.fold();
            w.call('InterlockedPopEntrySList', [at('head')]);
            w.keep('first');
            w.address('two');
            w.keep('wanted');
            w.foldSame('first', 'wanted');
            w.exit();
        });
        const { code, calls } = await run(executable, CROSSED);
        assert.equal(code, folded([0, 1, 2, 1]));
        assert.equal(calls, 1, 'InitializeSListHead alone');
    });

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`an entry's Next is a whole pointer whatever the entry held, at ${bits} bits`,
        { timeout: 60_000 }, async()=>{
            const DIRTY = 0x5a5a5a5a;
            const executable = widthProgram(bits, {
                imports: { 'KERNEL32.dll': ['InitializeSListHead', 'InterlockedPushEntrySList',
                    'InterlockedPopEntrySList', 'InterlockedFlushSList', 'QueryDepthSList',
                    'ExitProcess'] },
                data: { head: 32, one: 16, two: 16, first: 8, wanted: 8 },
            }, w=>{
                for (const [name, offset] of /** @type {[string, number][]} */ ([['head', 0],
                    ['head', 4], ['head', 8], ['head', 12], ['one', 0], ['one', 4], ['two', 0],
                    ['two', 4]]))
                {
                    w.store(name, offset, DIRTY);
                }
                w.call('InitializeSListHead', [at('head')]);
                w.call('InterlockedPushEntrySList', [at('head'), at('one')]);
                w.fold();
                w.call('InterlockedPushEntrySList', [at('head'), at('two')]);
                w.keep('first');
                w.address('one');
                w.keep('wanted');
                w.foldSame('first', 'wanted');
                w.foldSame('two', 'wanted');
                w.foldWord('one', 0);
                w.foldWord('one', 4);
                w.foldWord('two', 4);
                w.call('QueryDepthSList', [at('head')]);
                w.fold();
                w.call('InterlockedPopEntrySList', [at('head')]);
                w.call('InterlockedFlushSList', [at('head')]);
                w.keep('first');
                w.foldSame('first', 'wanted');
                w.call('InterlockedPopEntrySList', [at('head')]);
                w.fold();
                w.exit();
            });
            const { code, calls } = await run(executable, CROSSED);
            const upper = bits === 64 ? 0 : DIRTY;
            assert.equal(code, folded([0, 1, 1, 0, upper, upper, 2, 1, 0]));
            assert.equal(calls, bits === 64 ? 1 : 7, 'at 64 bits InitializeSListHead alone');
        });

    test(`threads on three executors take entries off one list and put them back, none lost, at`
        + ` ${bits} bits`, { timeout: 120_000 }, async()=>{
        const ROUNDS = bits === 64 ? 20_000 : 1000;
        const each = [0, 1, 2];
        const entries = Array.from({ length: 5 }, (_, i)=>`entry${i}`);
        const executable = widthProgram(bits, {
            imports: { 'KERNEL32.dll': ['InitializeSListHead', 'InterlockedPushEntrySList',
                'InterlockedPopEntrySList', 'QueryDepthSList', 'CreateThread',
                'WaitForSingleObject', 'ExitProcess'] },
            data: Object.fromEntries([['head', 32], ...entries.map(name=>[name, 16]),
                ...each.flatMap(i=>[[`mine${i}`, 8], [`left${i}`, 8], [`thread${i}`, 8]])]),
            routines: Object.fromEntries(each.map(i=>[`worker${i}`, { args: 1, body: w=>{
                w.label('round');
                w.call('InterlockedPopEntrySList', [at('head')]);
                w.keep(`mine${i}`);
                w.test();
                w.jump('jz', 'round');
                w.call('InterlockedPushEntrySList', [at('head'), held(`mine${i}`)]);
                w.add(`left${i}`, -1);
                w.jump('jnz', 'round');
            } }])),
        }, w=>{
            w.call('InitializeSListHead', [at('head')]);
            entries.forEach(name=>w.call('InterlockedPushEntrySList', [at('head'), at(name)]));
            for (const i of each)
            {
                w.store(`left${i}`, 0, ROUNDS);
                w.call('CreateThread', [0, 0, at(`worker${i}`), 0, 0, 0]);
                w.keep(`thread${i}`);
            }
            each.forEach(i=>w.call('WaitForSingleObject', [held(`thread${i}`), FOREVER]));
            w.call('QueryDepthSList', [at('head')]);
            w.fold();
            for (const name of [...entries, 'none'])
            {
                w.call('InterlockedPopEntrySList', [at('head')]);
                w.test();
                w.jump(name === 'none' ? 'jnz' : 'jz', 'lost');
            }
            w.call('QueryDepthSList', [at('head')]);
            w.fold();
            w.exit();
            w.label('lost');
            w.call('ExitProcess', [0xbad]);
        });
        const { code } = await run(executable, CROSSED, { cpu: { cores: 3 } });
        assert.equal(code, folded([entries.length, 0]));
    });
}
