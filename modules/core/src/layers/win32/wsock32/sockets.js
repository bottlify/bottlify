/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a socket is, underneath the calls that operate on one.
 *
 * Nothing here knows about guest memory, argument lists or return codes. It
 * deals in sockets, addresses and bytes, and it answers in outcomes -- a count,
 * or an error number -- which is what lets the surface above be a translation
 * and nothing more, and what lets all of this be tested without an engine.
 *
 * Four properties are load-bearing and each one is a defect that has happened:
 *
 * A stream has no message boundaries. Bytes go into a queue of whatever chunks
 * arrived and come out in whatever amount was asked for, spanning chunks. A
 * reader that gets one send() per recv() is a reader that will break the first
 * time the sender coalesces.
 *
 * A datagram does have boundaries, and one recvfrom yields exactly one, however
 * much room the caller offered. A buffer too small truncates and reports
 * WSAEMSGSIZE rather than keeping the remainder for next time.
 *
 * A peer hanging up has to arrive. When one end closes, the other's next read
 * of an empty queue returns zero rather than waiting forever, and anything
 * already parked on that queue is woken to see it. A close that only unbinds an
 * address leaves the other side blocked for the rest of the run.
 *
 * A connection holds what its two buffers hold, and no more. A sender that
 * never stops - a loop of non-blocking send() until it fails - fills them and
 * is told WSAEWOULDBLOCK, as Windows tells it; a queue that took every byte
 * grew until the process was killed.
 *
 * Streams and datagrams live in separate address spaces. They really do share
 * port numbers independently, and a discovery datagram arriving in a stream is
 * both wrong and a way for one protocol to corrupt the other.
 *
 * Reaching anything outside this runtime goes through the transport contract in
 * transport.js. The routing rule is one line -- an address this runtime holds is
 * served here, anything else is the transport's -- and it is what keeps a
 * single-tab run free of every cost of being networked. Everything a transport
 * delivers is appended to the same queues local delivery uses, so the calls
 * above cannot tell the two apart and do not try.
 */

import { deadlineOf } from '@bottlify/cellar';
import { timerAt } from '@bottlify/cellar/advanced';
import {
    INADDR_ANY, SD_BOTH, SD_RECEIVE, SD_SEND, SOCK_DGRAM, SOCK_STREAM,
    SO_ERROR, SO_RCVBUF, SO_SNDBUF, WSAEADDRINUSE, WSAECONNREFUSED, WSAECONNRESET, WSAEINVAL,
    WSAEISCONN, WSAENOBUFS,
    WSAENOTCONN, WSAENOTSOCK, WSAEOPNOTSUPP, WSAETIMEDOUT, WSAEWOULDBLOCK,
} from './constants.js';
import { ownedBytes, writeRange } from '../../../system/port.js';
import { ByteRange, roomDenied } from '../../../system/byte-range.js';
import { addressKey } from './sockaddr.js';
import { TRANSPORT_LOST, asNetwork } from './transport.js';

/**
 * A send can supply its bytes directly into the queue's final packet. A
 * stream may limit a packet to one segment. A datagram is always one packet.
 * @typedef {Object} SendSource
 * @property {number} length
 * @property {(offset: number, out: Uint8Array) => void} readInto
 * @property {(offset: number) => number} streamLength
 * @typedef {Uint8Array | SendSource} Payload
 */

/**
 * @typedef {Object} Operation  What `onceReady` runs until it can answer.
 * @property {any[]} watched
 * @property {() => any} attempt
 * @property {(outcome: any) => void} settle
 * @property {(error: unknown) => void} refuse
 * @property {boolean} trying
 * @property {boolean} ended
 * @property {ReturnType<typeof timerAt> | null} timer
 */

/**
 * Only accepted bytes pass into the ownership of a transport or receive queue.
 * @param {Payload} source @param {number} offset @param {number} length
 */
function packet(source, offset, length){
    if (source instanceof Uint8Array)
    {
        return ownedBytes(source, offset, offset + length);
    }
    const bytes = new Uint8Array(length);
    source.readInto(offset, bytes);
    return bytes;
}

/**
 * Local senders write directly into the receiver's Cellar placement. An
 * external transport already hands over its own packet, consumed as is.
 */
class Received extends ByteRange {
    /**
     * @param {import('../../../system/byte-range.js').ByteRun | undefined} run
     * @param {import('./sockaddr.js').Address | null} from
     */
    constructor(run, from){
        super(run);
        this.from = from;
        this.start = 0;
    }
}

/** Where an unbound socket's port comes from. The range Windows uses. */
const EPHEMERAL_FIRST = 49152;
const EPHEMERAL_LAST = 65535;

