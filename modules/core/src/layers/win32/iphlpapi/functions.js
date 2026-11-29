/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * IP Helper: what a program asks about the machine's network adapters. One
 * Ethernet adapter answers, the one network the transport gives this machine,
 * with a hardware address that stays the same from run to run -- a program may
 * make an identity of it. Without a network the adapter is there with no
 * address, as a card is with no cable.
 *
 * @typedef {Object} IphlpapiHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {() => number} [localAddress]  The machine's IPv4 address, the
 *           first octet in the high byte; the loopback when it has no network.
 * @property {(bytes: number) => number} [allocate]  Memory the caller frees
 *           with FreeMibTable (GetIfTable2's table); 0 when there is none.
 * @property {(address: number) => void} [free]
 * @property {{ open: (type: string, object: any) => number,
 *     close?: (handle: number) => boolean }} [handles]
 *           Where NotifyAddrChange's and IcmpCreateFile's handles come from.
 * @property {() => any[]} [sockets]  The socket layer's sockets, which the
 *           TCP and UDP tables list.
 * @property {() => string} [hostName]
 * @property {(code: number) => void} [setLastError]
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {(handle: number) => void} [signalEvent]  An asynchronous echo's event.
 * @property {() => number} [processId]  The owner the extended tables name.
 * @property {(name: string) => number} [openEvent]  A kernel event, unset, by
 *           its new handle: NotifyAddrChange's, which a program waits on.
 */

import { overlappedLayout, overlappedResult } from '../common/overlapped.js';
import { IP_ADDR_STRING, createIphlpapiTables, fromIpAddr } from './tables.js';
import { wholeAddress } from '../common/pointers.js';
import { guidBytes } from '../../../system/guid.js';
import { struct, union } from '../../../system/layout.js';
import { bufferPort } from '../../../system/port.js';

const NO_ERROR = 0;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_BUFFER_OVERFLOW = 111;
const ERROR_INVALID_DATA = 13;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_NOT_ENOUGH_MEMORY = 8;
const ERROR_NOT_SUPPORTED = 50;
const ERROR_NO_DATA = 232;
const ERROR_IO_PENDING = 997;
const STATUS_PENDING = 0x103;
const STATUS_CANCELLED = 0xc0000120;
const ERROR_NETWORK_UNREACHABLE = 1231;

const AF_UNSPEC = 0;
const AF_INET = 2;
const AF_INET6 = 23;

/** ws2def.h's SOCKET_ADDRESS: a sockaddr's address and its length. */
const SOCKET_ADDRESS = struct([['lpSockaddr', 'ptr'], ['iSockaddrLength', 'i32']]);
/** The head of each of iptypes.h's list entries: 64 bits aligned, a length and a flags or an index. */
const ENTRY_HEAD = (/** @type {string} */ second)=>union([['Alignment', 'u64'],
    [['Length', 'u32'], [second, 'u32']]]);

/** iptypes.h's IP_ADAPTER_ADDRESSES_LH; its Length is its size. */
export const ADAPTER_ADDRESSES = struct([[null, ENTRY_HEAD('IfIndex')], ['Next', 'ptr'],
    ['AdapterName', 'ptr'], ['FirstUnicastAddress', 'ptr'], ['FirstAnycastAddress', 'ptr'],
    ['FirstMulticastAddress', 'ptr'], ['FirstDnsServerAddress', 'ptr'], ['DnsSuffix', 'ptr'],
    ['Description', 'ptr'], ['FriendlyName', 'ptr'], ['PhysicalAddress', 'u8', 8],
    ['PhysicalAddressLength', 'u32'], ['Flags', 'u32'], ['Mtu', 'u32'], ['IfType', 'u32'],
    ['OperStatus', 'u32'], ['Ipv6IfIndex', 'u32'], ['ZoneIndices', 'u32', 16],
    ['FirstPrefix', 'ptr'], ['TransmitLinkSpeed', 'u64'], ['ReceiveLinkSpeed', 'u64'],
    ['FirstWinsServerAddress', 'ptr'], ['FirstGatewayAddress', 'ptr'], ['Ipv4Metric', 'u32'],
    ['Ipv6Metric', 'u32'], ['Luid', 'u64'], ['Dhcpv4Server', SOCKET_ADDRESS],
    ['CompartmentId', 'u32'], ['NetworkGuid', 'u8', 16], ['ConnectionType', 'u32'],
    ['TunnelType', 'u32'], ['Dhcpv6Server', SOCKET_ADDRESS], ['Dhcpv6ClientDuid', 'u8', 130],
    ['Dhcpv6ClientDuidLength', 'u32'], ['Dhcpv6Iaid', 'u32'], ['FirstDnsSuffix', 'ptr']]);
/** IP_ADAPTER_UNICAST_ADDRESS_LH. */
export const UNICAST = struct([[null, ENTRY_HEAD('Flags')], ['Next', 'ptr'],
    ['Address', SOCKET_ADDRESS], ['PrefixOrigin', 'u32'], ['SuffixOrigin', 'u32'],
    ['DadState', 'u32'], ['ValidLifetime', 'u32'], ['PreferredLifetime', 'u32'],
    ['LeaseLifetime', 'u32'], ['OnLinkPrefixLength', 'u8']]);
/** IP_ADAPTER_PREFIX_XP. */
export const PREFIX = struct([[null, ENTRY_HEAD('Flags')], ['Next', 'ptr'],
    ['Address', SOCKET_ADDRESS], ['PrefixLength', 'u32']]);
const SOCKADDR_IN_SIZE = 16;
/** GetAdaptersAddresses' flags this answer changes with. */
const GAA_FLAG_SKIP_UNICAST = 0x1;
const GAA_FLAG_INCLUDE_PREFIX = 0x10;
const GAA_FLAG_SKIP_FRIENDLY_NAME = 0x20;
/** The adapter's flags: DDNS and DHCP, IPv4 bound; the loopback is IPv4 alone. */
const IP_ADAPTER_DDNS_ENABLED = 0x1;
const IP_ADAPTER_DHCP_ENABLED = 0x4;
const IP_ADAPTER_IPV4_ENABLED = 0x80;
/** IF_OPER_STATUS, as the Vista calls number it (MIB_IFROW's numbering is older). */
const IF_OPER_STATUS_UP = 1;
const IF_OPER_STATUS_DOWN = 2;
const NET_IF_CONNECTION_DEDICATED = 1;

/** MIB_IF_ROW2, 1352 bytes; MIB_IF_TABLE2 is a count and the rows from offset 8. */
export const IF_ROW2 = Object.freeze({
    SIZE: 1352, LUID: 0, INDEX: 8, GUID: 12, ALIAS: 28, DESCRIPTION: 542,
    PHYS_ADDR_LEN: 1056, PHYS_ADDR: 1060, PERMANENT_PHYS_ADDR: 1092, MTU: 1124, TYPE: 1128,
    MEDIA_TYPE: 1136, PHYSICAL_MEDIUM: 1140, ACCESS_TYPE: 1144, FLAGS: 1152,
    OPER_STATUS: 1156, ADMIN_STATUS: 1160, MEDIA_CONNECT_STATE: 1164, CONNECTION_TYPE: 1184,
    TRANSMIT_SPEED: 1192, RECEIVE_SPEED: 1200,
});
const IF_TABLE2_ROWS = 8;
/** Characters an alias or a description holds, its terminator among them. */
const IF_MAX_STRING_SIZE = 257;

/** MIB_IFROW: a wide name, then DWORDs, the hardware address and the description. */
export const IFROW = Object.freeze({
    SIZE: 860, INDEX: 512, TYPE: 516, MTU: 520, SPEED: 524, PHYS_ADDR_LEN: 528,
    PHYS_ADDR: 532, ADMIN_STATUS: 540, OPER_STATUS: 544, DESCR_LEN: 600, DESCR: 604,
});
/** IP_INTERFACE_INFO: a count, then IP_ADAPTER_INDEX_MAPs of an index and 128 wide characters. */
const INTERFACE_INFO = Object.freeze({ COUNT: 0, INDEX: 4, NAME: 8, SIZE: 264 });

const MIB_IF_TYPE_LOOPBACK = 24;
const MIB_IF_ADMIN_STATUS_UP = 1;
const MIB_IF_OPER_STATUS_DISCONNECTED = 2;
const MIB_IF_OPER_STATUS_OPERATIONAL = 5;
/** The loopback interface's index, beside the adapter's. */
const LOOPBACK_INDEX = 2;
const MTU = 1500;
const ADAPTER_SPEED = 1000000000;
const LOOPBACK_SPEED = 10000000;

/**
 * iptypes.h's IP_ADAPTER_INFO. Its two time_t fields are as wide as a
 * pointer: 32 bits in the 32-bit DLL's records, 640 bytes long, 64 in the
 * 64-bit one's.
 */
export const ADAPTER_INFO = struct([['Next', 'ptr'], ['ComboIndex', 'u32'],
    ['AdapterName', 'u8', 260], ['Description', 'u8', 132], ['AddressLength', 'u32'],
    ['Address', 'u8', 8], ['Index', 'u32'], ['Type', 'u32'], ['DhcpEnabled', 'u32'],
    ['CurrentIpAddress', 'ptr'], ['IpAddressList', IP_ADDR_STRING],
    ['GatewayList', IP_ADDR_STRING], ['DhcpServer', IP_ADDR_STRING], ['HaveWins', 'u32'],
    ['PrimaryWinsServer', IP_ADDR_STRING], ['SecondaryWinsServer', IP_ADDR_STRING],
    ['LeaseObtained', 'ptr'], ['LeaseExpires', 'ptr']]);
const MIB_IF_TYPE_ETHERNET = 6;
const INDEX = 1;
const NAME = '{6C1E5B3A-2F0D-4B8E-9A47-0B0771E5F001}';
const DESCRIPTION = 'Ethernet Adapter';
/** Locally administered, so it names no real card. */
export const HARDWARE_ADDRESS = Object.freeze([0x02, 0x00, 0x4c, 0x55, 0x00, 0x01]);

const LOOPBACK_NET = 127;
/** MIB_IPADDRROW: address, index, mask, broadcast, reassembly size, unused and type. */
const IP_ADDR_ROW = 24;
const MIB_IPADDR_PRIMARY = 0x0001;
/** The adapter and the loopback interface. */
const INTERFACES = 2;

/** @param {number} address */
const dotted = address=>[24, 16, 8, 0].map(shift=>address >>> shift & 0xff).join('.');

/** @param {string} text */
const ascii = text=>Uint8Array.from(text, char=>char.charCodeAt(0) & 0x7f);

/** @param {IphlpapiHost} host */
export function createIphlpapiFunctions(host){
    const { guest } = host;
    const { u32: readU32, set32: writeU32 } = guest;

    const { pointerSize } = guest;
    const INFO = ADAPTER_INFO.at(pointerSize);
    const { IpAddress: IP_ADDRESS, IpMask: IP_MASK } = IP_ADDR_STRING.at(pointerSize);
    const ADDRESSES = ADAPTER_ADDRESSES.at(pointerSize);
    const UNICAST_AT = UNICAST.at(pointerSize);
    const PREFIX_AT = PREFIX.at(pointerSize);
    const { lpSockaddr: SOCKADDR, iSockaddrLength: SOCKADDR_LENGTH } =
        SOCKET_ADDRESS.at(pointerSize);

    /** The one adapter's record, laid out at `at`. @param {number} at */
    const adapter = at=>{
        const record = new Uint8Array(INFO.SIZE);
        const port = bufferPort(record, pointerSize);
        record.set(ascii(NAME), INFO.AdapterName);
        record.set(ascii(DESCRIPTION), INFO.Description);
        port.set32(INFO.ComboIndex, INDEX);
        port.set32(INFO.AddressLength, HARDWARE_ADDRESS.length);
        record.set(HARDWARE_ADDRESS, INFO.Address);
        port.set32(INFO.Index, INDEX);
        port.set32(INFO.Type, MIB_IF_TYPE_ETHERNET);
        port.set32(INFO.DhcpEnabled, 1);
        port.setPtr(INFO.CurrentIpAddress, at + INFO.IpAddressList);
        const own = (host.localAddress?.() ?? 0) >>> 0;
        const online = own !== 0 && own >>> 24 !== LOOPBACK_NET;
        const list = INFO.IpAddressList;
        record.set(ascii(online ? dotted(own) : '0.0.0.0'), list + IP_ADDRESS);
        record.set(ascii(online ? '255.255.255.0' : '0.0.0.0'), list + IP_MASK);
        for (const empty of [INFO.GatewayList, INFO.DhcpServer, INFO.PrimaryWinsServer,
            INFO.SecondaryWinsServer])
        {
            record.set(ascii('0.0.0.0'), empty + IP_ADDRESS);
            record.set(ascii('0.0.0.0'), empty + IP_MASK);
        }
        return record;
    };

    /** Whether the adapter has a network to be on. */
    const connected = ()=>{
        const own = (host.localAddress?.() ?? 0) >>> 0;
        return own !== 0 && own >>> 24 !== LOOPBACK_NET;
    };

    /** An interface's MIB_IFROW, or null for an index there is none at. @param {number} index */
    const interfaceRow = index=>{
        const loopback = index === LOOPBACK_INDEX;
        if (index !== INDEX && !loopback)
        {
            return null;
        }
        const row = new Uint8Array(IFROW.SIZE);
        const view = new DataView(row.buffer);
        const description = loopback ? 'Software Loopback Interface 1' : DESCRIPTION;
        const guid = loopback ? '{00000000-0000-0000-0000-000000000000}' : NAME;
        const name = `\\DEVICE\\TCPIP_${guid}`;
        for (let at = 0; at < name.length; at++)
        {
            view.setUint16(at * 2, name.charCodeAt(at), true);
        }
        view.setUint32(IFROW.INDEX, index, true);
        view.setUint32(IFROW.TYPE, loopback ? MIB_IF_TYPE_LOOPBACK : MIB_IF_TYPE_ETHERNET, true);
        view.setUint32(IFROW.MTU, MTU, true);
        view.setUint32(IFROW.SPEED, loopback ? LOOPBACK_SPEED : ADAPTER_SPEED, true);
        if (!loopback)
        {
            view.setUint32(IFROW.PHYS_ADDR_LEN, HARDWARE_ADDRESS.length, true);
            row.set(HARDWARE_ADDRESS, IFROW.PHYS_ADDR);
        }
        view.setUint32(IFROW.ADMIN_STATUS, MIB_IF_ADMIN_STATUS_UP, true);
        view.setUint32(IFROW.OPER_STATUS, loopback || connected()
            ? MIB_IF_OPER_STATUS_OPERATIONAL : MIB_IF_OPER_STATUS_DISCONNECTED, true);
        view.setUint32(IFROW.DESCR_LEN, description.length + 1, true);
        row.set(ascii(description), IFROW.DESCR);
        return row;
    };

    /**
     * The interfaces: the adapter, and the loopback the Vista calls list
     * after it. An address and its prefix length where the interface has one.
     */
    const interfaces = ()=>{
        const own = (host.localAddress?.() ?? 0) >>> 0;
        const online = connected();
        return [
            { index: INDEX, type: MIB_IF_TYPE_ETHERNET, guid: NAME, alias: 'Ethernet',
                description: DESCRIPTION, physical: HARDWARE_ADDRESS, up: online,
                address: online ? own : null, prefix: 24, mtu: MTU, speed: ADAPTER_SPEED,
                metric: 25, flags: IP_ADAPTER_DDNS_ENABLED | IP_ADAPTER_DHCP_ENABLED
                    | IP_ADAPTER_IPV4_ENABLED, dhcp: true },
            { index: LOOPBACK_INDEX, type: MIB_IF_TYPE_LOOPBACK,
                guid: '{00000000-0000-0000-0000-000000000000}',
                alias: 'Loopback Pseudo-Interface 1', description: 'Software Loopback Interface 1',
                physical: /** @type {number[]} */ ([]), up: true, address: 0x7f000001, prefix: 8,
                mtu: 0xffffffff, speed: LOOPBACK_SPEED, metric: 75,
                flags: IP_ADAPTER_IPV4_ENABLED, dhcp: false },
        ];
    };

    /**
     * NET_LUID: the interface type in the top 16 bits, an index under it.
     *
     * @param {{ type: number, index: number }} one
     */
    const luidOf = one=>(BigInt(one.type) << 48n) | (BigInt(one.index) << 24n);

    /**
     * A block laid out at offsets from its start, each piece written through
     * a port at the process's width, its pointers made absolute once the
     * start is known.
     */
    const layout = ()=>{
        /** @type {{ at: number, bytes: Uint8Array }[]} */
        const pieces = [];
        /** @type {[number, number][]} */
        const pointers = [];
        let size = 0;
        return {
            get size(){
                return size;
            },
            /** @param {number} length @param {number} [align] */
            reserve(length, align = 4){
                size = Math.ceil(size / align) * align;
                const at = size;
                pieces.push({ at, bytes: new Uint8Array(length) });
                size += length;
                return at;
            },
            /** @param {number} at */
            port(at){
                const piece = /** @type {{ at: number, bytes: Uint8Array }} */ (
                    pieces.find(one=>one.at === at));
                return bufferPort(piece.bytes, pointerSize);
            },
            /** @param {number} field @param {number} target */
            point(field, target){
                pointers.push([field, target]);
            },
            /** @param {number} base */
            build(base){
                const out = new Uint8Array(size);
                for (const piece of pieces)
                {
                    out.set(piece.bytes, piece.at);
                }
                const port = bufferPort(out, pointerSize);
                for (const [field, target] of pointers)
                {
                    port.setPtr(field, base + target);
                }
                return out;
            },
        };
    };

    /**
     * A sockaddr_in for `address` laid into `block`, the SOCKET_ADDRESS at
     * `field` of the entry at `owner` pointing to it.
     *
     * @param {ReturnType<typeof layout>} block @param {number} owner @param {number} field
     * @param {number} address
     */
    const socketAddress = (block, owner, field, address)=>{
        const at = block.reserve(SOCKADDR_IN_SIZE);
        const port = block.port(at);
        port.set16(0, AF_INET);
        port.set32(4, fromIpAddr(address));
        block.point(owner + field + SOCKADDR, at);
        block.port(owner).set32(field + SOCKADDR_LENGTH, SOCKADDR_IN_SIZE);
    };

    /** A wide string with its terminator, laid into `block`. @param {ReturnType<typeof layout>} block @param {string} text */
    const wideIn = (block, text)=>{
        const at = block.reserve(text.length * 2 + 2, 2);
        const port = block.port(at);
        for (let i = 0; i < text.length; i++)
        {
            port.set16(i * 2, text.charCodeAt(i));
        }
        return at;
    };

    /**
     * GetAdaptersAddresses' list for `flags`, laid out from offset zero.
     *
     * @param {number} flags
     */
    const adapterAddresses = flags=>{
        const block = layout();
        const A = ADDRESSES;
        let previous = -1;
        for (const one of interfaces())
        {
            const at = block.reserve(A.SIZE, 8);
            if (previous >= 0)
            {
                block.point(previous + A.Next, at);
            }
            previous = at;
            const port = block.port(at);
            port.set32(A.Length, A.SIZE);
            port.set32(A.IfIndex, one.index);
            const name = block.reserve(one.guid.length + 1);
            block.port(name).setBytes(0, ascii(one.guid));
            block.point(at + A.AdapterName, name);
            if (one.address !== null && (flags & GAA_FLAG_SKIP_UNICAST) === 0)
            {
                const U = UNICAST_AT;
                const unicast = block.reserve(U.SIZE, 8);
                const entry = block.port(unicast);
                entry.set32(U.Length, U.SIZE);
                socketAddress(block, unicast, U.Address, one.address);
                // Manual and well known on the loopback; the adapter's lease is DHCP's.
                entry.set32(U.PrefixOrigin, one.dhcp ? 3 : 2);
                entry.set32(U.SuffixOrigin, one.dhcp ? 3 : 2);
                entry.set32(U.DadState, 4);
                for (const field of [U.ValidLifetime, U.PreferredLifetime, U.LeaseLifetime])
                {
                    entry.set32(field, 0xffffffff);
                }
                entry.set8(U.OnLinkPrefixLength, one.prefix);
                block.point(at + A.FirstUnicastAddress, unicast);
            }
            if (one.address !== null && (flags & GAA_FLAG_INCLUDE_PREFIX) !== 0)
            {
                // The on-link network, the address itself and the network's
                // broadcast address, as Windows lists an IPv4 interface's.
                const P = PREFIX_AT;
                const mask = one.prefix === 0 ? 0 : (0xffffffff << (32 - one.prefix)) >>> 0;
                const network = (one.address & mask) >>> 0;
                let last = -1;
                for (const [address, length] of [[network, one.prefix], [one.address, 32],
                    [(network | ~mask) >>> 0, 32]])
                {
                    const prefix = block.reserve(P.SIZE, 8);
                    block.port(prefix).set32(P.Length, P.SIZE);
                    socketAddress(block, prefix, P.Address, address);
                    block.port(prefix).set32(P.PrefixLength, length);
                    block.point(last < 0 ? at + A.FirstPrefix : last + P.Next, prefix);
                    last = prefix;
                }
            }
            block.point(at + A.DnsSuffix, wideIn(block, ''));
            block.point(at + A.Description, wideIn(block, one.description));
            block.point(at + A.FriendlyName,
                wideIn(block, (flags & GAA_FLAG_SKIP_FRIENDLY_NAME) === 0 ? one.alias : ''));
            port.setBytes(A.PhysicalAddress, Uint8Array.from(one.physical));
            port.set32(A.PhysicalAddressLength, one.physical.length);
            port.set32(A.Flags, one.flags);
            port.set32(A.Mtu, one.mtu);
            port.set32(A.IfType, one.type);
            port.set32(A.OperStatus, one.up ? IF_OPER_STATUS_UP : IF_OPER_STATUS_DOWN);
            port.set64(A.TransmitLinkSpeed, one.speed);
            port.set64(A.ReceiveLinkSpeed, one.speed);
            port.set32(A.Ipv4Metric, one.metric);
            port.set64(A.Luid, luidOf(one));
            port.set32(A.ConnectionType, NET_IF_CONNECTION_DEDICATED);
        }
        return block;
    };

    /**
     * An interface's MIB_IF_ROW2.
     *
     * @param {ReturnType<typeof interfaces>[number]} one
     */
    const ifRow2 = one=>{
        const row = new Uint8Array(IF_ROW2.SIZE);
        const view = new DataView(row.buffer);
        view.setBigUint64(IF_ROW2.LUID, luidOf(one), true);
        view.setUint32(IF_ROW2.INDEX, one.index, true);
        row.set(guidBytes(one.guid), IF_ROW2.GUID);
        /** @type {[number, string][]} */
        const texts = [[IF_ROW2.ALIAS, one.alias], [IF_ROW2.DESCRIPTION, one.description]];
        for (const [field, text] of texts)
        {
            for (let i = 0; i < Math.min(text.length, IF_MAX_STRING_SIZE - 1); i++)
            {
                view.setUint16(field + i * 2, text.charCodeAt(i), true);
            }
        }
        view.setUint32(IF_ROW2.PHYS_ADDR_LEN, one.physical.length, true);
        row.set(one.physical, IF_ROW2.PHYS_ADDR);
        row.set(one.physical, IF_ROW2.PERMANENT_PHYS_ADDR);
        view.setUint32(IF_ROW2.MTU, one.mtu, true);
        view.setUint32(IF_ROW2.TYPE, one.type, true);
        const loopback = one.type === MIB_IF_TYPE_LOOPBACK;
        // NdisMediumLoopback or 802.3; the physical medium 802.3 or unspecified.
        view.setUint32(IF_ROW2.MEDIA_TYPE, loopback ? 17 : 0, true);
        view.setUint32(IF_ROW2.PHYSICAL_MEDIUM, loopback ? 0 : 14, true);
        // NET_IF_ACCESS_LOOPBACK or NET_IF_ACCESS_BROADCAST.
        view.setUint32(IF_ROW2.ACCESS_TYPE, loopback ? 1 : 2, true);
        // HardwareInterface and ConnectorPresent for the card, NotMediaConnected without a network.
        view.setUint8(IF_ROW2.FLAGS, loopback ? 0 : 0x5 | (one.up ? 0 : 0x10));
        view.setUint32(IF_ROW2.OPER_STATUS, one.up ? IF_OPER_STATUS_UP : IF_OPER_STATUS_DOWN, true);
        view.setUint32(IF_ROW2.ADMIN_STATUS, MIB_IF_ADMIN_STATUS_UP, true);
        // MediaConnectStateConnected, or Disconnected.
        view.setUint32(IF_ROW2.MEDIA_CONNECT_STATE, one.up ? 1 : 2, true);
        view.setUint32(IF_ROW2.CONNECTION_TYPE, NET_IF_CONNECTION_DEDICATED, true);
        view.setBigUint64(IF_ROW2.TRANSMIT_SPEED, BigInt(one.speed), true);
        view.setBigUint64(IF_ROW2.RECEIVE_SPEED, BigInt(one.speed), true);
        return row;
    };

    const asynchronous = overlappedLayout(guest.pointerSize);
    /** The overlapped structures NotifyAddrChange left pending, for CancelIPChangeNotify. */
    /** @type {Map<number, number>} */
    const pendingChanges = new Map();

    return {
        ...createIphlpapiTables(host, { interfaces, luidOf, interfaceRow, ifRow2, guidBytes }),

        /**
         * DWORD GetIfEntry(PMIB_IFROW pIfRow)
         *
         * The row of the interface whose index the caller put in dwIndex:
         * the adapter or the loopback. The traffic counters are zero -- no
         * count of them is kept.
         */
        GetIfEntry: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([row])=>{
                if (wholeAddress(row) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const filled = interfaceRow(readU32(wholeAddress(row) + IFROW.INDEX));
                if (!filled)
                {
                    return ERROR_INVALID_DATA;
                }
                guest.setBytes(wholeAddress(row), filled);
                return NO_ERROR;
            },
        },

        /**
         * DWORD GetInterfaceInfo(PIP_INTERFACE_INFO pIfTable, PULONG dwOutBufLen)
         *
         * The adapters, the loopback not among them: the one, by its index and
         * its device name. The size, with ERROR_INSUFFICIENT_BUFFER, while the
         * buffer is short of it or absent.
         */
        GetInterfaceInfo: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([table, size])=>{
                if (wholeAddress(size) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                if (wholeAddress(table) === 0 || readU32(wholeAddress(size)) < INTERFACE_INFO.SIZE)
                {
                    writeU32(wholeAddress(size), INTERFACE_INFO.SIZE);
                    return ERROR_INSUFFICIENT_BUFFER;
                }
                const record = new Uint8Array(INTERFACE_INFO.SIZE);
                const view = new DataView(record.buffer);
                view.setUint32(INTERFACE_INFO.COUNT, 1, true);
                view.setUint32(INTERFACE_INFO.INDEX, INDEX, true);
                const name = `\\DEVICE\\TCPIP_${NAME}`;
                for (let at = 0; at < name.length; at++)
                {
                    view.setUint16(INTERFACE_INFO.NAME + at * 2, name.charCodeAt(at), true);
                }
                guest.setBytes(wholeAddress(table), record);
                return NO_ERROR;
            },
        },

        /**
         * DWORD GetAdaptersInfo(PIP_ADAPTER_INFO pAdapterInfo, PULONG pOutBufLen)
         *
         * The size the list needs, with ERROR_BUFFER_OVERFLOW, while the
         * buffer is short of it or absent; otherwise the list, written.
         */
        GetAdaptersInfo: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([info, size])=>{
                if (wholeAddress(size) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                if (wholeAddress(info) === 0 || readU32(wholeAddress(size)) < INFO.SIZE)
                {
                    writeU32(wholeAddress(size), INFO.SIZE);
                    return ERROR_BUFFER_OVERFLOW;
                }
                guest.setBytes(wholeAddress(info), adapter(wholeAddress(info)));
                return NO_ERROR;
            },
        },
        /**
         * DWORD GetIpAddrTable(PMIB_IPADDRTABLE pIpAddrTable, PULONG pdwSize, BOOL bOrder)
         *
         * The IPv4 addresses: the adapter's where it has a network, and the
         * loopback's, each a MIB_IPADDRROW (the address in network order, the
         * interface, the mask, the broadcast's low bit, the largest
         * reassembly, and the primary type), in address order when asked.
         * The size the table needs with ERROR_INSUFFICIENT_BUFFER while the
         * buffer is short of it or absent.
         */
        GetIpAddrTable: {
            argBytes: 12,
            /** @param {number[]} args */
            handler: ([table, size, order])=>{
                if (wholeAddress(size) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const own = (host.localAddress?.() ?? 0) >>> 0;
                const rows = [
                    ...own !== 0 && own >>> 24 !== LOOPBACK_NET
                        ? [{ address: own, index: INDEX, mask: 0xffffff00 }] : [],
                    { address: (LOOPBACK_NET << 24 | 1) >>> 0, index: LOOPBACK_INDEX,
                        mask: 0xff000000 },
                ];
                if ((order | 0) !== 0)
                {
                    rows.sort((a, b)=>a.address - b.address);
                }
                const needed = 4 + rows.length * IP_ADDR_ROW;
                if (wholeAddress(table) === 0 || readU32(wholeAddress(size)) < needed)
                {
                    writeU32(wholeAddress(size), needed);
                    return ERROR_INSUFFICIENT_BUFFER;
                }
                const bytes = new Uint8Array(needed);
                const view = new DataView(bytes.buffer);
                view.setUint32(0, rows.length, true);
                rows.forEach((row, at)=>{
                    const base = 4 + at * IP_ADDR_ROW;
                    // Network order: the first octet first in memory.
                    view.setUint32(base, row.address, false);
                    view.setUint32(base + 4, row.index, true);
                    view.setUint32(base + 8, row.mask, false);
                    view.setUint32(base + 12, 1, true);
                    view.setUint32(base + 16, 0xffff, true);
                    view.setUint16(base + 22, MIB_IPADDR_PRIMARY, true);
                });
                guest.setBytes(wholeAddress(table), bytes);
                return NO_ERROR;
            },
        },
        /**
         * DWORD GetNumberOfInterfaces(PDWORD pdwNumIf)
         *
         * The interface table counts the loopback interface beside the
         * adapter, as GetIfTable lists both on a real machine.
         */
        GetNumberOfInterfaces: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([count])=>{
                if (wholeAddress(count) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                writeU32(wholeAddress(count), INTERFACES);
                return NO_ERROR;
            },
        },
        /**
         * ULONG GetAdaptersAddresses(ULONG Family, ULONG Flags, PVOID Reserved,
         *   PIP_ADAPTER_ADDRESSES AdapterAddresses, PULONG SizePointer)
         *
         * The adapter, then the loopback, with their IPv4 addresses (and with
         * GAA_FLAG_INCLUDE_PREFIX, the on-link network, the address and the
         * broadcast address as prefixes). There is no IPv6 stack: AF_INET6
         * finds nothing, ERROR_NO_DATA. No anycast, multicast, DNS server or
         * gateway is listed -- none is known here; names resolve through the
         * transport. The size the list needs with ERROR_BUFFER_OVERFLOW while
         * the buffer is short of it or absent.
         */
        GetAdaptersAddresses: {
            argBytes: 20,
            /** @param {number[]} args */
            handler: ([family, flags, reserved, addresses, size])=>{
                if (wholeAddress(size) === 0 || wholeAddress(reserved) !== 0
                    || ![AF_UNSPEC, AF_INET, AF_INET6].includes(family >>> 0))
                {
                    return ERROR_INVALID_PARAMETER;
                }
                if ((family >>> 0) === AF_INET6)
                {
                    return ERROR_NO_DATA;
                }
                const block = adapterAddresses(flags >>> 0);
                if (wholeAddress(addresses) === 0 || readU32(wholeAddress(size)) < block.size)
                {
                    writeU32(wholeAddress(size), block.size);
                    return ERROR_BUFFER_OVERFLOW;
                }
                guest.setBytes(wholeAddress(addresses), block.build(wholeAddress(addresses)));
                return NO_ERROR;
            },
        },

        /**
         * NETIOAPI_API GetIfEntry2(PMIB_IF_ROW2 Row)
         *
         * The row of the interface the caller named: by InterfaceLuid when
         * it is set, else by InterfaceIndex. One that is not there is
         * ERROR_FILE_NOT_FOUND.
         */
        GetIfEntry2: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([row])=>{
                if (wholeAddress(row) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const named = guest.snapshot(wholeAddress(row), 12);
                const view = new DataView(named.buffer, named.byteOffset, 12);
                const luid = view.getBigUint64(0, true);
                const index = view.getUint32(8, true);
                const one = interfaces().find(each=>(luid !== 0n ? luidOf(each) === luid
                    : each.index === index));
                if (!one)
                {
                    return ERROR_FILE_NOT_FOUND;
                }
                guest.setBytes(wholeAddress(row), ifRow2(one));
                return NO_ERROR;
            },
        },

        /**
         * NETIOAPI_API GetIfTable2(PMIB_IF_TABLE2 *Table)
         *
         * Every interface's row, in a table this library allocates and
         * FreeMibTable frees.
         */
        GetIfTable2: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([out])=>{
                if (wholeAddress(out) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const all = interfaces();
                const bytes = new Uint8Array(IF_TABLE2_ROWS + all.length * IF_ROW2.SIZE);
                new DataView(bytes.buffer).setUint32(0, all.length, true);
                all.forEach((one, i)=>bytes.set(ifRow2(one), IF_TABLE2_ROWS + i * IF_ROW2.SIZE));
                const at = host.allocate?.(bytes.length) ?? 0;
                if (at === 0)
                {
                    return ERROR_NOT_ENOUGH_MEMORY;
                }
                guest.setBytes(at, bytes);
                guest.setPtr(out, at);
                return NO_ERROR;
            },
        },

        /** VOID FreeMibTable(PVOID Memory) */
        FreeMibTable: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([memory])=>{
                if (wholeAddress(memory) !== 0)
                {
                    host.free?.(wholeAddress(memory));
                }
                return 0;
            },
        },

        /**
         * NETIO_STATUS ConvertInterfaceGuidToLuid(const GUID *InterfaceGuid,
         *   PNET_LUID InterfaceLuid)
         */
        ConvertInterfaceGuidToLuid: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([guid, luid])=>{
                if (wholeAddress(guid) === 0 || wholeAddress(luid) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const wanted = guest.snapshot(wholeAddress(guid), 16);
                const one = interfaces().find(each=>guidBytes(each.guid)
                    .every((byte, i)=>byte === wanted[i]));
                if (!one)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const out = new Uint8Array(8);
                new DataView(out.buffer).setBigUint64(0, luidOf(one), true);
                guest.setBytes(wholeAddress(luid), out);
                return NO_ERROR;
            },
        },

        /**
         * DWORD GetBestInterface(IPAddr dwDestAddr, PDWORD pdwBestIfIndex)
         *
         * The loopback for the loopback network and for this machine's own
         * address; the adapter for anywhere else while it has a network, and
         * no route at all without one.
         */
        GetBestInterface: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([destination, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const address = fromIpAddr(destination);
                const own = (host.localAddress?.() ?? 0) >>> 0;
                if (address >>> 24 === LOOPBACK_NET || (address === own && connected()))
                {
                    writeU32(wholeAddress(out), LOOPBACK_INDEX);
                    return NO_ERROR;
                }
                if (!connected())
                {
                    return ERROR_NETWORK_UNREACHABLE;
                }
                writeU32(wholeAddress(out), INDEX);
                return NO_ERROR;
            },
        },

        /**
         * DWORD NotifyAddrChange(PHANDLE Handle, LPOVERLAPPED overlapped)
         *
         * The address only changes when the run starts, so no change is ever
         * reported. Overlapped, the request is pending (ERROR_IO_PENDING) and
         * its event is never signalled until it is cancelled; without an
         * OVERLAPPED the call blocks until a change, which here is forever --
         * a thread a program set to watch for changes waits as it would on
         * a machine whose address never moves.
         */
        NotifyAddrChange: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([handle, overlapped])=>{
                if (wholeAddress(overlapped) === 0)
                {
                    return new Promise(()=>{});
                }
                // A change would set it; none ever comes.
                const opened = host.openEvent?.('ip-change') ?? 0;
                if (wholeAddress(handle) !== 0)
                {
                    guest.setIptr(handle, opened);
                }
                pendingChanges.set(wholeAddress(overlapped), opened);
                // Pending as an overlapped call is: STATUS_PENDING in Internal,
                // which GetOverlappedResult reads as ERROR_IO_INCOMPLETE.
                overlappedResult(writeU32, asynchronous, wholeAddress(overlapped), STATUS_PENDING);
                host.setLastError?.(ERROR_IO_PENDING);
                return ERROR_IO_PENDING;
            },
        },

        /**
         * BOOL CancelIPChangeNotify(LPOVERLAPPED notifyOverlapped)
         *
         * TRUE for a request NotifyAddrChange left pending, which completes
         * as cancelled - STATUS_CANCELLED in its OVERLAPPED, its event and
         * its handle set - so GetOverlappedResult answers
         * ERROR_OPERATION_ABORTED; FALSE for any other.
         */
        CancelIPChangeNotify: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([overlapped])=>{
                const at = wholeAddress(overlapped);
                const handle = pendingChanges.get(at);
                if (handle === undefined)
                {
                    return 0;
                }
                pendingChanges.delete(at);
                overlappedResult(writeU32, asynchronous, at, STATUS_CANCELLED, 0);
                const event = readU32(at + asynchronous.event);
                if (event !== 0)
                {
                    host.signalEvent?.(event);
                }
                if (handle !== 0)
                {
                    host.signalEvent?.(handle);
                }
                return 1;
            },
        },

        /**
         * DWORD IpReleaseAddress(PIP_ADAPTER_INDEX_MAP AdapterInfo) and
         * IpRenewAddress: the address is the network's, handed out with the
         * run rather than leased from a DHCP server this machine could ask
         * again, so neither can be done for the adapter. An index that is no
         * adapter's is ERROR_INVALID_PARAMETER.
         */
        IpReleaseAddress: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([map])=>(wholeAddress(map) === 0 || readU32(wholeAddress(map)) !== INDEX
                ? ERROR_INVALID_PARAMETER : ERROR_NOT_SUPPORTED),
        },
        IpRenewAddress: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([map])=>(map === 0 || readU32(wholeAddress(map)) !== INDEX
                ? ERROR_INVALID_PARAMETER : ERROR_NOT_SUPPORTED),
        },
    };
}
