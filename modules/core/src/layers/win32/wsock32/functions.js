/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The Winsock surface the guest calls, over the socket registry.
 *
 * This is translation and nothing else: handles into sockets, guest pointers
 * into addresses and buffers, outcomes into a return value plus an error slot.
 * Every decision about what a socket *does* is one layer down.
 *
 * Three things about the translation are worth stating, because each is a place
 * a faithful implementation looks wrong.
 *
 * The error slot is per thread. WSAGetLastError is documented that way and
 * programs rely on it: a worker thread that fails a call must not have its
 * reason overwritten by whatever the main thread did in between.
 *
 * A blocking call answers with a promise. The bridge suspends the guest thread
 * on one and resumes it with the result, which is the same machinery a file
 * read on an absent bundle block uses -- so a blocking recv costs a suspended
 * host call, not a spin.
 *
 * Anything read out of guest memory is read when the call is made, never when
 * it completes. Between those two moments the program is free to reuse the
 * buffer it passed, so a completion that goes back for the arguments finds
 * whatever is there now. The argument list itself is safe here -- the bridge
 * builds a fresh one per call -- but a WSABUF array behind a pointer is not,
 * and is copied at entry for exactly that reason.
 */

import {
    ADDRINFO, AF_INET, AF_UNSPEC, AI_ADDRCONFIG, AI_ALL, AI_CANONNAME, AI_DNS_ONLY,
    AI_NUMERICHOST, AI_NUMERICSERV, AI_PASSIVE, AI_V4MAPPED, CSADDR_INFO,
    FD_ACCEPT, FD_CLOSE, FD_CONNECT, FD_MAX_EVENTS, FD_READ, FD_WRITE, FIONBIO, FIONREAD,
    FROM_PROTOCOL_INFO, HOSTENT, INADDR_ANY, INADDR_LOOPBACK, INADDR_NONE, INVALID_SOCKET,
    NI_DGRAM, NI_NAMEREQD, NI_NUMERICHOST, NI_NUMERICSERV, POLLERR, POLLHUP, POLLNVAL,
    POLLRDBAND, POLLRDNORM, POLLWRNORM, PROTOENT, SD_BOTH,
    SOCKET_ERROR, SOCK_DGRAM, SOCK_RAW, SOCK_RDM, SOCK_SEQPACKET, SOCK_STREAM, SOL_SOCKET,
    SOCKET_ADDRESS, SOCKET_ADDRESS_LIST, SO_BSP_STATE, SO_PROTOCOL_INFOA, SO_PROTOCOL_INFOW,
    SO_TYPE, WSABUF, WSADESCRIPTION, WSAMSG, WSAPOLLFD, WSAPROTOCOL_INFO,
    WSASYSSTATUS,
    WSAEAFNOSUPPORT, WSAEFAULT, WSAEINVAL, WSAENOTSOCK, WSAEMSGSIZE, WSAEOPNOTSUPP,
    WSAESOCKTNOSUPPORT, WSAEWOULDBLOCK, WSAHOST_NOT_FOUND, WSANOTINITIALISED, WSANO_DATA,
    WSANO_RECOVERY, WSATYPE_NOT_FOUND, WSA_INVALID_HANDLE, WSA_INVALID_PARAMETER,
    WSA_IO_INCOMPLETE, WSA_IO_PENDING, WSA_MAXIMUM_WAIT_EVENTS, WSA_NOT_ENOUGH_MEMORY,
    WSA_OPERATION_ABORTED, WSA_WAIT_FAILED, wsaDataAt,
} from './constants.js';
import {
    SOCKADDR_IN_SIZE, formatAddress, parseAddress, readSockaddr, swap16, swap32, writeSockaddr,
} from './sockaddr.js';
import {
    formatIpv4Text, formatIpv6Text, parseIpv4Endpoint, parseIpv4Text, parseIpv6Endpoint,
    parseIpv6Text,
} from './inet.js';
import { guestInput } from '../kernel32/byte-input.js';
import { HOSTNAME, isThisMachine } from './names.js';
import { encodeAnsi } from '../kernel32/locale.js';
import { createRefusals } from '../common/refusal.js';
import { bufferPort, guestBytesEqual, verifyGuestRange, writeRange } from '../../../system/port.js';
import { struct } from '../../../system/layout.js';
import { ByteRange, roomDenied } from '../../../system/byte-range.js';
import { paired } from '../common/text.js';
import { utf16z } from '../common/utf16.js';
import { overlappedLayout, overlappedResult } from '../common/overlapped.js';
import { readToEnd } from '../common/stream-read.js';
import { afterWait } from '../after-wait.js';

export { HOSTNAME };

/**
 * The services of the services file Windows ships that a program may ask for
 * by name: each with its port and the protocols it is listed for.
 *
 * @type {[string, number, string[]][]}
 */
const SERVICES = [
    ['echo', 7, ['tcp', 'udp']], ['discard', 9, ['tcp', 'udp']], ['daytime', 13, ['tcp', 'udp']],
    ['ftp-data', 20, ['tcp']], ['ftp', 21, ['tcp']], ['telnet', 23, ['tcp']],
    ['smtp', 25, ['tcp']], ['time', 37, ['tcp', 'udp']], ['domain', 53, ['tcp', 'udp']],
    ['tftp', 69, ['udp']], ['gopher', 70, ['tcp']], ['finger', 79, ['tcp']],
    ['http', 80, ['tcp']], ['pop3', 110, ['tcp']], ['nntp', 119, ['tcp']], ['ntp', 123, ['udp']],
    ['imap', 143, ['tcp']], ['snmp', 161, ['udp']], ['irc', 194, ['tcp']],
    ['https', 443, ['tcp', 'udp']],
];

/** struct servent: winsock.h puts the protocol before the port under _WIN64. */
const SERVENT = {
    4: struct([['s_name', 'ptr'], ['s_aliases', 'ptr'], ['s_port', 'i16'], ['s_proto', 'ptr']]),
    8: struct([['s_name', 'ptr'], ['s_aliases', 'ptr'], ['s_proto', 'ptr'], ['s_port', 'i16']]),
};
/** One of the head and tail descriptors in TRANSMIT_FILE_BUFFERS. */
const TRANSMIT_BUFFER = struct([['buf', 'ptr'], ['len', 'u32']]);
/** fd_set: a count, then that many handles (FD_SETSIZE room). */
const FD_SET = struct([['fd_count', 'u32'], ['fd_array', 'ptr', 64]]);

/** The one extension lookup a program makes before it settles for the plain calls. */
const SIO_GET_EXTENSION_FUNCTION_POINTER = 0xc8000006;
/**
 * The WSAIoctl controls a program sets on a socket as it makes it (mstcpip.h,
 * ws2def.h): what a UDP socket does with an ICMP unreachable or a TTL
 * expiry, TCP keep-alive's timing, the loopback fast path, the base
 * provider's handle, and the address a socket would send from.
 */
const SIO_KEEPALIVE_VALS = 0x98000004;
const SIO_UDP_CONNRESET = 0x9800000c;
const SIO_UDP_NETRESET = 0x9800000f;
const SIO_LOOPBACK_FAST_PATH = 0x98000010;
const SIO_BASE_HANDLE = 0x48000022;
const SIO_ADDRESS_LIST_QUERY = 0x48000016;
const SIO_ROUTING_INTERFACE_QUERY = 0xc8000014;

/**
 * The extension functions SIO_GET_EXTENSION_FUNCTION_POINTER names by GUID
 * (mswsock.h), each the mswsock export of the same name: a program built for
 * completion ports asks for these before it opens a connection.
 */
const EXTENSION_GUIDS = Object.freeze({
    'b5367df1-cbac-11cf-95ca-00805f48a192': 'AcceptEx',
    'b5367df2-cbac-11cf-95ca-00805f48a192': 'GetAcceptExSockaddrs',
    'b5367df0-cbac-11cf-95ca-00805f48a192': 'TransmitFile',
    '25a207b9-ddf3-4660-8ee9-76e58c74063e': 'ConnectEx',
    '7fda2e11-8630-436f-a031-f536a6eec157': 'DisconnectEx',
});

/**
 * The protocols of the protocol file Windows ships, each with its number and
 * the alias that file gives it.
 *
 * @type {[string, number, string][]}
 */
const PROTOCOLS = [
    ['ip', 0, 'IP'], ['icmp', 1, 'ICMP'], ['ggp', 3, 'GGP'], ['tcp', 6, 'TCP'],
    ['egp', 8, 'EGP'], ['pup', 12, 'PUP'], ['udp', 17, 'UDP'], ['hmp', 20, 'HMP'],
    ['xns-idp', 22, 'XNS-IDP'], ['rdp', 27, 'RDP'], ['rvd', 66, 'RVD'],
];

/**
 * What an overlapped operation's Internal word holds: the status the system
 * keeps there, pending until the operation completes, then its outcome.
 */
const STATUS_SUCCESS = 0;
const STATUS_PENDING = 0x103;
const STATUS_BUFFER_OVERFLOW = 0x80000005;
const STATUS_UNSUCCESSFUL = 0xc0000001;
const STATUS_CANCELLED = 0xc0000120;

/** WSARecv's flags word, as it comes back: nothing partial is ever reported. */
const NO_FLAGS = 0;

/** TransmitFile's flags: a disconnect after the data, and the reuse that needs one. */
const TF_DISCONNECT = 0x01;
const TF_REUSE_SOCKET = 0x02;
/** How much of a file TransmitFile reads at a time. */
const TRANSMIT_CHUNK = 0x10000;

/**
 * A frame goes directly into the packet owned by the queue.
 * @param {Uint8Array} out @param {number} offset @param {Uint8Array} bytes
 */
function putFrame(out, offset, bytes){
    writeRange(out, offset, bytes);
    return out;
}

/** @typedef {{pointer: number, length: number}} BufferRef */

/**
 * A single buffer or a vector captured by address. Only TransmitFile has
 * storage the caller must keep valid until the send completes. For ordinary
 * sends the unsent tail must leave the caller's memory before a wait.
 */
class GuestSend {
    /**
     * @param {import('../common/guest.js').Guest} guest
     * @param {number | BufferRef[]} source
     * @param {number} [length] @param {boolean} [retained]
     */
    constructor(guest, source, length = 0, retained = false){
        this.guest = guest;
        this.source = source;
        this.retained = retained;
        this.length = length;
        if (typeof source === 'number')
        {
            if (length)
            {
                verifyGuestRange(guest, source, length);
            }
            return;
        }
        for (const block of source)
        {
            if (block.length)
            {
                verifyGuestRange(guest, block.pointer, block.length);
                this.length += block.length;
            }
        }
    }

    /** @param {number} offset */
    streamLength(offset){
        if (!this.retained || typeof this.source === 'number')
        {
            return this.length - offset;
        }
        for (const block of this.source)
        {
            if (offset < block.length)
            {
                return Math.min(block.length - offset, TRANSMIT_CHUNK);
            }
            offset -= block.length;
        }
        return 0;
    }

    /** @param {number} offset @param {Uint8Array} out */
    readInto(offset, out){
        if (typeof this.source === 'number')
        {
            if (out.length)
            {
                this.guest.foldBytes(this.source + offset, out.length, putFrame, out);
            }
            return;
        }
        let written = 0;
        for (const block of this.source)
        {
            if (offset >= block.length)
            {
                offset -= block.length;
                continue;
            }
            const n = Math.min(block.length - offset, out.length - written);
            this.guest.foldBytes(block.pointer + offset, n, putFrame,
                out.subarray(written, written + n));
            written += n;
            if (written === out.length)
            {
                return;
            }
            offset = 0;
        }
    }
}

/**
 * The part of an ordinary send that must survive a wait. Its logical length
 * stays known even if process teardown returns its placement during the wait.
 */
class PendingSend extends ByteRange {
    /** @param {GuestSend} source @param {number} [offset] */
    constructor(source, offset = 0){
        super(source.guest.run);
        this.length = source.length - offset;
        try
        {
            this.reserve(this.length);
            source.readInto(offset, this.bytes);
        }
        catch (e){
            this.dispose();
            throw e;
        }
    }
}

/**
 * @typedef {Object} WinsockHost
 * @property {() => any} [callerThread]  With `answering`, the bridge's: `afterWait`'s.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {import('../common/guest.js').Guest} guest  its pointer size is the
 *           width of the hostent, servent, protoent, fd_set and WSABUF it lays and reads
 * @property {() => any} currentThread
 * @property {(listener: (thread: any) => void) => void} [onThreadEnd]
 * @property {any} heap                 Allocates the buffers we hand back pointers to.
 * @property {any} registry             The socket registry.
 * @property {number} [processId]       This process's, the one a duplicate can go to.
 * @property {(message: { hwnd: number, message: number, wParam: number,
 *             lParam: number }) => void} post
 *           Where a readiness notification goes -- the same window queue
 *           PostMessage uses, so a program's own PeekMessage loop sees it.
 * @property {(handle: number) => void} signalEvent
 * @property {(handle: number) => void} resetEvent
 *           Signals a kernel event object by its guest handle, for
 *           WSAEventSelect. A stale or mistyped handle is the program's
 *           mistake, not a fault here.
 * @property {(name: string) => ((args: number[]) => any) | undefined} [kernel32]
 *           Another kernel32 export's handler, by name, read when it is
 *           called: a WSAEVENT is a kernel event, so the event calls are
 *           CreateEvent, SetEvent and the waits under other names, and
 *           TransmitFile reads its file through ReadFile. Absent, those
 *           calls are refused.
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {boolean} [tellsFailedConnect]  WSAPoll does, as Windows 10 from its 2004 on.
 * @property {(name: string) => number | Promise<number>} [extension]
 *           Where mswsock's export of this name is, mswsock loaded first if
 *           it is not yet, as ws2_32 loads it for its provider; zero for one
 *           it does not export. Absent, the extension lookup is refused.
 * @property {(socket: number, bytes: number, overlapped: number, status: number,
 *     atOnce: boolean) => void} [completed]
 *           An overlapped operation on a socket finished: the packet the
 *           completion port the socket is bound to owes (kernel32's), left out
 *           for one that finished in its own call when the socket's completion
 *           modes skip those. Its WSAOVERLAPPED and event are written here.
 */

const AF_INET6 = 23;
const WSASERVICE_NOT_FOUND = 10108;
const WSAENOBUFS = 10055;

/** The base provider every Windows has for TCP/IP, mswsock's MSAFD, by its GUID's bytes. */
const MSAFD_TCPIP = Uint8Array.of(0xa0, 0x1a, 0x0f, 0xe7, 0x8b, 0xab, 0xcf, 0x11,
    0x8c, 0xa3, 0x00, 0x80, 0x5f, 0x48, 0xa1, 0x92);
const MSAFD_PATH = '%SystemRoot%\\system32\\mswsock.dll';
/**
 * The two base protocols this stack carries, as the catalogue lists them:
 * TCP (guaranteed, ordered, graceful close, expedited data) and UDP
 * (connectionless, message oriented, broadcast and multipoint), both with
 * IFS handles and matching protocol zero.
 */
const BASE_PROTOCOLS = Object.freeze([
    { name: 'MSAFD Tcpip [TCP/IP]', catalog: 1001, type: SOCK_STREAM, protocol: 6,
        flags: 0x20066, messageSize: 0 },
    { name: 'MSAFD Tcpip [UDP/IP]', catalog: 1002, type: SOCK_DGRAM, protocol: 17,
        flags: 0x20e09, messageSize: 65527 },
]);

/**
 * @param {WinsockHost} host
 */