/**
 * An outcome that is a failure, so a count and an error cannot be confused.
 * One frozen object per error: a game polls an empty socket hundreds of
 * thousands of times a second, and every answer would otherwise be garbage.
 *
 * @type {Map<number, Readonly<{ error: number }>>}
 */
const failures = new Map();
const failure = (/** @type {number} */ error)=>{
    let outcome = failures.get(error);
    if (outcome === undefined)
    {
        outcome = Object.freeze({ error });
        failures.set(error, outcome);
    }
    return outcome;
};

/**
 * What SO_SNDBUF and SO_RCVBUF hold until a program sets them (decisions.md
 * A251): a connection between two sockets here holds the sender's send buffer
 * and the receiver's receive buffer of bytes not yet read.
 */
export const DEFAULT_SOCKET_BUFFER = 65536;

/** An outcome that is a count. */
const count = (/** @type {number} */ value)=>({ value });

/**
 * @param {Object} deps
 * @param {import('./loopback.js').Adapter
 *         | import('./transport.js').NetworkTransport} [deps.adapter]
 * @param {import('../../../system/byte-range.js').ByteRun} [deps.run]
 * @param {{ open: (socket: any) => number, close: (handle: number) => void }} [deps.numbers]
 *        Where a socket's number comes from: on Windows a SOCKET is a kernel
 *        handle, numbered with the files and events, which is how a completion
 *        port and SetFileCompletionNotificationModes take it. Counted from 1
 *        when nothing hands one out.
 * @returns {any}
 */
