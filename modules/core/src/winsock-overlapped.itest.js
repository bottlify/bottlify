/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An overlapped operation on a socket ends when what it waits for happens, whatever else waits on
 * the same socket: the send that brings its bytes completes it, so a timed wait behind that send
 * never passes first. Both widths, on one executor and on the second; the program says each answer.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */

const [AF_INET, SOCK_STREAM, IPPROTO_TCP] = [2, 1, 6];
const [FIONBIO, IOCTL_AFD_POLL, AFD_POLL_READ, AFD_POLL_WRITE] = [0x8004667e, 0x12024, 1, 4];
const [WSA_IO_PENDING, WAIT_OBJECT_0, WAIT_TIMEOUT] = [997, 0, 258];
const FD_READ = 1;
const POLLRDNORM = 0x100;
const [ERROR_OPERATION_ABORTED, STATUS_CANCELLED] = [995, 0xc0000120];
const WAIT_MS = 200;
const A = 97;

const IMPORTS = {
    'KERNEL32.dll': ['ExitProcess', 'CreateEventA', 'WaitForSingleObject', 'GetOverlappedResult',
        'CreateIoCompletionPort', 'GetQueuedCompletionStatus', 'GetCurrentProcessId',
        'GetLastError'],
    'WS2_32.dll': ['WSAStartup', 'socket', 'bind', 'listen', 'connect', 'accept', 'send', 'recv',
        'ioctlsocket', 'WSARecv', 'WSASend', 'WSAEventSelect', 'WSAGetLastError', 'WSAPoll',
        'WSADuplicateSocketA', 'WSASocketA', 'closesocket'],
    'ntdll.dll': ['NtDeviceIoControlFile'],
};

const DATA = {
    wsa: 512, address: [AF_INET, 0, 0x1f, 0x90, 127, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0],
    listener: 8, client: 8, server: 8, port: 8, key: 8, which: 8, count: 8, flags: 8, one: 8,
    events: 8, first: 32, firstEvent: 8, firstBytes: 16, firstBuffer: 16, second: 32,
    secondEvent: 8, secondBytes: 16, secondBuffer: 16, block: 16, poll: 64,
    sent: [A, A + 1, 0, 0], polled: 16, process: 8, copy: 8, description: 372,
    big: 0x30000, bigBuffer: 16,
};

/** The two ends of a connection, `server` accepted. @param {Writer} w */
const connect = w=>{
    w.call('WSAStartup', [0x202, at('wsa')]);
    w.call('socket', [AF_INET, SOCK_STREAM, IPPROTO_TCP]);
    w.keep('listener');
    w.call('bind', [held('listener'), at('address'), 16]);
    w.call('listen', [held('listener'), 2]);
    w.call('socket', [AF_INET, SOCK_STREAM, IPPROTO_TCP]);
    w.keep('client');
    w.call('connect', [held('client'), at('address'), 16]);
    w.call('accept', [held('listener'), 0, 0]);
    w.keep('server');
};

/** An OVERLAPPED with an event of its own, and a WSABUF of `length` at `bytes`.
 * @param {Writer} w @param {string} name */
const prepare = (w, name, bytes = `${name}Bytes`, buffer = `${name}Buffer`, length = 1)=>{
    w.call('CreateEventA', [0, 1, 0, 0]);
    w.keep(`${name}Event`);
    w.keep(name, w.long ? 24 : 16);
    w.store(buffer, 0, length);
    w.address(bytes);
    w.keep(buffer, w.long ? 8 : 4);
};

/** @param {Writer} w @param {string} name */
const receive = (w, name)=>{
    prepare(w, name);
    w.call('WSARecv', [held('server'), at(`${name}Buffer`), 1, 0, at('flags'), at(name), 0]);
    w.call('WSAGetLastError');
    w.fold();
};

