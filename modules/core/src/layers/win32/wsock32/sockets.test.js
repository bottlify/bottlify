/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The socket model, with no guest anywhere near it. Everything here is about
 * what a socket does; how a program asks for it is the surface's business.
 */

import { testRun } from '../../../system/byte-run.fixture.js';
import { test } from 'node:test';
import { NoRoom } from '@bottlify/cellar';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { processBytes } from '../../../system/byte-range.js';
import assert from 'node:assert/strict';
import { createSocketRegistry } from './sockets.js';
import { createLoopbackAdapter } from './loopback.js';
import {
    AF_INET, INADDR_ANY, INADDR_LOOPBACK, SD_RECEIVE, SD_SEND, SOCK_DGRAM, SOCK_STREAM,
    SO_ERROR, SO_RCVBUF, SO_SNDBUF, WSAECONNREFUSED, WSAENOBUFS, WSAENOTCONN,
    WSAENOTSOCK, WSAEWOULDBLOCK,
} from './constants.js';
import { DEFAULT_SOCKET_BUFFER } from './sockets.js';
import { liesIn } from '../../../system/buffer-now.js';
import { utf8 } from '../../../system/text.js';

const PORT = 6112;
const bytes = (/** @type {string} */ text)=>new TextEncoder().encode(text);
const text = (/** @type {Uint8Array} */ raw)=>utf8.decode(raw);

/** A registry over its own address space, and a helper that makes sockets in it. */
function fixture(){
    const registry = createSocketRegistry({ adapter: createLoopbackAdapter(), run: testRun });
    /** @param {number} type */
    const make = (type = SOCK_STREAM)=>{
        const made = registry.create(AF_INET, type);
        assert.equal(made.error, undefined, 'the fixture could not make a socket');
        return registry.get(made.value);
    };
    return { registry, make };
}

/** A listener already bound and listening on PORT. */
function listening(){
    const { registry, make } = fixture();
    const server = make(SOCK_STREAM);
    assert.deepEqual(registry.bind(server, { host: INADDR_ANY, port: PORT }), { value: 0 });
    assert.deepEqual(registry.listen(server), { value: 0 });
    return { registry, make, server };
}

test('a connection is accepted, carries bytes both ways, and is closed', ()=>{
    const { registry, make, server } = listening();
    const client = make(SOCK_STREAM);

    assert.deepEqual(registry.connect(client, { host: INADDR_LOOPBACK, port: PORT }),
        { value: 0 });

    const accepted = registry.get(registry.accept(server).value);
    assert.equal(accepted.connected, true);

    assert.equal(registry.send(client, bytes('ping')).value, 4);
    assert.equal(text(registry.receive(accepted, 64).bytes), 'ping');

    assert.equal(registry.send(accepted, bytes('pong')).value, 4);
    assert.equal(text(registry.receive(client, 64).bytes), 'pong');

    assert.deepEqual(registry.close(client), { value: 0 });
    assert.deepEqual(registry.close(accepted), { value: 0 });
});

test('a stream has no message boundaries', ()=>{
    // Two sends, one recv: a reader that got one recv per send would break the
    // first time a sender coalesced, and every real stream coalesces.
    const { registry, make, server } = listening();
    const client = make(SOCK_STREAM);
    registry.connect(client, { host: INADDR_LOOPBACK, port: PORT });
    const accepted = registry.get(registry.accept(server).value);

    registry.send(client, bytes('abc'));
    registry.send(client, bytes('def'));
    assert.equal(text(registry.receive(accepted, 64).bytes), 'abcdef');

    // And the other way: one send, two recvs, the second continuing the first.
    registry.send(client, bytes('123456'));
    assert.equal(text(registry.receive(accepted, 2).bytes), '12');
    assert.equal(text(registry.receive(accepted, 64).bytes), '3456');
});

test('a peer that hangs up makes the next read return zero, not block', ()=>{
    const { registry, make, server } = listening();
    const client = make(SOCK_STREAM);
    registry.connect(client, { host: INADDR_LOOPBACK, port: PORT });
    const accepted = registry.get(registry.accept(server).value);

    // Before the close there is nothing to read and the socket says so.
    assert.deepEqual(registry.receive(accepted, 64), { error: WSAEWOULDBLOCK });

    registry.close(client);
    const read = registry.receive(accepted, 64);
    assert.equal(read.value, 0, 'end of stream is a zero-length read');
    assert.equal(read.error, undefined, 'and not an error');
});