export function createSocketRegistry({ adapter: supplied, numbers, run } = {}){
    const { adapter, transport } = asNetwork(supplied);

    /** @type {Map<number, any>} */
    const sockets = new Map();
    /** Remote streams by the id this runtime gave them. */
    const streams = new Map();
    let nextHandle = 1;
    let nextStream = 1;
    let nextPort = EPHEMERAL_FIRST;
    let disposed = false;

    /**
     * An operation tried once more, and taken off its sockets once it has ended. A try moves
     * bytes, which wakes the other end and may come back here: the one under way goes on.
     *
     * @param {Operation} operation
     */
    const tryAgain = operation=>{
        if (operation.trying || operation.ended)
        {
            return;
        }
        operation.trying = true;
        try
        {
            const outcome = operation.attempt();
            const closed = operation.watched[0].closed;
            if (outcome.error === WSAEWOULDBLOCK && !closed)
            {
                return;
            }
            leave(operation);
            operation.settle(outcome.error === WSAEWOULDBLOCK ? failure(WSAENOTSOCK) : outcome);
        }
        catch (e){
            leave(operation);
            operation.refuse(e);
        }
        finally
        {
            operation.trying = false;
        }
    };

    /** @param {Operation} operation */
    const leave = operation=>{
        operation.ended = true;
        operation.timer?.clear();
        for (const socket of operation.watched)
        {
            socket.operations = socket.operations.filter(
                (/** @type {Operation} */ other)=>other !== operation);
        }
    };

    /**
     * The operations under way on this socket are tried in the order they were asked, then who
     * waits on it runs and is forgotten: what an operation took is not there for who only
     * looks. A waiter re-checks for itself, as whoever woke first may have taken it.
     *
     * @param {any} socket
     */
    const wake = socket=>{
        // The list is replaced as one ends, so this walks the one it began with.
        for (const operation of socket.operations)
        {
            tryAgain(operation);
        }
        const waiters = socket.waiters;
        socket.waiters = [];
        for (const waiter of waiters)
        {
            waiter();
        }
    };

    /** @param {any} socket */
    const isStream = socket=>socket.type === SOCK_STREAM;

    /**
     * The one address this runtime answers to. Offline that is the loopback;
     * with a transport it is whatever the network gave us, so a guest that
     * publishes its own address publishes one a peer can reach.
     */
    const self = ()=>transport.localAddress() >>> 0;

    /**
     * Every way of naming this machine. The whole of 127/8 is the loopback and
     * programs do use more of it than 127.0.0.1; "any interface" is this one,
     * there being only one; and the address the transport gave us is us too.
     *
     * @param {number} host
     */
    const isSelf = host=>host === INADDR_ANY || (host >>> 24) === 127 || host === self();

    /**
     * One host, so every name for this machine binds and resolves to the same
     * place. Collapsing them here rather than at each call site is what stops a
     * server on 0.0.0.0 being unreachable at 127.0.0.1 -- and, once there is a
     * transport, what stops a peer's view of us and our own view of us being two
     * different address keys holding two different sockets.
     *
     * @param {{ host: number, port: number }} address
     */
    const normalise = address=>({
        host: isSelf(address.host) ? self() : address.host >>> 0,
        port: address.port & 0xffff,
    });

    /** Whether this runtime serves that address itself. Normalised addresses only. */
    const mine = (/** @type {{ host: number }} */ address)=>address.host === self();

    /** @param {any} socket */
    const claimPort = socket=>{
        for (let tried = 0; tried <= EPHEMERAL_LAST - EPHEMERAL_FIRST; tried++)
        {
            const port = nextPort;
            nextPort = nextPort >= EPHEMERAL_LAST ? EPHEMERAL_FIRST : nextPort + 1;
            const address = { host: self(), port };
            if (adapter.bind(addressKey(isStream(socket), address), socket))
            {
                socket.local = address;
                socket.bound = true;
                // A datagram socket that never called bind still has to hear the
                // answer to what it sent, so its borrowed port is announced too.
                if (!isStream(socket))
                {
                    transport.listen(false, port);
                }
                return true;
            }
        }
        return false;
    };

    /** @param {any} socket */
    const queued = socket=>socket.rxBytes;

    /** @param {any} socket @param {Received} entry */
    const append = (socket, entry)=>{
        socket.rx.push(entry);
        socket.rxBytes += entry.bytes.length;
        wake(socket);
    };

    /**
     * Reserve on the destination before publishing anything. Even across
     * registries a queued message survives the end of the sender.
     * @param {any} socket @param {Payload} source @param {number} offset
     * @param {number} length @param {import('./sockaddr.js').Address | null} [from]
     */
    const enqueue = (socket, source, offset, length, from = null)=>{
        const entry = new Received(socket.rxRun, from);
        try
        {
            entry.reserve(length);
            if (source instanceof Uint8Array)
            {
                writeRange(entry.bytes, 0, source.subarray(offset, offset + length));
            }
            else
            {
                source.readInto(offset, entry.bytes);
            }
        }
        catch (e){
            entry.dispose();
            if (roomDenied(e))
            {
                return failure(WSAENOBUFS);
            }
            throw e;
        }
        append(socket, entry);
        return count(length);
    };

    /** @param {any} socket */
    const discard = socket=>{
        for (const entry of socket.rx)
        {
            entry.dispose();
        }
        socket.rx.length = 0;
        socket.rxBytes = 0;
    };

    /** @param {any} socket */
    const readable = socket=>socket.rx.length > 0
        || socket.backlog.length > 0
        || socket.finished
        || socket.closed;

    /** @typedef {(address: number, bytes: Uint8Array) => void} Put */

    /**
     * A guest sink consumes each piece before it leaves the queue. A standalone
     * caller receives its own bytes. Keep the unconsumed suffix at the front.
     * @param {any} socket @param {number} length @param {Put | undefined} put
     * @param {number} address
     */
    const takeStream = (socket, length, put, address)=>{
        const size = Math.min(length, socket.rxBytes);
        const bytes = put ? undefined : new Uint8Array(size);
        let taken = 0;
        try
        {
            while (taken < size)
            {
                const entry = socket.rx[0];
                const wanted = Math.min(size - taken, entry.bytes.length - entry.start);
                const part = entry.bytes.subarray(entry.start, entry.start + wanted);
                if (put)
                {
                    put(address + taken, part);
                }
                else
                {
                    writeRange(/** @type {Uint8Array} */ (bytes), taken, part);
                }
                taken += wanted;
                entry.start += wanted;
                if (entry.start === entry.bytes.length)
                {
                    socket.rx.shift();
                    entry.dispose();
                }
            }
        }
        finally
        {
            socket.rxBytes -= taken;
            if (taken > 0 && socket.peer)
            {
                wake(socket.peer);
            }
        }
        return bytes ? { value: taken, bytes } : count(taken);
    };

    /**
     * How many more bytes a send on this connected stream can hand over now:
     * what its send buffer and the peer's receive buffer hold, less what the
     * peer has not read. A remote stream's bytes go to the transport, whose
     * frames carry their own flow, and are not counted here.
     *
     * @param {any} socket
     */
    const room = socket=>(socket.peer
        ? bufferOf(socket, SO_SNDBUF) + bufferOf(socket.peer, SO_RCVBUF) - socket.peer.rxBytes
        : Infinity);

    /** @param {any} socket @param {number} option */
    const bufferOf = (socket, option)=>socket.options.get(option) ?? DEFAULT_SOCKET_BUFFER;

    /** @param {any} socket */
    const failed = socket=>socket.error !== 0;

    /** Those of `asked` that are `so`, into a list filled anew.
     * @param {any[]} asked @param {(socket: any) => boolean} so @param {any[]} into */
    const keepThose = (asked, so, into)=>{
        into.length = 0;
        for (let at = 0; at < asked.length; at++)
        {
            if (so(asked[at]))
            {
                into.push(asked[at]);
            }
        }
    };

    /**
     * Whether a send would hand over anything now: a datagram socket always, a
     * stream once connected and while its connection has room.
     *
     * @param {any} socket
     */
    const writable = socket=>!socket.closed
        && (!isStream(socket) || (socket.connected && room(socket) > 0));

    /**
     * Tells a stream's peer that this end will send nothing more.
     *
     * The flag goes on the *peer*, because it is the peer's reads that have to
     * start returning zero, and the peer is woken so that a read already parked
     * on an empty queue learns it rather than waiting for bytes that are never
     * coming.
     *
     * @param {any} socket
     */
    const finish = socket=>{
        const peer = socket.peer;
        if (!peer)
        {
            return;
        }
        peer.finished = true;
        wake(peer);
    };

    /** Detaches a remote stream, so nothing arriving later finds this socket. */
    const forget = (/** @type {any} */ socket)=>{
        if (socket.stream !== null)
        {
            streams.delete(socket.stream);
            socket.stream = null;
        }
    };

    /**
     * Opens a stream to somewhere outside this runtime.
     *
     * The id is allocated and registered before the dial is asked for, because
     * a transport is free to deliver bytes on it the instant it answers -- and
     * with a relay it will, the accept and the peer's first send arriving in one
     * batch. Registering afterwards drops those.
     *
     * @param {any} socket @param {{ host: number, port: number }} wanted
     */
    const dial = (socket, wanted)=>{
        if (!socket.bound && !claimPort(socket))
        {
            return failure(WSAEADDRINUSE);
        }
        const streamId = nextStream++;
        socket.stream = streamId;
        streams.set(streamId, socket);
        return transport.connect(streamId, wanted).then((/** @type {any} */ opened)=>{
            if (socket.closed)
            {
                forget(socket);
                transport.disconnect(streamId, false);
                return failure(WSAENOTSOCK);
            }
            if (opened.error)
            {
                forget(socket);
                // Recorded as well as returned: a non-blocking connect learns
                // why from getsockopt(SO_ERROR) and never sees this value.
                socket.error = opened.error;
                wake(socket);
                return failure(opened.error);
            }
            socket.remote = wanted;
            socket.connected = true;
            if (opened.local)
            {
                socket.local = opened.local;
            }
            // Anything the transport delivered while the dial was in flight is
            // already queued, and a reader parked before it landed is waiting.
            wake(socket);
            return count(0);
        });
    };

    /**
     * The listener owns the accepted handle and queue even when the caller
     * connected through a different process's registry on the same adapter.
     * @param {number} family @returns {any}
     */
    const acceptedSocket = family=>makeSocket(family, SOCK_STREAM);

    /** @param {number} family @param {number} type */
    const makeSocket = (family, type)=>{
        const socket = {
            handle: 0,
            family,
            type,
            local: { host: INADDR_ANY, port: 0 },
            remote: null,
            bound: false,
            listening: false,
            connected: false,
            closed: false,
            // Set when the peer has sent everything it will send. A read of
            // an empty queue then returns zero rather than blocking.
            finished: false,
            nonBlocking: false,
            peer: null,
            // The transport's name for this connection, when the other end
            // is not in this runtime. Exactly one of `peer` and `stream` is
            // ever set: a socket is local or it is remote, never both.
            stream: null,
            rxRun: run,
            /** @type {Received[]} */
            rx: [],
            /** Bytes in the queue, updated on enqueue and consumption. */
            rxBytes: 0,
            /** @type {any[]} */
            backlog: [],
            /** @type {(() => void)[]} */
            waiters: [],
            /** @type {Operation[]} */
            operations: [],
            /** @type {Map<number, number>} */
            options: new Map(),
            error: 0,
            /** Overlapped operations with nowhere to report completion yet. */
            pending: [],
            /** The numbers it has beside `handle`. @type {number[]} */
            others: [],
        };
        socket.handle = numbers ? numbers.open(socket) : nextHandle++;
        sockets.set(socket.handle, socket);
        return socket;
    };

    const api = {
        /** Completions still run after disposal, when guest memory is no longer ours. */
        get disposed(){
            return disposed;
        },

        /** The address this machine answers to: the network's, or the loopback. */
        localAddress: self,

        /** @param {number} handle */
        get(handle){
            return sockets.get(handle >>> 0) ?? null;
        },

        /** @param {number} handle */
        isValid: handle=>sockets.has(handle >>> 0),

        /** @param {number} family @param {number} type */
        create(family, type){
            if (type !== SOCK_STREAM && type !== SOCK_DGRAM)
            {
                return failure(WSAEOPNOTSUPP);
            }
            return count(makeSocket(family, type).handle);
        },

        /** @param {any} socket @param {{ host: number, port: number }} address */
        bind(socket, address){
            if (socket.bound)
            {
                return failure(WSAEINVAL);
            }
            const wanted = normalise(address);
            if (wanted.port === 0)
            {
                return claimPort(socket) ? count(0) : failure(WSAEADDRINUSE);
            }
            if (!adapter.bind(addressKey(isStream(socket), wanted), socket))
            {
                return failure(WSAEADDRINUSE);
            }
            socket.local = wanted;
            socket.bound = true;
            // A datagram socket is reachable the moment it is bound; a stream
            // socket is not reachable until it listens, so its announcement
            // waits for that rather than accepting on a port nobody serves.
            if (!isStream(socket))
            {
                transport.listen(false, wanted.port);
            }
            return count(0);
        },

        /** @param {any} socket */
        listen(socket){
            if (!isStream(socket))
            {
                return failure(WSAEOPNOTSUPP);
            }
            if (!socket.bound && !claimPort(socket))
            {
                return failure(WSAEADDRINUSE);
            }
            socket.listening = true;
            socket.acceptedSocket = acceptedSocket;
            transport.listen(true, socket.local.port);
            return count(0);
        },

        /**
         * Connects, which for a datagram socket only records a default
         * destination -- that is what connect() means on UDP, and it also makes
         * plain send/recv legal on it afterwards.
         *
         * @param {any} socket @param {{ host: number, port: number }} address
         * @param {() => void} [beforeDial] Reserve pending I/O before any dial side effect.
         */
        connect(socket, address, beforeDial){
            const wanted = normalise(address);
            if (!isStream(socket))
            {
                socket.remote = wanted;
                socket.connected = true;
                if (!socket.bound && !claimPort(socket))
                {
                    return failure(WSAEADDRINUSE);
                }
                return count(0);
            }
            if (socket.connected)
            {
                return failure(WSAEISCONN);
            }
            if (!mine(wanted))
            {
                beforeDial?.();
                return dial(socket, wanted);
            }

            const listener = adapter.find(addressKey(true, wanted));
            if (!listener || !listener.listening || listener.closed)
            {
                // Nothing is listening there. Recorded for SO_ERROR as well as
                // returned, because a caller that used a non-blocking connect
                // reads it there rather than from the failing call.
                socket.error = WSAECONNREFUSED;
                return failure(WSAECONNREFUSED);
            }
            if (!socket.bound && !claimPort(socket))
            {
                return failure(WSAEADDRINUSE);
            }

            // The accepted end exists from the moment the connection does, not
            // from the moment accept() gets round to it: bytes the client sends
            // immediately have to land somewhere.
            const server = listener.acceptedSocket(socket.family);
            server.local = listener.local;
            server.remote = socket.local;
            server.connected = true;
            server.peer = socket;

            socket.remote = wanted;
            socket.connected = true;
            socket.peer = server;

            listener.backlog.push(server);
            wake(listener);
            return count(0);
        },

        /**
         * AcceptEx supplies the target socket. Validate it before consuming
         * a connection, then move the queue and the live peer as one unit.
         * @param {any} socket @param {any} [target]
         */
        accept(socket, target){
            if (socket.closed || target?.closed)
            {
                return failure(WSAENOTSOCK);
            }
            if (!socket.listening || (target && (!isStream(target) || target.connected
                || target.bound || target.stream !== null)))
            {
                return failure(WSAEINVAL);
            }
            if (socket.backlog.length === 0)
            {
                return failure(WSAEWOULDBLOCK);
            }
            const ready = socket.backlog.shift();
            if (!target)
            {
                return count(ready.handle);
            }
            target.local = ready.local;
            target.remote = ready.remote;
            target.connected = true;
            target.finished = ready.finished;
            target.error = ready.error;
            target.peer = ready.peer;
            if (ready.peer)
            {
                ready.peer.peer = target;
                ready.peer = null;
            }
            if (ready.stream !== null)
            {
                streams.set(ready.stream, target);
                target.stream = ready.stream;
                ready.stream = null;
            }
            target.rx = ready.rx;
            target.rxBytes = ready.rxBytes;
            ready.rx = [];
            ready.rxBytes = 0;
            api.close(ready);
            return count(target.handle);
        },

        /**
         * @param {any} socket @param {Payload} bytes
         * @param {{ host: number, port: number } | null} [to] @param {number} [offset]
         */
        send(socket, bytes, to = null, offset = 0){
            if (socket.closed)
            {
                return failure(WSAENOTSOCK);
            }
            const length = bytes.length - offset;
            if (isStream(socket))
            {
                if (!socket.connected || !(socket.peer || socket.stream !== null))
                {
                    return failure(WSAENOTCONN);
                }
                if (socket.sentFin)
                {
                    return failure(WSAECONNRESET);
                }
                const offered = bytes instanceof Uint8Array ? length : bytes.streamLength(offset);
                if (socket.stream !== null)
                {
                    transport.send(socket.stream, packet(bytes, offset, offered));
                    return count(offered);
                }
                if (socket.peer.closed)
                {
                    return failure(WSAECONNRESET);
                }
                // As much as the connection holds, and no more: the rest is the
                // caller's to send again, as Windows answers a stream send.
                const free = room(socket);
                if (free <= 0)
                {
                    return failure(WSAEWOULDBLOCK);
                }
                const taken = Math.min(offered, free);
                if (!taken)
                {
                    return count(0);
                }
                return enqueue(socket.peer, bytes, offset, taken);
            }

            const target = to ?? socket.remote;
            if (!target)
            {
                return failure(WSAENOTCONN);
            }
            if (!socket.bound && !claimPort(socket))
            {
                return failure(WSAEADDRINUSE);
            }
            const destination = normalise(target);
            if (!mine(destination))
            {
                transport.sendTo(socket.local, destination, packet(bytes, offset, length));
                return count(length);
            }
            const peer = adapter.find(addressKey(false, destination));
            if (peer && !peer.closed)
            {
                return enqueue(peer, bytes, offset, length, socket.local);
            }
            // A datagram to nobody is not an error. That is what "unreliable"
            // means, and a sender that treated it as one would be wrong about
            // every real network too.
            return count(length);
        },

        /**
         * @param {any} socket @param {number} length
         * @param {Put} [put] @param {number} [address]
         * @returns {{ error: number } | { value: number, bytes?: Uint8Array,
         *            from?: { host: number, port: number }, truncated?: boolean }}
         */
        receive(socket, length, put, address = 0){
            if (socket.closed || socket.rxRun?.scope?.closed)
            {
                return failure(WSAENOTSOCK);
            }
            if (isStream(socket))
            {
                if (!socket.connected)
                {
                    return failure(WSAENOTCONN);
                }
                if (socket.rx.length > 0)
                {
                    return takeStream(socket, length, put, address);
                }
                // Nothing queued and the peer has finished: end of stream, which
                // is a zero-length read and not an error.
                if (socket.finished)
                {
                    return put ? count(0) : { value: 0, bytes: new Uint8Array(0) };
                }
                return failure(WSAEWOULDBLOCK);
            }

            if (socket.rx.length === 0)
            {
                // With no port nobody can send to it: refused, not waited for.
                return failure(socket.bound ? WSAEWOULDBLOCK : WSAEINVAL);
            }
            const datagram = socket.rx.shift();
            const size = datagram.bytes.length;
            socket.rxBytes -= size;
            try
            {
                const bytes = datagram.bytes.subarray(0, length);
                if (put && bytes.length)
                {
                    put(address, bytes);
                }
                return {
                    value: bytes.length,
                    bytes: put ? undefined : datagram.run ? ownedBytes(bytes) : bytes,
                    from: datagram.from,
                    truncated: size > length,
                };
            }
            finally
            {
                // A short receive drops the rest of the same datagram.
                datagram.dispose();
            }
        },

        /** @param {any} socket @param {number} how */
        shutdown(socket, how){
            if (!isStream(socket) || !socket.connected)
            {
                return failure(WSAENOTCONN);
            }
            if (how === SD_SEND || how === SD_BOTH)
            {
                socket.sentFin = true;
                finish(socket);
                if (socket.stream !== null)
                {
                    // Half, not full: the peer has to learn this end is done
                    // sending while this end keeps reading, which is the whole
                    // point of the call -- a request written, then its answer.
                    transport.disconnect(socket.stream, true);
                }
            }
            if (how === SD_RECEIVE || how === SD_BOTH)
            {
                discard(socket);
                if (socket.peer)
                {
                    wake(socket.peer);
                }
            }
            return count(0);
        },

        /** Release queues before the process returns its placements. */
        dispose(){
            // Set before close wakes either end of a local connection.
            disposed = true;
            for (const socket of sockets.values())
            {
                api.close(socket);
            }
        },

        /**
         * Another number for the same socket: what either is given or takes, the other has.
         *
         * @param {any} socket
         */
        duplicate(socket){
            const handle = numbers ? numbers.open(socket) : nextHandle++;
            sockets.set(handle, socket);
            socket.others.push(handle);
            return count(handle);
        },

        /**
         * One number of a socket given up; the socket ends with its last.
         *
         * @param {any} socket @param {number} [handle]
         */
        close(socket, handle = socket.handle){
            if (socket.closed)
            {
                return failure(WSAENOTSOCK);
            }
            const at = socket.others.indexOf(handle);
            if (socket.others.length > 0)
            {
                socket.handle = at >= 0 ? socket.handle : socket.others[0];
                socket.others.splice(Math.max(at, 0), 1);
                sockets.delete(handle);
                numbers?.close(handle);
                return count(0);
            }
            socket.closed = true;
            discard(socket);
            socket.rxRun = undefined;
            if (socket.bound)
            {
                adapter.unbind(addressKey(isStream(socket), socket.local));
                if (!isStream(socket) || socket.listening)
                {
                    transport.release(isStream(socket), socket.local.port);
                }
            }
            if (socket.stream !== null)
            {
                transport.disconnect(socket.stream, false);
                forget(socket);
            }
            // Anything the listener never accepted is closed with it, and each
            // of those has a client on the other end waiting to hear so.
            for (const waiting of socket.backlog)
            {
                api.close(waiting);
            }
            socket.backlog = [];
            finish(socket);
            wake(socket);
            sockets.delete(handle);
            numbers?.close(handle);
            return count(0);
        },

        /**
         * Runs an operation until it can answer: tried now and at every change of a socket it
         * watches, ended in that change. A promise later the clock may have passed a wait's end.
         *
         * @param {any[]} watched  Its own socket first: the operation ends when that one closes.
         * @param {() => any} attempt  Returns an outcome, or an error of WSAEWOULDBLOCK.
         * @param {(outcome: any) => void} settle
         * @param {(error: unknown) => void} refuse  What `attempt` or `settle` threw.
         * @param {number | null} [timeoutMs]  After it the outcome is WSAETIMEDOUT; null for none.
         */
        onceReady(watched, attempt, settle, refuse, timeoutMs = null){
            /** @type {Operation} */
            const operation = { watched, attempt, settle, refuse, trying: false, ended: false,
                timer: null };
            for (const socket of watched)
            {
                socket.operations.push(operation);
            }
            tryAgain(operation);
            if (timeoutMs !== null && !operation.ended)
            {
                operation.timer = timerAt(deadlineOf(timeoutMs), ()=>{
                    leave(operation);
                    settle(failure(WSAETIMEDOUT));
                });
            }
        },

        /**
         * The first moment one of these sockets is ready: readable, for those
         * in `read`, or able to take a send, for those in `write` - or the
         * timeout. A wake that leaves none ready (a reader made room for a
         * socket that is only being read) waits on.
         *
         * Every waiter is removed once it has settled. Leaving them attached is
         * how a later, unrelated wake-up runs a callback belonging to a call
         * that returned long ago -- and in select's case writes an fd_set into
         * a buffer the program has since reused.
         *
         * @param {any[]} read
         * @param {any[]} write
         * @param {number | null} timeoutMs
         * @returns {Promise<void>}
         */
        anyReadySoon(read, write, timeoutMs){
            const ready = ()=>read.some(readable) || write.some(writable);
            if (ready())
            {
                return Promise.resolve();
            }
            const watched = [...new Set([...read, ...write])];
            return new Promise(resolve=>{
                let settled = false;
                /** @type {ReturnType<typeof timerAt> | null} */
                let timer = null;
                const detach = ()=>{
                    for (const socket of watched)
                    {
                        const at = socket.waiters.indexOf(fire);
                        if (at >= 0)
                        {
                            socket.waiters.splice(at, 1);
                        }
                    }
                };
                const settle = ()=>{
                    if (settled)
                    {
                        return;
                    }
                    settled = true;
                    timer?.clear();
                    detach();
                    resolve();
                };
                const fire = ()=>{
                    if (settled)
                    {
                        return;
                    }
                    if (ready())
                    {
                        settle();
                        return;
                    }
                    // wake() emptied this socket's list: be on it again.
                    detach();
                    for (const socket of watched)
                    {
                        socket.waiters.push(fire);
                    }
                };
                for (const socket of watched)
                {
                    socket.waiters.push(fire);
                }
                if (timeoutMs !== null)
                {
                    timer = timerAt(deadlineOf(timeoutMs), settle);
                }
            });
        },

        /**
         * Which of these are ready: readable, able to take a send - a stream
         * while its connection has room - or holding an error.
         *
         * @param {any[]} read @param {any[]} write @param {any[]} except
         * @param {{ read: any[], write: any[], except: any[] }} [into]  filled anew
         */
        poll(read, write, except, into = { read: [], write: [], except: [] }){
            keepThose(read, readable, into.read);
            keepThose(write, writable, into.write);
            keepThose(except, failed, into.except);
            return into;
        },

        /** @param {any} socket */
        available: socket=>queued(socket),

        writable,

        /**
         * SO_ERROR is documented to clear itself, and frameworks depend on it:
         * the code is read once after the call that failed, and a second read
         * has to say there is no error now.
         *
         * @param {any} socket @param {number} option
         */
        readOption(socket, option){
            if (option === SO_ERROR)
            {
                const held = socket.error;
                socket.error = 0;
                return held;
            }
            if (option === SO_SNDBUF || option === SO_RCVBUF)
            {
                return bufferOf(socket, option);
            }
            return socket.options.get(option) ?? 0;
        },

        /** @param {any} socket @param {number} option @param {number} value */
        writeOption(socket, option, value){
            socket.options.set(option, value >>> 0);
        },

        /**
         * Names, when there is something able to answer for them.
         *
         * Null rather than an empty answer when there is no resolver: the caller
         * then keeps its synchronous local reply instead of suspending a guest
         * thread to be told what it already knew.
         *
         * @param {string} name
         * @returns {Promise<number[]> | null}
         */
        resolve: name=>transport.resolve ? transport.resolve(name) : null,

        /** Every socket, for diagnostics and for closing them all at once. */
        all: ()=>[...sockets.values()],

        diagnostics: ()=>({
            open: sockets.size,
            listening: [...sockets.values()].filter(socket=>socket.listening).length,
            connected: [...sockets.values()].filter(socket=>socket.connected).length,
            remote: streams.size,
            ...transport.diagnostics(),
        }),
    };

    /**
     * The other direction: everything the transport delivers.
     *
     * Each of these does the same two things -- append to a queue, wake whoever
     * is on it -- and deliberately nothing else. A socket filled from here is
     * indistinguishable from one filled locally, which is what lets recv,
     * select, FIONREAD and the overlapped pair stay unaware there is a network.
     *
     * @type {import('./transport.js').TransportInbound}
     */
    const inbound = {
        accepted(port, streamId, remote){
            const listener = adapter.find(addressKey(true, { host: self(), port }));
            if (!listener || !listener.listening || listener.closed)
            {
                transport.disconnect(streamId, false);
                return;
            }
            const server = listener.acceptedSocket(listener.family);
            server.local = listener.local;
            server.remote = { host: remote.host >>> 0, port: remote.port & 0xffff };
            server.connected = true;
            server.stream = streamId;
            streams.set(streamId, server);
            listener.backlog.push(server);
            wake(listener);
        },

        received(streamId, bytes){
            const socket = streams.get(streamId);
            if (!socket || socket.closed || !bytes.length)
            {
                return;
            }
            const entry = new Received(undefined, null);
            entry.bytes = bytes;
            append(socket, entry);
        },

        disconnected(streamId, error){
            const socket = streams.get(streamId);
            if (!socket)
            {
                return;
            }
            // The flag goes on this socket, not on a peer: there is no peer
            // object here, and it is this socket's reads that must return zero
            // once its queue drains.
            //
            // The stream stays mapped. A far end that only finished sending --
            // shutdown(SD_SEND), which is how a request is written before its
            // answer is read -- leaves this end still able to send, and
            // detaching here would fail that send with WSAENOTCONN.
            socket.finished = true;
            if (error)
            {
                socket.error = error;
            }
            wake(socket);
        },

        datagram(port, from, bytes){
            const socket = adapter.find(addressKey(false, { host: self(), port }));
            if (!socket || socket.closed)
            {
                return;
            }
            const entry = new Received(undefined, { host: from.host >>> 0,
                port: from.port & 0xffff });
            entry.bytes = bytes;
            append(socket, entry);
        },

        lost(error){
            for (const socket of [...streams.values()])
            {
                socket.finished = true;
                socket.error = error || TRANSPORT_LOST;
                wake(socket);
            }
        },
    };

    transport.attach(inbound);
    return api;
}