/** IOCTL_AFD_POLL on the server's end, its answer not this gate's. @param {Writer} w */
const poll = (w, flags = AFD_POLL_READ)=>{
    const size = w.long ? 32 : 28;
    w.store('poll', 0, 0xffffffff);
    w.store('poll', 4, 0x7fffffff);
    w.store('poll', 8, 1);
    w.load('server');
    w.keep('poll', 16);
    w.store('poll', w.long ? 24 : 20, flags);
    w.call('NtDeviceIoControlFile', [held('server'), 0, 0, 0, at('block'), IOCTL_AFD_POLL,
        at('poll'), size, at('poll'), size]);
};

/** The wait for it, its answer and its count. @param {Writer} w @param {string} name */
const ended = (w, name)=>{
    w.call('WaitForSingleObject', [held(`${name}Event`), WAIT_MS]);
    w.fold();
    w.call('GetOverlappedResult', [held('server'), at(name), at('count'), 0]);
    w.fold();
    w.foldWord('count');
};

/** @param {Writer} w @param {number} count */
const send = (w, count)=>{
    w.call('send', [held('client'), at('sent'), count, 0]);
    w.fold();
};

/** What each program does, and the answers it folds in their order.
 * @type {Record<string, { run: (w: Writer) => void, says: number[] }>} */
const CASES = {
    'a receive': {
        run: w=>{
            receive(w, 'first');
            send(w, 1);
            ended(w, 'first');
            w.foldWord('firstBytes');
        },
        says: [WSA_IO_PENDING, 1, WAIT_OBJECT_0, 1, 1, A],
    },
    'a receive beside a poll asked before it': {
        run: w=>{
            poll(w);
            receive(w, 'first');
            send(w, 1);
            ended(w, 'first');
            w.foldWord('firstBytes');
        },
        says: [WSA_IO_PENDING, 1, WAIT_OBJECT_0, 1, 1, A],
    },
    'a receive beside a poll asked after it, for writing too': {
        run: w=>{
            receive(w, 'first');
            poll(w, AFD_POLL_READ | AFD_POLL_WRITE);
            send(w, 1);
            ended(w, 'first');
            w.foldWord('firstBytes');
        },
        says: [WSA_IO_PENDING, 1, WAIT_OBJECT_0, 1, 1, A],
    },
    'two receives, in the order they were asked': {
        run: w=>{
            receive(w, 'first');
            receive(w, 'second');
            send(w, 2);
            ended(w, 'first');
            ended(w, 'second');
            w.foldWord('firstBytes');
            w.foldWord('secondBytes');
        },
        says: [WSA_IO_PENDING, WSA_IO_PENDING, 2, WAIT_OBJECT_0, 1, 1, WAIT_OBJECT_0, 1, 1,
            A, A + 1],
    },
    'two receives and bytes for one': {
        run: w=>{
            receive(w, 'first');
            receive(w, 'second');
            send(w, 1);
            ended(w, 'first');
            w.call('WaitForSingleObject', [held('secondEvent'), 0]);
            w.fold();
            send(w, 1);
            ended(w, 'second');
        },
        says: [WSA_IO_PENDING, WSA_IO_PENDING, 1, WAIT_OBJECT_0, 1, 1, WAIT_TIMEOUT, 1,
            WAIT_OBJECT_0, 1, 1],
    },
    'a receive on a socket that selects its events too': {
        run: w=>{
            w.call('CreateEventA', [0, 1, 0, 0]);
            w.keep('events');
            w.call('WSAEventSelect', [held('server'), held('events'), FD_READ]);
            w.fold();
            receive(w, 'first');
            send(w, 1);
            ended(w, 'first');
        },
        says: [0, WSA_IO_PENDING, 1, WAIT_OBJECT_0, 1, 1],
    },
    'a receive told to a completion port': {
        run: w=>{
            w.call('CreateIoCompletionPort', [held('server'), 0, 7, 0]);
            w.keep('port');
            receive(w, 'first');
            send(w, 1);
            w.call('GetQueuedCompletionStatus', [held('port'), at('count'), at('key'),
                at('which'), WAIT_MS]);
            w.fold();
            w.foldWord('count');
            w.foldWord('key');
            w.address('first');
            w.keep('one');
            w.foldSame('which', 'one');
        },
        says: [WSA_IO_PENDING, 1, 1, 1, 7, 1],
    },
    'WSAPoll of a socket with a receive under way': {
        run: w=>{
            const look = (/** @type {number} */ timeout)=>{
                w.load('server');
                w.keep('polled');
                w.store('polled', w.long ? 8 : 4, POLLRDNORM);
                w.call('WSAPoll', [at('polled'), 1, timeout]);
                w.fold();
                // events and revents, a word each.
                w.foldWord('polled', w.long ? 8 : 4);
            };
            receive(w, 'first');
            send(w, 1);
            look(0);
            send(w, 1);
            look(WAIT_MS);
            ended(w, 'first');
        },
        says: [WSA_IO_PENDING, 1, 0, POLLRDNORM, 1, 1, POLLRDNORM * 0x10001,
            WAIT_OBJECT_0, 1, 1],
    },
    'a send that waits for room': {
        run: w=>{
            // The peer reads what fills the connection, and the rest of the send goes.
            prepare(w, 'second', 'big', 'bigBuffer', DATA.big);
            w.call('WSASend', [held('server'), at('bigBuffer'), 1, 0, 0, at('second'), 0]);
            w.call('WSAGetLastError');
            w.fold();
            w.call('WaitForSingleObject', [held('secondEvent'), 0]);
            w.fold();
            w.store('one', 0, 1);
            w.call('ioctlsocket', [held('client'), FIONBIO, at('one')]);
            w.call('recv', [held('client'), at('big'), DATA.big, 0]);
            ended(w, 'second');
        },
        says: [WSA_IO_PENDING, WAIT_TIMEOUT, WAIT_OBJECT_0, 1, DATA.big],
    },
};