test('bytes sent before a close are readable after it', ()=>{
    // The order that matters: a close must not discard what the peer already
    // delivered, or a short-lived sender loses its last message every time.
    const { registry, make, server } = listening();
    const client = make(SOCK_STREAM);
    registry.connect(client, { host: INADDR_LOOPBACK, port: PORT });
    const accepted = registry.get(registry.accept(server).value);

    registry.send(client, bytes('last words'));
    registry.close(client);

    assert.equal(text(registry.receive(accepted, 64).bytes), 'last words');
    assert.equal(registry.receive(accepted, 64).value, 0);
});

test('shutdown for sending finishes the peer without closing this end', ()=>{
    const { registry, make, server } = listening();
    const client = make(SOCK_STREAM);
    registry.connect(client, { host: INADDR_LOOPBACK, port: PORT });
    const accepted = registry.get(registry.accept(server).value);

    assert.deepEqual(registry.shutdown(client, SD_SEND), { value: 0 });
    assert.equal(registry.receive(accepted, 64).value, 0, 'the peer sees the end');

    // The half that was not shut down still carries bytes the other way.
    assert.equal(registry.send(accepted, bytes('still here')).value, 10);
    assert.equal(text(registry.receive(client, 64).bytes), 'still here');
});

test('a read waiting on an empty stream ends as the other end closes', ()=>{
    const { registry, make, server } = listening();
    const client = make(SOCK_STREAM);
    registry.connect(client, { host: INADDR_LOOPBACK, port: PORT });
    const accepted = registry.get(registry.accept(server).value);

    /** @type {any[]} */
    const outcomes = [];
    registry.onceReady([accepted], ()=>registry.receive(accepted, 64),
        (/** @type {any} */ outcome)=>outcomes.push(outcome.value), assert.ifError);
    assert.deepEqual(outcomes, []);
    registry.close(client);
    assert.deepEqual(outcomes, [0], 'in the close itself, not a promise later');
});

test('connecting where nothing listens is refused, and the reason is kept', ()=>{
    const { registry, make } = fixture();
    const client = make(SOCK_STREAM);

    assert.deepEqual(registry.connect(client, { host: INADDR_LOOPBACK, port: 9 }),
        { error: WSAECONNREFUSED });
    assert.equal(registry.readOption(client, SO_ERROR), WSAECONNREFUSED,
        'a non-blocking connect reads the reason here, not from the call');
    assert.equal(registry.readOption(client, SO_ERROR), 0,
        'and reading it clears it, which frameworks depend on');
});

test('a datagram does not land in a stream sharing its port', ()=>{
    // Two address spaces, not one. A discovery datagram arriving in a stream is
    // both wrong and a way for one protocol to corrupt the other.
    const { registry, make, server } = listening();
    const receiver = make(SOCK_DGRAM);
    assert.deepEqual(registry.bind(receiver, { host: INADDR_ANY, port: PORT }), { value: 0 },
        'the same port number is free in the datagram space');

    const sender = make(SOCK_DGRAM);
    registry.send(sender, bytes('discover'), { host: INADDR_LOOPBACK, port: PORT });

    assert.equal(registry.available(server), 0, 'the listener saw nothing');
    const got = registry.receive(receiver, 64);
    assert.equal(text(got.bytes), 'discover');
    assert.deepEqual(got.from, sender.local, 'and it says who sent it');
});

test('one recvfrom yields exactly one datagram, whole or truncated', ()=>{
    const { registry, make } = fixture();
    const receiver = make(SOCK_DGRAM);
    registry.bind(receiver, { host: INADDR_ANY, port: PORT });
    const sender = make(SOCK_DGRAM);

    registry.send(sender, bytes('first'), { host: INADDR_LOOPBACK, port: PORT });
    registry.send(sender, bytes('second'), { host: INADDR_LOOPBACK, port: PORT });

    assert.equal(text(registry.receive(receiver, 64).bytes), 'first',
        'boundaries are kept: two datagrams do not merge');

    const short = registry.receive(receiver, 3);
    assert.equal(text(short.bytes), 'sec');
    assert.equal(short.truncated, true);
    assert.deepEqual(registry.receive(receiver, 64), { error: WSAEWOULDBLOCK },
        'the remainder is dropped, not kept for next time');
});

