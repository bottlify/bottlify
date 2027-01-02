/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * IP Helper's tables and the names an interface goes by: routes, neighbours,
 * the connections the socket layer holds, the counters, and the conversions
 * between an interface's index, LUID, GUID, name and alias.
 *
 * Every table is drawn from the one model functions.js keeps - the adapter
 * and the loopback - so a program that asks the same machine two ways is told
 * the same thing. No packet is counted: the statistics hold the counts that
 * describe the machine (interfaces, addresses, routes, connections) and zero
 * traffic. ICMP reaches this machine alone: an echo to the loopback or to its
 * own address is answered here, one to anywhere else times out, the network
 * the relay gives carrying no ICMP.
 */

import { wholeAddress } from '../common/pointers.js';
import { utf16z } from '../common/utf16.js';
import { struct } from '../../../system/layout.js';
import { bufferPort, verifyGuestRange } from '../../../system/port.js';
import { partsOf } from '../../../system/signature.js';

const NO_ERROR = 0;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_NOT_ENOUGH_MEMORY = 8;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_NOT_SUPPORTED = 50;
const ERROR_NO_DATA = 232;
const ERROR_NOT_FOUND = 1168;
const ERROR_NETWORK_UNREACHABLE = 1231;
const ERROR_IO_PENDING = 997;
const ERROR_INVALID_NETNAME = 1214;
const ERROR_MR_MID_NOT_FOUND = 317;
const IP_BUF_TOO_SMALL = 11001;
const IP_REQ_TIMED_OUT = 11010;

const AF_UNSPEC = 0;
const AF_INET = 2;
const AF_INET6 = 23;
const SOCK_STREAM = 1;
const LOOPBACK_NET = 127;
const MIB_IF_TYPE_LOOPBACK = 24;
const INADDR_NONE = 0xffffffff;
const INVALID_HANDLE_VALUE = 0xffffffff;

/** MIB_IPFORWARDROW: fourteen DWORDs. */
const FORWARD_ROW = 56;
/** MIB_IPFORWARD_ROW2 and its table's eight-byte head. */
const FORWARD_ROW2 = Object.freeze({
    SIZE: 104, LUID: 0, INDEX: 8, PREFIX: 12, PREFIX_LENGTH: 40, NEXT_HOP: 44,
    VALID_LIFETIME: 76, PREFERRED_LIFETIME: 80, METRIC: 84, PROTOCOL: 88, LOOPBACK: 92,
    AUTOCONFIGURE: 93, PUBLISH: 94, IMMORTAL: 95, ORIGIN: 100,
});
/** MIB_IPNETROW: index, address length, eight address bytes, the IP and the type. */
const NET_ROW = 24;
/** MIB_IPNET_ROW2. */
const NET_ROW2 = Object.freeze({
    SIZE: 88, INDEX: 28, LUID: 32, PHYSICAL: 40, PHYSICAL_LENGTH: 72, STATE: 76, FLAGS: 80,
});
/** MIB_UNICASTIPADDRESS_ROW. */
const UNICAST_ROW = Object.freeze({
    SIZE: 80, LUID: 32, INDEX: 40, PREFIX_ORIGIN: 44, SUFFIX_ORIGIN: 48, VALID_LIFETIME: 52,
    PREFERRED_LIFETIME: 56, PREFIX_LENGTH: 60, DAD_STATE: 64,
});
/** MIB_IPINTERFACE_ROW, as far as this machine has anything to say in it. */
const IP_INTERFACE_ROW = Object.freeze({
    SIZE: 168, FAMILY: 0, LUID: 8, INDEX: 16, MAX_REASSEMBLY: 20, WEAK_HOST_SEND: 42,
    USE_AUTOMATIC_METRIC: 44, UNREACHABILITY_DETECTION: 45, DAD_TRANSMITS: 56,
    BASE_REACHABLE_TIME: 60, RETRANSMIT_TIME: 64, PATH_MTU_TIMEOUT: 68, METRIC: 148,
    NL_MTU: 152, CONNECTED: 156, NEIGHBOR_DISCOVERY: 158, ROUTER_DISCOVERY: 159,
    REACHABLE_TIME: 160,
});
/** A SOCKADDR_INET: as large as a sockaddr_in6. */
const SOCKADDR_INET = 28;
const SOCKADDR_IN6 = 28;
/** The eight-byte head of a Vista table, its rows aligned for their LUIDs. */
const TABLE2_HEAD = 8;

/** MIB_IPFORWARD_TYPE and MIB_IPPROTO_LOCAL. */
const ROUTE_DIRECT = 3;
const ROUTE_INDIRECT = 4;
const PROTO_LOCAL = 2;
/** MIB_IPNET_TYPE_STATIC and NlnsPermanent. */
const NET_TYPE_STATIC = 4;
const NL_PERMANENT = 6;
/** NlpoManual / NlpoDhcp and NlsoManual / NlsoDhcp, IpDadStatePreferred. */
const ORIGIN_MANUAL = 1;
const ORIGIN_DHCP = 3;
const DAD_PREFERRED = 4;
/** MIB_TCP_STATE. */
const TCP_LISTEN = 2;
const TCP_ESTABLISHED = 5;
const TCP_DELETE_TCB = 12;
/** iptypes.h's IP_ADDR_STRING: one address of a list, and the next. */
export const IP_ADDR_STRING = struct([['Next', 'ptr'], ['IpAddress', 'u8', 16],
    ['IpMask', 'u8', 16], ['Context', 'u32']]);
/** iptypes.h's FIXED_INFO. */
const FIXED_INFO = struct([['HostName', 'u8', 132], ['DomainName', 'u8', 132],
    ['CurrentDnsServer', 'ptr'], ['DnsServerList', IP_ADDR_STRING], ['NodeType', 'u32'],
    ['ScopeId', 'u8', 260], ['EnableRouting', 'u32'], ['EnableProxy', 'u32'],
    ['EnableDns', 'u32']]);
/** iptypes.h's IP_PER_ADAPTER_INFO. */
const PER_ADAPTER_INFO = struct([['AutoconfigEnabled', 'u32'], ['AutoconfigActive', 'u32'],
    ['CurrentDnsServer', 'ptr'], ['DnsServerList', IP_ADDR_STRING]]);
/** netioapi.h's SOCKADDR_IN6_PAIR: a source and a destination, by pointer. */
const SOCKADDR_IN6_PAIR = struct([['SourceAddress', 'ptr'], ['DestinationAddress', 'ptr']]);
/** ipexport.h's ICMP_ECHO_REPLY and the IP_OPTION_INFORMATION in it. */
const OPTION_INFORMATION = struct([['Ttl', 'u8'], ['Tos', 'u8'], ['Flags', 'u8'],
    ['OptionsSize', 'u8'], ['OptionsData', 'ptr']]);
const ECHO_REPLY = struct([['Address', 'u32'], ['Status', 'u32'], ['RoundTripTime', 'u32'],
    ['DataSize', 'u16'], ['Reserved', 'u16'], ['Data', 'ptr'], ['Options', OPTION_INFORMATION]]);
/** BROADCAST_NODETYPE: no WINS server to ask. */
const BROADCAST_NODETYPE = 1;
/** IP_SUCCESS. */
const IP_SUCCESS = 0;

/**
 * A dword's bytes reversed: the IPAddr a program hands over (the first octet
 * low in the DWORD) in host order, and an address in host order as a
 * little-endian dword puts it in network order.
 *
 * @param {number} raw
 */
export const fromIpAddr = raw=>(((raw & 0xff) << 24) | ((raw >>> 8 & 0xff) << 16)
    | ((raw >>> 16 & 0xff) << 8) | (raw >>> 24 & 0xff)) >>> 0;

/**
 * The type name an interface's name begins with, by its IANA type, as
 * Windows writes `ethernet_32768` and `loopback_0`.
 *
 * @type {Record<number, string>}
 */
const TYPE_NAMES = { 6: 'ethernet', 24: 'loopback', 71: 'wireless', 131: 'tunnel' };

/**
 * @typedef {Object} InterfaceModel
 * @property {number} index
 * @property {number} type
 * @property {string} guid
 * @property {string} alias
 * @property {string} description
 * @property {readonly number[]} physical
 * @property {boolean} up
 * @property {number | null} address
 * @property {number} prefix
 * @property {number} mtu
 * @property {number} speed
 * @property {number} metric
 * @property {number} flags
 * @property {boolean} dhcp
 */

/**
 * @typedef {Object} TablesHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(bytes: number) => number} [allocate]
 * @property {() => any[]} [sockets]  The socket layer's sockets, for the TCP and UDP tables.
 * @property {() => string} [hostName]
 * @property {{ open: (type: string, object: any) => number,
 *     close?: (handle: number) => boolean, get?: (handle: number) => any }} [handles]
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {(code: number) => void} [setLastError]
 * @property {(handle: number) => void} [signalEvent]
 * @property {() => number} [processId]
 */