for (const [first, last] of [['copy', 'server'], ['server', 'copy']])
{
    CASES[`work begun by a socket's second number, the ${first} closed first`] = {
        run: w=>{
            w.call('CreateIoCompletionPort', [held('server'), 0, 125, 0]);
            w.keep('port');
            w.call('GetCurrentProcessId');
            w.keep('process');
            w.call('WSADuplicateSocketA', [held('server'), held('process'), at('description')]);
            w.fold();
            w.call('WSASocketA', [0, 0, 0, at('description'), 0, 0]);
            w.keep('copy');
            w.foldSame('copy', 'server');
            prepare(w, 'first');
            w.call('WSARecv', [held('copy'), at('firstBuffer'), 1, 0, at('flags'), at('first'), 0]);
            w.call('WSAGetLastError');
            w.fold();
            const packet = (/** @type {number} */ timeout)=>{
                w.call('GetQueuedCompletionStatus', [held('port'), at('count'), at('key'),
                    at('which'), timeout]);
                w.fold();
                w.call('GetLastError');
                w.fold();
            };
            w.call('closesocket', [held(first)]);
            w.fold();
            packet(0);
            w.call('closesocket', [held(last)]);
            w.fold();
            packet(WAIT_MS);
            w.foldWord('key');
            w.foldWord('count');
            w.foldWord('first');
        },
        says: [0, 0, WSA_IO_PENDING, 0, 0, WAIT_TIMEOUT, 0, 0, ERROR_OPERATION_ABORTED, 125, 0,
            STATUS_CANCELLED],
    };
}

/** The answers folded as the program folds them. @param {number[]} answers */
const folded = answers=>answers.reduce((sum, answer)=>
    (Math.imul(sum, 31) + answer) >>> 0, 0);

/** @type {[string, any][]} */
const PLACES = [['one executor', { cores: 1 }],
    ['the second executor', { cores: 2, eager: true, placement: 'beside' }]];

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [what, { run, says }] of Object.entries(CASES))
    {
        const executable = widthProgram(bits, { imports: IMPORTS, data: DATA }, w=>{
            connect(w);
            run(w);
            w.exit();
        });
        for (const [where, cpu] of PLACES)
        {
            test(`${what}: ${bits} bits, ${where}`, { timeout: 60_000 }, async()=>{
                const app = await createApp({ executable, exitNotice: false, cpu });
                try
                {
                    assert.equal((await app.run({ timeoutMs: 40_000 })) >>> 0, folded(says));
                }
                finally
                {
                    await app.dispose();
                }
            });
        }
    }
}