test('a datagram to nobody is not an error', ()=>{
    const { registry, make } = fixture();
    const sender = make(SOCK_DGRAM);
    assert.equal(registry.send(sender, bytes('hello'), { host: INADDR_LOOPBACK, port: 9 }).value,
        5, 'that is what unreliable means');
});

test('a datagram socket with no destination has nowhere to send', ()=>{
    const { registry, make } = fixture();
    assert.deepEqual(registry.send(make(SOCK_DGRAM), bytes('x')), { error: WSAENOTCONN });
});

test('the sender keeps no reference to the buffer it was handed', ()=>{
    // The guest owns that memory and may overwrite it the instant send returns.
    const { registry, make, server } = listening();
    const client = make(SOCK_STREAM);
    registry.connect(client, { host: INADDR_LOOPBACK, port: PORT });
    const accepted = registry.get(registry.accept(server).value);

    const buffer = bytes('original');
    registry.send(client, buffer);
    buffer.fill(0x21);

    assert.equal(text(registry.receive(accepted, 64).bytes), 'original');
});

test('binding to any interface and to the loopback name one place', ()=>{
    // Otherwise a server on 0.0.0.0 is unreachable at 127.0.0.1, which is how
    // every host on this machine would actually be addressed.
    const { registry, server } = listening();
    assert.equal(server.local.host, INADDR_LOOPBACK);
    assert.equal(registry.bind(registry.get(registry.create(AF_INET, SOCK_STREAM).value),
        { host: INADDR_LOOPBACK, port: PORT }).error !== undefined, true,
    'and the address is then taken');
});

test('an unbound socket gets a port of its own when it needs one', ()=>{
    const { registry, make, server } = listening();
    const client = make(SOCK_STREAM);
    registry.connect(client, { host: INADDR_LOOPBACK, port: PORT });

    assert.equal(client.bound, true);
    assert.ok(client.local.port >= 49152, `ephemeral, got ${client.local.port}`);
    assert.notEqual(client.local.port, server.local.port);
});

test('select sees a socket that is ready and one that is not', ()=>{
    const { registry, make, server } = listening();
    const client = make(SOCK_STREAM);
    registry.connect(client, { host: INADDR_LOOPBACK, port: PORT });
    const accepted = registry.get(registry.accept(server).value);

    assert.deepEqual(registry.poll([accepted], [], []).read, [],
        'nothing to read yet');
    registry.send(client, bytes('now'));
    assert.deepEqual(registry.poll([accepted], [], []).read, [accepted]);

    assert.deepEqual(registry.poll([], [client], []).write, [client],
        'a connected stream is always writable here: a send takes the whole buffer');
});

test('a listener with a connection waiting is readable', ()=>{
    const { registry, make, server } = listening();
    assert.deepEqual(registry.poll([server], [], []).read, []);
    registry.connect(make(SOCK_STREAM), { host: INADDR_LOOPBACK, port: PORT });
    assert.deepEqual(registry.poll([server], [], []).read, [server],
        'which is how select tells a program to call accept');
});

test('waiting on several sockets settles once and detaches from all of them', async()=>{
    // A waiter left attached fires for a call that returned long ago -- and in
    // select's case writes an fd_set into a buffer the program has since reused.
    const { registry, make, server } = listening();
    const client = make(SOCK_STREAM);
    registry.connect(client, { host: INADDR_LOOPBACK, port: PORT });
    const accepted = registry.get(registry.accept(server).value);
    const other = make(SOCK_DGRAM);
    registry.bind(other, { host: INADDR_ANY, port: 7777 });

    const waiting = registry.anyReadySoon([accepted, other], [], null);
    registry.send(client, bytes('go'));
    await waiting;

    assert.deepEqual(accepted.waiters, [], 'the waiter is gone from the one that fired');
    assert.deepEqual(other.waiters, [], 'and from the one that did not');
});