/**
 * @param {TablesHost} host
 * @param {{ interfaces: () => InterfaceModel[], luidOf: (one: InterfaceModel) => bigint,
 *     interfaceRow: (index: number) => Uint8Array | null,
 *     ifRow2: (one: InterfaceModel) => Uint8Array,
 *     guidBytes: (text: string) => Uint8Array }} model
 */
export function createIphlpapiTables(host, model){
    const { interfaces, luidOf, interfaceRow, ifRow2, guidBytes } = model;

    const { guest } = host;
    const { u32: readU32, set32: writeU32, u64: readLuid, set64: writeLuid, pointerSize } = guest;
    const REPLY = ECHO_REPLY.at(pointerSize);
    const PAIR = SOCKADDR_IN6_PAIR.at(pointerSize);
    const FIXED = FIXED_INFO.at(pointerSize);
    const PER_ADAPTER = PER_ADAPTER_INFO.at(pointerSize);

    /** @param {string} text */
    const ansiBytes = text=>Uint8Array.from([...text, '\0'], char=>char.charCodeAt(0) & 0xff);

    /** NET_LUID's NetLuidIndex, the 24 bits under the type. @param {bigint} luid */
    const luidIndex = luid=>Number((luid >> 24n) & 0xffffffn);
    /** The interface a NET_LUID names, or undefined. @param {bigint} luid */
    const byLuid = luid=>interfaces().find(one=>luidOf(one) === luid);
    /** @param {number} index */
    const byIndex = index=>interfaces().find(one=>one.index === index);
    /** The interface's name, as ConvertInterfaceLuidToName writes it. @param {InterfaceModel} one */
    const nameOf = one=>`${TYPE_NAMES[one.type] ?? `iftype${one.type}`}_${luidIndex(luidOf(one))}`;
    /** @param {number} prefix */
    const maskOf = prefix=>(prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0);

    /**
     * The IPv4 routes, as `route print` shows a machine with one adapter and
     * no gateway: the on-link network, the host and its broadcast on the
     * adapter while it has a network, the loopback's three, and multicast and
     * the limited broadcast on each interface that is up.
     */
    const routes = ()=>{
        /** @type {{ destination: number, prefix: number, nextHop: number, index: number,
         *     metric: number, direct: boolean }[]} */
        const out = [];
        for (const one of interfaces())
        {
            if (!one.up || one.address === null)
            {
                continue;
            }
            const mask = maskOf(one.prefix);
            const network = (one.address & mask) >>> 0;
            const onLink = one.type === MIB_IF_TYPE_LOOPBACK ? one.address : one.address;
            const metric = one.metric + 256;
            out.push({ destination: network, prefix: one.prefix, nextHop: onLink,
                index: one.index, metric, direct: true });
            out.push({ destination: one.address, prefix: 32, nextHop: onLink, index: one.index,
                metric, direct: true });
            out.push({ destination: (network | ~mask) >>> 0, prefix: 32, nextHop: onLink,
                index: one.index, metric, direct: true });
            out.push({ destination: 0xe0000000, prefix: 4, nextHop: onLink, index: one.index,
                metric, direct: true });
            out.push({ destination: 0xffffffff, prefix: 32, nextHop: onLink, index: one.index,
                metric, direct: true });
        }
        return out;
    };

    /**
     * The route a packet to `destination` takes: the longest prefix that
     * holds it, the lower metric between equals.
     *
     * @param {number} destination host order
     */
    const bestRoute = destination=>routes()
        .filter(route=>((destination & maskOf(route.prefix)) >>> 0) === route.destination)
        .sort((a, b)=>b.prefix - a.prefix || a.metric - b.metric)[0];

    /** The interfaces that have an IPv4 address. */
    const addressed = ()=>interfaces().filter(one=>one.address !== null);

    /**
     * The sockets the socket layer holds, as the TCP and UDP tables list
     * them: a listener or a connected stream, a bound datagram socket.
     */
    const sockets = ()=>(host.sockets?.() ?? []).filter(socket=>!socket.closed && socket.bound);

    /**
     * A table a caller sizes: the size with ERROR_INSUFFICIENT_BUFFER while
     * the buffer is short of it or absent, the table otherwise.
     *
     * @param {number} table @param {number} size @param {Uint8Array} bytes
     */
    const sized = (table, size, bytes)=>{
        if (size === 0)
        {
            return ERROR_INVALID_PARAMETER;
        }
        if (table === 0 || readU32(wholeAddress(size)) < bytes.length)
        {
            writeU32(wholeAddress(size), bytes.length);
            return ERROR_INSUFFICIENT_BUFFER;
        }
        guest.setBytes(wholeAddress(table), bytes);
        return NO_ERROR;
    };

    /**
     * A table this library allocates and FreeMibTable frees.
     *
     * @param {number} out @param {Uint8Array} bytes
     */
    const allocated = (out, bytes)=>{
        const at = host.allocate?.(bytes.length) ?? 0;
        if (at === 0)
        {
            return ERROR_NOT_ENOUGH_MEMORY;
        }
        guest.setBytes(at, bytes);
        guest.setPtr(out, at);
        return NO_ERROR;
    };

    /**
     * A count, then rows of `size` bytes from `head`, each filled by `fill`.
     *
     * @template T
     * @param {T[]} rows @param {number} size @param {number} head
     * @param {(view: DataView, at: number, row: T) => void} fill
     */
    const table = (rows, size, head, fill)=>{
        const bytes = new Uint8Array(head + rows.length * size);
        const view = new DataView(bytes.buffer);
        view.setUint32(0, rows.length, true);
        rows.forEach((row, i)=>fill(view, head + i * size, row));
        return bytes;
    };

    /** A SOCKADDR_INET holding an IPv4 address. @param {DataView} view @param {number} at @param {number} address */
    const sockaddrInet = (view, at, address)=>{
        view.setUint16(at, AF_INET, true);
        view.setUint32(at + 4, address, false);
    };

    /** The routes as MIB_IPFORWARDROWs. @param {boolean} order */
    const forwardTable = order=>{
        const rows = routes();
        if (order)
        {
            rows.sort((a, b)=>a.destination - b.destination || a.prefix - b.prefix);
        }
        return table(rows, FORWARD_ROW, 4, (view, at, route)=>{
            view.setUint32(at, route.destination, false);
            view.setUint32(at + 4, maskOf(route.prefix), false);
            view.setUint32(at + 12, route.nextHop, false);
            view.setUint32(at + 16, route.index, true);
            view.setUint32(at + 20, route.direct ? ROUTE_DIRECT : ROUTE_INDIRECT, true);
            view.setUint32(at + 24, PROTO_LOCAL, true);
            view.setUint32(at + 36, route.metric, true);
            for (const unused of [40, 44, 48, 52])
            {
                view.setUint32(at + unused, 0xffffffff, true);
            }
        });
    };

    /** One MIB_IPFORWARDROW, for GetBestRoute. @param {ReturnType<typeof routes>[number]} route */
    const forwardRow = route=>{
        const bytes = new Uint8Array(FORWARD_ROW);
        const view = new DataView(bytes.buffer);
        view.setUint32(0, route.destination, false);
        view.setUint32(4, maskOf(route.prefix), false);
        view.setUint32(12, route.nextHop, false);
        view.setUint32(16, route.index, true);
        view.setUint32(20, route.direct ? ROUTE_DIRECT : ROUTE_INDIRECT, true);
        view.setUint32(24, PROTO_LOCAL, true);
        view.setUint32(36, route.metric, true);
        for (const unused of [40, 44, 48, 52])
        {
            view.setUint32(unused, 0xffffffff, true);
        }
        return bytes;
    };

    /**
     * One MIB_IPFORWARD_ROW2 into `view` at `at`.
     *
     * @param {DataView} view @param {number} at @param {ReturnType<typeof routes>[number]} route
     */
    const forwardRow2 = (view, at, route)=>{
        const one = /** @type {InterfaceModel} */ (byIndex(route.index));
        view.setBigUint64(at + FORWARD_ROW2.LUID, luidOf(one), true);
        view.setUint32(at + FORWARD_ROW2.INDEX, route.index, true);
        sockaddrInet(view, at + FORWARD_ROW2.PREFIX, route.destination);
        view.setUint8(at + FORWARD_ROW2.PREFIX_LENGTH, route.prefix);
        sockaddrInet(view, at + FORWARD_ROW2.NEXT_HOP, 0);
        view.setUint32(at + FORWARD_ROW2.VALID_LIFETIME, 0xffffffff, true);
        view.setUint32(at + FORWARD_ROW2.PREFERRED_LIFETIME, 0xffffffff, true);
        view.setUint32(at + FORWARD_ROW2.METRIC, route.metric - one.metric, true);
        view.setUint32(at + FORWARD_ROW2.PROTOCOL, PROTO_LOCAL, true);
        view.setUint8(at + FORWARD_ROW2.LOOPBACK, one.type === MIB_IF_TYPE_LOOPBACK ? 1 : 0);
        view.setUint8(at + FORWARD_ROW2.AUTOCONFIGURE, 1);
        view.setUint8(at + FORWARD_ROW2.IMMORTAL, 0);
    };

    /**
     * The neighbours: the adapter's broadcast and the multicast groups it
     * belongs to, each a static entry, while it has a network.
     */
    const neighbours = ()=>{
        /** @type {{ index: number, address: number, physical: number[] }[]} */
        const out = [];
        for (const one of addressed())
        {
            if (one.type === MIB_IF_TYPE_LOOPBACK || !one.up)
            {
                continue;
            }
            const mask = maskOf(one.prefix);
            out.push({ index: one.index, address: ((one.address ?? 0) | ~mask) >>> 0,
                physical: [0xff, 0xff, 0xff, 0xff, 0xff, 0xff] });
            out.push({ index: one.index, address: 0xe0000016,
                physical: [0x01, 0x00, 0x5e, 0x00, 0x00, 0x16] });
        }
        return out;
    };

    /**
     * One MIB_UNICASTIPADDRESS_ROW for an interface's address.
     *
     * @param {DataView} view @param {number} at @param {InterfaceModel} one
     */
    const unicastRow = (view, at, one)=>{
        sockaddrInet(view, at, one.address ?? 0);
        view.setBigUint64(at + UNICAST_ROW.LUID, luidOf(one), true);
        view.setUint32(at + UNICAST_ROW.INDEX, one.index, true);
        const origin = one.dhcp ? ORIGIN_DHCP : ORIGIN_MANUAL;
        view.setUint32(at + UNICAST_ROW.PREFIX_ORIGIN, origin, true);
        view.setUint32(at + UNICAST_ROW.SUFFIX_ORIGIN, origin, true);
        view.setUint32(at + UNICAST_ROW.VALID_LIFETIME, 0xffffffff, true);
        view.setUint32(at + UNICAST_ROW.PREFERRED_LIFETIME, 0xffffffff, true);
        view.setUint8(at + UNICAST_ROW.PREFIX_LENGTH, one.prefix);
        view.setUint32(at + UNICAST_ROW.DAD_STATE, DAD_PREFERRED, true);
    };

    /**
     * An interface named by a row's LUID when it is set, else by its index.
     *
     * @param {number} row @param {number} luidField @param {number} indexField
     */
    const namedBy = (row, luidField, indexField)=>{
        const luid = readLuid(row + luidField);
        return luid !== 0n ? byLuid(luid) : byIndex(readU32(row + indexField));
    };

    /** A family a Vista table call takes. @param {number} family */
    const family4 = family=>family === AF_INET || family === AF_UNSPEC;

    /** Counters: zero traffic, and the counts that describe the machine. */
    const ipStats = ()=>{
        const bytes = new Uint8Array(23 * 4);
        const view = new DataView(bytes.buffer);
        view.setUint32(0, 2, true);
        view.setUint32(4, 128, true);
        view.setUint32(80, interfaces().length, true);
        view.setUint32(84, addressed().length, true);
        view.setUint32(88, routes().length, true);
        return bytes;
    };
    const tcpStats = ()=>{
        const bytes = new Uint8Array(15 * 4);
        const view = new DataView(bytes.buffer);
        // MIB_TCP_RTO_VANJ, and the bounds Windows reports, in milliseconds.
        view.setUint32(0, 4, true);
        view.setUint32(4, 300, true);
        view.setUint32(8, 120000, true);
        view.setInt32(12, -1, true);
        const streams = sockets().filter(socket=>socket.type === SOCK_STREAM);
        view.setUint32(32, streams.filter(socket=>socket.connected).length, true);
        view.setUint32(56, streams.length, true);
        return bytes;
    };
    const udpStats = ()=>{
        const bytes = new Uint8Array(5 * 4);
        new DataView(bytes.buffer).setUint32(16,
            sockets().filter(socket=>socket.type !== SOCK_STREAM).length, true);
        return bytes;
    };

    /** The TCP table's rows from the socket layer, in the order asked. @param {boolean} order */
    const tcpRows = order=>{
        const rows = sockets().filter(socket=>socket.type === SOCK_STREAM
            && (socket.listening || socket.connected))
            .map(socket=>({
                state: socket.listening ? TCP_LISTEN : TCP_ESTABLISHED,
                local: socket.local,
                remote: socket.listening ? { host: 0, port: 0 } : socket.remote,
            }));
        if (order)
        {
            rows.sort((a, b)=>a.local.host - b.local.host || a.local.port - b.local.port
                || a.remote.host - b.remote.host || a.remote.port - b.remote.port);
        }
        return rows;
    };
    /** @param {boolean} order */
    const udpRows = order=>{
        const rows = sockets().filter(socket=>socket.type !== SOCK_STREAM)
            .map(socket=>socket.local);
        if (order)
        {
            rows.sort((a, b)=>a.host - b.host || a.port - b.port);
        }
        return rows;
    };

    /** A GUID as its registry text, in capitals. @param {Uint8Array} bytes */


    /** An interface's MIB_IPINTERFACE_ROW for IPv4. @param {InterfaceModel} one */
    const ipInterfaceRow = one=>{
        const bytes = new Uint8Array(IP_INTERFACE_ROW.SIZE);
        const view = new DataView(bytes.buffer);
        view.setUint16(IP_INTERFACE_ROW.FAMILY, AF_INET, true);
        view.setBigUint64(IP_INTERFACE_ROW.LUID, luidOf(one), true);
        view.setUint32(IP_INTERFACE_ROW.INDEX, one.index, true);
        view.setUint32(IP_INTERFACE_ROW.MAX_REASSEMBLY, 0xffff, true);
        view.setUint8(IP_INTERFACE_ROW.USE_AUTOMATIC_METRIC, 1);
        view.setUint8(IP_INTERFACE_ROW.UNREACHABILITY_DETECTION, 1);
        view.setUint32(IP_INTERFACE_ROW.DAD_TRANSMITS, 3, true);
        view.setUint32(IP_INTERFACE_ROW.BASE_REACHABLE_TIME, 30000, true);
        view.setUint32(IP_INTERFACE_ROW.RETRANSMIT_TIME, 1000, true);
        view.setUint32(IP_INTERFACE_ROW.PATH_MTU_TIMEOUT, 600000, true);
        view.setUint32(IP_INTERFACE_ROW.METRIC, one.metric, true);
        view.setUint32(IP_INTERFACE_ROW.NL_MTU, one.mtu, true);
        view.setUint8(IP_INTERFACE_ROW.CONNECTED, one.up ? 1 : 0);
        view.setUint8(IP_INTERFACE_ROW.NEIGHBOR_DISCOVERY,
            one.type === MIB_IF_TYPE_LOOPBACK ? 0 : 1);
        view.setUint8(IP_INTERFACE_ROW.ROUTER_DISCOVERY,
            one.type === MIB_IF_TYPE_LOOPBACK ? 0 : 1);
        view.setUint32(IP_INTERFACE_ROW.REACHABLE_TIME, 30000, true);
        return bytes;
    };

    /** The change notifications handed out, by handle. */
    const notifications = new Set();
    let initialRefused = false;

    /**
     * A Notify*Change2 call: a handle, and no callback.
     *
     * @param {string} sig
     */
    function notifier(sig){
        const api = partsOf(sig).name;
        return {
            sig,
            /** @param {number[]} args */
            handler: (/** @type {number[]} */ [family, callback, , initial, handle])=>{
                if (callback === 0 || handle === 0
                    || ![AF_UNSPEC, AF_INET, AF_INET6].includes(family >>> 0))
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const opened = host.handles?.open('mib-change', { api }) ?? 0;
                notifications.add(opened);
                guest.setIptr(handle, opened);
                if ((initial & 0xff) !== 0 && !initialRefused)
                {
                    initialRefused = true;
                    host.divergence?.(api, 'the initial notification is not made');
                }
                return NO_ERROR;
            },
        };
    }

    /** The echoes ICMP has handed out handles for. */
    const echoHandles = new Set();
    let refusedEcho = false;

    /**
     * An echo request: answered at once where it reaches this machine, timed
     * out where it would have to leave it.
     *
     * @param {number} destination host order @param {number} data @param {number} size
     * @param {number} to the reply's buffer @param {number} replySize
     * @returns {{ replies: number, error: number }} the replies written, or
     *     none and why; a timeout leaves its status in the reply
     */
    const echo = (destination, data, size, to, replySize)=>{
        const reply = wholeAddress(to);
        if (reply === 0 || replySize < REPLY.SIZE)
        {
            return { replies: 0, error: ERROR_INVALID_PARAMETER };
        }
        if (destination === 0 || destination === INADDR_NONE)
        {
            return { replies: 0, error: ERROR_INVALID_NETNAME };
        }
        if (replySize < REPLY.SIZE + size)
        {
            return { replies: 0, error: IP_BUF_TOO_SMALL };
        }
        const own = addressed().some(one=>one.address === destination);
        const bytes = new Uint8Array(REPLY.SIZE);
        const port = bufferPort(bytes, guest.pointerSize);
        port.set32(REPLY.Address, fromIpAddr(destination));
        if (destination >>> 24 !== LOOPBACK_NET && !own)
        {
            if (!refusedEcho)
            {
                refusedEcho = true;
                host.divergence?.('ICMP',
                    'an echo beyond this machine times out: the network carries no ICMP');
            }
            port.set32(REPLY.Status, IP_REQ_TIMED_OUT);
            guest.setBytes(reply, bytes);
            return { replies: 0, error: IP_REQ_TIMED_OUT };
        }
        port.set32(REPLY.Status, IP_SUCCESS);
        port.set16(REPLY.DataSize, size);
        port.setPtr(REPLY.Data, reply + REPLY.SIZE);
        port.set8(REPLY.Options + OPTION_INFORMATION.offsetOf('Ttl'), 128);
        guest.setBytes(reply, bytes);
        if (size > 0 && data !== 0)
        {
            guest.copy(reply + REPLY.SIZE, wholeAddress(data), size);
        }
        return { replies: 1, error: 0 };
    };

    /**
     * A synchronous echo's answer: the replies, the error set either way.
     *
     * @param {{ replies: number, error: number }} outcome
     */
    const answered = outcome=>{
        host.setLastError?.(outcome.error);
        return outcome.replies;
    };
    /**
     * An echo asked for with an event: its reply is already written, and the
     * call answers as an asynchronous one does - 0 with ERROR_IO_PENDING, the
     * event set - unless it failed before it was sent.
     *
     * @param {number} event @param {{ replies: number, error: number }} outcome
     */
    const overlapped = (event, outcome)=>{
        const refused = outcome.error === ERROR_INVALID_PARAMETER
            || outcome.error === ERROR_INVALID_NETNAME || outcome.error === IP_BUF_TOO_SMALL;
        if ((event >>> 0) === 0 || refused)
        {
            return answered(outcome);
        }
        host.signalEvent?.(event >>> 0);
        host.setLastError?.(ERROR_IO_PENDING);
        return 0;
    };

    /** An ICMP handle that is not one: ERROR_INVALID_HANDLE. */
    const badHandle = ()=>{
        host.setLastError?.(6);
        return 0;
    };

    return {
        /**
         * DWORD GetTcp6Table and GetUdp6Table: no IPv6 stack, so an empty
         * table - a count of zero.
         */
        GetTcp6Table: {
            sig: 'ULONG GetTcp6Table(PMIB_TCP6TABLE TcpTable, PULONG SizePointer, BOOL Order)',
            /** @param {number[]} args */
            handler: ([out, size])=>sized(out, size, new Uint8Array(4)),
        },
        GetUdp6Table: {
            sig: 'ULONG GetUdp6Table(PMIB_UDP6TABLE Udp6Table, PULONG SizePointer, BOOL Order)',
            /** @param {number[]} args */
            handler: ([out, size])=>sized(out, size, new Uint8Array(4)),
        },

        /**
         * The connections the socket layer holds, in the class asked:
         * basic rows, rows with the owner's process id, rows with its module
         * (a time and sixteen bytes of module information, zero here); the
         * listeners, the connections or both. IPv6 has none.
         */
        GetExtendedTcpTable: {
            sig: 'DWORD GetExtendedTcpTable(PVOID pTcpTable, PDWORD pdwSize, BOOL bOrder, '
                + 'ULONG ulAf, TCP_TABLE_CLASS TableClass, ULONG Reserved)',
            noRoom: 8,
            /** @param {number[]} args */
            handler: ([out, size, order, family, tableClass])=>{
                const kind = wholeAddress(tableClass);
                if (wholeAddress(size) === 0 || kind > 8
                    || ((family >>> 0) !== AF_INET && (family >>> 0) !== AF_INET6))
                {
                    return ERROR_INVALID_PARAMETER;
                }
                // BASIC_LISTENER, BASIC_CONNECTIONS, BASIC_ALL, then the same
                // three with the owner's id and with its module.
                const which = kind % 3;
                const rows = (family >>> 0) === AF_INET6 ? []
                    : tcpRows((order | 0) !== 0).filter(row=>which === 2
                        || (which === 0) === (row.state === TCP_LISTEN));
                const width = kind < 3 ? 20 : kind < 6 ? 24 : 160;
                const head = kind < 6 ? 4 : 8;
                const pid = host.processId?.() ?? 0;
                return sized(out, size, table(rows, width, head, (view, at, row)=>{
                    view.setUint32(at, row.state, true);
                    view.setUint32(at + 4, row.local.host, false);
                    view.setUint16(at + 8, row.local.port, false);
                    view.setUint32(at + 12, row.remote.host, false);
                    view.setUint16(at + 16, row.remote.port, false);
                    if (kind >= 3)
                    {
                        view.setUint32(at + 20, pid, true);
                    }
                }));
            },
        },

        GetExtendedUdpTable: {
            sig: 'DWORD GetExtendedUdpTable(PVOID pUdpTable, PDWORD pdwSize, BOOL bOrder, '
                + 'ULONG ulAf, UDP_TABLE_CLASS TableClass, ULONG Reserved)',
            noRoom: 8,
            /** @param {number[]} args */
            handler: ([out, size, order, family, tableClass])=>{
                const kind = wholeAddress(tableClass);
                if (wholeAddress(size) === 0 || kind > 2
                    || ((family >>> 0) !== AF_INET && (family >>> 0) !== AF_INET6))
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const rows = (family >>> 0) === AF_INET6 ? [] : udpRows((order | 0) !== 0);
                const width = kind === 0 ? 8 : kind === 1 ? 12 : 160;
                const head = kind < 2 ? 4 : 8;
                const pid = host.processId?.() ?? 0;
                return sized(out, size, table(rows, width, head, (view, at, local)=>{
                    view.setUint32(at, local.host, false);
                    view.setUint16(at + 4, local.port, false);
                    if (kind >= 1)
                    {
                        view.setUint32(at + 8, pid, true);
                    }
                }));
            },
        },

        GetIpInterfaceTable: {
            sig: 'NETIOAPI_API GetIpInterfaceTable(ADDRESS_FAMILY Family, '
                + 'PMIB_IPINTERFACE_TABLE *Table)',
            /** @param {number[]} args */
            handler: ([family, out])=>{
                if (wholeAddress(out) === 0 || ![AF_UNSPEC, AF_INET,
                    AF_INET6].includes(family >>> 0))
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const rows = family4(family >>> 0) ? interfaces() : [];
                return allocated(out, table(rows, IP_INTERFACE_ROW.SIZE, TABLE2_HEAD,
                    (view, at, one)=>new Uint8Array(view.buffer).set(ipInterfaceRow(one), at)));
            },
        },

        /**
         * NotifyUnicastIpAddressChange, NotifyIpInterfaceChange and
         * NotifyRouteChange2 (Family, Callback, CallerContext,
         * InitialNotification, NotificationHandle): a handle for
         * CancelMibChangeNotify2. Nothing ever changes here - the address is
         * the run's - so the callback is never called for a change; the
         * initial notification Windows makes from a thread of its own is not
         * made, and said once.
         */
        NotifyUnicastIpAddressChange: notifier('NETIOAPI_API NotifyUnicastIpAddressChange('
            + 'ADDRESS_FAMILY Family, PUNICAST_IPADDRESS_CHANGE_CALLBACK Callback, '
            + 'PVOID CallerContext, BOOLEAN InitialNotification, '
            + 'HANDLE *NotificationHandle)'),
        NotifyIpInterfaceChange: notifier('NETIOAPI_API NotifyIpInterfaceChange('
            + 'ADDRESS_FAMILY Family, PIPINTERFACE_CHANGE_CALLBACK Callback, PVOID CallerContext, '
            + 'BOOLEAN InitialNotification, '
            + 'HANDLE *NotificationHandle)'),
        NotifyRouteChange2: notifier('NETIOAPI_API NotifyRouteChange2('
            + 'ADDRESS_FAMILY AddressFamily, PIPFORWARD_CHANGE_CALLBACK Callback, '
            + 'PVOID CallerContext, BOOLEAN InitialNotification, '
            + 'HANDLE *NotificationHandle)'),

        CancelMibChangeNotify2: {
            sig: 'NETIOAPI_API CancelMibChangeNotify2(HANDLE NotificationHandle)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                if (!notifications.delete(handle >>> 0))
                {
                    return ERROR_INVALID_PARAMETER;
                }
                host.handles?.close?.(handle >>> 0);
                return NO_ERROR;
            },
        },

        /**
         * Each destination with the source this machine would send to it
         * from, in a list FreeMibTable frees: the pairs first, then the
         * addresses they point to. A source list is not taken, as on Windows.
         * IPv4 destinations come as IPv4-mapped IPv6 addresses; one this
         * machine has no route to keeps an unspecified source.
         */
        CreateSortedAddressPairs: {
            sig: 'NETIOAPI_API CreateSortedAddressPairs(const PSOCKADDR_IN6 SourceAddressList, '
                + 'ULONG SourceAddressCount, const PSOCKADDR_IN6 DestinationAddressList, '
                + 'ULONG DestinationAddressCount, ULONG AddressSortOptions, '
                + 'PSOCKADDR_IN6_PAIR *SortedAddressPairList, ULONG *SortedAddressPairCount)',
            /** @param {number[]} args */
            handler: ([sources, sourceCount, destinations, count, , out, outCount])=>{
                const n = count >>> 0;
                if (wholeAddress(sources) !== 0 || (sourceCount >>> 0) !== 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                if (wholeAddress(destinations) === 0 || n === 0 || wholeAddress(out) === 0
                    || wholeAddress(outCount) === 0 || n > 500)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const pairs = n * PAIR.SIZE;
                const start = wholeAddress(destinations);
                guest.assertRange?.(start, n * SOCKADDR_IN6, 'read');
                const size = pairs + n * 2 * SOCKADDR_IN6;
                const at = host.allocate?.(size) ?? 0;
                if (at === 0)
                {
                    return ERROR_NOT_ENOUGH_MEMORY;
                }
                for (let i = 0; i < n; i++)
                {
                    const sourceAt = at + pairs + i * 2 * SOCKADDR_IN6;
                    const destinationAt = sourceAt + SOCKADDR_IN6;
                    guest.copy(destinationAt, start + i * SOCKADDR_IN6, SOCKADDR_IN6, true);
                    guest.fill(sourceAt, 0, SOCKADDR_IN6);
                    guest.set16(sourceAt, AF_INET6);
                    const mapped = readU32(destinationAt + 8) === 0
                        && readU32(destinationAt + 12) === 0
                        && readU32(destinationAt + 16) === 0xffff0000;
                    const route = mapped ? bestRoute(fromIpAddr(readU32(destinationAt + 20)))
                        : undefined;
                    const from = route ? byIndex(route.index)?.address ?? null : null;
                    if (from !== null)
                    {
                        writeU32(sourceAt + 16, 0xffff0000);
                        writeU32(sourceAt + 20, fromIpAddr(from));
                    }
                    guest.setPtr(at + i * PAIR.SIZE + PAIR.SourceAddress, sourceAt);
                    guest.setPtr(at + i * PAIR.SIZE + PAIR.DestinationAddress, destinationAt);
                }
                guest.setPtr(out, at);
                writeU32(wholeAddress(outCount), n);
                return NO_ERROR;
            },
        },

        GetIfTable: {
            sig: 'DWORD GetIfTable(PMIB_IFTABLE pIfTable, PULONG pdwSize, BOOL bOrder)',
            noRoom: 8,
            /** @param {number[]} args */
            handler: ([out, size, order])=>{
                const rows = interfaces().map(one=>one.index);
                if ((order | 0) !== 0)
                {
                    rows.sort((a, b)=>a - b);
                }
                const filled = rows.map(index=>/** @type {Uint8Array} */ (interfaceRow(index)));
                const size0 = filled[0]?.length ?? 0;
                return sized(out, size, table(filled, size0, 4,
                    (view, at, row)=>new Uint8Array(view.buffer).set(row, at)));
            },
        },

        GetIfTable2Ex: {
            sig: 'NETIOAPI_API GetIfTable2Ex(MIB_IF_TABLE_LEVEL Level, PMIB_IF_TABLE2 *Table)',
            /** @param {number[]} args */
            handler: ([level, out])=>{
                if (wholeAddress(out) === 0 || (level >>> 0) > 2)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const all = interfaces();
                const rows = all.map(ifRow2);
                return allocated(out, table(rows, rows[0].length, TABLE2_HEAD,
                    (view, at, row)=>new Uint8Array(view.buffer).set(row, at)));
            },
        },

        GetIpForwardTable: {
            sig: 'DWORD GetIpForwardTable(PMIB_IPFORWARDTABLE pIpForwardTable, PULONG pdwSize, '
                + 'BOOL bOrder)',
            noRoom: 8,
            /** @param {number[]} args */
            handler: ([out, size, order])=>sized(out, size, forwardTable((order | 0) !== 0)),
        },

        GetIpForwardTable2: {
            sig: 'NETIOAPI_API GetIpForwardTable2(ADDRESS_FAMILY Family, '
                + 'PMIB_IPFORWARD_TABLE2 *Table)',
            /** @param {number[]} args */
            handler: ([family, out])=>{
                if (wholeAddress(out) === 0 || ![AF_UNSPEC, AF_INET,
                    AF_INET6].includes(family >>> 0))
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const rows = family4(family >>> 0) ? routes() : [];
                return allocated(out, table(rows, FORWARD_ROW2.SIZE, TABLE2_HEAD, forwardRow2));
            },
        },

        GetIpNetTable: {
            sig: 'ULONG GetIpNetTable(PMIB_IPNETTABLE IpNetTable, PULONG SizePointer, BOOL Order)',
            /** @param {number[]} args */
            handler: ([out, size, order])=>{
                const rows = neighbours();
                if ((order | 0) !== 0)
                {
                    rows.sort((a, b)=>a.address - b.address);
                }
                if (wholeAddress(size) !== 0 && rows.length === 0)
                {
                    return ERROR_NO_DATA;
                }
                return sized(out, size, table(rows, NET_ROW, 4, (view, at, row)=>{
                    view.setUint32(at, row.index, true);
                    view.setUint32(at + 4, row.physical.length, true);
                    row.physical.forEach((byte, i)=>view.setUint8(at + 8 + i, byte));
                    view.setUint32(at + 16, row.address, false);
                    view.setUint32(at + 20, NET_TYPE_STATIC, true);
                }));
            },
        },

        GetIpNetTable2: {
            sig: 'NETIOAPI_API GetIpNetTable2(ADDRESS_FAMILY Family, PMIB_IPNET_TABLE2 *Table)',
            /** @param {number[]} args */
            handler: ([family, out])=>{
                if (wholeAddress(out) === 0 || ![AF_UNSPEC, AF_INET,
                    AF_INET6].includes(family >>> 0))
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const rows = family4(family >>> 0) ? neighbours() : [];
                return allocated(out, table(rows, NET_ROW2.SIZE, TABLE2_HEAD, (view, at, row)=>{
                    sockaddrInet(view, at, row.address);
                    view.setUint32(at + NET_ROW2.INDEX, row.index, true);
                    view.setBigUint64(at + NET_ROW2.LUID,
                        luidOf(/** @type {InterfaceModel} */ (byIndex(row.index))), true);
                    row.physical.forEach((byte, i)=>view.setUint8(at + NET_ROW2.PHYSICAL + i,
                        byte));
                    view.setUint32(at + NET_ROW2.PHYSICAL_LENGTH, row.physical.length, true);
                    view.setUint32(at + NET_ROW2.STATE, NL_PERMANENT, true);
                }));
            },
        },

        GetTcpTable: {
            sig: 'DWORD GetTcpTable(PMIB_TCPTABLE TcpTable, PULONG SizePointer, BOOL Order)',
            noRoom: 8,
            /** @param {number[]} args */
            handler: ([out, size, order])=>sized(out, size,
                table(tcpRows((order | 0) !== 0), 20, 4, (view, at, row)=>{
                    view.setUint32(at, row.state, true);
                    view.setUint32(at + 4, row.local.host, false);
                    view.setUint16(at + 8, row.local.port, false);
                    view.setUint32(at + 12, row.remote.host, false);
                    view.setUint16(at + 16, row.remote.port, false);
                })),
        },

        GetUdpTable: {
            sig: 'DWORD GetUdpTable(PMIB_UDPTABLE UdpTable, PULONG SizePointer, BOOL Order)',
            noRoom: 8,
            /** @param {number[]} args */
            handler: ([out, size, order])=>sized(out, size,
                table(udpRows((order | 0) !== 0), 8, 4, (view, at, local)=>{
                    view.setUint32(at, local.host, false);
                    view.setUint16(at + 4, local.port, false);
                })),
        },

        /**
         * Only MIB_TCP_STATE_DELETE_TCB
         * is a state a row can be set to; a connection this machine does not
         * hold is ERROR_NOT_FOUND.
         */
        SetTcpEntry: {
            sig: 'DWORD SetTcpEntry(PMIB_TCPROW pTcpRow)',
            noRoom: 8,
            /** @param {number[]} args */
            handler: ([row])=>{
                if (wholeAddress(row) === 0 || readU32(wholeAddress(row)) !== TCP_DELETE_TCB)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                // As Windows answers for a connection it has no table entry for.
                return ERROR_MR_MID_NOT_FOUND;
            },
        },

        GetIpStatistics: {
            sig: 'ULONG GetIpStatistics(PMIB_IPSTATS Statistics)',
            /** @param {number[]} args */
            handler: ([out])=>(out === 0 ? ERROR_INVALID_PARAMETER
                : (guest.setBytes(wholeAddress(out), ipStats()), NO_ERROR)),
        },
        GetIpStatisticsEx: {
            sig: 'ULONG GetIpStatisticsEx(PMIB_IPSTATS Statistics, ULONG Family)',
            /** @param {number[]} args */
            handler: ([out, family])=>statsEx(out, family, ipStats),
        },
        GetTcpStatistics: {
            sig: 'ULONG GetTcpStatistics(PMIB_TCPSTATS Statistics)',
            /** @param {number[]} args */
            handler: ([out])=>(out === 0 ? ERROR_INVALID_PARAMETER
                : (guest.setBytes(wholeAddress(out), tcpStats()), NO_ERROR)),
        },
        GetTcpStatisticsEx: {
            sig: 'ULONG GetTcpStatisticsEx(PMIB_TCPSTATS Statistics, ULONG Family)',
            /** @param {number[]} args */
            handler: ([out, family])=>statsEx(out, family, tcpStats),
        },
        GetUdpStatistics: {
            sig: 'ULONG GetUdpStatistics(PMIB_UDPSTATS Stats)',
            /** @param {number[]} args */
            handler: ([out])=>(out === 0 ? ERROR_INVALID_PARAMETER
                : (guest.setBytes(wholeAddress(out), udpStats()), NO_ERROR)),
        },
        GetUdpStatisticsEx: {
            sig: 'ULONG GetUdpStatisticsEx(PMIB_UDPSTATS Statistics, ULONG Family)',
            /** @param {number[]} args */
            handler: ([out, family])=>statsEx(out, family, udpStats),
        },
        /** MIB_ICMP: the in and out MIBICMPSTATS, thirteen DWORDs each, all zero. */
        GetIcmpStatistics: {
            sig: 'ULONG GetIcmpStatistics(PMIB_ICMP Statistics)',
            /** @param {number[]} args */
            handler: ([out])=>(out === 0 ? ERROR_INVALID_PARAMETER
                : (guest.fill(wholeAddress(out), 0, 2 * 13 * 4), NO_ERROR)),
        },
        /** MIB_ICMP_EX: messages, errors and 256 type counts, in then out. */
        GetIcmpStatisticsEx: {
            sig: 'ULONG GetIcmpStatisticsEx(PMIB_ICMP_EX Statistics, ULONG Family)',
            /** @param {number[]} args */
            handler: ([out, family])=>statsEx(out, family, ()=>new Uint8Array(2 * 258 * 4)),
        },

        /**
         * The machine's name, no domain, and no DNS server - names resolve
         * through the transport, not through a server this machine knows.
         */
        GetNetworkParams: {
            sig: 'DWORD GetNetworkParams(PFIXED_INFO pFixedInfo, PULONG pOutBufLen)',
            noRoom: 8,
            /** @param {number[]} args */
            handler: ([out, size])=>{
                const bytes = new Uint8Array(FIXED.SIZE);
                const port = bufferPort(bytes, pointerSize);
                bytes.set(ansiBytes((host.hostName?.() ?? 'BOTTLIFY').slice(0, 131)),
                    FIXED.HostName);
                port.set32(FIXED.NodeType, BROADCAST_NODETYPE);
                if (wholeAddress(size) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                if (wholeAddress(out) === 0 || readU32(wholeAddress(size)) < bytes.length)
                {
                    writeU32(wholeAddress(size), bytes.length);
                    return 111;
                }
                // The current server is the list's own entry, as Windows points at it.
                port.setPtr(FIXED.CurrentDnsServer, wholeAddress(out) + FIXED.DnsServerList);
                guest.setBytes(wholeAddress(out), bytes);
                return NO_ERROR;
            },
        },

        /**
         * Autoconfiguration on, not
         * active (the address is the network's), no DNS server.
         */
        GetPerAdapterInfo: {
            sig: 'DWORD GetPerAdapterInfo(ULONG IfIndex, PIP_PER_ADAPTER_INFO pPerAdapterInfo, '
                + 'PULONG pOutBufLen)',
            noRoom: 8,
            /** @param {number[]} args */
            handler: ([index, out, size])=>{
                if (wholeAddress(size) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const one = byIndex(index >>> 0);
                if (!one)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const bytes = new Uint8Array(PER_ADAPTER.SIZE);
                bufferPort(bytes, pointerSize).set32(PER_ADAPTER.AutoconfigEnabled,
                    one.type === MIB_IF_TYPE_LOOPBACK ? 0 : 1);
                if (wholeAddress(out) === 0 || readU32(wholeAddress(size)) < bytes.length)
                {
                    writeU32(wholeAddress(size), bytes.length);
                    return 111;
                }
                guest.setBytes(wholeAddress(out), bytes);
                return NO_ERROR;
            },
        },

        GetAdapterIndex: {
            sig: 'DWORD GetAdapterIndex(LPWSTR AdapterName, PULONG IfIndex)',
            noRoom: 8,
            /** @param {number[]} args */
            handler: ([name, out])=>{
                if (wholeAddress(name) === 0 || wholeAddress(out) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const wanted = guest.wstr(wholeAddress(name), 512 * 2).toUpperCase();
                const one = interfaces().find(each=>`\\DEVICE\\TCPIP_${each.guid}` === wanted);
                if (!one)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                writeU32(wholeAddress(out), one.index);
                return NO_ERROR;
            },
        },

        GetBestRoute: {
            sig: 'DWORD GetBestRoute(DWORD dwDestAddr, DWORD dwSourceAddr, '
                + 'PMIB_IPFORWARDROW pBestRoute)',
            noRoom: 8,
            /** @param {number[]} args */
            handler: ([destination, , out])=>{
                if (wholeAddress(out) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const route = bestRoute(fromIpAddr(destination));
                if (!route)
                {
                    return ERROR_NETWORK_UNREACHABLE;
                }
                guest.setBytes(wholeAddress(out), forwardRow(route));
                return NO_ERROR;
            },
        },

        GetBestInterfaceEx: {
            sig: 'DWORD GetBestInterfaceEx(struct sockaddr *pDestAddr, PDWORD pdwBestIfIndex)',
            noRoom: 8,
            /** @param {number[]} args */
            handler: ([address, out])=>{
                if (wholeAddress(address) === 0 || wholeAddress(out) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const input = wholeAddress(address);
                verifyGuestRange(guest, input, 8);
                const family = guest.u16(input);
                if (family !== AF_INET)
                {
                    return family === AF_INET6
                        ? ERROR_NETWORK_UNREACHABLE : ERROR_INVALID_PARAMETER;
                }
                const route = bestRoute(fromIpAddr(readU32(input + 4)));
                if (!route)
                {
                    return ERROR_NETWORK_UNREACHABLE;
                }
                writeU32(wholeAddress(out), route.index);
                return NO_ERROR;
            },
        },

        GetBestRoute2: {
            sig: 'NETIOAPI_API GetBestRoute2(NET_LUID *InterfaceLuid, '
                + 'NET_IFINDEX InterfaceIndex, const SOCKADDR_INET *SourceAddress, '
                + 'const SOCKADDR_INET *DestinationAddress, ULONG AddressSortOptions, '
                + 'PMIB_IPFORWARD_ROW2 BestRoute, SOCKADDR_INET *BestSourceAddress)',
            /** @param {number[]} args */
            handler: ([, , , destination, , out, source])=>{
                if (wholeAddress(destination) === 0 || wholeAddress(out) === 0
                    || wholeAddress(source) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const input = wholeAddress(destination);
                verifyGuestRange(guest, input, 8);
                const family = guest.u16(input);
                if (family !== AF_INET)
                {
                    return ERROR_NETWORK_UNREACHABLE;
                }
                const route = bestRoute(fromIpAddr(readU32(input + 4)));
                if (!route)
                {
                    return ERROR_NETWORK_UNREACHABLE;
                }
                const row = new Uint8Array(FORWARD_ROW2.SIZE);
                forwardRow2(new DataView(row.buffer), 0, route);
                guest.setBytes(wholeAddress(out), row);
                const best = new Uint8Array(SOCKADDR_INET);
                sockaddrInet(new DataView(best.buffer), 0,
                    /** @type {InterfaceModel} */ (byIndex(route.index)).address ?? 0);
                guest.setBytes(wholeAddress(source), best);
                return NO_ERROR;
            },
        },

        GetIpInterfaceEntry: {
            sig: 'NETIOAPI_API GetIpInterfaceEntry(PMIB_IPINTERFACE_ROW Row)',
            /** @param {number[]} args */
            handler: ([row])=>{
                if (wholeAddress(row) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const family = readU32(wholeAddress(row) + IP_INTERFACE_ROW.FAMILY) & 0xffff;
                if (family !== AF_INET && family !== AF_INET6)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const one = namedBy(wholeAddress(row), IP_INTERFACE_ROW.LUID,
                    IP_INTERFACE_ROW.INDEX);
                if (!one || family === AF_INET6)
                {
                    return ERROR_NOT_FOUND;
                }
                guest.setBytes(wholeAddress(row), ipInterfaceRow(one));
                return NO_ERROR;
            },
        },

        GetUnicastIpAddressEntry: {
            sig: 'NETIOAPI_API GetUnicastIpAddressEntry(PMIB_UNICASTIPADDRESS_ROW Row)',
            /** @param {number[]} args */
            handler: ([row])=>{
                if (wholeAddress(row) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const input = wholeAddress(row);
                verifyGuestRange(guest, input, 8);
                const family = guest.u16(input);
                if (family !== AF_INET && family !== AF_INET6)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const one = namedBy(wholeAddress(row), UNICAST_ROW.LUID, UNICAST_ROW.INDEX);
                if (!one)
                {
                    return ERROR_FILE_NOT_FOUND;
                }
                if (family === AF_INET6 || one.address !== fromIpAddr(readU32(input + 4)))
                {
                    return ERROR_NOT_FOUND;
                }
                const bytes = new Uint8Array(UNICAST_ROW.SIZE);
                unicastRow(new DataView(bytes.buffer), 0, one);
                guest.setBytes(wholeAddress(row), bytes);
                return NO_ERROR;
            },
        },

        GetUnicastIpAddressTable: {
            sig: 'NETIOAPI_API GetUnicastIpAddressTable(ADDRESS_FAMILY Family, '
                + 'PMIB_UNICASTIPADDRESS_TABLE *Table)',
            /** @param {number[]} args */
            handler: ([family, out])=>{
                if (wholeAddress(out) === 0 || ![AF_UNSPEC, AF_INET,
                    AF_INET6].includes(family >>> 0))
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const rows = family4(family >>> 0) ? addressed() : [];
                return allocated(out, table(rows, UNICAST_ROW.SIZE, TABLE2_HEAD, unicastRow));
            },
        },

        ConvertInterfaceIndexToLuid: {
            sig: 'NETIO_STATUS ConvertInterfaceIndexToLuid(NET_IFINDEX InterfaceIndex, '
                + 'PNET_LUID InterfaceLuid)',
            /** @param {number[]} args */
            handler: ([index, luid])=>{
                if (wholeAddress(luid) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const one = byIndex(index >>> 0);
                writeLuid(wholeAddress(luid), one ? luidOf(one) : 0n);
                return one ? NO_ERROR : ERROR_FILE_NOT_FOUND;
            },
        },

        ConvertInterfaceLuidToIndex: {
            sig: 'NETIO_STATUS ConvertInterfaceLuidToIndex(const NET_LUID *InterfaceLuid, '
                + 'PNET_IFINDEX InterfaceIndex)',
            /** @param {number[]} args */
            handler: ([luid, index])=>{
                if (wholeAddress(luid) === 0 || wholeAddress(index) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const one = byLuid(readLuid(wholeAddress(luid)));
                writeU32(wholeAddress(index), one ? one.index : 0);
                return one ? NO_ERROR : ERROR_FILE_NOT_FOUND;
            },
        },

        ConvertInterfaceLuidToGuid: {
            sig: 'NETIO_STATUS ConvertInterfaceLuidToGuid(const NET_LUID *InterfaceLuid, '
                + 'GUID *InterfaceGuid)',
            /** @param {number[]} args */
            handler: ([luid, guid])=>{
                if (wholeAddress(luid) === 0 || wholeAddress(guid) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const one = byLuid(readLuid(wholeAddress(luid)));
                guest.setBytes(wholeAddress(guid),
                    one ? guidBytes(one.guid) : new Uint8Array(16));
                return one ? NO_ERROR : ERROR_FILE_NOT_FOUND;
            },
        },

        ConvertInterfaceLuidToNameA: {
            sig: 'NETIO_STATUS ConvertInterfaceLuidToNameA(const NET_LUID *InterfaceLuid, '
                + 'PSTR InterfaceName, SIZE_T Length)',
            /** @param {number[]} args */
            handler: ([luid, name, length])=>luidToText(luid, name, length, false, nameOf),
        },
        ConvertInterfaceLuidToNameW: {
            sig: 'NETIO_STATUS ConvertInterfaceLuidToNameW(const NET_LUID *InterfaceLuid, '
                + 'PWSTR InterfaceName, SIZE_T Length)',
            /** @param {number[]} args */
            handler: ([luid, name, length])=>luidToText(luid, name, length, true, nameOf),
        },
        ConvertInterfaceLuidToAlias: {
            sig: 'NETIO_STATUS ConvertInterfaceLuidToAlias(const NET_LUID *InterfaceLuid, '
                + 'PWSTR InterfaceAlias, SIZE_T Length)',
            /** @param {number[]} args */
            handler: ([luid, alias, length])=>luidToText(luid, alias, length, true,
                one=>one.alias),
        },
        ConvertInterfaceNameToLuidA: {
            sig: 'NETIO_STATUS ConvertInterfaceNameToLuidA(const CHAR *InterfaceName, '
                + 'NET_LUID *InterfaceLuid)',
            /** @param {number[]} args */
            handler: ([name, luid])=>textToLuid(name, luid, false, nameOf),
        },
        ConvertInterfaceNameToLuidW: {
            sig: 'NETIO_STATUS ConvertInterfaceNameToLuidW(const WCHAR *InterfaceName, '
                + 'NET_LUID *InterfaceLuid)',
            /** @param {number[]} args */
            handler: ([name, luid])=>textToLuid(name, luid, true, nameOf),
        },
        ConvertInterfaceAliasToLuid: {
            sig: 'NETIO_STATUS ConvertInterfaceAliasToLuid(const WCHAR *InterfaceAlias, '
                + 'PNET_LUID InterfaceLuid)',
            /** @param {number[]} args */
            handler: ([alias, luid])=>textToLuid(alias, luid, true, one=>one.alias),
        },

        /** 0 for no such name. */
        if_nametoindex: {
            sig: 'NET_IFINDEX if_nametoindex(PCSTR InterfaceName)',
            /** @param {number[]} args */
            handler: ([name])=>{
                if (wholeAddress(name) === 0)
                {
                    return 0;
                }
                const wanted = guest.cstr(wholeAddress(name), 256);
                return interfaces().find(one=>nameOf(one) === wanted)?.index ?? 0;
            },
        },

        if_indextoname: {
            sig: 'PCHAR if_indextoname(NET_IFINDEX InterfaceIndex, PCHAR InterfaceName)',
            /** @param {number[]} args */
            handler: ([index, name])=>{
                const one = byIndex(index >>> 0);
                if (!one || wholeAddress(name) === 0)
                {
                    return 0;
                }
                guest.setBytes(wholeAddress(name), ansiBytes(nameOf(one)));
                return wholeAddress(name);
            },
        },

        ConvertLengthToIpv4Mask: {
            sig: 'NETIO_STATUS ConvertLengthToIpv4Mask(ULONG MaskLength, PULONG Mask)',
            /** @param {number[]} args */
            handler: ([length, mask])=>{
                if ((length >>> 0) > 32)
                {
                    if (wholeAddress(mask) !== 0)
                    {
                        writeU32(wholeAddress(mask), INADDR_NONE);
                    }
                    return ERROR_INVALID_PARAMETER;
                }
                const bytes = new Uint8Array(4);
                new DataView(bytes.buffer).setUint32(0, maskOf(length >>> 0), false);
                guest.setBytes(wholeAddress(mask), bytes);
                return NO_ERROR;
            },
        },

        ConvertGuidToStringA: {
            sig: 'DWORD ConvertGuidToStringA(const GUID *Guid, PSTR String, DWORD Length)',
            /** @param {number[]} args */
            handler: ([guid, out, length])=>guidToString(guid, out, length, false),
        },
        ConvertGuidToStringW: {
            sig: 'DWORD ConvertGuidToStringW(const GUID *Guid, PWSTR String, DWORD Length)',
            /** @param {number[]} args */
            handler: ([guid, out, length])=>guidToString(guid, out, length, true),
        },

        ConvertStringToGuidW: {
            sig: 'DWORD ConvertStringToGuidW(PCWSTR String, GUID *Guid)',
            /** @param {number[]} args */
            handler: ([text, guid])=>{
                const at = wholeAddress(text);
                const value = at === 0 ? '' : guest.wstr(at, 64 * 2);
                if (!/^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/i
                    .test(value))
                {
                    return ERROR_INVALID_PARAMETER;
                }
                guest.setBytes(wholeAddress(guid), guidBytes(value));
                return NO_ERROR;
            },
        },

        /** The primary one. */
        GetCurrentThreadCompartmentId: {
            sig: 'NET_IF_COMPARTMENT_ID GetCurrentThreadCompartmentId(void)',
            handler: ()=>1,
        },

        IcmpCreateFile: {
            sig: 'HANDLE IcmpCreateFile(void)',
            handler: ()=>{
                const handle = host.handles?.open('icmp', {}) ?? 0;
                if (handle === 0)
                {
                    return INVALID_HANDLE_VALUE;
                }
                echoHandles.add(handle);
                return handle;
            },
        },

        /**
         * There is no IPv6 stack here, as on a
         * machine with IPv6 removed.
         */
        Icmp6CreateFile: {
            sig: 'HANDLE Icmp6CreateFile(void)',
            handler: ()=>{
                host.setLastError?.(ERROR_NOT_SUPPORTED);
                return INVALID_HANDLE_VALUE;
            },
        },

        IcmpCloseHandle: {
            sig: 'BOOL IcmpCloseHandle(HANDLE IcmpHandle)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                if (!echoHandles.delete(handle >>> 0))
                {
                    return 0;
                }
                host.handles?.close?.(handle >>> 0);
                return 1;
            },
        },

        IcmpSendEcho: {
            sig: 'DWORD IcmpSendEcho(HANDLE IcmpHandle, IPAddr DestinationAddress, '
                + 'LPVOID RequestData, WORD RequestSize, PIP_OPTION_INFORMATION RequestOptions, '
                + 'LPVOID ReplyBuffer, DWORD ReplySize, DWORD Timeout)',
            /** @param {number[]} args */
            handler: ([handle, destination, data, size, , reply, replySize])=>(
                echoHandles.has(handle >>> 0)
                    ? answered(echo(fromIpAddr(destination), data, size & 0xffff, reply,
                        replySize >>> 0))
                    : badHandle()),
        },

        /** IcmpSendEcho2, with an event and an APC routine this machine never needs to wait for. */
        IcmpSendEcho2: {
            sig: 'DWORD IcmpSendEcho2(HANDLE IcmpHandle, HANDLE Event, '
                + 'PIO_APC_ROUTINE ApcRoutine, PVOID ApcContext, IPAddr DestinationAddress, '
                + 'LPVOID RequestData, WORD RequestSize, PIP_OPTION_INFORMATION RequestOptions, '
                + 'LPVOID ReplyBuffer, DWORD ReplySize, DWORD Timeout)',
            /** @param {number[]} args */
            handler: ([handle, event, , , destination, data, size, , reply, replySize])=>(
                echoHandles.has(handle >>> 0)
                    ? overlapped(event, echo(fromIpAddr(destination), data, size & 0xffff, reply,
                        replySize >>> 0))
                    : badHandle()),
        },

        /** IcmpSendEcho2Ex, with a source address. */
        IcmpSendEcho2Ex: {
            sig: 'DWORD IcmpSendEcho2Ex(HANDLE IcmpHandle, HANDLE Event, '
                + 'PIO_APC_ROUTINE ApcRoutine, PVOID ApcContext, IPAddr SourceAddress, '
                + 'IPAddr DestinationAddress, LPVOID RequestData, WORD RequestSize, '
                + 'PIP_OPTION_INFORMATION RequestOptions, LPVOID ReplyBuffer, DWORD ReplySize, '
                + 'DWORD Timeout)',
            /** @param {number[]} args */
            handler: ([handle, event, , , , destination, data, size, , reply, replySize])=>(
                echoHandles.has(handle >>> 0)
                    ? overlapped(event, echo(fromIpAddr(destination), data, size & 0xffff, reply,
                        replySize >>> 0))
                    : badHandle()),
        },

        /** Icmp6SendEcho2: no handle from Icmp6CreateFile is ever valid. */
        Icmp6SendEcho2: {
            sig: 'DWORD Icmp6SendEcho2(HANDLE IcmpHandle, HANDLE Event, '
                + 'PIO_APC_ROUTINE ApcRoutine, PVOID ApcContext, '
                + 'struct sockaddr_in6 *SourceAddress, struct sockaddr_in6 *DestinationAddress, '
                + 'LPVOID RequestData, WORD RequestSize, PIP_OPTION_INFORMATION RequestOptions, '
                + 'LPVOID ReplyBuffer, DWORD ReplySize, DWORD Timeout)',
            handler: badHandle,
        },

        /** The replies the buffer holds. */
        IcmpParseReplies: {
            sig: 'DWORD IcmpParseReplies(LPVOID ReplyBuffer, DWORD ReplySize)',
            /** @param {number[]} args */
            handler: ([reply])=>{
                const count = wholeAddress(reply) !== 0 && readU32(wholeAddress(reply)
                    + 4) === IP_SUCCESS
                    && readU32(wholeAddress(reply)) !== 0 ? 1 : 0;
                host.setLastError?.(count === 0 ? IP_REQ_TIMED_OUT : 0);
                return count;
            },
        },

        Icmp6ParseReplies: {
            sig: 'DWORD Icmp6ParseReplies(LPVOID ReplyBuffer, DWORD ReplySize)',
            handler: ()=>0,
        },

        /**
         * DWORD GetOwnerModuleFromTcpEntry(PMIB_TCPROW_OWNER_MODULE pTcpEntry,
         *   TCPIP_OWNER_MODULE_INFO_CLASS Class, PVOID pBuffer, PDWORD
         *   pdwSize), and the IPv6 form: the extended table lists no rows
         * with an owner, so no row is one this machine can name the owner of.
         */
        GetOwnerModuleFromTcpEntry: {
            sig: 'DWORD GetOwnerModuleFromTcpEntry(PMIB_TCPROW_OWNER_MODULE pTcpEntry, '
                + 'TCPIP_OWNER_MODULE_INFO_CLASS Class, PVOID pBuffer, PDWORD pdwSize)',
            noRoom: 8,
            /** @param {number[]} args */
            handler: ([entry, , , size])=>(wholeAddress(entry) === 0 || wholeAddress(size) === 0
                ? ERROR_INVALID_PARAMETER : ERROR_NOT_FOUND),
        },
        GetOwnerModuleFromTcp6Entry: {
            sig: 'DWORD GetOwnerModuleFromTcp6Entry(PMIB_TCP6ROW_OWNER_MODULE pTcpEntry, '
                + 'TCPIP_OWNER_MODULE_INFO_CLASS Class, PVOID pBuffer, PDWORD pdwSize)',
            /** @param {number[]} args */
            handler: ([entry, , , size])=>(entry === 0 || size === 0
                ? ERROR_INVALID_PARAMETER : ERROR_NOT_FOUND),
        },
    };

    /**
     * The Ex form of a statistics call: IPv4's counters, nothing for IPv6,
     * which this machine has no stack for.
     *
     * @param {number} out @param {number} family @param {() => Uint8Array} make
     */
    function statsEx(out, family, make){
        if (out === 0 || ((family >>> 0) !== AF_INET && (family >>> 0) !== AF_INET6))
        {
            return ERROR_INVALID_PARAMETER;
        }
        if ((family >>> 0) === AF_INET6)
        {
            return ERROR_NOT_SUPPORTED;
        }
        guest.setBytes(wholeAddress(out), make());
        return NO_ERROR;
    }

    /**
     * An interface's name or alias by its LUID, into a buffer of `length`
     * characters; ERROR_NOT_ENOUGH_MEMORY where it does not fit with its
     * terminator.
     *
     * @param {number} luid @param {number} out @param {number} length
     * @param {boolean} wide @param {(one: InterfaceModel) => string} textOf
     */
    function luidToText(luid, out, length, wide, textOf){
        if (luid === 0 || out === 0 || (length >>> 0) === 0)
        {
            return ERROR_INVALID_PARAMETER;
        }
        const one = byLuid(readLuid(wholeAddress(luid)));
        if (!one)
        {
            return ERROR_FILE_NOT_FOUND;
        }
        const text = textOf(one);
        if (text.length + 1 > (length >>> 0))
        {
            return ERROR_NOT_ENOUGH_MEMORY;
        }
        guest.setBytes(wholeAddress(out), wide ? utf16z(text) : ansiBytes(text));
        return NO_ERROR;
    }

    /**
     * The LUID of the interface a name or alias names.
     *
     * @param {number} text @param {number} luid @param {boolean} wide
     * @param {(one: InterfaceModel) => string} textOf
     */
    function textToLuid(text, luid, wide, textOf){
        if (text === 0 || luid === 0)
        {
            return ERROR_INVALID_PARAMETER;
        }
        const wanted = guest.text(wholeAddress(text), wide, wide ? 514 : 257);
        const one = interfaces().find(each=>textOf(each).toLowerCase() === wanted.toLowerCase());
        writeLuid(luid >>> 0, one ? luidOf(one) : 0n);
        return one ? NO_ERROR : ERROR_INVALID_PARAMETER;
    }

    /**
     * A GUID as `{XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX}` into a buffer of
     * `length` characters.
     *
     * @param {number} guid @param {number} out @param {number} length @param {boolean} wide
     */
    function guidToString(guid, out, length, wide){
        if (guid === 0 || out === 0)
        {
            return ERROR_INVALID_PARAMETER;
        }
        const text = guest.guid(wholeAddress(guid));
        if ((length >>> 0) < text.length + 1)
        {
            return ERROR_INSUFFICIENT_BUFFER;
        }
        guest.setBytes(wholeAddress(out), wide ? utf16z(text) : ansiBytes(text));
        return NO_ERROR;
    }
}
