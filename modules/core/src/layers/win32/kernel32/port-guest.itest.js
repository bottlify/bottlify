/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A completion port polled by the guest (`port-guest.js`) against the host's own at both widths:
 * seeded programs over two ports and an event, whose every answer, last error and out-parameter
 * folds into the exit code; the same with every call in the host (`win32.handleWords: false`)
 * ends alike. Calls of other objects on a port are told it is none of theirs.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    at, held, random, run, widthProgram,
} from '../../../../../../tools/fixtures/width-program.mjs';
import { HANDLE_SLOTS } from './port-guest.js';
import { EVENT_SLOTS } from './sync-guest.js';

const CROSSED = /!GetQueuedCompletionStatus$/;
const WAIT_TIMEOUT = 0x102;
const IN_HOST = { win32: { handleWords: false } };
const PORTS = ['port0', 'port1'];
const ALL = [...PORTS, 'event'];
const OPS = ['post', 'poll', 'poll', 'poll', 'poll', 'poll', 'wait', 'set', 'reset', 'read',
    'close', 'null', 'outless'];

/** @param {number} seed @param {number} count @param {32 | 64} bits */
function portProgram(seed, count, bits){
    const pick = random(seed);
    return widthProgram(bits, {
        imports: { 'KERNEL32.dll': ['CreateIoCompletionPort', 'PostQueuedCompletionStatus',
            'GetQueuedCompletionStatus', 'CreateEventA', 'WaitForSingleObject', 'SetEvent',
            'ResetEvent', 'ReadFile', 'CloseHandle', 'GetLastError', 'SetLastError',
            'ExitProcess'] },
        data: { ...Object.fromEntries(ALL.map(name=>[name, 8])), bytes: 8, key: 8, overlapped: 8,
            buffer: 16 },
    }, w=>{
        const create = (/** @type {string} */ name)=>{
            name === 'event' ? w.call('CreateEventA', [0, pick(2), pick(2), 0])
                : w.call('CreateIoCompletionPort', [-1, 0, 0, 0]);
            w.keep(name);
        };
        const outs = ()=>['bytes', 'key', 'overlapped'].forEach(name=>w.foldWord(name));
        ALL.forEach(create);
        for (let i = 0; i < count; i++)
        {
            const op = OPS[pick(OPS.length)];
            const name = pick(8) === 0 ? 'event' : PORTS[pick(2)];
            w.call('SetLastError', [7]);
            if (op === 'post')
            {
                w.call('PostQueuedCompletionStatus', [held(name), 1 + pick(900), pick(900),
                    pick(900)]);
            }
            else if (op === 'poll' || op === 'null')
            {
                w.call('GetQueuedCompletionStatus', [op === 'null' ? pick(5) : held(name),
                    at('bytes'), at('key'), at('overlapped'), pick(6) === 0 ? 1 : 0]);
            }
            else if (op === 'outless')
            {
                w.call('GetQueuedCompletionStatus', [held(name), pick(2) ? at('bytes') : 0,
                    pick(2) ? at('key') : 0, at('overlapped'), 0]);
            }
            else if (op === 'wait')
            {
                w.call('WaitForSingleObject', [held(name), 0]);
            }
            else if (op === 'read')
            {
                w.call('ReadFile', [held(name), at('buffer'), 1, at('bytes'), 0]);
            }
            else if (op === 'close')
            {
                w.call('CloseHandle', [held(name)]);
                w.fold();
                w.call('GetQueuedCompletionStatus', [held(name), at('bytes'), at('key'),
                    at('overlapped'), 0]);
                w.fold();
                create(name);
                continue;
            }
            else
            {
                w.call(op === 'set' ? 'SetEvent' : 'ResetEvent', [held(name)]);
            }
            w.fold();
            w.call('GetLastError');
            w.fold();
            outs();
        }
        w.exit();
    });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`seeded programs over ports answer alike at ${bits} bits`, { timeout: 300_000 },
        async()=>{
            const codes = new Set();
            for (const seed of [1, 2, 3, 4, 5, 6, 7, 8])
            {
                const program = portProgram(seed, 180, bits);
                const own = await run(program, CROSSED);
                const host = await run(program, CROSSED, IN_HOST);
                assert.equal(own.code, host.code, `seed ${seed}: the answers differ`);
                assert.ok(own.calls < host.calls, `seed ${seed}: ${own.calls} calls crossed`
                    + ` with the guest's answers, ${host.calls} without`);
                codes.add(own.code);
            }
            assert.equal(codes.size, 8);
        });
}

test('a handle past the table has no word, for a port as for an event', ()=>{
    assert.equal(HANDLE_SLOTS, EVENT_SLOTS);
});

/** A thread posts `posts` packets, each with its turn as the key, to one that polls for them with
 * no time to wait and folds the sum; then it polls the empty port `empty` times more.
 * @param {32 | 64} bits @param {number} posts @param {number} empty */
const polled = (bits, posts, empty)=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateIoCompletionPort', 'PostQueuedCompletionStatus',
        'GetQueuedCompletionStatus', 'CreateThread', 'GetLastError', 'ExitProcess'] },
    data: Object.fromEntries(['port', 'thread', 'bytes', 'key', 'overlapped', 'left', 'turn',
        'mine', 'wrong', 'more'].map(name=>[name, 8])),
    routines: { poster: { args: 1, body: w=>{
        w.store('left', 0, posts);
        w.label('post');
        w.add('turn', 1);
        w.call('PostQueuedCompletionStatus', [held('port'), 5, held('turn'), 0]);
        w.add('left', -1);
        w.jump('jnz', 'post');
    } } },
}, w=>{
    w.call('CreateIoCompletionPort', [-1, 0, 0, 0]);
    w.keep('port');
    w.call('CreateThread', [0, 0, at('poster'), 0, 0, 0]);
    w.keep('thread');
    w.store('more', 0, posts);
    const poll = ()=>w.call('GetQueuedCompletionStatus', [held('port'), at('bytes'), at('key'),
        at('overlapped'), 0]);
    w.label('poll');
    poll();
    w.test();
    w.jump('jz', 'poll');
    w.add('mine', 1);
    w.compareWords('key', 'mine');
    w.jump('jz', 'same');
    w.add('wrong', 1);
    w.label('same');
    w.add('more', -1);
    w.jump('jnz', 'poll');
    w.foldWord('wrong');
    w.store('more', 0, empty);
    w.label('empty');
    poll();
    w.add('more', -1);
    w.jump('jnz', 'empty');
    w.call('GetLastError');
    w.fold();
    w.foldWord('key');
    w.exit();
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`packets of another executor are all seen by polls, in their order, at ${bits} bits`,
        { timeout: 120_000 }, async()=>{
            for (const cores of [1, 2])
            {
                const own = await run(polled(bits, 300, 1000), CROSSED, { cpu: { cores } });
                assert.equal(own.code, Math.imul(WAIT_TIMEOUT, 31), `${cores} executors`);
                // Each packet is taken in the host, and a poll that met one on its way.
                assert.ok(own.calls < 300 * 4, `${cores} executors: ${own.calls} polls crossed`);
            }
        });
}