test('a wait with a timeout gives up on its own, and cancels its timer', async()=>{
    const { registry, make } = fixture();
    const idle = make(SOCK_DGRAM);
    registry.bind(idle, { host: INADDR_ANY, port: 7778 });

    const started = Date.now();
    await registry.anyReadySoon([idle], [], 20);
    assert.ok(Date.now() - started >= 15, 'it actually waited');
    assert.deepEqual(idle.waiters, [], 'and let go afterwards');
});

test('a wait answered before its timeout leaves no timer running', async t=>{
    const { registry, make } = fixture();
    const receiver = make(SOCK_DGRAM);
    registry.bind(receiver, { host: INADDR_ANY, port: 7779 });
    const sender = make(SOCK_DGRAM);

    // If the timer outlived the wait, node would hold the process open past
    // this test and the fd_set it would have written belongs to a dead call.
    const timers = t.mock.method(globalThis, 'setTimeout');
    const waiting = registry.anyReadySoon([receiver], [], 3_000_000_000);
    registry.send(sender, bytes('x'), { host: INADDR_LOOPBACK, port: 7779 });
    await waiting;
    assert.deepEqual(timers.mock.calls.map(call=>call.arguments[1]), [0x7fffffff]);
    assert.deepEqual(receiver.waiters, []);
});

test('closing a listener closes what it never accepted', ()=>{
    const { registry, make, server } = listening();
    const client = make(SOCK_STREAM);
    registry.connect(client, { host: INADDR_LOOPBACK, port: PORT });

    registry.close(server);
    assert.equal(registry.receive(client, 64).value, 0,
        'the client is told, rather than waiting for a server that is gone');
});

test('a socket closed twice is a return code, not a fault', ()=>{
    const { registry, make } = fixture();
    const socket = make(SOCK_STREAM);
    assert.deepEqual(registry.close(socket), { value: 0 });
    assert.ok(registry.close(socket).error, 'programs do close a socket twice');
});

test('a socket is numbered by the handle table it is given, and gives the number back', ()=>{
    // On Windows a SOCKET is a kernel handle: numbered among the files and
    // events, never one of theirs, which is how a completion port takes it.
    /** @type {Map<number, any>} */
    const table = new Map();
    let next = 0x100;
    const registry = createSocketRegistry({ adapter: createLoopbackAdapter(), numbers: {
        open: socket=>{
            next += 4;
            table.set(next, socket);
            return next;
        },
        close: handle=>table.delete(handle),
    } });
    const made = registry.create(AF_INET, SOCK_STREAM);
    assert.equal(made.value, 0x104);
    assert.equal(table.get(0x104), registry.get(0x104), 'the table holds the socket itself');
    registry.close(registry.get(0x104));
    assert.equal(table.size, 0);
    assert.equal(registry.get(0x104), null);
});

test('a connection holds what its two buffers hold, and a send past that would block', async()=>{
    const { registry, make, server } = listening();
    const client = make(SOCK_STREAM);
    registry.connect(client, { host: INADDR_LOOPBACK, port: PORT });
    const accepted = registry.get(registry.accept(server).value);
    assert.equal(registry.readOption(client, SO_SNDBUF), DEFAULT_SOCKET_BUFFER,
        'a buffer nobody set reads as the default');

    registry.writeOption(client, SO_SNDBUF, 4);
    registry.writeOption(accepted, SO_RCVBUF, 6);
    assert.deepEqual(registry.send(client, bytes('abcdefghijkl')), { value: 10 },
        'as much as the send and receive buffers hold, the rest the caller\'s to send again');
    assert.deepEqual(registry.send(client, bytes('x')), { error: WSAEWOULDBLOCK });
    assert.equal(registry.writable(client), false);
    assert.deepEqual(registry.poll([], [client], []).write, []);

    /** @type {any[]} */
    const outcomes = [];
    registry.onceReady([client], ()=>registry.send(client, bytes('klmnop')),
        (/** @type {any} */ outcome)=>outcomes.push(outcome.value), assert.ifError);
    assert.deepEqual(outcomes, []);
    assert.equal(text(registry.receive(accepted, 3).bytes), 'abc');
    assert.deepEqual(outcomes, [3], 'a read makes room, and the send waiting for it goes');
    assert.equal(text(registry.receive(accepted, 64).bytes), 'defghijklm');
    assert.equal(registry.available(accepted), 0);
});