export function createWinsockFunctions(host){
    const andThen = afterWait(host);
    const { guest, registry, post, signalEvent, resetEvent } = host;

    /**
     * The last error, per thread.
     *
     * Keyed by the thread object the kernel hands out rather than by an id,
     * because the object is what identifies a thread everywhere else here and
     * an id would be a second, quietly different, notion of the same thing.
     *
     * @type {Map<any, number>}
     */
    const errors = new Map();

    /** Whether WSAStartup has been called. Winsock refuses everything until it has. */
    let started = false;

    /** @param {number} code */
    const setError = code=>{
        errors.set(host.currentThread(), code >>> 0);
    };

    const lastError = ()=>errors.get(host.currentThread()) ?? 0;

    /** Fails a call: the error slot carries the reason, the return value only says "failed". */
    const fail = (/** @type {number} */ code, /** @type {number} */ result = SOCKET_ERROR)=>{
        setError(code);
        return result >>> 0;
    };

    /** Succeeds. The slot is not cleared -- Winsock leaves it alone on success. */
    const ok = (/** @type {number} */ result = 0)=>result >>> 0;


    /**
     * WSAHtonl and its kin: the value swapped into network order, written
     * where the caller asked, as a long or a short.
     *
     * @param {number[]} args @param {2 | 4} size
     */
    const orderFor = ([handle, value, out], size)=>{
        if (!socketOf(handle))
        {
            return fail(WSAENOTSOCK);
        }
        if (!out)
        {
            return fail(WSAEFAULT);
        }
        if (size === 4)
        {
            guest.set32(out, swap32(value >>> 0));
        }
        else
        {
            guest.set16(out, swap16(value & 0xffff));
        }
        return ok(0);
    };

    /** Terminated, in the ANSI page a name a program passes is read in. @param {string} text */
    const sz = text=>encodeAnsi(`${text}\0`);

    /**
     * Resolves a handle, or reports that it is not a socket. A stale handle is
     * a return code and never a fault: programs do close a socket twice.
     *
     * @param {number} handle
     */
    const socketOf = handle=>registry.get(handle);

    /**
     * Every call but the four startup ones needs the library to have been
     * started, and Winsock is documented to say so rather than working anyway.
     */
    const needStarted = ()=>started ? null : WSANOTINITIALISED;

    /**
     * Outstanding WSAAsyncGetHostByName tasks, keyed by the handle it gave
     * back. Held only long enough to know whether WSACancelAsyncRequest
     * reached it before its resolution did -- there is nothing else here for
     * a program to ask about one.
     *
     * @type {Map<number, { cancelled: boolean }>}
     */
    const asyncTasks = new Map();
    let nextAsyncTask = 1;

    /**
     * The buffers of the calls documented to return a pointer into library memory: one a name and
     * a thread, good until that thread's next call, and given back as it ends.
     *
     * @type {Map<any, Map<string, number>>}
     */
    const statics = new Map();
    host.onThreadEnd?.(thread=>{
        statics.get(thread)?.forEach(address=>void host.heap.free?.(address));
        statics.delete(thread);
        errors.delete(thread);
    });

    /** @param {string} name @param {number} bytes */
    const staticBuffer = (name, bytes)=>{
        const thread = host.currentThread();
        const kept = statics.get(thread) ?? new Map();
        const held = kept.get(name);
        if (held !== undefined)
        {
            return held;
        }
        const address = host.heap.allocate(bytes);
        statics.set(thread, kept.set(name, address));
        return address;
    };

    /**
     * The protocol a service lookup is narrowed to, lowercased, or null for any.
     *
     * @param {number} pointer
     */
    const protoOf = pointer=>(pointer === 0 ? null : guest.cstr(pointer, 16).toLowerCase());

    /**
     * A service as struct servent, in the buffer both lookups share: named by
     * the protocol asked for, or the first it is listed for.
     *
     * @param {[string, number, string[]]} service @param {string | null} proto
     */
    const writeServent = ([name, port, protocols], proto)=>{
        const layout = SERVENT[POINTER].at(POINTER);
        const block = staticBuffer('servent', layout.SIZE + 48);
        const nameAt = block + layout.SIZE;
        const aliasesAt = nameAt + 32;
        const protoAt = aliasesAt + POINTER;
        guest.writeAnsi(nameAt, name);
        guest.setPtr(aliasesAt, 0);
        guest.writeAnsi(protoAt, proto ?? protocols[0]);
        const record = new Uint8Array(layout.SIZE);
        const fields = bufferPort(record, POINTER);
        fields.setPtr(layout.s_name, nameAt);
        fields.setPtr(layout.s_aliases, aliasesAt);
        fields.set16(layout.s_port, swap16(port));
        fields.setPtr(layout.s_proto, protoAt);
        guest.setBytes(block, record);
        return block;
    };

    /**
     * Reads a WSABUF array as values, at call time.
     *
     * The array lives in guest memory the caller may reuse the moment this
     * returns, so what a later completion needs has to be taken now. This is
     * the whole of the async-callback invariant at this boundary.
     *
     * @param {number} pointer @param {number} count
     * @returns {BufferRef[]}
     */
    const readBuffers = (pointer, count)=>{
        const buffers = [];
        const buffer = WSABUF.at(POINTER);
        for (let at = 0; at < count; at++)
        {
            const entry = pointer + at * buffer.SIZE;
            buffers.push({ length: guest.u32(entry + buffer.len),
                pointer: guest.ptr(entry + buffer.buf) });
        }
        return buffers;
    };

    /** How many bytes a WSABUF array offers in total. */
    const totalOf = (/** @type {{ length: number }[]} */ buffers)=>
        buffers.reduce((sum, buffer)=>sum + buffer.length, 0);

    /**
     * Carry the WSABUF cursor across queue entries. The socket supplies no
     * more than the length of the array captured on entry.
     * @param {BufferRef[]} buffers
     * @returns {(offset: number, part: Uint8Array) => void}
     */
    const scatter = buffers=>{
        let index = 0;
        let within = 0;
        return (offset, part)=>{
            let at = 0;
            while (at < part.length)
            {
                const buffer = buffers[index];
                const count = Math.min(buffer.length - within, part.length - at);
                if (count)
                {
                    guest.setBytes(buffer.pointer + within, part.subarray(at, at + count));
                    within += count;
                    at += count;
                }
                if (within === buffer.length)
                {
                    index++;
                    within = 0;
                }
            }
        };
    };

    /**
     * What a call that waits answers, once its socket lets it.
     *
     * @param {any[]} watched  Its own socket first, or all it asks after.
     * @param {() => any} attempt  Returns an outcome, or an error of WSAEWOULDBLOCK.
     * @param {number | null} [timeoutMs]
     * @returns {Promise<any>}
     */
    const until = (watched, attempt, timeoutMs = null)=>new Promise((resolve, reject)=>
        registry.onceReady(watched, attempt, resolve, reject, timeoutMs));

    /**
     * The shape every blocking call here shares: try it, and if it would block,
     * either say so or wait, depending on what the socket was set to.
     *
     * @param {any} socket
     * @param {() => any} attempt
     * @param {(outcome: any) => number} settle
     * @param {any} [outcome]  The first try's outcome, where the caller already made it.
     */
    const blocking = (socket, attempt, settle, outcome = attempt())=>{
        if (outcome.error !== WSAEWOULDBLOCK)
        {
            return settle(outcome);
        }
        if (socket.nonBlocking)
        {
            return fail(WSAEWOULDBLOCK);
        }
        return andThen(until([socket], attempt), settle);
    };

    /**
     * recv and recvfrom past their first try, apart from them: a function
     * whose variables a closure takes keeps them in an environment made at
     * every call, and the first try answers most calls a game makes.
     *
     * @param {any} socket @param {number} wanted @param {number} buffer
     * @param {number} name  Where recvfrom puts the sender; 0 for recv.
     * @param {number} lengthPointer @param {any} first
     */
    const receiveInto = (socket, wanted, buffer, name, lengthPointer, first)=>blocking(socket,
        ()=>registry.receive(socket, wanted, guest.setBytes, buffer), outcome=>{
            rearm(socket, 'read');
            if (outcome.error)
            {
                return fail(outcome.error);
            }
            if (name !== 0 && outcome.from)
            {
                writeSockaddr(guest, name, outcome.from);
                if (lengthPointer !== 0)
                {
                    guest.set32(lengthPointer, SOCKADDR_IN_SIZE);
                }
            }
            // A datagram that did not fit reports the loss, and does so
            // *after* the bytes that did fit have been handed over.
            return outcome.truncated ? fail(WSAEMSGSIZE) : ok(outcome.value);
        }, first);

    /** @typedef {PendingSend | GuestSend} Outgoing */

    /**
     * @param {any} socket @param {Outgoing} source @param {number} offset
     * @param {{ host: number, port: number } | null} [target]
     */
    const sendPart = (socket, source, offset, target = null)=>{
        if (source instanceof PendingSend)
        {
            if (source.bytes.length !== source.length)
            {
                return { error: WSA_OPERATION_ABORTED };
            }
            return registry.send(socket, source.bytes, target, offset);
        }
        return registry.send(socket, source, target, offset);
    };

    /**
     * What is left of a stream send past its first try, as an operation: it
     * answers only when every byte is handed over, as on Windows. An error
     * after some went is the answer, the rest lost with the connection. The
     * tail is the send's own until `release`.
     *
     * @param {any} socket @param {Outgoing} bytes @param {number} sent
     * @returns {{ attempt: () => any, release: () => void }}
     */
    const restOf = (socket, bytes, sent)=>{
        const total = bytes.length;
        const start = sent;
        /** @type {PendingSend | null} */
        let tail = null;
        if (bytes instanceof GuestSend && !bytes.retained)
        {
            try
            {
                tail = new PendingSend(bytes, sent);
            }
            catch (e){
                if (roomDenied(e))
                {
                    // Already queued bytes cannot be sent a second time.
                    const refused = sent ? { value: sent } : { error: WSAENOBUFS };
                    return { attempt: ()=>refused, release: ()=>{} };
                }
                throw e;
            }
        }
        return {
            attempt: ()=>{
                while (sent < total)
                {
                    const outcome = sendPart(socket, tail ?? bytes, tail ? sent - start : sent);
                    if (outcome.error)
                    {
                        return outcome;
                    }
                    sent += outcome.value;
                }
                return { value: sent };
            },
            release: ()=>tail?.dispose(),
        };
    };

    /**
     * The rest of a send whose caller waits for it.
     *
     * @param {any} socket @param {Outgoing} bytes @param {number} sent
     * @returns {Promise<any>}
     */
    const sendRest = async(socket, bytes, sent)=>{
        const rest = restOf(socket, bytes, sent);
        try
        {
            return await until([socket], rest.attempt);
        }
        finally
        {
            rest.release();
        }
    };

    /**
     * Every byte sent, now or once the connection has room for them.
     *
     * @param {any} socket @param {Outgoing} bytes
     * @param {{ host: number, port: number } | null} target
     * @param {(outcome: any) => any} settle
     */
    const sendAll = (socket, bytes, target, settle)=>{
        const first = sendPart(socket, bytes, 0, target);
        if (first.error === WSAEWOULDBLOCK)
        {
            return andThen(sendRest(socket, bytes, 0), settle);
        }
        if (first.error || first.value === bytes.length)
        {
            return settle(first);
        }
        // The next parts at once while the connection takes them; waiting only
        // once it is full.
        let sent = first.value;
        while (sent < bytes.length)
        {
            const outcome = sendPart(socket, bytes, sent);
            if (outcome.error === WSAEWOULDBLOCK)
            {
                return andThen(sendRest(socket, bytes, sent), settle);
            }
            if (outcome.error)
            {
                return settle(outcome);
            }
            sent += outcome.value;
        }
        return settle({ value: sent });
    };

    /** @param {any} outcome */
    const settleSend = outcome=>(outcome.error ? fail(outcome.error) : ok(outcome.value));

    /**
     * send, sendto and WSASend without an overlapped: a non-blocking socket
     * hands over what the connection holds, or says it would block and arms
     * FD_WRITE again; a blocking one waits until all of it went.
     *
     * @param {any} socket @param {Outgoing} bytes
     * @param {{ host: number, port: number } | null} target
     * @param {(outcome: any) => any} settle
     */
    const sendNow = (socket, bytes, target, settle)=>{
        if (!socket.nonBlocking)
        {
            return sendAll(socket, bytes, target, settle);
        }
        const outcome = sendPart(socket, bytes, 0, target);
        if (outcome.error === WSAEWOULDBLOCK)
        {
            rearm(socket, 'write');
        }
        return settle(outcome);
    };

    /** A pointer's bytes in the caller's layout. */
    const POINTER = guest.pointerSize;
    /** Where the system keeps an operation's status and count, and its event. */
    const OVERLAPPED = overlappedLayout(POINTER);
    const HOSTENT_HERE = HOSTENT.at(POINTER);
    const FDS = FD_SET.at(POINTER);
    /** How many bytes writeHostentAt needs, past what the caller already has room for. */
    const HOSTENT_BLOCK_SIZE = HOSTENT_HERE.SIZE + 64;

    /**
     * Lays out a hostent at a given block and returns it back.
     *
     * @param {number} block @param {string} name @param {number} address host order
     */
    const writeHostentAt = (block, name, address)=>{
        const nameAt = block + HOSTENT_HERE.SIZE;
        const aliasesAt = nameAt + 32;
        const listAt = aliasesAt + POINTER;
        const addressAt = listAt + 2 * POINTER;

        guest.writeAnsi(nameAt, name);
        guest.setPtr(aliasesAt, 0);
        guest.set32(addressAt, swap32(address));
        guest.setPtr(listAt, addressAt);
        guest.setPtr(listAt + POINTER, 0);

        const record = new Uint8Array(HOSTENT_HERE.SIZE);
        const fields = bufferPort(record, POINTER);
        fields.setPtr(HOSTENT_HERE.h_name, nameAt);
        fields.setPtr(HOSTENT_HERE.h_aliases, aliasesAt);
        fields.set16(HOSTENT_HERE.h_addrtype, AF_INET);
        fields.set16(HOSTENT_HERE.h_length, 4);
        fields.setPtr(HOSTENT_HERE.h_addr_list, listAt);
        guest.setBytes(block, record);
        return block;
    };

    /**
     * The gethostbyname/gethostbyaddr form: one buffer this library keeps,
     * reused rather than reallocated, valid until the next call.
     *
     * @param {string} name @param {number} address host order
     */
    const writeHostent = (name, address)=>
        writeHostentAt(staticBuffer('hostent', HOSTENT_BLOCK_SIZE), name, address);

    /** fd_set is a count followed by that many handles, each a pointer's width and aligned to it. */
    const readFdSet = (/** @type {number} */ pointer)=>{
        if (pointer === 0)
        {
            return [];
        }
        const total = guest.u32(pointer + FDS.fd_count);
        const handles = [];
        for (let at = 0; at < total; at++)
        {
            handles.push(guest.ptr(pointer + FDS.fd_array + at * POINTER));
        }
        return handles;
    };

    /**
     * Writes an fd_set back.
     *
     * The count the caller passed in is the array's capacity, and it is the only
     * thing that says how much room there is -- so more ready sockets than the
     * caller listed is a fault rather than a write past the end.
     *
     * @param {number} pointer @param {any[]} sockets
     */
    const writeFdSet = (pointer, sockets)=>{
        if (pointer === 0)
        {
            return true;
        }
        const asked = guest.u32(pointer);
        if (sockets.length > asked)
        {
            return false;
        }
        guest.set32(pointer, sockets.length);
        // In the order asked, each by the number it was asked with: a socket may have several.
        let kept = 0;
        for (let at = 0; at < asked && kept < sockets.length; at++)
        {
            const handle = guest.ptr(pointer + FDS.fd_array + at * POINTER);
            if ((socketOf(handle) ?? sockets[kept]) === sockets[kept])
            {
                guest.setPtr(pointer + FDS.fd_array + kept * POINTER, handle);
                kept++;
            }
        }
        return true;
    };

    /** The sockets of the select() being answered, and those ready: filled anew at each, as a
     * program that polls asks every frame. */
    const selected = { read: /** @type {any[]} */ ([]), write: /** @type {any[]} */ ([]), except: /** @type {any[]} */ ([]) };
    const selectedReady = { read: /** @type {any[]} */ ([]), write: /** @type {any[]} */ ([]), except: /** @type {any[]} */ ([]) };

    /** @param {number} pointer  an fd_set @param {any[]} sockets  filled anew */
    const gather = (pointer, sockets)=>{
        sockets.length = 0;
        const total = pointer === 0 ? 0 : guest.u32(pointer + FDS.fd_count);
        for (let at = 0; at < total; at++)
        {
            sockets.push(socketOf(guest.ptr(pointer + FDS.fd_array + at * POINTER)));
        }
    };

    /** The sockets a select() names into `selected`.
     * @param {number[]} args @returns {number}  why it may not ask of them, or 0 */
    const gatherSets = args=>{
        gather(args[1], selected.read);
        gather(args[2], selected.write);
        gather(args[3], selected.except);
        if (!selected.read.every(Boolean) || !selected.write.every(Boolean)
            || !selected.except.every(Boolean))
        {
            return WSAENOTSOCK;
        }
        // WSAAsyncSelect/WSAEventSelect and select() are two ways of
        // asking the same question, and Winsock refuses to answer
        // both at once for one socket.
        return selected.read.some(notifying) || selected.write.some(notifying)
            || selected.except.some(notifying) ? WSAEINVAL : 0;
    };

    /** select()'s answer: its sets as they are ready, and how many.
     * @param {number[]} args @param {{ read: any[], write: any[], except: any[] }} ready */
    const writeReady = (args, ready)=>(!writeFdSet(args[1], ready.read)
        || !writeFdSet(args[2], ready.write) || !writeFdSet(args[3], ready.except)
        ? fail(WSAEFAULT) : ok(ready.read.length + ready.write.length + ready.except.length));

    /**
     * What WSAPoll tells of a socket: what it was asked, and always an end or an error. The end
     * of what the peer sends is POLLHUP, and nothing to read once all of it was read.
     *
     * @param {any} socket @param {number} events
     */
    const polled = (socket, events)=>{
        if (socket.closed)
        {
            return POLLNVAL;
        }
        if (isStream(socket) && !socket.connected && !socket.listening)
        {
            // A connect that failed is told of from Windows 10 2004 on; before, never.
            return socket.error !== 0 && host.tellsFailedConnect
                ? POLLHUP | POLLERR | events & POLLWRNORM : 0;
        }
        const readable = socket.rx.length > 0 || socket.backlog.length > 0;
        return (readable ? events & POLLRDNORM : 0)
            | (registry.writable(socket) ? events & POLLWRNORM : 0)
            | (socket.finished ? POLLHUP : 0) | (socket.error !== 0 ? POLLERR : 0);
    };

    /** A select() that waits, over lists of its own: another may be asked meanwhile.
     * @param {number[]} args  its own @param {number | null} milliseconds */
    const selectSoon = (args, milliseconds)=>{
        const [read, write, except] = [selected.read.slice(), selected.write.slice(),
            selected.except.slice()];
        return andThen(registry.anyReadySoon(read, write, milliseconds),
            ()=>writeReady(args, registry.poll(read, write, except)));
    };

    /**
     * Readiness as a window message (WSAAsyncSelect) or a kernel event
     * (WSAEventSelect), over the same per-socket state machine.
     *
     * Both notify on the same four edges -- writable, a connection to
     * accept, bytes to read, the peer done -- and both are level-triggered
     * with the same re-enable rule: FD_READ waits for `recv` to be called
     * again before it can fire a second time, FD_ACCEPT waits for `accept`.
     * FD_WRITE and FD_CLOSE need no re-enabling here, because nothing in
     * this stack ever reports WSAEWOULDBLOCK from a send to clear, and a
     * closed connection has nothing further to report.
     *
     * A socket's selection lives on the socket object itself (`asyncSelect`
     * or `eventSelect`, never both), alongside `nonBlocking` and the rest of
     * what functions.js already keeps there directly.
     */

    /** The bit position WSAEnumNetworkEvents' iErrorCode[] answers about. */
    const eventBit = (/** @type {number} */ event)=>Math.log2(event) | 0;

    /**
     * Delivers one event: a posted message for WSAAsyncSelect, an
     * accumulated bit plus a signalled kernel event for WSAEventSelect.
     *
     * @param {any} socket @param {number} event @param {number} error
     */
    const notify = (socket, event, error)=>{
        if (registry.disposed)
        {
            return;
        }
        const select = socket.asyncSelect;
        if (select)
        {
            post({
                hwnd: select.hwnd, message: select.msg, wParam: select.handle,
                lParam: ((event & 0xffff) | ((error & 0xffff) << 16)) >>> 0,
            });
            return;
        }
        const armed = socket.eventSelect;
        if (armed)
        {
            const bit = eventBit(event);
            armed.pending |= 1 << bit;
            armed.errors[bit] = error & 0xffff;
            signalEvent(armed.handle);
        }
    };

    /** Whichever of the two selections is active, or undefined. */
    const selectionOf = (/** @type {any} */ socket)=>socket.asyncSelect || socket.eventSelect;

    /** Whether a socket has either kind of notification armed -- select()'s exclusion. */
    const notifying = (/** @type {any} */ socket)=>Boolean(selectionOf(socket));

    /** @param {any} socket */
    const isStream = socket=>socket.type === SOCK_STREAM;

    const isWritable = registry.writable;

    /**
     * Checks every edge but FD_CONNECT, which only ever fires from the
     * connect call itself -- there being nothing to poll for it here, a
     * local connect never being pending and a remote one settling its own
     * promise once, exactly where the attempt was made.
     *
     * @param {any} socket
     */
    const pumpSelection = socket=>{
        const state = selectionOf(socket);
        if (!state || socket.closed)
        {
            return;
        }
        if ((state.mask & FD_WRITE) && !state.writeSent && isWritable(socket))
        {
            state.writeSent = true;
            notify(socket, FD_WRITE, 0);
        }
        if ((state.mask & FD_ACCEPT) && state.acceptArmed && socket.backlog.length > 0)
        {
            state.acceptArmed = false;
            notify(socket, FD_ACCEPT, 0);
        }
        if ((state.mask & FD_READ) && state.readArmed && socket.rx.length > 0)
        {
            state.readArmed = false;
            notify(socket, FD_READ, 0);
        }
        if ((state.mask & FD_CLOSE) && !state.closeSent && socket.finished)
        {
            state.closeSent = true;
            notify(socket, FD_CLOSE, socket.error || 0);
        }
    };

    /**
     * Re-enables FD_READ, FD_ACCEPT or FD_WRITE, then re-checks at once: the
     * call that re-enabled it may itself have left more to report -- a `recv`
     * for less than what was queued, an `accept` with another connection still
     * backlogged, a send that found the connection full and room already made.
     *
     * @param {any} socket @param {'read' | 'accept' | 'write'} which
     */
    const rearm = (socket, which)=>{
        const state = selectionOf(socket);
        if (!state)
        {
            return;
        }
        if (which === 'read')
        {
            state.readArmed = true;
        }
        else if (which === 'write')
        {
            // FD_WRITE comes again only after a send found the connection full.
            state.writeSent = false;
        }
        else
        {
            state.acceptArmed = true;
        }
        pumpSelection(socket);
    };

    /**
     * Delivers FD_CONNECT (and, on success, whatever FD_WRITE that unlocks)
     * from the one place a connect's outcome is ever learned, whether that
     * was immediate or the far end of a promise.
     *
     * @param {any} socket @param {{ error?: number }} outcome
     */
    const notifyConnect = (socket, outcome)=>{
        const state = selectionOf(socket);
        if (!state)
        {
            return;
        }
        if (outcome.error)
        {
            if (state.mask & FD_CONNECT)
            {
                notify(socket, FD_CONNECT, outcome.error);
            }
            return;
        }
        if (state.mask & FD_CONNECT)
        {
            notify(socket, FD_CONNECT, 0);
        }
        pumpSelection(socket);
    };

    /**
     * Keeps a selection live across state changes the socket did not cause
     * itself to be asked about again.
     *
     * `registry`'s `wake` is one-shot: every waiter on a socket runs once and
     * is forgotten. A selection needs the opposite -- watching for as long as
     * it is armed -- so this re-attaches itself to the socket's waiter list
     * every time it runs, which is the same trick `readableSoon` callers use
     * one level up, done here so it never misses a second change that lands
     * before anyone has pumped messages for the first.
     *
     * @param {any} socket
     */
    const watch = socket=>{
        if (socket.watchingSelection)
        {
            return;
        }
        socket.watchingSelection = true;
        const tick = ()=>{
            pumpSelection(socket);
            if (!socket.closed && selectionOf(socket))
            {
                socket.waiters.push(tick);
            }
            else
            {
                socket.watchingSelection = false;
            }
        };
        socket.waiters.push(tick);
    };

    /**
     * socket(), and WSASocket after it has read the protocol description.
     *
     * @param {number} family @param {number} type
     */
    const createSocket = (family, type)=>{
        const missing = needStarted();
        if (missing !== null)
        {
            return fail(missing, INVALID_SOCKET);
        }
        if (family !== AF_INET)
        {
            return fail(WSAEAFNOSUPPORT, INVALID_SOCKET);
        }
        const made = registry.create(family, type);
        return made.error ? fail(made.error, INVALID_SOCKET) : ok(made.value);
    };

    /**
     * connect(), and WSAConnect without its connect data.
     *
     * @param {number} handle @param {number} name @param {number} length
     */
    const connectCall = (handle, name, length)=>{
        const socket = socketOf(handle);
        if (!socket)
        {
            return fail(WSAENOTSOCK);
        }
        if (length < SOCKADDR_IN_SIZE)
        {
            return fail(WSAEFAULT);
        }
        const address = readSockaddr(guest, name);
        if (!address)
        {
            return fail(WSAEFAULT);
        }
        // Reaching anything outside this runtime takes a round trip, so
        // the outcome may be a promise; the bridge parks the guest
        // thread on one, which is what a blocking connect does anyway.
        const settle = (/** @type {any} */ outcome)=>{
            notifyConnect(socket, outcome);
            return outcome.error ? fail(outcome.error) : ok(0);
        };
        const outcome = registry.connect(socket, address);
        return andThen(outcome, settle);
    };

    /**
     * A protoent in the one buffer this library keeps for it, valid until the
     * next call: the name, then the one alias and the list that names it.
     *
     * @param {[string, number, string]} protocol
     */
    const writeProtoent = ([name, number, alias])=>{
        const layout = PROTOENT.at(POINTER);
        const block = staticBuffer('protoent', layout.SIZE + 48);
        const nameAt = block + layout.SIZE;
        const aliasAt = nameAt + 16;
        const aliasesAt = aliasAt + 16;
        guest.writeAnsi(nameAt, name);
        guest.writeAnsi(aliasAt, alias);
        // The list: the alias, then the null that ends it, each a pointer wide.
        guest.setPtr(aliasesAt, aliasAt);
        guest.setPtr(aliasesAt + POINTER, 0);
        const record = new Uint8Array(layout.SIZE);
        const fields = bufferPort(record, POINTER);
        fields.setPtr(layout.p_name, nameAt);
        fields.setPtr(layout.p_aliases, aliasesAt);
        fields.set16(layout.p_proto, number);
        guest.setBytes(block, record);
        return block;
    };

    /** A kernel32 export's handler, read when it is called. @param {string} name */
    const kernel = name=>{
        const handler = host.kernel32?.(name);
        if (!handler)
        {
            throw new Error(`winsock: kernel32 has no ${name} to answer with`);
        }
        return handler;
    };

    /**
     * Carries the kernel's reason for a failure it just reported into this
     * library's slot: on Windows the two are one slot, and a program reads
     * WSAGetLastError after WSACloseEvent.
     *
     * @param {number} result @param {number} fallback  When the kernel kept no reason.
     */
    const kernelFailure = (result, fallback)=>{
        const code = host.kernel32?.('GetLastError')?.([]) ?? 0;
        setError(code === 0 ? fallback : code);
        return result >>> 0;
    };

    const refuse = createRefusals({ setLastError: setError, divergence: host.divergence });

    /**
     * An entry over kernel32, or -- on a host that reaches none -- its refusal.
     *
     * @param {string} sig
     * @param {{ answer: number, lastError: number }} refusal
     * @param {(args: number[]) => any} handler
     */
    const overKernel = (sig, refusal, handler)=>(host.kernel32
        ? { sig, noRoom: refusal.answer | 0, handler }
        : refuse(sig, { ...refusal, why: 'no kernel32 is reachable from winsock' }));

    /**
     * The overlapped operations still in flight, by their WSAOVERLAPPED, each
     * with what settles when it completes.
     *
     * @type {Map<number, Promise<void>>}
     */
    const inFlight = new Map();

    /**
     * How the overlapped operations that failed failed, by their WSAOVERLAPPED.
     * Only the failures: a success is what Internal already says, and keeping
     * nothing for one keeps this from growing with every operation.
     *
     * @type {Map<number, number>}
     */
    const failures = new Map();

    /** The status an outcome leaves in Internal. @param {number} error */
    const statusOf = error=>(error === 0 ? STATUS_SUCCESS
        : error === WSAEMSGSIZE ? STATUS_BUFFER_OVERFLOW
            : error === WSA_OPERATION_ABORTED ? STATUS_CANCELLED : STATUS_UNSUCCESSFUL);

    /**
     * The event an operation signals, read when the call is made: the low bit
     * only asks that no completion port be told, and the rest is the handle.
     *
     * @param {number} overlapped
     */
    const eventOf = overlapped=>(guest.u32(overlapped + OVERLAPPED.event) & ~1) >>> 0;

    /**
     * An operation begun and not yet done, as Internal says while it lasts.
     * Its event is cleared: one left signalled by the operation before would
     * end the wait for this one.
     *
     * @param {number} overlapped @param {number} event
     */
    const begin = (overlapped, event)=>{
        failures.delete(overlapped);
        overlappedResult(guest.set32, OVERLAPPED, overlapped, STATUS_PENDING, 0);
        if (event !== 0)
        {
            resetEvent(event);
        }
    };

    /**
     * Completes an operation: its status and byte count where the system keeps
     * them, then its event -- signalled also for one that completed at once,
     * which Windows signals too, so a program that waits on it either way
     * never waits for nothing -- then the packet of the completion port the
     * socket is bound to, which is what a pool of threads in
     * GetQueuedCompletionStatus waits for, for one that completed at once as
     * well. An hEvent with its low bit set asks for no packet.
     *
     * @param {number} overlapped @param {number} event
     * @param {{ error: number, bytes: number }} outcome
     * @param {any} [socket] @param {boolean} [atOnce]  Finished in its own call.
     */
    const complete = (overlapped, event, { error, bytes }, socket = null, atOnce = true)=>{
        inFlight.delete(overlapped);
        // Closing one socket still reports cancellation to the living process.
        if (registry.disposed)
        {
            return;
        }
        const quiet = (guest.u32(overlapped + OVERLAPPED.event) & 1) !== 0;
        if (error === 0)
        {
            failures.delete(overlapped);
        }
        else
        {
            failures.set(overlapped, error);
        }
        overlappedResult(guest.set32, OVERLAPPED, overlapped, statusOf(error), bytes);
        if (event !== 0)
        {
            signalEvent(event);
        }
        if (socket && !quiet)
        {
            host.completed?.(socket.handle, bytes, overlapped, statusOf(error), atOnce);
        }
    };

    /**
     * An operation left pending: it completes in the change of its sockets that lets it, on the
     * thread that made the change, before that thread's own call answers.
     *
     * @param {number} overlapped @param {number} event
     * @param {any[]} watched  Its own socket first.
     * @param {() => any} attempt
     * @param {(outcome: any) => { error: number, bytes: number }} finish
     */
    const pend = (overlapped, event, watched, attempt, finish)=>{
        begin(overlapped, event);
        let ended = false;
        const settled = new Promise((/** @type {(value: void) => void} */ resolve, reject)=>
            registry.onceReady(watched, attempt, (/** @type {any} */ outcome)=>{
                ended = true;
                const { error, bytes } = finish(outcome);
                complete(overlapped, event, { error: error === WSAENOTSOCK
                    ? WSA_OPERATION_ABORTED : error, bytes }, watched[0], false);
                resolve();
            }, reject));
        if (!ended)
        {
            inFlight.set(overlapped, settled);
        }
        fail(WSA_IO_PENDING);
    };

    /** The calls whose completion routine has been refused, said once each. */
    const routinesRefused = new Set();

    /**
     * A completion routine runs as an APC on the calling thread the next time
     * it waits alertably, and no APC queue is reachable from here. Refused
     * rather than accepted and never run: a program told the call is pending
     * waits for a routine that never comes.
     *
     * @param {string} api
     */
    const noRoutine = api=>{
        if (!routinesRefused.has(api))
        {
            routinesRefused.add(api);
            host.divergence?.(api, 'a completion routine needs an APC queue winsock cannot reach');
        }
        return fail(WSAEOPNOTSUPP);
    };

    /**
     * What WSARecv and WSARecvFrom both are. The buffers and the address to
     * fill are taken at the call; the bytes land in them now or, for an
     * overlapped call that would have waited, when they arrive -- and then the
     * operation completes in its WSAOVERLAPPED and signals its event.
     *
     * @param {{ handle: number, buffers: number, count: number, received: number,
     *     flags: number, from: number, fromLength: number, overlapped: number,
     *     routine: number }} call
     * @param {string} api
     */
    const receiveCall = (call, api)=>{
        const socket = socketOf(call.handle);
        if (!socket)
        {
            return fail(WSAENOTSOCK);
        }
        if (call.routine !== 0)
        {
            return noRoutine(api);
        }
        const from = call.from >>> 0;
        const fromLength = call.fromLength >>> 0;
        if (from !== 0 && (fromLength === 0 || (guest.u32(fromLength) | 0) < SOCKADDR_IN_SIZE))
        {
            return fail(WSAEFAULT);
        }
        const taken = readBuffers(call.buffers, call.count >>> 0);
        const overlapped = call.overlapped >>> 0;
        const event = overlapped === 0 ? 0 : eventOf(overlapped);
        const total = totalOf(taken);
        const put = scatter(taken);
        const attempt = ()=>registry.receive(socket, total, put);

        /** @param {any} outcome @returns {{ error: number, bytes: number }} */
        const deliver = outcome=>{
            // A datagram may have been taken one turn before its address is due.
            if (registry.disposed)
            {
                return { error: WSA_OPERATION_ABORTED, bytes: 0 };
            }
            rearm(socket, 'read');
            if (outcome.error)
            {
                return { error: outcome.error, bytes: 0 };
            }
            if (from !== 0 && outcome.from)
            {
                writeSockaddr(guest, from, outcome.from);
                guest.set32(fromLength, SOCKADDR_IN_SIZE);
            }
            // A datagram that did not fit is a failure that still delivered
            // what fitted, and says so after handing it over.
            return { error: outcome.truncated ? WSAEMSGSIZE : 0, bytes: outcome.value };
        };

        /** The call's own answer, once the bytes are in. @param {{ error: number, bytes: number }} result */
        const answer = result=>{
            const delivered = result.error === 0 || result.error === WSAEMSGSIZE;
            if (!delivered)
            {
                return fail(result.error);
            }
            if (overlapped !== 0)
            {
                complete(overlapped, event, result, socket);
            }
            if (call.received !== 0)
            {
                guest.set32(call.received, result.bytes);
            }
            if (call.flags !== 0)
            {
                guest.set32(call.flags, NO_FLAGS);
            }
            return result.error === 0 ? ok(0) : fail(result.error);
        };

        const first = attempt();
        if (first.error !== WSAEWOULDBLOCK)
        {
            return answer(deliver(first));
        }
        rearm(socket, 'read');
        if (overlapped !== 0)
        {
            // Pending: the counts belong to the completion, and writing them
            // now is what makes a program read a byte count for data that has
            // not arrived. A socket closed under the operation aborts it.
            const record = { kind: 'recv', overlapped, buffers: taken };
            socket.pending.push(record);
            pend(overlapped, event, [socket], attempt, outcome=>{
                const at = socket.pending.indexOf(record);
                if (at >= 0)
                {
                    socket.pending.splice(at, 1);
                }
                return deliver(outcome);
            });
            return SOCKET_ERROR;
        }
        if (socket.nonBlocking)
        {
            return fail(WSAEWOULDBLOCK);
        }
        return andThen(until([socket], attempt),
            (/** @type {any} */ outcome)=>answer(deliver(outcome)));
    };

    /**
     * WSASend and WSASendTo. An overlapped send completes at once when
     * the queue takes everything and otherwise keeps only the unsent tail.
     *
     * @param {{ handle: number, buffers: number, count: number, sent: number,
     *     to: number, toLength: number, overlapped: number, routine: number }} call
     * @param {string} api
     */
    const sendCall = (call, api)=>{
        const socket = socketOf(call.handle);
        if (!socket)
        {
            return fail(WSAENOTSOCK);
        }
        if (call.routine !== 0)
        {
            return noRoutine(api);
        }
        const to = call.to >>> 0;
        if (to !== 0 && (call.toLength | 0) < SOCKADDR_IN_SIZE)
        {
            return fail(WSAEFAULT);
        }
        const target = to === 0 ? null : readSockaddr(guest, to);
        if (to !== 0 && !target)
        {
            return fail(WSAEFAULT);
        }
        const overlapped = call.overlapped >>> 0;
        const event = overlapped === 0 ? 0 : eventOf(overlapped);
        const bytes = new GuestSend(guest, readBuffers(call.buffers, call.count >>> 0));
        /** @param {any} outcome */
        const settle = outcome=>{
            if (outcome.error)
            {
                return fail(outcome.error);
            }
            if (overlapped !== 0)
            {
                complete(overlapped, event, { error: 0, bytes: outcome.value }, socket);
            }
            if (call.sent !== 0)
            {
                guest.set32(call.sent, outcome.value);
            }
            return ok(0);
        };
        if (overlapped === 0)
        {
            return sendNow(socket, bytes, target, settle);
        }
        // Overlapped, the send is queued whole: it completes in its
        // WSAOVERLAPPED once the connection has taken every byte.
        const first = sendPart(socket, bytes, 0, target);
        if (first.error && first.error !== WSAEWOULDBLOCK)
        {
            return fail(first.error);
        }
        const sent = first.error ? 0 : first.value;
        if (sent === bytes.length)
        {
            return settle(first);
        }
        // Preserve the tail before writing any overlapping status fields.
        const rest = restOf(socket, bytes, sent);
        pend(overlapped, event, [socket], rest.attempt, outcome=>{
            rest.release();
            return outcome.error ? { error: outcome.error, bytes: 0 }
                : { error: 0, bytes: outcome.value };
        });
        return SOCKET_ERROR;
    };

    /**
     * The name a host is asked by, as a number: a literal, this machine by
     * either of its names, or -- for anything else -- null, which the
     * transport's resolver is asked about.
     *
     * @param {string} name
     */
    const resolveLocally = name=>{
        const literal = parseAddress(name);
        // The one address whose number is also inet_addr's failure.
        if (literal !== INADDR_NONE || name.trim() === '255.255.255.255')
        {
            return literal;
        }
        return name === '' || isThisMachine(name) ? INADDR_LOOPBACK : null;
    };

    /**
     * The nodes getaddrinfo handed out, so freeaddrinfo frees only what was
     * ours: a pointer it never made is the program's mistake, not a block to
     * hand back to the heap.
     *
     * @type {Set<number>}
     */
    const addrinfoNodes = new Set();

    /**
     * A getaddrinfo answer in guest memory: one node per address, each a block
     * of its own with its sockaddr after it -- so a program that frees part of
     * the chain frees exactly that part -- and the canonical name, when asked
     * for, after the first.
     *
     * @param {number[]} addresses host order
     * @param {number} port
     * @param {{ socktype: number, protocol: number }} hints
     * @param {string | null} canonical @param {import('../common/text.js').Text} text
     */
    const writeAddrinfo = (addresses, port, hints, canonical, text)=>{
        const layout = ADDRINFO.at(POINTER);
        let next = 0;
        for (let at = addresses.length - 1; at >= 0; at--)
        {
            const name = at === 0 && canonical !== null ? text.encode(canonical, true) : null;
            const block = host.heap.allocate(layout.SIZE + SOCKADDR_IN_SIZE
                + (name ? name.length : 0));
            if (block === 0)
            {
                return 0;
            }
            addrinfoNodes.add(block);
            const addressAt = block + layout.SIZE;
            const nameAt = addressAt + SOCKADDR_IN_SIZE;
            const record = new Uint8Array(layout.SIZE);
            const node = bufferPort(record, POINTER);
            node.set32(layout.ai_family, AF_INET);
            node.set32(layout.ai_socktype, hints.socktype);
            node.set32(layout.ai_protocol, hints.protocol);
            node.setPtr(layout.ai_addrlen, SOCKADDR_IN_SIZE);
            node.setPtr(layout.ai_canonname, name ? nameAt : 0);
            node.setPtr(layout.ai_addr, addressAt);
            node.setPtr(layout.ai_next, next);
            guest.setBytes(block, record);
            writeSockaddr(guest, addressAt, { host: addresses[at], port });
            if (name)
            {
                guest.setBytes(nameAt, name);
            }
            next = block;
        }
        return next;
    };

    /**
     * A getaddrinfo or getnameinfo failure: the code is the answer, and the
     * error slot holds it too.
     *
     * @param {number} code
     */
    const eai = code=>{
        setError(code);
        return code >>> 0;
    };

    /**
     * The socket calls, shared by wsock32 and ws2_32.
     *
     * One table and one registry, because they are one library as far as a
     * program is concerned: a socket made through either is usable through the
     * other, and on Windows they are the same sockets for the same reason.
     */
    /**
     * What ioctlsocket and WSAIoctl both do with a command: the argument is
     * read or written in place, so the buffered form hands in whichever of its
     * two buffers the command uses.
     *
     * @param {number} handle @param {number} command @param {number} argument
     */
    const ioctl = (handle, command, argument)=>{
        const socket = socketOf(handle);
        if (!socket)
        {
            return fail(WSAENOTSOCK);
        }
        if ((command >>> 0) === FIONBIO)
        {
            if (argument === 0)
            {
                return fail(WSAEFAULT);
            }
            socket.nonBlocking = guest.u32(argument) !== 0;
            return ok(0);
        }
        if ((command >>> 0) === FIONREAD)
        {
            if (argument === 0)
            {
                return fail(WSAEFAULT);
            }
            guest.set32(argument, registry.available(socket));
            return ok(0);
        }
        return fail(WSAEINVAL);
    };

    /** UTF-16LE with its terminator. @param {string} text */
    const wide = text=>{
        return utf16z(text);
    };

    /**
     * A protocol's WSAPROTOCOL_INFO, written where it is answered.
     *
     * @param {number} at @param {typeof BASE_PROTOCOLS[number]} entry @param {boolean} wideNames
     * @param {number} number  A socket's, in the description of a duplicate; 0 in the catalogue.
     */
    const describe = (at, entry, wideNames, number)=>{
        const layout = WSAPROTOCOL_INFO.at(POINTER, wideNames ? 2 : 1);
        guest.fill(at, 0, layout.SIZE);
        guest.set32(at + layout.dwServiceFlags1, entry.flags);
        // PFL_MATCHES_PROTOCOL_ZERO: socket(AF_INET, type, 0) finds it.
        guest.set32(at + layout.dwProviderFlags, 0x8);
        guest.setBytes(at + layout.ProviderId, MSAFD_TCPIP);
        guest.set32(at + layout.dwCatalogEntryId, entry.catalog);
        // A base protocol's chain is itself alone.
        guest.set32(at + layout.ChainLen, 1);
        guest.set32(at + layout.iVersion, 2);
        guest.set32(at + layout.iAddressFamily, AF_INET);
        guest.set32(at + layout.iMaxSockAddr, SOCKADDR_IN_SIZE);
        guest.set32(at + layout.iMinSockAddr, SOCKADDR_IN_SIZE);
        guest.set32(at + layout.iSocketType, entry.type);
        guest.set32(at + layout.iProtocol, entry.protocol);
        guest.set32(at + layout.dwMessageSize, entry.messageSize);
        guest.set32(at + layout.dwProviderReserved, number);
        guest.setText(at + layout.szProtocol, entry.name, wideNames);
    };

    /** The catalogue's entry of a socket's protocol. @param {any} socket */
    const protocolOf = socket=>/** @type {typeof BASE_PROTOCOLS[number]} */ (
        BASE_PROTOCOLS.find(protocol=>protocol.type === socket.type));

    /**
     * CSADDR_INFO of a socket, its two names after it; one it does not have yet is a null
     * address of no length.
     *
     * @param {number} at @param {any} socket
     */
    const describeState = (at, socket)=>{
        const layout = CSADDR_INFO.at(POINTER);
        const address = SOCKET_ADDRESS.at(POINTER);
        guest.fill(at, 0, layout.SIZE);
        const local = socket.bound || socket.connected ? socket.local : null;
        [[layout.LocalAddr, local], [layout.RemoteAddr, socket.remote]]
            .forEach(([field, known], index)=>{
                if (known)
                {
                    const place = at + layout.SIZE + index * SOCKADDR_IN_SIZE;
                    guest.setPtr(at + field + address.lpSockaddr, place);
                    guest.set32(at + field + address.iSockaddrLength, SOCKADDR_IN_SIZE);
                    writeSockaddr(guest, place, known);
                }
            });
        guest.set32(at + layout.iSocketType, socket.type);
        guest.set32(at + layout.iProtocol, protocolOf(socket).protocol);
    };

    /** The bytes of an option whose value is a structure; 0 for one that is a number.
     * @param {number} option */
    const optionSize = option=>(option === SO_BSP_STATE
        ? CSADDR_INFO.at(POINTER).SIZE + 2 * SOCKADDR_IN_SIZE
        : option === SO_PROTOCOL_INFOA ? WSAPROTOCOL_INFO.at(POINTER, 1).SIZE
            : option === SO_PROTOCOL_INFOW ? WSAPROTOCOL_INFO.at(POINTER, 2).SIZE : 0);

    /**
     * The protocol catalogue into `buffer`, as WSCEnumProtocols and
     * WSAEnumProtocols give it: the base protocols the zero-terminated list
     * at `protocols` names (all, without one), their count as the answer.
     *
     * @param {number} protocols @param {number} buffer @param {number} length
     * @param {boolean} wideNames @param {(code: number) => number} refuseWith
     */
    const enumProtocols = (protocols, buffer, length, wideNames, refuseWith)=>{
        if ((length >>> 0) === 0)
        {
            return refuseWith(WSAEFAULT);
        }
        /** @type {number[] | null} */
        let wanted = null;
        if (protocols !== 0)
        {
            wanted = [];
            for (let at = protocols; wanted.length < 64; at += 4)
            {
                const protocol = guest.u32(at);
                if (protocol === 0)
                {
                    break;
                }
                wanted.push(protocol);
            }
        }
        const chosen = BASE_PROTOCOLS.filter(entry=>wanted === null
            || wanted.includes(entry.protocol));
        const size = WSAPROTOCOL_INFO.at(POINTER, wideNames ? 2 : 1).SIZE;
        if (!buffer || guest.u32(length) < chosen.length * size)
        {
            guest.set32(length, chosen.length * size);
            return refuseWith(WSAENOBUFS);
        }
        chosen.forEach((entry, index)=>{
            describe(buffer + index * size, entry, wideNames, 0);
        });
        return chosen.length;
    };

    /** What a hint may ask. With IPv4 alone here, those of IPv6 and of the DNS change nothing. */
    const ADDRINFO_FLAGS = AI_PASSIVE | AI_CANONNAME | AI_NUMERICHOST | AI_NUMERICSERV
        | AI_DNS_ONLY | AI_ALL | AI_ADDRCONFIG | AI_V4MAPPED;

    /*
     * The BSD names of resolving and their wide twins, which are not an A and a W of one name:
     * each pair one function, given the text of its width.
     */

    /** @type {import('../common/text.js').PairedHandler} */
    const addressesOf = ([nodePointer, servicePointer, hintsPointer, result], text)=>{
        if (result !== 0)
        {
            guest.setPtr(result, 0);
        }
        if (!started)
        {
            return eai(WSANOTINITIALISED);
        }
        if (!result)
        {
            return eai(WSAEINVAL);
        }
        if (!nodePointer && !servicePointer)
        {
            return eai(WSAHOST_NOT_FOUND);
        }
        let flags = 0;
        let family = AF_UNSPEC;
        let socktype = 0;
        let protocol = 0;
        if (hintsPointer !== 0)
        {
            const hinted = ADDRINFO.at(POINTER);
            flags = guest.i32(hintsPointer + hinted.ai_flags);
            family = guest.i32(hintsPointer + hinted.ai_family);
            socktype = guest.i32(hintsPointer + hinted.ai_socktype);
            protocol = guest.i32(hintsPointer + hinted.ai_protocol);
            // A hint's other members are documented to be zero.
            if ([hinted.ai_addrlen, hinted.ai_canonname, hinted.ai_addr,
                hinted.ai_next].some(at=>guest.ptr(hintsPointer + at) !== 0))
            {
                return eai(WSANO_RECOVERY);
            }
        }
        if ((flags & ~ADDRINFO_FLAGS) !== 0
            || ((flags & AI_CANONNAME) !== 0 && !nodePointer))
        {
            return eai(WSAEINVAL);
        }
        if (family !== AF_UNSPEC && family !== AF_INET)
        {
            return eai(WSAEAFNOSUPPORT);
        }
        if (![0, SOCK_STREAM, SOCK_DGRAM, SOCK_RAW, SOCK_RDM, SOCK_SEQPACKET]
            .includes(socktype))
        {
            return eai(WSAESOCKTNOSUPPORT);
        }

        let port = 0;
        if (servicePointer !== 0)
        {
            const service = text.read(servicePointer, 64);
            if (/^\d*$/.test(service))
            {
                port = Number(service);
                if (port > 0xffff)
                {
                    return eai(WSATYPE_NOT_FOUND);
                }
            }
            else
            {
                if ((flags & AI_NUMERICSERV) !== 0)
                {
                    return eai(WSAHOST_NOT_FOUND);
                }
                const proto = socktype === SOCK_STREAM ? 'tcp'
                    : socktype === SOCK_DGRAM ? 'udp' : null;
                const found = SERVICES.find(([name, , protocols])=>
                    name === service.toLowerCase()
                    && (proto === null || protocols.includes(proto)));
                if (!found)
                {
                    return eai(WSATYPE_NOT_FOUND);
                }
                port = found[1];
            }
        }

        const shape = { socktype, protocol };
        const reply = (/** @type {number[]} */ addresses,
            /** @type {string | null} */ name)=>
        {
            const list = writeAddrinfo(addresses, port, shape,
                (flags & AI_CANONNAME) !== 0 ? name : null, text);
            if (list === 0)
            {
                return eai(WSA_NOT_ENOUGH_MEMORY);
            }
            guest.setPtr(result, list);
            setError(0);
            return 0;
        };
        if (!nodePointer)
        {
            return reply([(flags & AI_PASSIVE) !== 0 ? INADDR_ANY : INADDR_LOOPBACK], null);
        }
        const name = text.read(nodePointer, 256);
        const numeric = parseAddress(name) !== INADDR_NONE
            || name.trim() === '255.255.255.255';
        if ((flags & AI_NUMERICHOST) !== 0 && !numeric)
        {
            return eai(WSAHOST_NOT_FOUND);
        }
        const local = resolveLocally(name);
        if (local !== null)
        {
            return reply([local], name);
        }
        const asked = registry.resolve(name);
        if (!asked)
        {
            return eai(WSAHOST_NOT_FOUND);
        }
        return andThen(asked, (/** @type {number[]} */ found)=>(found.length === 0
            ? eai(WSAHOST_NOT_FOUND) : reply(found, name)));
    };

    /** @type {import('../common/text.js').PairedHandler} */
    const nameOf = ([pointer, length, hostOut, hostLength, servOut, servLength, flags], text)=>{
        if (!started)
        {
            return eai(WSANOTINITIALISED);
        }
        if (!pointer)
        {
            return eai(WSAEFAULT);
        }
        const address = /** @type {{ family: number, host: number, port: number }} */ (
            readSockaddr(guest, pointer));
        if (address.family !== AF_INET)
        {
            return eai(WSAEAFNOSUPPORT);
        }
        if ((length | 0) < SOCKADDR_IN_SIZE)
        {
            return eai(WSAEFAULT);
        }
        const wantHost = hostOut !== 0 && (hostLength >>> 0) !== 0;
        const wantService = servOut !== 0 && (servLength >>> 0) !== 0;
        if (!wantHost && !wantService)
        {
            return eai(WSAHOST_NOT_FOUND);
        }
        /** @type {Uint8Array | null} */
        let hostText = null;
        if (wantHost)
        {
            const reversed = address.host === INADDR_LOOPBACK
                && (flags & NI_NUMERICHOST) === 0;
            if (!reversed && (flags & (NI_NUMERICHOST | NI_NAMEREQD)) === NI_NAMEREQD)
            {
                return eai(WSAHOST_NOT_FOUND);
            }
            hostText = text.encode(reversed ? HOSTNAME : formatAddress(address.host), true);
        }
        /** @type {Uint8Array | null} */
        let serviceText = null;
        if (wantService)
        {
            const proto = (flags & NI_DGRAM) !== 0 ? 'udp' : 'tcp';
            const found = (flags & NI_NUMERICSERV) === 0
                ? SERVICES.find(([, port, protocols])=>port === address.port
                    && protocols.includes(proto))
                : undefined;
            serviceText = text.encode(found ? found[0] : String(address.port), true);
        }
        if ((hostText && hostText.length > (hostLength >>> 0) * text.unit)
            || (serviceText && serviceText.length > (servLength >>> 0) * text.unit))
        {
            return eai(WSAEFAULT);
        }
        if (hostText)
        {
            guest.setBytes(hostOut, hostText);
        }
        if (serviceText)
        {
            guest.setBytes(servOut, serviceText);
        }
        return 0;
    };

    /** @type {import('../common/text.js').PairedHandler} */
    const addressOf = ([family, address, out], text)=>{
        if (!address || !out)
        {
            return fail(WSAEFAULT);
        }
        if (family !== AF_INET && family !== AF_INET6)
        {
            return fail(WSAEAFNOSUPPORT);
        }
        const string = text.read(address, 64);
        const bytes = family === AF_INET ? parseIpv4Text(string) : parseIpv6Text(string);
        if (!bytes)
        {
            text.wide && setError(WSAEINVAL);
            return 0;
        }
        guest.setBytes(out, bytes);
        return 1;
    };

    /** @type {import('../common/text.js').PairedHandler} */
    const textOf = ([family, address, buffer, size], text)=>{
        if (family !== AF_INET && family !== AF_INET6)
        {
            return fail(WSAEAFNOSUPPORT, 0);
        }
        if (!address || !buffer)
        {
            return fail(WSAEINVAL, 0);
        }
        const bytes = guestInput(guest, address, family === AF_INET ? 4 : 16);
        const said = family === AF_INET ? formatIpv4Text(bytes) : formatIpv6Text(bytes);
        if ((size >>> 0) < said.length + 1)
        {
            return fail(WSAEINVAL, 0);
        }
        text.write(buffer, said);
        return buffer;
    };

    /** @type {import('../common/text.js').PairedHandler} */
    const hostName = ([buffer, length], text)=>{
        if (buffer === 0 || length < HOSTNAME.length + 1)
        {
            return fail(WSAEFAULT);
        }
        text.write(buffer, HOSTNAME);
        return ok(0);
    };

    /** @param {number[]} args */
    const freeAddresses = ([list])=>{
        let node = list;
        while (node !== 0 && addrinfoNodes.has(node))
        {
            const next = guest.ptr(node + ADDRINFO.at(POINTER).ai_next);
            addrinfoNodes.delete(node);
            host.heap.free?.(node);
            node = next;
        }
        return 0;
    };

    /** A sockaddr_in6's length, and where it has its address and scope. */
    const [SOCKADDR_IN6_SIZE, IN6_ADDRESS, IN6_SCOPE] = [28, 8, 24];

    /** @param {number} at @param {number} family @returns {string} an address and its port */
    const endpointText = (at, family)=>{
        const port = swap16(guest.u16(at + 2));
        if (family === AF_INET)
        {
            return `${formatIpv4Text(guestInput(guest, at + 4, 4))}${port === 0 ? '' : `:${port}`}`;
        }
        const scope = guest.u32(at + IN6_SCOPE);
        const address = formatIpv6Text(guestInput(guest, at + IN6_ADDRESS, 16))
            + (scope === 0 ? '' : `%${scope}`);
        return port === 0 ? address : `[${address}]:${port}`;
    };

    /** @param {string} said @param {number} family @param {number} out @returns {boolean} */
    const writeEndpoint = (said, family, out)=>{
        const four = family === AF_INET ? parseIpv4Endpoint(said) : null;
        const six = family === AF_INET ? null : parseIpv6Endpoint(said);
        guest.fill(out, 0, family === AF_INET ? SOCKADDR_IN_SIZE : SOCKADDR_IN6_SIZE);
        if (four)
        {
            writeSockaddr(guest, out, four);
        }
        else if (six)
        {
            guest.set16(out, AF_INET6);
            guest.set16(out + 2, swap16(six.port));
            guest.set32(out + IN6_SCOPE, six.scope);
            guest.setBytes(out + IN6_ADDRESS, six.bytes);
        }
        return four !== null || six !== null;
    };

    /** The calls Windows has in two spellings, each declared once. */
    const pairs = paired(guest, {
        /** The length goes in and out in the text's units, its end among them. */
        WSAAddressToString: {
            text: true,
            sig: 'INT WSAAddressToString(LPSOCKADDR lpsaAddress, DWORD dwAddressLength, '
                + 'LPWSAPROTOCOL_INFO lpProtocolInfo, LPTSTR lpszAddressString, '
                + 'LPDWORD lpdwAddressStringLength)',
            noRoom: SOCKET_ERROR,
            handler: ([address, length, , out, size], text)=>{
                if (!started)
                {
                    return fail(WSANOTINITIALISED);
                }
                if (!address || !size)
                {
                    return fail(WSAEFAULT);
                }
                const family = guest.u16(address);
                const least = family === AF_INET ? SOCKADDR_IN_SIZE
                    : family === AF_INET6 ? SOCKADDR_IN6_SIZE : 0;
                if (least === 0 || (length >>> 0) < least)
                {
                    return fail(WSAEINVAL);
                }
                const said = endpointText(address, family);
                const room = guest.u32(size);
                guest.set32(size, said.length + 1);
                if (!out || room < said.length + 1)
                {
                    return fail(WSAEFAULT);
                }
                text.write(out, said);
                return ok(0);
            },
        },
        WSAStringToAddress: {
            text: true,
            sig: 'INT WSAStringToAddress(LPTSTR AddressString, INT AddressFamily, '
                + 'LPWSAPROTOCOL_INFO lpProtocolInfo, LPSOCKADDR lpAddress, '
                + 'LPINT lpAddressLength)',
            noRoom: SOCKET_ERROR,
            handler: ([address, family, , out, size], text)=>{
                if (!started)
                {
                    return fail(WSANOTINITIALISED);
                }
                if (!address || !out || !size)
                {
                    return fail(WSAEFAULT);
                }
                if (family !== AF_INET && family !== AF_INET6)
                {
                    return fail(WSAEINVAL);
                }
                const needed = family === AF_INET ? SOCKADDR_IN_SIZE : SOCKADDR_IN6_SIZE;
                if (guest.i32(size) < needed)
                {
                    guest.set32(size, needed);
                    return fail(WSAEFAULT);
                }
                if (!writeEndpoint(text.read(address, 128), family, out))
                {
                    return fail(WSAEINVAL);
                }
                guest.set32(size, needed);
                return ok(0);
            },
        },
        /** Another number of the socket, in a description that WSASocket answers it by. */
        WSADuplicateSocket: {
            text: true,
            sig: 'int WSADuplicateSocket(SOCKET s, DWORD dwProcessId, '
                + 'LPWSAPROTOCOL_INFO lpProtocolInfo)',
            noRoom: SOCKET_ERROR,
            handler: ([handle, process, info], text)=>{
                const socket = socketOf(handle);
                if (!socket)
                {
                    return fail(WSAENOTSOCK);
                }
                if (process !== host.processId)
                {
                    // A registry is one process's: a socket cannot go to another.
                    if (process !== 0)
                    {
                        host.divergence?.('WSADuplicateSocket',
                            'a socket cannot be shared with another process');
                    }
                    return fail(WSAEINVAL);
                }
                if (!info)
                {
                    return fail(WSAEFAULT);
                }
                describe(info, protocolOf(socket), text.wide, registry.duplicate(socket).value);
                return ok(0);
            },
        },
    });

    const table = {
        ...pairs,
        GetAddrInfoW: {
            sig: 'INT GetAddrInfoW(PCWSTR pNodeName, PCWSTR pServiceName, '
                + 'const ADDRINFOW *pHints, PADDRINFOW *ppResult)',
            noRoom: WSA_NOT_ENOUGH_MEMORY,
            /** @param {number[]} args */
            handler: args=>addressesOf(args, guest.W),
        },
        GetNameInfoW: {
            sig: 'INT GetNameInfoW(const SOCKADDR *pSockaddr, socklen_t SockaddrLength, '
                + 'PWCHAR pNodeBuffer, DWORD NodeBufferSize, PWCHAR pServiceBuffer, '
                + 'DWORD ServiceBufferSize, INT Flags)',
            noRoom: WSA_NOT_ENOUGH_MEMORY,
            /** @param {number[]} args */
            handler: args=>nameOf(args, guest.W),
        },
        InetPtonW: {
            sig: 'INT InetPtonW(INT Family, PCWSTR pszAddrString, PVOID pAddrBuf)',
            noRoom: SOCKET_ERROR,
            /** @param {number[]} args */
            handler: args=>addressOf(args, guest.W),
        },
        InetNtopW: {
            sig: 'PCWSTR InetNtopW(INT Family, const VOID *pAddr, PWSTR pStringBuf, '
                + 'size_t StringBufSize)',
            noRoom: 0,
            /** @param {number[]} args */
            handler: args=>textOf(args, guest.W),
        },
        GetHostNameW: {
            sig: 'int GetHostNameW(PWSTR name, int namelen)',
            noRoom: SOCKET_ERROR,
            /** @param {number[]} args */
            handler: args=>hostName(args, guest.W),
        },
        FreeAddrInfoW: {
            sig: 'void FreeAddrInfoW(PADDRINFOW pAddrInfo)',
            noRoom: 0,
            /** @param {number[]} args */
            handler: args=>freeAddresses(args),
        },
        WSAStartup: {
            sig: 'int WSAStartup(WORD wVersionRequested, LPWSADATA lpWSAData)',
            /** @param {number[]} args */
            handler: ([requested, data])=>{
                started = true;
                if (data !== 0)
                {
                    const layout = wsaDataAt(POINTER);
                    const block = new Uint8Array(layout.SIZE);
                    const view = new DataView(block.buffer);
                    // The version negotiated is the one asked for, capped at
                    // what we implement; the high version is what we could do.
                    const asked = requested & 0xffff;
                    view.setUint16(layout.wVersion, asked === 0 ? 0x0202 : asked, true);
                    view.setUint16(layout.wHighVersion, 0x0202, true);
                    block.set(sz(WSADESCRIPTION), layout.szDescription);
                    block.set(sz(WSASYSSTATUS), layout.szSystemStatus);
                    // Winsock 2 says to ignore both limits and leaves them
                    // zero; a 1.x caller still reads them, and Windows tells
                    // it 32767 sockets and 65467-byte datagrams (Wine's
                    // sock.c test_startup). Zero there reads as no sockets.
                    const legacy = (asked & 0xff) < 2;
                    view.setUint16(layout.iMaxSockets, legacy ? 32767 : 0, true);
                    view.setUint16(layout.iMaxUdpDg, legacy ? 65467 : 0, true);
                    guest.setBytes(data, block);
                }
                return ok(0);
            },
        },

        WSACleanup: {
            sig: 'int WSACleanup(void)',
            handler: ()=>{
                for (const socket of registry.all())
                {
                    registry.close(socket);
                }
                started = false;
                return ok(0);
            },
        },

        WSAGetLastError: { sig: 'int WSAGetLastError(void)', handler: ()=>lastError() >>> 0 },

        // Winsock 1.1's blocking hooks. No call here blocks the way they
        // describe -- a blocking call parks its thread, which other threads
        // and the message loop run beside -- so there is no hook to run and
        // nothing to cancel, and each answers as Wine's tests see Windows do.
        /** The hook before it, none. */
        WSASetBlockingHook: {
            sig: 'FARPROC WSASetBlockingHook(FARPROC lpBlockFunc)',
            handler: ()=>0,
        },
        WSAUnhookBlockingHook: { sig: 'int WSAUnhookBlockingHook(void)', handler: ()=>0 },
        WSACancelBlockingCall: { sig: 'int WSACancelBlockingCall(void)', handler: ()=>0 },
        WSAIsBlocking: { sig: 'BOOL WSAIsBlocking(void)', handler: ()=>0 },

        WSASetLastError: {
            sig: 'void WSASetLastError(int iError)',
            /** @param {number[]} args */
            handler: ([code])=>{
                setError(code);
                return 0;
            },
        },

        socket: {
            sig: 'SOCKET socket(int af, int type, int protocol)',
            /** @param {number[]} args */
            handler: ([family, type])=>createSocket(family, type),
        },

        closesocket: {
            sig: 'int closesocket(SOCKET s)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const socket = socketOf(handle);
                if (!socket)
                {
                    return fail(WSAENOTSOCK);
                }
                const outcome = registry.close(socket, handle);
                return outcome.error ? fail(outcome.error) : ok(0);
            },
        },

        bind: {
            sig: 'int bind(SOCKET s, const struct sockaddr *name, int namelen)',
            /** @param {number[]} args */
            handler: ([handle, name, length])=>{
                const socket = socketOf(handle);
                if (!socket)
                {
                    return fail(WSAENOTSOCK);
                }
                if (length < SOCKADDR_IN_SIZE)
                {
                    return fail(WSAEFAULT);
                }
                const address = readSockaddr(guest, name);
                if (!address)
                {
                    return fail(WSAEFAULT);
                }
                if (address.family !== AF_INET)
                {
                    return fail(WSAEAFNOSUPPORT);
                }
                const outcome = registry.bind(socket, address);
                return outcome.error ? fail(outcome.error) : ok(0);
            },
        },

        listen: {
            sig: 'int listen(SOCKET s, int backlog)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const socket = socketOf(handle);
                if (!socket)
                {
                    return fail(WSAENOTSOCK);
                }
                const outcome = registry.listen(socket);
                return outcome.error ? fail(outcome.error) : ok(0);
            },
        },

        connect: {
            sig: 'int connect(SOCKET s, const struct sockaddr *name, int namelen)',
            /** @param {number[]} args */
            handler: ([handle, name, length])=>connectCall(handle, name, length),
        },

        accept: {
            sig: 'SOCKET accept(SOCKET s, struct sockaddr *addr, int *addrlen)',
            /** @param {number[]} args */
            handler: ([handle, name, lengthPointer])=>{
                const socket = socketOf(handle);
                if (!socket)
                {
                    return fail(WSAENOTSOCK, INVALID_SOCKET);
                }
                return blocking(socket, ()=>registry.accept(socket), outcome=>{
                    rearm(socket, 'accept');
                    if (outcome.error)
                    {
                        return fail(outcome.error, INVALID_SOCKET);
                    }
                    const accepted = registry.get(outcome.value);
                    if (name !== 0 && accepted?.remote)
                    {
                        writeSockaddr(guest, name, accepted.remote);
                        if (lengthPointer !== 0)
                        {
                            guest.set32(lengthPointer, SOCKADDR_IN_SIZE);
                        }
                    }
                    return ok(outcome.value);
                });
            },
        },

        send: {
            sig: 'int send(SOCKET s, const char *buf, int len, int flags)',
            /** @param {number[]} args */
            handler: ([handle, buffer, length])=>{
                const socket = socketOf(handle);
                if (!socket)
                {
                    return fail(WSAENOTSOCK);
                }
                const bytes = new GuestSend(guest, buffer, length >>> 0);
                return sendNow(socket, bytes, null, settleSend);
            },
        },

        recv: {
            sig: 'int recv(SOCKET s, char *buf, int len, int flags)',
            /** @param {number[]} args */
            handler: ([handle, buffer, length])=>{
                const socket = socketOf(handle);
                if (!socket)
                {
                    return fail(WSAENOTSOCK);
                }
                const wanted = length >>> 0;
                // A game polls its socket in the loop that waits for a frame:
                // nothing there on a socket that does not block is answered
                // before anything is made to wait with.
                const first = registry.receive(socket, wanted, guest.setBytes, buffer);
                if (first.error === WSAEWOULDBLOCK && socket.nonBlocking)
                {
                    return fail(WSAEWOULDBLOCK);
                }
                return receiveInto(socket, wanted, buffer, 0, 0, first);
            },
        },

        sendto: {
            sig: 'int sendto(SOCKET s, const char *buf, int len, int flags, '
                + 'const struct sockaddr *to, int tolen)',
            /** @param {number[]} args */
            handler: ([handle, buffer, length, , name])=>{
                const socket = socketOf(handle);
                if (!socket)
                {
                    return fail(WSAENOTSOCK);
                }
                const target = name === 0 ? null : readSockaddr(guest, name);
                if (name !== 0 && !target)
                {
                    return fail(WSAEFAULT);
                }
                const bytes = new GuestSend(guest, buffer, length >>> 0);
                return sendNow(socket, bytes, target, settleSend);
            },
        },

        recvfrom: {
            sig: 'int recvfrom(SOCKET s, char *buf, int len, int flags, struct sockaddr *from, '
                + 'int *fromlen)',
            /** @param {number[]} args */
            handler: ([handle, buffer, length, , name, lengthPointer])=>{
                const socket = socketOf(handle);
                if (!socket)
                {
                    return fail(WSAENOTSOCK);
                }
                const wanted = length >>> 0;
                // A game polls its socket in the loop that waits for a frame:
                // nothing there on a socket that does not block is answered
                // before anything is made to wait with.
                const first = registry.receive(socket, wanted, guest.setBytes, buffer);
                if (first.error === WSAEWOULDBLOCK && socket.nonBlocking)
                {
                    return fail(WSAEWOULDBLOCK);
                }
                return receiveInto(socket, wanted, buffer, name, lengthPointer, first);
            },
        },

        /** shutdown(s, SD_SEND); TCP carries no disconnect data, so the buffer is not read. */
        WSASendDisconnect: {
            sig: 'int WSASendDisconnect(SOCKET s, LPWSABUF lpOutboundDisconnectData)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const socket = socketOf(handle);
                if (!socket)
                {
                    return fail(WSAENOTSOCK);
                }
                const outcome = registry.shutdown(socket, 1);
                return outcome.error ? fail(outcome.error) : ok(0);
            },
        },

        shutdown: {
            sig: 'int shutdown(SOCKET s, int how)',
            /** @param {number[]} args */
            handler: ([handle, how])=>{
                const socket = socketOf(handle);
                if (!socket)
                {
                    return fail(WSAENOTSOCK);
                }
                const outcome = registry.shutdown(socket, how);
                return outcome.error ? fail(outcome.error) : ok(0);
            },
        },

        getsockname: {
            sig: 'int getsockname(SOCKET s, struct sockaddr *name, int *namelen)',
            /** @param {number[]} args */
            handler: ([handle, name, lengthPointer])=>{
                const socket = socketOf(handle);
                if (!socket)
                {
                    return fail(WSAENOTSOCK);
                }
                writeSockaddr(guest, name, socket.local);
                if (lengthPointer !== 0)
                {
                    guest.set32(lengthPointer, SOCKADDR_IN_SIZE);
                }
                return ok(0);
            },
        },

        getpeername: {
            sig: 'int getpeername(SOCKET s, struct sockaddr *name, int *namelen)',
            /** @param {number[]} args */
            handler: ([handle, name, lengthPointer])=>{
                const socket = socketOf(handle);
                if (!socket)
                {
                    return fail(WSAENOTSOCK);
                }
                if (!socket.remote)
                {
                    return fail(WSAEINVAL);
                }
                writeSockaddr(guest, name, socket.remote);
                if (lengthPointer !== 0)
                {
                    guest.set32(lengthPointer, SOCKADDR_IN_SIZE);
                }
                return ok(0);
            },
        },

        setsockopt: {
            sig: 'int setsockopt(SOCKET s, int level, int optname, const char *optval, '
                + 'int optlen)',
            /** @param {number[]} args */
            handler: ([handle, , option, value, length])=>{
                const socket = socketOf(handle);
                if (!socket)
                {
                    return fail(WSAENOTSOCK);
                }
                registry.writeOption(socket, option,
                    value !== 0 && length >= 4 ? guest.u32(value) : 0);
                return ok(0);
            },
        },

        getsockopt: {
            sig: 'int getsockopt(SOCKET s, int level, int optname, char *optval, int *optlen)',
            /** @param {number[]} args */
            handler: ([handle, level, option, value, lengthPointer])=>{
                const socket = socketOf(handle);
                if (!socket)
                {
                    return fail(WSAENOTSOCK);
                }
                if (value === 0)
                {
                    return fail(WSAEFAULT);
                }
                const needed = level === SOL_SOCKET ? optionSize(option) : 0;
                if (needed > 0)
                {
                    const room = lengthPointer === 0 ? 0 : guest.u32(lengthPointer);
                    if (lengthPointer !== 0)
                    {
                        guest.set32(lengthPointer, needed);
                    }
                    if (room < needed)
                    {
                        return fail(WSAEFAULT);
                    }
                    if (option === SO_BSP_STATE)
                    {
                        describeState(value, socket);
                    }
                    else
                    {
                        describe(value, protocolOf(socket), option === SO_PROTOCOL_INFOW, 0);
                    }
                    return ok(0);
                }
                const answer = level === SOL_SOCKET && option === SO_TYPE
                    ? socket.type
                    : registry.readOption(socket, option);
                guest.set32(value, answer);
                if (lengthPointer !== 0)
                {
                    guest.set32(lengthPointer, 4);
                }
                return ok(0);
            },
        },

        ioctlsocket: {
            sig: 'int ioctlsocket(SOCKET s, long cmd, u_long *argp)',
            /** @param {number[]} args */
            handler: ([handle, command, argument])=>ioctl(handle, command, argument),
        },

        /**
         * The two commands ioctlsocket takes, in the buffered form: FIONBIO
         * reads its flag from the input buffer, FIONREAD writes its count to
         * the output one. SIO_GET_EXTENSION_FUNCTION_POINTER answers a GUID
         * mswsock.h names with the address of mswsock's export of that
         * function, as the provider does; a GUID it does not know is
         * WSAEINVAL, and with no mswsock to point into, the lookup is refused
         * as a stack without the extensions refuses it.
         */
        WSAIoctl: {
            sig: 'int WSAIoctl(SOCKET s, DWORD dwIoControlCode, LPVOID lpvInBuffer, '
                + 'DWORD cbInBuffer, LPVOID lpvOutBuffer, DWORD cbOutBuffer, '
                + 'LPDWORD lpcbBytesReturned, LPWSAOVERLAPPED lpOverlapped, '
                + 'LPWSAOVERLAPPED_COMPLETION_ROUTINE lpCompletionRoutine)',
            /** @param {number[]} args */
            handler: ([handle, command, input, inputSize, output, outputSize, returned])=>{
                if (!socketOf(handle))
                {
                    return fail(WSAENOTSOCK);
                }
                if ((command >>> 0) === SIO_GET_EXTENSION_FUNCTION_POINTER)
                {
                    if (!host.extension)
                    {
                        return fail(WSAEOPNOTSUPP);
                    }
                    if ((inputSize >>> 0) < 16 || !input
                        || (outputSize >>> 0) < POINTER || !output)
                    {
                        return fail(WSAEFAULT);
                    }
                    const name = EXTENSION_GUIDS[
                        /** @type {keyof typeof EXTENSION_GUIDS} */ (
                            guest.guid(input).slice(1, -1).toLowerCase())];
                    if (!name)
                    {
                        return fail(WSAEINVAL);
                    }
                    const answer = (/** @type {number} */ address)=>{
                        if (address === 0)
                        {
                            return fail(WSAEINVAL);
                        }
                        guest.setPtr(output, address);
                        if (returned !== 0)
                        {
                            guest.set32(returned, POINTER);
                        }
                        return ok(0);
                    };
                    const address = host.extension(name);
                    return andThen(address, answer);
                }
                if ((command >>> 0) === FIONBIO)
                {
                    return ioctl(handle, command, input);
                }
                const socket = /** @type {any} */ (socketOf(handle));
                /** An out-buffer answer of `bytes`, its size in `returned`. @param {Uint8Array} bytes */
                const answerWith = bytes=>{
                    if (!output || (outputSize >>> 0) < bytes.length)
                    {
                        if (returned !== 0)
                        {
                            guest.set32(returned, bytes.length);
                        }
                        return fail(WSAEFAULT);
                    }
                    guest.setBytes(output, bytes);
                    if (returned !== 0)
                    {
                        guest.set32(returned, bytes.length);
                    }
                    return ok(0);
                };
                switch (command >>> 0)
                {
                    // A datagram socket's: an ICMP unreachable or expired TTL
                    // reported to the next receive, or not. No ICMP reaches a
                    // socket here, so the choice is kept and changes nothing.
                    case SIO_UDP_CONNRESET:
                    case SIO_UDP_NETRESET:
                        if (isStream(socket))
                        {
                            return fail(WSAEINVAL);
                        }
                        if ((inputSize >>> 0) < 4 || !input)
                        {
                            return fail(WSAEFAULT);
                        }
                        return ok(0);
                    // A stream socket's keep-alive timing (struct tcp_keepalive)
                    // and its loopback fast path: kept, with nothing to time or
                    // to shorten -- the relay keeps the real connection alive.
                    case SIO_KEEPALIVE_VALS:
                    case SIO_LOOPBACK_FAST_PATH:
                        if (!isStream(socket))
                        {
                            return fail(WSAEOPNOTSUPP);
                        }
                        if (!input || (inputSize >>> 0)
                            < ((command >>> 0) === SIO_KEEPALIVE_VALS ? 12 : 4))
                        {
                            return fail(WSAEFAULT);
                        }
                        return ok(0);
                    // No layered provider sits over the base one: the socket is
                    // its own base.
                    case SIO_BASE_HANDLE: {
                        const bytes = new Uint8Array(POINTER);
                        bufferPort(bytes, POINTER).setPtr(0, handle);
                        return answerWith(bytes);
                    }
                    // SOCKET_ADDRESS_LIST of the machine's one address: a count,
                    // a SOCKET_ADDRESS (pointer, length), then the sockaddr_in
                    // it points at, in the same buffer.
                    case SIO_ADDRESS_LIST_QUERY: {
                        const layout = SOCKET_ADDRESS_LIST.at(POINTER);
                        const bytes = new Uint8Array(layout.SIZE + SOCKADDR_IN_SIZE);
                        const fields = bufferPort(bytes, POINTER);
                        fields.set32(layout.iAddressCount, 1);
                        fields.setPtr(layout.lpSockaddr, output + layout.SIZE);
                        fields.set32(layout.iSockaddrLength, SOCKADDR_IN_SIZE);
                        writeSockaddr(fields, layout.SIZE,
                            { host: registry.localAddress(), port: 0 });
                        return answerWith(bytes);
                    }
                    // The local address a datagram to the destination would
                    // leave from: the machine's one address.
                    case SIO_ROUTING_INTERFACE_QUERY: {
                        if (!input || (inputSize >>> 0) < SOCKADDR_IN_SIZE)
                        {
                            return fail(WSAEFAULT);
                        }
                        const address = new Uint8Array(SOCKADDR_IN_SIZE);
                        writeSockaddr(bufferPort(address), 0,
                            { host: registry.localAddress(), port: 0 });
                        return answerWith(address);
                    }
                    default:
                        break;
                }
                if ((command >>> 0) === FIONREAD)
                {
                    if ((outputSize >>> 0) < 4)
                    {
                        return fail(WSAEFAULT);
                    }
                    const result = ioctl(handle, command, output);
                    if (result === 0 && returned !== 0)
                    {
                        guest.set32(returned, 4);
                    }
                    return result;
                }
                return fail(WSAEINVAL);
            },
        },


        select: {
            sig: 'int select(int nfds, fd_set *readfds, fd_set *writefds, fd_set *exceptfds, '
                + 'const struct timeval *timeout)',
            /** @param {number[]} args */
            handler: args=>{
                const refused = gatherSets(args);
                if (refused !== 0)
                {
                    return fail(refused);
                }
                const { read, write, except } = selected;
                const ready = registry.poll(read, write, except, selectedReady);
                const timeout = args[4];
                const milliseconds = timeout === 0 ? null : guest.u32(timeout) * 1000
                    + Math.floor(guest.u32(timeout + 4) / 1000);
                // A timeval of NULL means wait forever; anything else, including
                // a zero timeout, is a poll that has already been answered.
                return milliseconds === 0
                    || ready.read.length + ready.write.length + ready.except.length > 0
                    ? writeReady(args, ready) : selectSoon(args.slice(), milliseconds);
            },
        },

        /**
         * What each of the sockets is ready for, once one is or the time is over. An entry that
         * names no socket is told POLLNVAL and not counted; one closed during the wait is.
         */
        WSAPoll: {
            sig: 'int WSAPoll(LPWSAPOLLFD fdArray, ULONG fds, INT timeout)',
            noRoom: SOCKET_ERROR,
            /** @param {number[]} args */
            handler: ([array, count, timeout])=>{
                if (count === 0 || array === 0)
                {
                    return fail(count === 0 ? WSAEINVAL : WSAEFAULT);
                }
                const layout = WSAPOLLFD.at(POINTER);
                /** @type {{ at: number, events: number, socket: any }[]} */
                const asked = [];
                let refused = false;
                for (let index = 0; index < count; index++)
                {
                    const at = array + index * layout.SIZE;
                    const events = guest.u16(at + layout.events);
                    asked.push({ at: at + layout.revents, events,
                        socket: socketOf(guest.ptr(at + layout.fd)) ?? null });
                    // A negative number is no socket's, and nothing asked of it is judged.
                    refused ||= (events & ~(POLLRDNORM | POLLRDBAND | POLLWRNORM)) !== 0
                        && guest.i32(at + layout.fd + POINTER - 4) >= 0;
                }
                const watched = [...new Set(asked.map(({ socket })=>socket)
                    .filter(socket=>socket !== null))];
                const none = watched.length === 0;
                asked.forEach(({ at, socket })=>
                    guest.set16(at, socket === null && (none || !refused) ? POLLNVAL : 0));
                if (none || refused)
                {
                    return fail(none ? WSAENOTSOCK : WSAEINVAL);
                }
                const look = ()=>{
                    let ready = 0;
                    for (const { at, events, socket } of asked)
                    {
                        const told = socket === null ? 0 : polled(socket, events);
                        if (told !== 0)
                        {
                            guest.set16(at, told);
                            ready++;
                        }
                    }
                    return ready > 0 ? { value: ready } : { error: WSAEWOULDBLOCK };
                };
                /** @param {any} outcome */
                const answer = outcome=>ok(outcome.error ? 0 : outcome.value);
                const now = look();
                return !now.error || timeout === 0 ? answer(now)
                    : andThen(until(watched, look, timeout < 0 ? null : timeout),
                        answer);
            },
        },

        __WSAFDIsSet: {
            sig: 'int __WSAFDIsSet(SOCKET fd, fd_set *set)',
            /** @param {number[]} args */
            handler: ([handle, pointer])=>
                readFdSet(pointer).includes(handle >>> 0) ? 1 : 0,
        },

        /**
         * Puts the socket in non-blocking mode and arms it to post `wMsg` to
         * `hWnd` for each event in `lEvent`; a fresh registration replaces
         * whatever was armed before, and reports at once whatever in the new
         * mask is already true -- there being no other moment such a thing
         * would otherwise be noticed. `lEvent = 0` cancels.
         */
        WSAAsyncSelect: {
            sig: 'int WSAAsyncSelect(SOCKET s, HWND hWnd, u_int wMsg, long lEvent)',
            /** @param {number[]} args */
            handler: ([handle, hwnd, msg, mask])=>{
                const socket = socketOf(handle);
                if (!socket)
                {
                    return fail(WSAENOTSOCK);
                }
                socket.nonBlocking = true;
                socket.eventSelect = null;
                const bits = mask >>> 0;
                if (bits === 0)
                {
                    socket.asyncSelect = null;
                    return ok(0);
                }
                socket.asyncSelect = {
                    handle, hwnd: hwnd >>> 0, msg: msg >>> 0, mask: bits,
                    readArmed: true, acceptArmed: true, writeSent: false, closeSent: false,
                };
                watch(socket);
                pumpSelection(socket);
                return ok(0);
            },
        },

        /**
         * The same arming, over a kernel event instead of a window message:
         * every event in the mask sets a bit in an accumulator that
         * WSAEnumNetworkEvents reads and clears, and signals `hEventObject`
         * each time a new bit is set. Also non-blocking, and replaces
         * whatever WSAAsyncSelect had armed -- the two are one notification
         * mechanism with two ways of collecting it, never both at once.
         */
        WSAEventSelect: {
            sig: 'int WSAEventSelect(SOCKET s, WSAEVENT hEventObject, long lNetworkEvents)',
            /** @param {number[]} args */
            handler: ([handle, hEvent, mask])=>{
                const socket = socketOf(handle);
                if (!socket)
                {
                    return fail(WSAENOTSOCK);
                }
                socket.nonBlocking = true;
                socket.asyncSelect = null;
                const bits = mask >>> 0;
                if (bits === 0)
                {
                    socket.eventSelect = null;
                    return ok(0);
                }
                socket.eventSelect = {
                    handle: hEvent >>> 0, mask: bits, pending: 0,
                    errors: new Array(FD_MAX_EVENTS).fill(0),
                    readArmed: true, acceptArmed: true, writeSent: false, closeSent: false,
                };
                watch(socket);
                pumpSelection(socket);
                return ok(0);
            },
        },

        /**
         * Reports lNetworkEvents and iErrorCode[FD_MAX_EVENTS] as they stand
         * and clears both -- the accumulator exists so nothing is lost
         * between one enum call and the next, never so the same bit is read
         * twice -- and resets hEventObject, as documented. Left signalled, a
         * manual-reset event answers every wait at once and a network thread
         * waiting on it spins.
         */
        WSAEnumNetworkEvents: {
            sig: 'int WSAEnumNetworkEvents(SOCKET s, WSAEVENT hEventObject, '
                + 'LPWSANETWORKEVENTS lpNetworkEvents)',
            /** @param {number[]} args */
            handler: ([handle, hEvent, eventsPointer])=>{
                const socket = socketOf(handle);
                if (!socket)
                {
                    return fail(WSAENOTSOCK);
                }
                if (eventsPointer === 0)
                {
                    return fail(WSAEFAULT);
                }
                if (hEvent !== 0)
                {
                    host.kernel32?.('ResetEvent')?.([hEvent >>> 0]);
                }
                const armed = socket.eventSelect;
                const pending = armed ? armed.pending : 0;
                guest.set32(eventsPointer, pending);
                for (let bit = 0; bit < FD_MAX_EVENTS; bit++)
                {
                    const error = armed && (pending & (1 << bit)) ? armed.errors[bit] : 0;
                    guest.set32(eventsPointer + 4 + bit * 4, error);
                }
                if (armed)
                {
                    armed.pending = 0;
                    armed.errors.fill(0);
                }
                return ok(0);
            },
        },

        htons: {
            sig: 'u_short htons(u_short hostshort)',
            handler: (/** @type {number[]} */ [value])=>swap16(value),
        },
        ntohs: {
            sig: 'u_short ntohs(u_short netshort)',
            handler: (/** @type {number[]} */ [value])=>swap16(value),
        },
        htonl: {
            sig: 'u_long htonl(u_long hostlong)',
            handler: (/** @type {number[]} */ [value])=>swap32(value),
        },
        ntohl: {
            sig: 'u_long ntohl(u_long netlong)',
            handler: (/** @type {number[]} */ [value])=>swap32(value),
        },

        inet_addr: {
            sig: 'unsigned long inet_addr(const char *cp)',
            /** @param {number[]} args */
            handler: ([pointer])=>{
                if (pointer === 0)
                {
                    return fail(WSAEFAULT, INADDR_NONE);
                }
                const host32 = parseAddress(guest.cstr(pointer, 64));
                // The answer is in network order, because it goes straight into
                // a sockaddr without passing through htonl.
                return host32 === INADDR_NONE ? INADDR_NONE : swap32(host32);
            },
        },

        inet_ntoa: {
            sig: 'char *inet_ntoa(struct in_addr in)',
            /** @param {number[]} args */
            handler: ([value])=>{
                const buffer = staticBuffer('inet_ntoa', 16);
                guest.setBytes(buffer, sz(formatAddress(swap32(value))));
                return buffer;
            },
        },

        gethostname: {
            sig: 'int gethostname(char *name, int namelen)',
            /** @param {number[]} args */
            handler: args=>hostName(args, guest.A),
        },

        /**
         * Resolution.
         *
         * The names this host can answer for itself -- its own, localhost, and
         * anything already written as an address -- are answered here and
         * without a round trip. Anything else is the transport's, and only if it
         * has a resolver at all: without one the call fails with
         * WSAHOST_NOT_FOUND rather than being pointed at the loopback, because a
         * program told a name resolved will connect to it and fail somewhere
         * further away with less to go on.
         */
        gethostbyname: {
            sig: 'struct hostent *gethostbyname(const char *name)',
            /** @param {number[]} args */
            handler: ([pointer])=>{
                const name = pointer === 0 ? HOSTNAME : guest.cstr(pointer,
                    256);
                const literal = parseAddress(name);
                const known = isThisMachine(name);
                if (literal !== INADDR_NONE || known)
                {
                    return writeHostent(
                        name, literal === INADDR_NONE ? INADDR_LOOPBACK : literal);
                }
                const asked = registry.resolve(name);
                if (!asked)
                {
                    return fail(WSAHOST_NOT_FOUND, 0);
                }
                return andThen(asked, (/** @type {number[]} */ found)=>found.length === 0
                    ? fail(WSAHOST_NOT_FOUND, 0)
                    : writeHostent(name, found[0]));
            },
        },

        /**
         * The reverse of gethostbyname for the one address this host answers
         * for without a resolver: the loopback, which Windows names with the
         * machine's own name. Any other address is not found.
         */
        gethostbyaddr: {
            sig: 'struct hostent* gethostbyaddr(const char *addr, int len, int type)',
            /** @param {number[]} args */
            handler: ([pointer, length, type])=>{
                if (pointer === 0 || (length | 0) < 4)
                {
                    return fail(WSAEFAULT, 0);
                }
                if ((type | 0) !== AF_INET)
                {
                    return fail(WSAEAFNOSUPPORT, 0);
                }
                const address = swap32(guest.u32(pointer));
                return address === INADDR_LOOPBACK
                    ? writeHostent(HOSTNAME, address) : fail(WSAHOST_NOT_FOUND, 0);
            },
        },

        /**
         * A service `SERVICES` lists, its port in network order, in the one
         * buffer this library keeps for it, valid until the next call. A name
         * it does not list, or a protocol it is not listed for, is not found.
         */
        getservbyname: {
            sig: 'struct servent* getservbyname(const char *name, const char *proto)',
            /** @param {number[]} args */
            handler: ([namePointer, protoPointer])=>{
                if (namePointer === 0)
                {
                    return fail(WSAEFAULT, 0);
                }
                const name = guest.cstr(namePointer, 64).toLowerCase();
                const proto = protoOf(protoPointer);
                const found = SERVICES.find(([service, , protocols])=>service === name
                    && (proto === null || protocols.includes(proto)));
                return found ? writeServent(found, proto) : fail(WSANO_DATA, 0);
            },
        },

        /**
         * getservbyname's lookup the other way: the port comes in network
         * order, in the low half of the int, and the answer shares the same
         * buffer -- one call overwrites what the other returned.
         */
        getservbyport: {
            sig: 'struct servent* getservbyport(int port, const char *proto)',
            /** @param {number[]} args */
            handler: ([port, protoPointer])=>{
                const wanted = (port & 0xff) << 8 | port >>> 8 & 0xff;
                const proto = protoOf(protoPointer);
                const found = SERVICES.find(([, own, protocols])=>own === wanted
                    && (proto === null || protocols.includes(proto)));
                return found ? writeServent(found, proto) : fail(WSANO_DATA, 0);
            },
        },

        /**
         * Returns a task handle at once and answers later, always -- even a
         * name this host can resolve without a round trip is still reported
         * through the posted message, because that is the only place a
         * caller is told the buffer is ready. The hostent is written into
         * the caller's own buffer, with every pointer inside it fixed up to
         * that buffer, since this answer does not get to live in the shared
         * one gethostbyname reuses across calls.
         */
        WSAAsyncGetHostByName: {
            sig: 'HANDLE WSAAsyncGetHostByName(HWND hWnd, u_int wMsg, const char *name, '
                + 'char *buf, int buflen)',
            /** @param {number[]} args */
            handler: ([hwnd, msg, namePointer, buf, buflen])=>{
                const missing = needStarted();
                if (missing !== null)
                {
                    return fail(missing, 0);
                }
                const task = nextAsyncTask++;
                asyncTasks.set(task, { cancelled: false });
                const name = namePointer === 0
                    ? HOSTNAME : guest.cstr(namePointer, 256);

                const deliver = (/** @type {number} */ error)=>{
                    const record = asyncTasks.get(task);
                    asyncTasks.delete(task);
                    if (!record || record.cancelled)
                    {
                        return;
                    }
                    post({
                        hwnd: hwnd >>> 0, message: msg >>> 0, wParam: task >>> 0,
                        lParam: ((buflen & 0xffff) | ((error & 0xffff) << 16)) >>> 0,
                    });
                };
                const answer = (/** @type {number} */ error, /** @type {number} */ address)=>{
                    if (error !== 0)
                    {
                        deliver(error);
                        return;
                    }
                    if (buf === 0 || (buflen >>> 0) < HOSTENT_BLOCK_SIZE)
                    {
                        deliver(WSAEFAULT);
                        return;
                    }
                    writeHostentAt(buf, name, address);
                    deliver(0);
                };

                Promise.resolve().then(()=>{
                    const literal = parseAddress(name);
                    const known = isThisMachine(name);
                    if (literal !== INADDR_NONE || known)
                    {
                        answer(0, literal === INADDR_NONE ? INADDR_LOOPBACK : literal);
                        return;
                    }
                    const asked = registry.resolve(name);
                    if (!asked)
                    {
                        answer(WSAHOST_NOT_FOUND, 0);
                        return;
                    }
                    asked.then((/** @type {number[]} */ found)=>answer(
                        found.length === 0 ? WSAHOST_NOT_FOUND : 0, found[0]));
                });

                return task;
            },
        },

        /**
         * Only WSAAsyncGetHostByName ever hands out a task handle here, so
         * this is only ever cancelling that -- a request already answered or
         * never issued is WSAEINVAL, matching what a stale handle means
         * everywhere else on this surface.
         */
        WSACancelAsyncRequest: {
            sig: 'BOOL WSACancelAsyncRequest(HANDLE hAsyncTaskHandle)',
            /** @param {number[]} args */
            handler: ([task])=>{
                const record = asyncTasks.get(task >>> 0);
                if (!record)
                {
                    return fail(WSAEINVAL);
                }
                record.cancelled = true;
                return ok(0);
            },
        },

        /**
         * The overlapped calls.
         *
         * Everything the completion needs is taken at the call. One that
         * finishes at once completes at once -- its counts written, its
         * WSAOVERLAPPED filled in and its event signalled, as Windows does for
         * a call that did not have to wait. One that would wait answers
         * WSA_IO_PENDING and completes in its WSAOVERLAPPED when the bytes
         * arrive, signalling its event then; WSAGetOverlappedResult reads it.
         * A completion routine is refused (`noRoutine`), and so is a
         * completion port: there is no CreateIoCompletionPort to post to.
         */

        WSARecv: {
            sig: 'int WSARecv(SOCKET s, LPWSABUF lpBuffers, DWORD dwBufferCount, '
                + 'LPDWORD lpNumberOfBytesRecvd, LPDWORD lpFlags, LPWSAOVERLAPPED lpOverlapped, '
                + 'LPWSAOVERLAPPED_COMPLETION_ROUTINE)',
            /** @param {number[]} args */
            handler: ([handle, buffers, count, received, flags, overlapped, routine])=>
                receiveCall({ handle, buffers, count, received, flags, from: 0, fromLength: 0,
                    overlapped, routine }, 'WSARecv'),
        },

        /**
         * WSARecv with the sender's address, written with the bytes: a
         * length that cannot hold a sockaddr_in is WSAEFAULT before anything
         * is read.
         */
        WSARecvFrom: {
            sig: 'int WSARecvFrom(SOCKET s, LPWSABUF lpBuffers, DWORD dwBufferCount, '
                + 'LPDWORD lpNumberOfBytesRecvd, LPDWORD lpFlags, struct sockaddr *lpFrom, '
                + 'LPINT lpFromlen, LPWSAOVERLAPPED lpOverlapped, '
                + 'LPWSAOVERLAPPED_COMPLETION_ROUTINE lpCompletionRoutine)',
            /** @param {number[]} args */
            handler: ([handle, buffers, count, received, flags, from, fromLength, overlapped,
                routine])=>receiveCall({
                handle, buffers, count, received, flags, from, fromLength, overlapped, routine,
            }, 'WSARecvFrom'),
        },

        WSASend: {
            sig: 'int WSASend(SOCKET s, LPWSABUF lpBuffers, DWORD dwBufferCount, '
                + 'LPDWORD lpNumberOfBytesSent, DWORD dwFlags, LPWSAOVERLAPPED lpOverlapped, '
                + 'LPWSAOVERLAPPED_COMPLETION_ROUTINE lpCompletionRoutine)',
            /** @param {number[]} args */
            handler: ([handle, buffers, count, sent, , overlapped, routine])=>sendCall({
                handle, buffers, count, sent, to: 0, toLength: 0, overlapped, routine,
            }, 'WSASend'),
        },

        /**
         * sendto over a WSABUF array. A stream socket goes to its peer
         * whatever address it is given, as sendto's does.
         */
        WSASendTo: {
            sig: 'int WSASendTo(SOCKET s, LPWSABUF lpBuffers, DWORD dwBufferCount, '
                + 'LPDWORD lpNumberOfBytesSent, DWORD dwFlags, const struct sockaddr *lpTo, '
                + 'int iTolen, LPWSAOVERLAPPED lpOverlapped, '
                + 'LPWSAOVERLAPPED_COMPLETION_ROUTINE lpCompletionRoutine)',
            /** @param {number[]} args */
            handler: ([handle, buffers, count, sent, , to, toLength, overlapped, routine])=>
                sendCall({ handle, buffers, count, sent, to, toLength, overlapped, routine },
                    'WSASendTo'),
        },

        /**
         * What an overlapped operation came to: its byte count and TRUE, or
         * FALSE with the reason it failed. Still pending, it is
         * WSA_IO_INCOMPLETE -- or, with fWait, the answer once it completes.
         */
        WSAGetOverlappedResult: {
            sig: 'BOOL WSAGetOverlappedResult(SOCKET s, LPWSAOVERLAPPED lpOverlapped, '
                + 'LPDWORD lpcbTransfer, BOOL fWait, LPDWORD lpdwFlags)',
            /** @param {number[]} args */
            handler: ([handle, overlapped, transferred, wait, flags])=>{
                if (!socketOf(handle))
                {
                    return fail(WSAENOTSOCK, 0);
                }
                if (!overlapped || !transferred)
                {
                    return fail(WSAEFAULT, 0);
                }
                const at = overlapped;
                const report = ()=>{
                    if (registry.disposed)
                    {
                        return 0;
                    }
                    const status = guest.u32(at + OVERLAPPED.internal);
                    guest.set32(transferred, guest.u32(at + OVERLAPPED.internalHigh));
                    if (flags !== 0)
                    {
                        guest.set32(flags, NO_FLAGS);
                    }
                    const error = failures.get(at) ?? (status === STATUS_SUCCESS ? 0 : WSAEINVAL);
                    return error === 0 ? 1 : fail(error, 0);
                };
                if (guest.u32(at + OVERLAPPED.internal) !== STATUS_PENDING)
                {
                    return report();
                }
                const waiting = inFlight.get(at);
                if (wait === 0 || !waiting)
                {
                    return fail(WSA_IO_INCOMPLETE, 0);
                }
                return andThen(waiting, report);
            },
        },

        /**
         * The event calls. A WSAEVENT is a manual-reset kernel event, so
         * these are CreateEvent, CloseHandle, SetEvent, ResetEvent and
         * WaitForMultipleObjectsEx under other names -- an event made here is
         * one WaitForSingleObject waits on, and one WSAEventSelect signals --
         * with the kernel's reason for a failure carried into this library's
         * slot.
         */

        /** Manual reset, not signalled, unnamed. */
        WSACreateEvent: overKernel('WSAEVENT WSACreateEvent(void)',
            { answer: 0, lastError: WSA_NOT_ENOUGH_MEMORY }, ()=>{
                const event = kernel('CreateEventA')([0, 1, 0, 0]) >>> 0;
                return event === 0 ? kernelFailure(0, WSA_NOT_ENOUGH_MEMORY) : event;
            }),

        WSACloseEvent: overKernel('BOOL WSACloseEvent(WSAEVENT hEvent)',
            { answer: 0, lastError: WSA_INVALID_HANDLE },
            ([event])=>(kernel('CloseHandle')([event]) !== 0
                ? 1 : kernelFailure(0, WSA_INVALID_HANDLE))),

        WSASetEvent: overKernel('BOOL WSASetEvent(WSAEVENT hEvent)',
            { answer: 0, lastError: WSA_INVALID_HANDLE },
            ([event])=>(kernel('SetEvent')([event]) !== 0
                ? 1 : kernelFailure(0, WSA_INVALID_HANDLE))),

        WSAResetEvent: overKernel('BOOL WSAResetEvent(WSAEVENT hEvent)',
            { answer: 0, lastError: WSA_INVALID_HANDLE },
            ([event])=>(kernel('ResetEvent')([event]) !== 0
                ? 1 : kernelFailure(0, WSA_INVALID_HANDLE))),

        /**
         * WaitForMultipleObjectsEx with the same five arguments: the answers
         * -- WSA_WAIT_EVENT_0 + n, WSA_WAIT_TIMEOUT, WSA_WAIT_IO_COMPLETION --
         * are the kernel's under other names. No events, or more than
         * WSA_MAXIMUM_WAIT_EVENTS, is WSA_INVALID_PARAMETER.
         */
        WSAWaitForMultipleEvents: overKernel('DWORD WSAWaitForMultipleEvents(DWORD cEvents, '
            + 'const WSAEVENT *lphEvents, BOOL fWaitAll, DWORD dwTimeout, BOOL fAlertable)',
        { answer: WSA_WAIT_FAILED, lastError: WSA_INVALID_PARAMETER },
        ([count, events, waitAll, timeout, alertable])=>{
            const total = count >>> 0;
            if (total === 0 || total > WSA_MAXIMUM_WAIT_EVENTS || !events)
            {
                return fail(WSA_INVALID_PARAMETER, WSA_WAIT_FAILED);
            }
            const settle = (/** @type {number} */ result)=>((result >>> 0) === WSA_WAIT_FAILED
                ? kernelFailure(WSA_WAIT_FAILED, WSA_INVALID_HANDLE) : result >>> 0);
            const result = kernel('WaitForMultipleObjectsEx')(
                [total, events, waitAll, timeout, alertable]);
            return andThen(result, settle);
        }),

        /**
         * connect: TCP/IP carries no connect data and grants no quality of
         * service, so the caller's data is not sent and the callee's comes
         * back empty.
         */
        WSAConnect: {
            sig: 'int WSAConnect(SOCKET s, const struct sockaddr *name, int namelen, '
                + 'LPWSABUF lpCallerData, LPWSABUF lpCalleeData, LPQOS lpSQOS, LPQOS lpGQOS)',
            /** @param {number[]} args */
            handler: ([handle, name, length, , calleeData])=>{
                if (calleeData !== 0 && socketOf(handle))
                {
                    guest.set32(calleeData, 0);
                }
                return connectCall(handle, name, length);
            },
        },

        /**
         * accept. A condition function is not called: every connection is
         * accepted as if it answered CF_ACCEPT, and that is said.
         */
        WSAAccept: {
            sig: 'SOCKET WSAAccept(SOCKET s, struct sockaddr *addr, LPINT addrlen, '
                + 'LPCONDITIONPROC lpfnCondition, DWORD_PTR dwCallbackData)',
            /** @param {number[]} args */
            handler: ([handle, name, lengthPointer, condition])=>{
                if (condition !== 0)
                {
                    host.divergence?.('WSAAccept',
                        'the condition function is not called; the connection is accepted');
                }
                return table.accept.handler([handle, name, lengthPointer]);
            },
        },

        /**
         * int WSAHtonl(SOCKET s, u_long hostlong, u_long *lpnetlong), and its
         * three kin: htonl and the rest for the socket's provider, which for
         * TCP/IP is network order. The socket must be one, and the out pointer
         * there.
         */
        WSAHtonl: {
            sig: 'int WSAHtonl(SOCKET s, u_long hostlong, u_long *lpnetlong)',
            handler: (/** @type {number[]} */ args)=>orderFor(args, 4),
        },
        WSANtohl: {
            sig: 'int WSANtohl(SOCKET s, u_long netlong, u_long *lphostlong)',
            handler: (/** @type {number[]} */ args)=>orderFor(args, 4),
        },
        WSAHtons: {
            sig: 'int WSAHtons(SOCKET s, u_short hostshort, u_short *lpnetshort)',
            handler: (/** @type {number[]} */ args)=>orderFor(args, 2),
        },
        WSANtohs: {
            sig: 'int WSANtohs(SOCKET s, u_short netshort, u_short *lphostshort)',
            handler: (/** @type {number[]} */ args)=>orderFor(args, 2),
        },

        /**
         * socket, with FROM_PROTOCOL_INFO taken from the description the
         * caller passed. Every socket here takes overlapped calls, so
         * WSA_FLAG_OVERLAPPED changes nothing; a socket group is not one
         * this stack forms.
         */
        WSASocketA: {
            sig: 'SOCKET WSASocketA(int af, int type, int protocol, '
                + 'LPWSAPROTOCOL_INFOA lpProtocolInfo, GROUP g, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([family, type, protocol, info, group])=>{
                void protocol;
                if ((group >>> 0) !== 0)
                {
                    return fail(WSAEINVAL, INVALID_SOCKET);
                }
                const layout = WSAPROTOCOL_INFO.at(POINTER);
                // The description of a duplicate names the socket itself, by its new number.
                const number = info === 0 ? 0 : guest.u32(info + layout.dwProviderReserved);
                if (number !== 0 && socketOf(number))
                {
                    return ok(number);
                }
                const described = (/** @type {number} */ value, /** @type {number} */ offset)=>
                    ((value | 0) === FROM_PROTOCOL_INFO && info !== 0
                        ? guest.u32(info + offset) : value);
                return createSocket(described(family, layout.iAddressFamily),
                    described(type, layout.iSocketType));
            },
        },

        /** SOCKET WSASocketW: WSASocketA, the description read the same up to its name. */
        WSASocketW: {
            sig: 'SOCKET WSASocketW(int af, int type, int protocol, '
                + 'LPWSAPROTOCOL_INFOA lpProtocolInfo, GROUP g, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: args=>table.WSASocketA.handler(args),
        },

        /**
         * WSASendTo with its arguments in a WSAMSG: name, namelen, the
         * WSABUF array and its count, the control data and the flags. The
         * control data is ancillary information TCP/IP has no use for here
         * (no option it would set is carried by the relay), so it is not sent.
         */
        WSASendMsg: {
            sig: 'int WSASendMsg(SOCKET Handle, LPWSAMSG lpMsg, DWORD dwFlags, '
                + 'LPDWORD lpNumberOfBytesSent, LPWSAOVERLAPPED lpOverlapped, '
                + 'LPWSAOVERLAPPED_COMPLETION_ROUTINE lpCompletionRoutine)',
            /** @param {number[]} args */
            handler: ([handle, message, , sent, overlapped, routine])=>{
                if (!message)
                {
                    return fail(WSAEFAULT);
                }
                const layout = WSAMSG.at(POINTER);
                return sendCall({ handle, buffers: guest.ptr(message + layout.lpBuffers),
                    count: guest.u32(message + layout.dwBufferCount), sent,
                    to: guest.ptr(message + layout.name),
                    toLength: guest.i32(message + layout.namelen), overlapped, routine },
                'WSASendMsg');
            },
        },

        /**
         * 1 with the address written in network order, 0 for text that is
         * not one, -1 with WSAEAFNOSUPPORT for a family other than the two.
         */
        inet_pton: {
            sig: 'INT inet_pton(INT Family, PCSTR pszAddrString, PVOID pAddrBuf)',
            /** @param {number[]} args */
            handler: args=>addressOf(args, guest.A),
        },

        /**
         * The buffer, or NULL: WSAEAFNOSUPPORT for another family, WSAEINVAL for
         * no buffer or one too short for the text and its terminator.
         */
        inet_ntop: {
            sig: 'PCSTR inet_ntop(INT Family, const VOID *pAddr, PSTR pStringBuf, '
                + 'size_t StringBufSize)',
            /** @param {number[]} args */
            handler: args=>textOf(args, guest.A),
        },

        /**
         * The catalogue: MSAFD's TCP and UDP, or those of them the protocol
         * list names. Too little room is WSAENOBUFS with the length needed.
         */
        WSCEnumProtocols: {
            sig: 'int WSCEnumProtocols(LPINT lpiProtocols, LPWSAPROTOCOL_INFOW lpProtocolBuffer, '
                + 'LPDWORD lpdwBufferLength, LPINT lpErrno)',
            /** @param {number[]} args */
            handler: ([protocols, buffer, length, errno])=>enumProtocols(protocols, buffer,
                length, true, code=>{
                    if (errno !== 0)
                    {
                        guest.set32(errno, code);
                    }
                    return SOCKET_ERROR;
                }),
        },

        /** The catalogue, narrow. */
        WSAEnumProtocolsA: {
            sig: 'int WSAEnumProtocolsA(LPINT, LPWSAPROTOCOL_INFOA, LPDWORD)',
            /** @param {number[]} args */
            handler: ([protocols, buffer, length])=>(needStarted()
                ? fail(WSANOTINITIALISED)
                : enumProtocols(protocols, buffer, length, false, code=>fail(code))),
        },

        /** The catalogue, wide. */
        WSAEnumProtocolsW: {
            sig: 'int WSAEnumProtocolsW(LPINT, LPWSAPROTOCOL_INFOW, LPDWORD)',
            /** @param {number[]} args */
            handler: ([protocols, buffer, length])=>(needStarted()
                ? fail(WSANOTINITIALISED)
                : enumProtocols(protocols, buffer, length, true, code=>fail(code))),
        },

        /**
         * MSAFD's library, as the catalogue keeps it -- unexpanded. Its
         * length counts the terminator; short of it, WSAEFAULT with the
         * length needed. Another provider is WSAEINVAL.
         */
        WSCGetProviderPath: {
            sig: 'int WSCGetProviderPath(LPGUID lpProviderId, WCHAR *lpszProviderDllPath, '
                + 'LPINT lpProviderDllPathLen, LPINT lpErrno)',
            /** @param {number[]} args */
            handler: ([guid, path, length, errno])=>{
                const refuseWith = (/** @type {number} */ code)=>{
                    if (errno !== 0)
                    {
                        guest.set32(errno, code);
                    }
                    return SOCKET_ERROR;
                };
                if (!guid || !length)
                {
                    return refuseWith(WSAEFAULT);
                }
                if (!guestBytesEqual(guest.foldBytes, guid, MSAFD_TCPIP))
                {
                    return refuseWith(WSAEINVAL);
                }
                if (!path || guest.u32(length) < MSAFD_PATH.length + 1)
                {
                    guest.set32(length, MSAFD_PATH.length + 1);
                    return refuseWith(WSAEFAULT);
                }
                guest.setBytes(path, wide(MSAFD_PATH));
                guest.set32(length, MSAFD_PATH.length + 1);
                return 0;
            },
        },

        /**
         * The name space calls. No name space provider is installed here --
         * names resolve through getaddrinfo and the relay, not a provider a
         * program can query -- so the list is empty and every lookup finds
         * no service.
         */

        WSAEnumNameSpaceProvidersW: {
            sig: 'INT WSAEnumNameSpaceProvidersW(LPDWORD lpdwBufferLength, LPWSANAMESPACE_INFOW)',
            /** @param {number[]} args */
            handler: ([length])=>{
                if (needStarted())
                {
                    return fail(WSANOTINITIALISED);
                }
                if (!length)
                {
                    return fail(WSAEFAULT);
                }
                return 0;
            },
        },

        WSALookupServiceBeginW: {
            sig: 'INT WSALookupServiceBeginW(LPWSAQUERYSETW, DWORD dwControlFlags, LPHANDLE)',
            /** @param {number[]} args */
            handler: ([query, , out])=>{
                if (needStarted())
                {
                    return fail(WSANOTINITIALISED);
                }
                if (!query || !out)
                {
                    return fail(WSAEFAULT);
                }
                return fail(WSASERVICE_NOT_FOUND);
            },
        },

        /** No lookup was begun. */
        WSALookupServiceNextW: {
            sig: 'INT WSALookupServiceNextW(HANDLE, DWORD, LPDWORD, '
                + 'LPWSAQUERYSETW)',
            handler: ()=>fail(WSA_INVALID_HANDLE),
        },

        /** No lookup was begun. */
        WSALookupServiceEnd: {
            sig: 'INT WSALookupServiceEnd(HANDLE hLookup)',
            handler: ()=>fail(WSA_INVALID_HANDLE),
        },

        /** No provider takes it. */
        WSASetServiceW: {
            sig: 'INT WSASetServiceW(LPWSAQUERYSETW, WSAESETSERVICEOP, DWORD)',
            /** @param {number[]} args */
            handler: ([query])=>{
                if (needStarted())
                {
                    return fail(WSANOTINITIALISED);
                }
                return fail(!query ? WSAEFAULT : WSASERVICE_NOT_FOUND);
            },
        },

        /**
         * gethostbyname's resolution, as a list of ADDRINFOA in guest memory
         * -- IPv4 alone, as on a Windows XP without the IPv6 stack installed.
         * No node is the loopback, or "any" with AI_PASSIVE; a service is a
         * port number or a name from the services file. The answer is the
         * error code itself (zero for success), which the error slot holds
         * too; a failure leaves the result NULL.
         */
        getaddrinfo: {
            sig: 'int getaddrinfo(PCSTR pNodeName, PCSTR pServiceName, const ADDRINFOA *pHints, '
                + 'PADDRINFOA *ppResult)',
            /** @param {number[]} args */
            handler: args=>addressesOf(args, guest.A),
        },

        /**
         * Frees the chain from the node given to its end, a node at a time,
         * as getaddrinfo made them. A pointer it did not make is left alone.
         */
        freeaddrinfo: {
            sig: 'void freeaddrinfo(PADDRINFOA pAddrInfo)',
            /** @param {number[]} args */
            handler: args=>freeAddresses(args),
        },

        /**
         * gethostbyaddr's reverse lookup and getservbyname's table, the other
         * way round: the loopback is this machine's name and any other
         * address is its own dotted form -- or, with NI_NAMEREQD, not found.
         * A port the services file names is that name, any other its number.
         */
        getnameinfo: {
            sig: 'int getnameinfo(const struct sockaddr *sa, socklen_t salen, char *host, '
                + 'DWORD hostlen, char *serv, DWORD servlen, int flags)',
            /** @param {number[]} args */
            handler: args=>nameOf(args, guest.A),
        },

        /**
         * A protocol the protocol file lists, by its name or its alias in any
         * case, or by its number, in the one buffer this library keeps for
         * it. One it does not list is WSANO_DATA and NULL.
         */
        getprotobyname: {
            sig: 'struct protoent* getprotobyname(const char *name)',
            /** @param {number[]} args */
            handler: ([pointer])=>{
                if (!pointer)
                {
                    return fail(WSAEFAULT, 0);
                }
                const name = guest.cstr(pointer, 64).toLowerCase();
                const found = PROTOCOLS.find(([own, , alias])=>own === name
                    || alias.toLowerCase() === name);
                return found ? writeProtoent(found) : fail(WSANO_DATA, 0);
            },
        },

        getprotobynumber: {
            sig: 'struct protoent* getprotobynumber(int number)',
            /** @param {number[]} args */
            handler: ([number])=>{
                const found = PROTOCOLS.find(([, own])=>own === (number | 0));
                return found ? writeProtoent(found) : fail(WSANO_DATA, 0);
            },
        },

        /**
         * The head, the file from where its position stands -- all of it, or
         * the count asked for -- and the tail, sent as one; read through
         * ReadFile, so a file is whatever kernel32 opened. TF_DISCONNECT shuts
         * the connection down after. Completion follows the last write.
         */
        TransmitFile: overKernel('BOOL TransmitFile(SOCKET hSocket, HANDLE hFile, '
            + 'DWORD nNumberOfBytesToWrite, DWORD nNumberOfBytesPerSend, '
            + 'LPOVERLAPPED lpOverlapped, LPTRANSMIT_FILE_BUFFERS lpTransmitBuffers, '
            + 'DWORD dwReserved)', { answer: 0, lastError: WSAEOPNOTSUPP },
        ([handle, file, total, , overlapped, buffers, flags])=>{
            const socket = socketOf(handle);
            if (!socket)
            {
                return fail(WSAENOTSOCK, 0);
            }
            const how = flags >>> 0;
            if ((how & TF_REUSE_SOCKET) !== 0 && (how & TF_DISCONNECT) === 0)
            {
                return fail(WSAEINVAL, 0);
            }
            // Where the program put the head and the tail: TRANSMIT_FILE_BUFFERS
            // stay as they are until the call completes.
            const descriptor = TRANSMIT_BUFFER.at(POINTER);
            /** @param {number} at */
            const given = at=>({ pointer: guest.ptr(at + descriptor.buf),
                length: guest.u32(at + descriptor.len) });
            const head = buffers ? given(buffers) : null;
            const tail = buffers ? given(buffers + descriptor.SIZE) : null;
            const event = !overlapped ? 0 : eventOf(overlapped);
            const wanted = total >>> 0;
            const count = !file ? 0 : host.heap.allocate(4);
            if (file !== 0 && count === 0)
            {
                return fail(WSA_NOT_ENOUGH_MEMORY, 0);
            }
            const heap = { allocate: host.heap.allocate,
                free: (/** @type {number} */ at)=>host.heap.free?.(at), guest };

            /**
                     * The whole sent once the file is read into one guest block;
                     * a file that could not be read fails the call.
                     *
                     * @param {import('../common/stream-read.js').StreamBlock | null} block
                     */
            const finish = block=>{
                if (count !== 0)
                {
                    heap.free(count);
                }
                if (file !== 0 && !block)
                {
                    return kernelFailure(0, WSA_INVALID_HANDLE);
                }
                // Sent from where each part lies; the file's block is kept
                // until the send is done with it.
                const body = block && { pointer: block.at, length: block.length };
                const parts = [head, body, tail].filter(/** @returns {part is BufferRef} */
                    part=>part !== null && part.pointer !== 0 && part.length > 0);
                const release = ()=>{
                    if (block)
                    {
                        heap.free(block.at);
                    }
                };
                let sent;
                try
                {
                    const source = new GuestSend(guest, parts, 0, true);
                    sent = sendAll(socket, source, null, settleTransmit);
                }
                catch (e){
                    release();
                    throw e;
                }
                if (sent instanceof Promise)
                {
                    return sent.finally(release);
                }
                release();
                return sent;
            };

            /** What the send of the whole came to. @param {any} outcome */
            const settleTransmit = outcome=>{
                if (outcome.error)
                {
                    return fail(outcome.error, 0);
                }
                if ((how & TF_DISCONNECT) !== 0)
                {
                    registry.shutdown(socket, SD_BOTH);
                }
                if (overlapped !== 0)
                {
                    complete(overlapped, event,
                        { error: 0, bytes: outcome.value }, socket, !file);
                }
                return 1;
            };

            if (!file)
            {
                return finish(null);
            }
            /** @param {number} at @param {number} want */
            const read = (at, want)=>{
                const result = kernel('ReadFile')([file, at, want, count, 0]);
                /** @param {number} succeeded */
                const took = succeeded=>((succeeded | 0) === 0 ? -1 : guest.u32(count));
                return andThen(result, took);
            };
            const block = readToEnd(heap, read,
                { chunk: TRANSMIT_CHUNK, limit: wanted === 0 ? Infinity : wanted });
            return andThen(block, finish);
        }),
    };

    /** The extensions, which a program reaches by name through GetProcAddress. */
    const extensions = {
        /**
         * A connection waiting is taken at once; otherwise the call is pending
         * and completes when one arrives, on the listening socket's port. The
         * two addresses go into the buffer after the receive area, where
         * GetAcceptExSockaddrs finds them.
         */
        AcceptEx: {
            sig: 'BOOL AcceptEx(SOCKET sListenSocket, SOCKET sAcceptSocket, '
                + 'PVOID lpOutputBuffer, DWORD dwReceiveDataLength, DWORD dwLocalAddressLength, '
                + 'DWORD dwRemoteAddressLength, LPDWORD lpdwBytesReceived, '
                + 'LPOVERLAPPED lpOverlapped)',
            /** @param {number[]} args */
            handler: ([listenHandle, acceptHandle, buffer, receiveLength, localLength, , received,
                overlapped])=>{
                const listener = socketOf(listenHandle);
                const accepting = socketOf(acceptHandle);
                if (!listener || !accepting)
                {
                    return fail(WSAENOTSOCK, 0);
                }
                const event =
                    !overlapped ? 0 : eventOf(overlapped);
                const writeAddresses = ()=>{
                    if (buffer !== 0)
                    {
                        const at = buffer + (receiveLength >>> 0);
                        writeSockaddr(guest, at, accepting.local);
                        if (accepting.remote)
                        {
                            writeSockaddr(guest, at + (localLength >>> 0),
                                accepting.remote);
                        }
                    }
                };
                const outcome = registry.accept(listener, accepting);
                // ponytail: completes with no bytes even when a receive area was
                // given; Windows waits for the first data then.
                if (!outcome.error)
                {
                    writeAddresses();
                    if (received !== 0)
                    {
                        guest.set32(received, 0);
                    }
                    if (overlapped !== 0)
                    {
                        complete(overlapped, event, { error: 0, bytes: 0 }, listener);
                    }
                    return 1;
                }
                if (outcome.error !== WSAEWOULDBLOCK || !overlapped)
                {
                    return fail(outcome.error === WSAEWOULDBLOCK
                        ? WSA_IO_PENDING : outcome.error, 0);
                }
                pend(overlapped, event, [listener, accepting],
                    ()=>registry.accept(listener, accepting), arrived=>{
                        if (arrived.error || accepting.closed)
                        {
                            return { error: WSA_OPERATION_ABORTED, bytes: 0 };
                        }
                        writeAddresses();
                        return { error: 0, bytes: 0 };
                    });
                return 0;
            },
        },

        /** Where AcceptEx put the two addresses in the buffer. */
        GetAcceptExSockaddrs: {
            sig: 'void GetAcceptExSockaddrs(PVOID lpOutputBuffer, DWORD dwReceiveDataLength, '
                + 'DWORD dwLocalAddressLength, DWORD dwRemoteAddressLength, '
                + 'LPSOCKADDR *LocalSockaddr, LPINT LocalSockaddrLength, '
                + 'LPSOCKADDR *RemoteSockaddr, LPINT RemoteSockaddrLength)',
            /** @param {number[]} args */
            handler: ([buffer, receiveLength, localLength, , localOut, localLengthOut, remoteOut,
                remoteLengthOut])=>{
                const at = buffer + (receiveLength >>> 0);
                for (const [out, lengthOut, address] of [[localOut, localLengthOut, at],
                    [remoteOut, remoteLengthOut, at + (localLength >>> 0)]])
                {
                    if (out !== 0)
                    {
                        guest.setPtr(out, address);
                    }
                    if (lengthOut !== 0)
                    {
                        guest.set32(lengthOut, SOCKADDR_IN_SIZE);
                    }
                }
                return 0;
            },
        },

        /**
         * Overlapped, the call is pending while the connection is made and
         * completes in its OVERLAPPED, its event and the socket's port, the
         * bytes to send sent first; a connection made in the call completes at
         * once, the port told all the same.
         */
        ConnectEx: {
            sig: 'BOOL ConnectEx(SOCKET s, const sockaddr *name, int namelen, '
                + 'PVOID lpSendBuffer, DWORD dwSendDataLength, LPDWORD lpdwBytesSent, '
                + 'LPOVERLAPPED lpOverlapped)',
            /** @param {number[]} args */
            handler: ([handle, name, length, data, dataLength, sent, overlapped])=>{
                const socket = socketOf(handle);
                if (!socket)
                {
                    return fail(WSAENOTSOCK, 0);
                }
                if (length < SOCKADDR_IN_SIZE)
                {
                    return fail(WSAEFAULT, 0);
                }
                const address = readSockaddr(guest, name);
                if (!address)
                {
                    return fail(WSAEFAULT, 0);
                }
                const event = !overlapped ? 0 : eventOf(overlapped);
                const payload = !data || (dataLength >>> 0) === 0 ? null
                    : new GuestSend(guest, data, dataLength >>> 0);
                /** @param {any} delivery @returns {{ error: number, bytes: number }} */
                const delivered = delivery=>({
                    error: delivery.error ?? 0, bytes: delivery.value ?? 0,
                });
                /**
                 * The connection made, then the payload sent whole.
                 *
                 * @param {any} outcome @param {Outgoing | null} source
                 * @returns {{ error: number, bytes: number }
                 *     | Promise<{ error: number, bytes: number }>}
                 */
                const connected = (outcome, source)=>{
                    notifyConnect(socket, outcome);
                    if (outcome.error)
                    {
                        return { error: outcome.error, bytes: 0 };
                    }
                    return source ? sendAll(socket, source, null, delivered)
                        : { error: 0, bytes: 0 };
                };
                /** @param {{ error: number, bytes: number }} result */
                const answer = result=>{
                    if (result.error)
                    {
                        return fail(result.error, 0);
                    }
                    if (sent !== 0)
                    {
                        guest.set32(sent, result.bytes);
                    }
                    if (overlapped !== 0)
                    {
                        complete(overlapped, event, result, socket);
                    }
                    return 1;
                };
                // Reserve the payload before the transport starts a dial.
                // A failed placement then leaves the socket unconnected.
                /** @type {PendingSend | null} */
                let kept = null;
                const reserve = ()=>{
                    if (payload)
                    {
                        kept = new PendingSend(payload);
                    }
                };
                const release = ()=>kept?.dispose();
                let result;
                try
                {
                    const outcome = registry.connect(socket, address, reserve);
                    result = outcome instanceof Promise
                        ? outcome.then(made=>connected(made, kept)) : connected(outcome, payload);
                }
                catch (e){
                    release();
                    if (roomDenied(e))
                    {
                        return fail(WSAENOBUFS, 0);
                    }
                    throw e;
                }
                if (!(result instanceof Promise))
                {
                    release();
                    return answer(result);
                }
                result = result.finally(release);
                if (!overlapped)
                {
                    return andThen(result, answer);
                }
                begin(overlapped, event);
                inFlight.set(overlapped, result.then(made=>{
                    complete(overlapped, event, made, socket, false);
                }));
                return fail(WSA_IO_PENDING, 0);
            },
        },

        DisconnectEx: {
            sig: 'BOOL DisconnectEx(SOCKET hSocket, LPOVERLAPPED lpOverlapped, DWORD dwFlags, '
                + 'DWORD reserved)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const socket = socketOf(handle);
                if (!socket)
                {
                    return fail(WSAENOTSOCK, 0);
                }
                registry.shutdown(socket, 2);
                return 1;
            },
        },
    };

    return {
        /** wsock32 and ws2_32 both export these, over one registry. */
        sockets: table,
        /** mswsock's, reached by name rather than through an import table. */
        extensions,
        diagnostics: ()=>({ started, ...registry.diagnostics() }),
    };
}