test('a wait for a socket to take a send settles on room, not on a read alone', async()=>{
    const { registry, make, server } = listening();
    const client = make(SOCK_STREAM);
    registry.connect(client, { host: INADDR_LOOPBACK, port: PORT });
    const accepted = registry.get(registry.accept(server).value);
    registry.writeOption(client, SO_SNDBUF, 0);
    registry.writeOption(accepted, SO_RCVBUF, 2);
    registry.send(client, bytes('ab'));

    let settled = false;
    const waiting = registry.anyReadySoon([], [client], null).then(()=>{
        settled = true;
    });
    // Bytes arriving on the full socket make it readable, not writable.
    registry.send(accepted, bytes('z'));
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(settled, false);
    registry.receive(accepted, 1);
    await waiting;
    assert.equal(settled, true);
});

test('a different process owns the accepting end and keeps queued bytes after sender exit',
    async()=>{
        const adapter = createLoopbackAdapter();
        const from = await trackedRun();
        const to = await trackedRun();
        const sending = processBytes(from);
        const receiving = processBytes(to);
        const sender = createSocketRegistry({ adapter, run: sending });
        const receiver = createSocketRegistry({ adapter, run: receiving });
        const listener = receiver.get(receiver.create(AF_INET, SOCK_STREAM).value);
        const client = sender.get(sender.create(AF_INET, SOCK_STREAM).value);
        const target = { host: INADDR_LOOPBACK, port: PORT };
        receiver.bind(listener, target);
        receiver.listen(listener);
        assert.equal(sender.connect(client, target).value, 0);
        const packet = bytes('abcdef');
        assert.equal(sender.send(client, packet).value, packet.length);
        packet.fill(0);
        assert.equal(from.count(), 0);
        assert.equal(to.count(), 1);
        sender.dispose();
        sending.scope.close();
        from.close();

        const accepted = receiver.get(receiver.accept(listener).value);
        assert.ok(accepted);
        const put = (/** @type {number} */ at, /** @type {Uint8Array} */ part)=>{
            assert.ok(liesIn(part, to.memory));
            assert.equal(at, 11);
            assert.equal(text(part), 'ab');
        };
        assert.equal(receiver.receive(accepted, 2, put, 11).value, 2);
        assert.equal(to.count(), 1, 'a partial read keeps only its queue entry');
        const rest = receiver.receive(accepted, 10);
        assert.equal(to.count(), 0);
        assert.equal(text(rest.bytes), 'cdef');
        assert.equal(receiver.receive(accepted, 1).value, 0);
        receiver.dispose();
        receiving.scope.close();
        to.close();
    });

test('loopback releases unread stream bytes on shutdown, close and listener abandonment',
    async()=>{
        const run = await trackedRun();
        const registry = createSocketRegistry({ run });
        const stream = ()=>registry.get(registry.create(AF_INET, SOCK_STREAM).value);
        const listener = stream();
        const target = { host: INADDR_LOOPBACK, port: PORT };
        registry.bind(listener, target);
        registry.listen(listener);
        const client = stream();
        registry.connect(client, target);
        const accepted = registry.get(registry.accept(listener).value);
        registry.send(client, bytes('discard on shutdown'));
        assert.equal(run.count(), 1);
        registry.shutdown(accepted, SD_RECEIVE);
        assert.equal(run.count(), 0);
        registry.send(accepted, bytes('discard on close'));
        registry.close(client);
        assert.equal(run.count(), 0);
        const waiting = stream();
        registry.connect(waiting, target);
        registry.send(waiting, bytes('never accepted'));
        assert.equal(run.count(), 1);
        registry.close(listener);
        assert.equal(run.count(), 0);
        registry.dispose();
        run.close();
    });

test('a refused loopback range publishes no data and a truncated datagram releases its owner',
    async()=>{
        const run = await trackedRun();
        let full = true;
        const registry = createSocketRegistry({ run: { ...run, place: size=>{
            if (full)
            {
                throw new NoRoom('socket test', size, 'not-ready');
            }
            return run.place(size);
        } } });
        const make = (/** @type {number} */ type)=>registry.get(registry.create(AF_INET, type).value);
        const target = { host: INADDR_LOOPBACK, port: PORT };
        const sender = make(SOCK_DGRAM);
        const receiver = make(SOCK_DGRAM);
        registry.bind(receiver, target);
        const listener = make(SOCK_STREAM);
        const client = make(SOCK_STREAM);
        registry.bind(listener, target);
        registry.listen(listener);
        registry.connect(client, target);
        const peer = registry.get(registry.accept(listener).value);
        assert.equal(registry.send(sender, bytes('one'), target).error, WSAENOBUFS);
        assert.equal(registry.send(client, bytes('two')).error, WSAENOBUFS);
        assert.equal(registry.receive(receiver, 10).error, WSAEWOULDBLOCK);
        assert.equal(registry.receive(peer, 10).error, WSAEWOULDBLOCK);
        full = false;
        assert.equal(registry.send(sender, bytes('three'), target).value, 5);
        assert.equal(run.count(), 1);
        const short = registry.receive(receiver, 2);
        assert.equal(run.count(), 0);
        assert.equal(short.truncated, true);
        assert.equal(text(short.bytes), 'th');
        registry.send(sender, bytes('four'), target);
        registry.send(client, bytes('five'));
        assert.equal(run.count(), 2);
        registry.dispose();
        run.close();
    });

test('accepting into a supplied socket preserves the live transport and early packets', ()=>{
    /** @type {any} */
    let inbound;
    let disconnected = 0;
    const registry = createSocketRegistry({ run: testRun, adapter: {
        attach: callbacks=>{ inbound = callbacks; },
        disconnect: ()=>{ disconnected++; },
    } });
    const stream = ()=>registry.get(registry.create(AF_INET, SOCK_STREAM).value);
    const listener = stream();
    registry.bind(listener, { host: INADDR_LOOPBACK, port: PORT });
    registry.listen(listener);
    inbound.accepted(PORT, 42, { host: 0xc0000201, port: 4321 });
    inbound.received(42, bytes('one'));
    const target = stream();
    assert.equal(registry.accept(listener, target).value, target.handle);
    assert.equal(disconnected, 0);
    inbound.received(42, bytes('two'));
    assert.equal(text(registry.receive(target, 10).bytes), 'onetwo');
    registry.close(target);
    assert.equal(disconnected, 1);
    registry.dispose();
});

test('operations waiting on one socket end in the order they were asked', ()=>{
    const { registry, make, server } = listening();
    const client = make(SOCK_STREAM);
    registry.connect(client, { host: INADDR_LOOPBACK, port: PORT });
    const accepted = registry.get(registry.accept(server).value);
    /** @type {string[]} */
    const taken = [];
    for (const name of ['first', 'second', 'third'])
    {
        registry.onceReady([accepted], ()=>registry.receive(accepted, 1),
            (/** @type {any} */ outcome)=>taken.push(
                `${name} ${outcome.error ?? text(outcome.bytes)}`),
            assert.ifError);
    }
    registry.send(client, bytes('ab'));
    assert.deepEqual(taken, ['first a', 'second b']);
    registry.close(accepted);
    assert.deepEqual(taken.slice(2), [`third ${WSAENOTSOCK}`], 'its own socket closed ends it');
    assert.deepEqual(accepted.operations, []);
});

test('an operation that throws is refused to who asked, not to who sent', ()=>{
    const { registry, make, server } = listening();
    const client = make(SOCK_STREAM);
    registry.connect(client, { host: INADDR_LOOPBACK, port: PORT });
    const accepted = registry.get(registry.accept(server).value);
    const broken = new Error('no such memory');
    let tries = 0;
    /** @type {unknown[]} */
    const refused = [];
    registry.onceReady([accepted], ()=>{
        if (tries++ > 0)
        {
            throw broken;
        }
        return { error: WSAEWOULDBLOCK };
    }, ()=>assert.fail('it did not end'), (/** @type {unknown} */ error)=>refused.push(error));
    assert.deepEqual(registry.send(client, bytes('a')), { value: 1 });
    assert.deepEqual(refused, [broken]);
    assert.deepEqual(accepted.operations, []);
});
