/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    ADAPTER_ADDRESSES, ADAPTER_INFO, HARDWARE_ADDRESS, IFROW, IF_ROW2, PREFIX, UNICAST,
    createIphlpapiFunctions,
} from './functions.js';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';
import { IP_ADDR_STRING as INFO_STRING } from './tables.js';

const INFO_AT = ADAPTER_INFO.at(4);

/** @param {number} [localAddress] */
function machine(localAddress){
    const memory = new Uint8Array(0x1000);
    const view = new DataView(memory.buffer);
    const fns = createIphlpapiFunctions({
        guest: guestOver(memory),
        ...(localAddress === undefined ? {} : { localAddress: ()=>localAddress }),
    });
    /** @param {number} address */
    const text = address=>{
        let out = '';
        for (let at = address; memory[at] !== 0; at++)
        {
            out += String.fromCharCode(memory[at]);
        }
        return out;
    };
    return { memory, view, fns, text };
}

const SIZE = 0x10;
const INFO = 0x100;

test('the size the list needs comes first, then the one adapter it holds', ()=>{
    // The usual two calls: one to learn the size, one with a buffer of it.
    const { view, fns, text } = machine(0xc0a80105);
    view.setUint32(SIZE, 0, true);
    assert.equal(fns.GetAdaptersInfo.handler([0, SIZE]), 111, 'ERROR_BUFFER_OVERFLOW');
    assert.equal(view.getUint32(SIZE, true), INFO_AT.SIZE);
    view.setUint32(SIZE, 100, true);
    assert.equal(fns.GetAdaptersInfo.handler([INFO, SIZE]), 111, 'short of it');
    assert.equal(fns.GetAdaptersInfo.handler([INFO, 0]), 87, 'no size at all');

    view.setUint32(SIZE, INFO_AT.SIZE, true);
    assert.equal(fns.GetAdaptersInfo.handler([INFO, SIZE]), 0);
    assert.equal(view.getUint32(INFO + INFO_AT.Next, true), 0, 'the only one');
    assert.equal(view.getUint32(INFO + INFO_AT.AddressLength, true), 6);
    assert.deepEqual([...new Uint8Array(view.buffer, INFO + INFO_AT.Address, 6)],
        HARDWARE_ADDRESS, 'the same hardware address every run');
    assert.equal(view.getUint32(INFO + INFO_AT.Type, true), 6, 'Ethernet');
    assert.match(text(INFO + INFO_AT.AdapterName), /^\{[0-9A-F-]{36}\}$/);
    assert.equal(text(INFO + INFO_AT.IpAddressList + 4), '192.168.1.5',
        'the address the network gave');
    assert.equal(view.getUint32(INFO + INFO_AT.CurrentIpAddress, true),
        INFO + INFO_AT.IpAddressList);
});

test('without a network the adapter is there with no address', ()=>{
    const { view, fns, text } = machine(0x7f000001);
    view.setUint32(SIZE, INFO_AT.SIZE, true);
    assert.equal(fns.GetAdaptersInfo.handler([INFO, SIZE]), 0);
    assert.equal(text(INFO + INFO_AT.IpAddressList + 4), '0.0.0.0');
    assert.equal(text(INFO + INFO_AT.IpAddressList + 20), '0.0.0.0');
});

test('the interface count holds the adapter and the loopback interface', ()=>{
    const { view, fns } = machine();
    assert.equal(fns.GetNumberOfInterfaces.handler([0x100]), 0);
    assert.equal(view.getUint32(0x100, true), 2);
    assert.equal(fns.GetNumberOfInterfaces.handler([0]), 87, 'no place for the answer');
});

test('GetIfEntry fills the row of the adapter or the loopback by the index asked', ()=>{
    const { view, memory, fns } = machine(0x0a000005);
    assert.equal(fns.GetIfEntry.handler([0]), 87, 'no row');
    view.setUint32(INFO + IFROW.INDEX, 1, true);
    assert.equal(fns.GetIfEntry.handler([INFO]), 0);
    assert.equal(view.getUint32(INFO + IFROW.TYPE, true), 6, 'Ethernet');
    assert.equal(view.getUint32(INFO + IFROW.OPER_STATUS, true), 5, 'operational: on a network');
    assert.deepEqual([...memory.slice(INFO + IFROW.PHYS_ADDR, INFO + IFROW.PHYS_ADDR + 6)],
        [...HARDWARE_ADDRESS]);
    view.setUint32(INFO + IFROW.INDEX, 2, true);
    assert.equal(fns.GetIfEntry.handler([INFO]), 0);
    assert.equal(view.getUint32(INFO + IFROW.TYPE, true), 24, 'the loopback');
    view.setUint32(INFO + IFROW.INDEX, 9, true);
    assert.equal(fns.GetIfEntry.handler([INFO]), 13, 'ERROR_INVALID_DATA for no such interface');
});

test('GetInterfaceInfo asks for its size, then lists the one adapter', ()=>{
    const { view, fns } = machine();
    assert.equal(fns.GetInterfaceInfo.handler([0, SIZE]), 122, 'ERROR_INSUFFICIENT_BUFFER');
    assert.equal(view.getUint32(SIZE, true), 264);
    assert.equal(fns.GetInterfaceInfo.handler([INFO, SIZE]), 0);
    assert.deepEqual([view.getUint32(INFO, true), view.getUint32(INFO + 4, true)], [1, 1]);
    assert.equal(view.getUint16(INFO + 8, true), 0x5c, 'the device name, from its backslash');
});

/**
 * A machine with a heap for GetIfTable2 and the memory to read lists in, at
 * a width; a 64-bit one's memory past 4 GiB, where an address cut to its low
 * dword names another.
 *
 * @param {number} localAddress @param {4 | 8} [pointerSize]
 */
function wide(localAddress, pointerSize = 4){
    const base = pointerSize === 8 ? 2 ** 32 : 0;
    const memory = new Uint8Array(0x10000);
    const raw = new DataView(memory.buffer);
    /** @type {number[]} */
    const freed = [];
    let next = base + 0x8000;
    const fns = createIphlpapiFunctions({
        guest: guestOver(memory, pointerSize, [], 0, base),
        localAddress: ()=>localAddress,
        allocate: bytes=>{
            const at = next;
            next += bytes;
            return at;
        },
        free: address=>freed.push(address),
    });
    // The view's offsets are addresses, from `base` on.
    const view = {
        /** @param {number} at */
        getUint8: at=>raw.getUint8(at - base),
        /** @param {number} at @param {boolean} [little] */
        getUint16: (at, little)=>raw.getUint16(at - base, little),
        /** @param {number} at @param {boolean} [little] */
        getUint32: (at, little)=>raw.getUint32(at - base, little),
        /** @param {number} at @param {boolean} [little] */
        getBigUint64: (at, little)=>raw.getBigUint64(at - base, little),
        /** @param {number} at @param {number} value @param {boolean} [little] */
        setUint32: (at, value, little)=>raw.setUint32(at - base, value, little),
        /** @param {number} at @param {bigint} value @param {boolean} [little] */
        setBigUint64: (at, value, little)=>raw.setBigUint64(at - base, value, little),
        /** @param {number} at @param {number} value */
        setUint8: (at, value)=>raw.setUint8(at - base, value),
        /** A pointer at the width, whole. @param {number} at */
        pointer: at=>(pointerSize === 8 ? Number(raw.getBigUint64(at - base, true))
            : raw.getUint32(at - base, true)),
        /** @param {number} at @param {number} length */
        bytes: (at, length)=>[...memory.subarray(at - base, at - base + length)],
        /** @param {number} to @param {number} from @param {number} length */
        copy: (to, from, length)=>memory.copyWithin(to - base, from - base, from - base + length),
        /** @param {number} at @param {number} length */
        clear: (at, length)=>memory.fill(0, at - base, at - base + length),
    };
    /** @param {number} address */
    const wideText = address=>{
        let out = '';
        for (let at = address; view.getUint16(at, true) !== 0; at += 2)
        {
            out += String.fromCharCode(view.getUint16(at, true));
        }
        return out;
    };
    /** @param {number} address */
    const text = address=>{
        let out = '';
        for (let at = address; view.getUint8(at) !== 0; at++)
        {
            out += String.fromCharCode(view.getUint8(at));
        }
        return out;
    };
    return { base, view, fns, wideText, text, freed };
}

testAtWidths('GetAdaptersAddresses lists the adapter, then the loopback, as a linked list',
    pointerSize=>{
        const { base, view, fns, wideText, text } = wide(0x0a560001, pointerSize);
        const A = ADAPTER_ADDRESSES.at(pointerSize);
        const U = UNICAST.at(pointerSize);
        const P = PREFIX.at(pointerSize);
        const size = base + SIZE;
        view.setUint32(size, 0, true);
        assert.equal(fns.GetAdaptersAddresses.handler([0, 0x10, 0, 0, size]), 111);
        const needed = view.getUint32(size, true);
        assert.equal(A.SIZE, pointerSize === 8 ? 448 : 376, 'IP_ADAPTER_ADDRESSES_LH at the width');
        assert.ok(needed > 2 * A.SIZE);
        const list = base + 0x1000;
        assert.equal(fns.GetAdaptersAddresses.handler([0, 0x10, 0, list, size]), 0);

        assert.equal(view.getUint32(list + A.Length, true), A.SIZE);
        assert.equal(view.getUint32(list + A.IfIndex, true), 1);
        assert.match(text(view.pointer(list + A.AdapterName)), /^\{[0-9A-F-]+\}$/);
        assert.equal(wideText(view.pointer(list + A.FriendlyName)), 'Ethernet');
        assert.equal(wideText(view.pointer(list + A.Description)), 'Ethernet Adapter');
        assert.equal(wideText(view.pointer(list + A.DnsSuffix)), '');
        assert.equal(view.getUint32(list + A.PhysicalAddressLength, true), 6);
        assert.deepEqual(view.bytes(list + A.PhysicalAddress, 6), HARDWARE_ADDRESS);
        assert.equal(view.getUint32(list + A.IfType, true), 6);
        assert.equal(view.getUint32(list + A.OperStatus, true), 1, 'IfOperStatusUp');
        assert.ok(view.getUint32(list + A.Flags, true) & 0x80, 'IPv4 enabled');
        assert.equal(view.getBigUint64(list + A.Luid, true), (6n << 48n) | (1n << 24n));
        assert.equal(view.getBigUint64(list + A.TransmitLinkSpeed, true), 1000000000n);

        const unicast = view.pointer(list + A.FirstUnicastAddress);
        assert.equal(view.getUint32(unicast, true), U.SIZE);
        assert.equal(view.getUint32(unicast + U.Address + pointerSize, true), 16);
        // SOCKET_ADDRESS: the sockaddr's address, then its length.
        const sockaddr = view.pointer(unicast + U.Address);
        assert.equal(view.getUint16(sockaddr, true), 2, 'AF_INET');
        assert.equal(view.getUint32(sockaddr + 4, false), 0x0a560001, 'the address, network order');
        assert.equal(view.getUint8(unicast + U.OnLinkPrefixLength), 24);

        /** @type {[number, number][]} */
        const prefixes = [];
        for (let at = view.pointer(list + A.FirstPrefix); at !== 0; at = view.pointer(at + P.Next))
        {
            prefixes.push([view.getUint32(view.pointer(at + P.Address) + 4, false),
                view.getUint32(at + P.PrefixLength, true)]);
        }
        assert.deepEqual(prefixes, [[0x0a560000, 24], [0x0a560001, 32], [0x0a5600ff, 32]]);

        const loopback = view.pointer(list + A.Next);
        assert.ok(loopback > list && loopback < list + needed, 'the next one, whole');
        assert.equal(view.getUint32(loopback + A.IfType, true), 24);
        assert.equal(wideText(view.pointer(loopback + A.FriendlyName)),
            'Loopback Pseudo-Interface 1');
        const loopbackAddress = view.pointer(loopback + A.FirstUnicastAddress);
        assert.equal(view.getUint32(view.pointer(loopbackAddress + U.Address) + 4, false),
            0x7f000001);
        assert.equal(view.pointer(loopback + A.Next), 0, 'the end of the list');

        assert.equal(fns.GetAdaptersAddresses.handler([23, 0, 0, list, size]), 232,
            'no IPv6 stack: ERROR_NO_DATA');
        assert.equal(fns.GetAdaptersAddresses.handler([0, 0, 4, list, size]), 87, 'Reserved');
        assert.equal(fns.GetAdaptersAddresses.handler([0, 1, 0, list, size]), 0);
        assert.equal(view.pointer(list + A.FirstUnicastAddress), 0, 'GAA_FLAG_SKIP_UNICAST');
    });

testAtWidths('GetAdaptersInfo lays its record out at the width, its pointers whole', pointerSize=>{
    const { base, view, fns, text } = wide(0xc0a80105, pointerSize);
    const I = ADAPTER_INFO.at(pointerSize);
    assert.equal(I.SIZE, pointerSize === 8 ? 704 : 640);
    const info = base + INFO;
    view.setUint32(base + SIZE, I.SIZE, true);
    assert.equal(fns.GetAdaptersInfo.handler([info, base + SIZE]), 0);
    assert.equal(view.pointer(info + I.Next), 0, 'the only one');
    assert.equal(view.getUint32(info + I.Index, true), 1);
    assert.equal(view.getUint32(info + I.Type, true), 6, 'Ethernet');
    assert.equal(view.pointer(info + I.CurrentIpAddress), info + I.IpAddressList);
    const { IpAddress } = INFO_STRING.at(pointerSize);
    assert.equal(text(info + I.IpAddressList + IpAddress), '192.168.1.5');
});

test('without a network the adapter is down and has no address', ()=>{
    const { view, fns } = wide(0x7f000001);
    view.setUint32(SIZE, 0x2000, true);
    assert.equal(fns.GetAdaptersAddresses.handler([0, 0, 0, 0x1000, SIZE]), 0);
    assert.equal(view.getUint32(0x1000 + ADAPTER_ADDRESSES.at(4).OperStatus, true), 2);
    assert.equal(view.getUint32(0x1000 + ADAPTER_ADDRESSES.at(4).FirstUnicastAddress, true), 0);
    view.setUint32(0x10, 0x08080808, true);
    assert.equal(fns.GetBestInterface.handler([0x08080808, 0x10]), 1231, 'no route');
    assert.equal(fns.GetBestInterface.handler([0x0100007f, 0x10]), 0);
    assert.equal(view.getUint32(0x10, true), 2, 'the loopback');
});

test('the Vista interface rows, by LUID or index, alone and as a table', ()=>{
    const { view, fns, wideText, freed } = wide(0x0a560001);
    const row = 0x1000;
    view.setUint32(row + IF_ROW2.INDEX, 1, true);
    assert.equal(fns.GetIfEntry2.handler([row]), 0);
    assert.equal(wideText(row + IF_ROW2.ALIAS), 'Ethernet');
    assert.equal(view.getUint32(row + IF_ROW2.TYPE, true), 6);
    assert.equal(view.getUint32(row + IF_ROW2.MTU, true), 1500);
    assert.equal(view.getUint32(row + IF_ROW2.OPER_STATUS, true), 1);
    assert.equal(view.getUint32(row + IF_ROW2.PHYS_ADDR_LEN, true), 6);
    assert.equal(view.getBigUint64(row + IF_ROW2.TRANSMIT_SPEED, true), 1000000000n);
    const luid = view.getBigUint64(row, true);

    view.clear(row, IF_ROW2.SIZE);
    view.setBigUint64(row, (24n << 48n) | (2n << 24n), true);
    assert.equal(fns.GetIfEntry2.handler([row]), 0, 'by LUID');
    assert.equal(view.getUint32(row + IF_ROW2.INDEX, true), 2);
    view.setBigUint64(row, 0n, true);
    view.setUint32(row + IF_ROW2.INDEX, 9, true);
    assert.equal(fns.GetIfEntry2.handler([row]), 2, 'ERROR_FILE_NOT_FOUND');

    assert.equal(fns.GetIfTable2.handler([0x20]), 0);
    const table = view.getUint32(0x20, true);
    assert.equal(view.getUint32(table, true), 2);
    assert.equal(view.getBigUint64(table + 8, true), luid);
    assert.equal(view.getUint32(table + 8 + IF_ROW2.SIZE + IF_ROW2.TYPE, true), 24);
    fns.FreeMibTable.handler([table]);
    assert.deepEqual(freed, [table]);

    // The adapter's GUID, as GetAdaptersAddresses names it, to its LUID.
    view.copy(0x40, 0x1000 + IF_ROW2.GUID, 16);
    view.setUint32(row + IF_ROW2.INDEX, 1, true);
    fns.GetIfEntry2.handler([row]);
    view.copy(0x40, row + IF_ROW2.GUID, 16);
    assert.equal(fns.ConvertInterfaceGuidToLuid.handler([0x40, 0x60]), 0);
    assert.equal(view.getBigUint64(0x60, true), luid);
    view.setUint8(0x40, view.getUint8(0x40) ^ 1);
    assert.equal(fns.ConvertInterfaceGuidToLuid.handler([0x40, 0x60]), 87);
});

test('a connection table with no rows; changes never come; DHCP cannot be asked', ()=>{
    const { view, fns } = wide(0x0a560001);
    view.setUint32(SIZE, 0, true);
    assert.equal(fns.GetExtendedTcpTable.handler([0, SIZE, 1, 2, 5, 0]), 122);
    assert.equal(view.getUint32(SIZE, true), 4);
    view.setUint32(0x100, 0xffffffff, true);
    assert.equal(fns.GetExtendedTcpTable.handler([0x100, SIZE, 1, 2, 5, 0]), 0);
    assert.equal(view.getUint32(0x100, true), 0, 'dwNumEntries');
    assert.equal(fns.GetExtendedTcpTable.handler([0x100, SIZE, 1, 7, 5, 0]), 87, 'family');

    const overlapped = 0x200;
    assert.equal(fns.NotifyAddrChange.handler([0x30, overlapped]), 997, 'ERROR_IO_PENDING');
    assert.equal(fns.CancelIPChangeNotify.handler([overlapped]), 1);
    assert.equal(fns.CancelIPChangeNotify.handler([overlapped]), 0, 'only once');
    assert.ok(fns.NotifyAddrChange.handler([0, 0]) instanceof Promise, 'a blocking call waits');

    view.setUint32(0x300, 1, true);
    assert.equal(fns.IpRenewAddress.handler([0x300]), 50);
    view.setUint32(0x300, 7, true);
    assert.equal(fns.IpReleaseAddress.handler([0x300]), 87);
});

test('GetIpAddrTable lists the adapter\'s address and the loopback\'s, in order when asked', ()=>{
    const { view, fns } = machine(0xc0a80105);
    view.setUint32(SIZE, 0, true);
    assert.equal(fns.GetIpAddrTable.handler([0, SIZE, 1]), 122, 'ERROR_INSUFFICIENT_BUFFER');
    assert.equal(view.getUint32(SIZE, true), 4 + 2 * 24);
    assert.equal(fns.GetIpAddrTable.handler([INFO, SIZE, 1]), 0);
    assert.equal(view.getUint32(INFO, true), 2);
    // In network order, the loopback (127.0.0.1) before 192.168.1.5.
    assert.equal(view.getUint32(INFO + 4, false), 0x7f000001);
    assert.equal(view.getUint32(INFO + 4 + 8, false), 0xff000000, 'its mask');
    assert.equal(view.getUint32(INFO + 28, false), 0xc0a80105);
    assert.equal(view.getUint16(INFO + 28 + 22, true), 1, 'MIB_IPADDR_PRIMARY');
    assert.equal(fns.GetIpAddrTable.handler([INFO, 0, 0]), 87, 'no size at all');
    const offline = machine();
    offline.view.setUint32(SIZE, 0x100, true);
    assert.equal(offline.fns.GetIpAddrTable.handler([INFO, SIZE, 0]), 0);
    assert.equal(offline.view.getUint32(INFO, true), 1, 'with no network, the loopback alone');
});

test('a 64-bit process\'s address-change request is cancelled through its wider OVERLAPPED', ()=>{
    // hEvent lies 24 bytes in, after two eight-byte words and the offsets:
    // read at 16 the event was the file position and never set.
    const memory = new Uint8Array(0x1000);
    const view = new DataView(memory.buffer);
    /** @type {number[]} */
    const signalled = [];
    const fns = createIphlpapiFunctions({
        guest: guestOver(memory, 8),
        openEvent: ()=>0x44,
        signalEvent: handle=>signalled.push(handle),
    });
    const overlapped = 0x200;
    memory.fill(0xee, overlapped, overlapped + 32);
    view.setUint32(overlapped + 16, 0x1234, true);
    view.setBigUint64(overlapped + 24, 0x58n, true);
    memory.fill(0xee, 0x30, 0x38);
    assert.equal(fns.NotifyAddrChange.handler([0x30, overlapped]), 997, 'ERROR_IO_PENDING');
    assert.equal(view.getBigUint64(0x30, true), 0x44n, 'the handle whole');
    assert.equal(view.getBigUint64(overlapped, true), 0x103n, 'STATUS_PENDING');
    assert.equal(fns.CancelIPChangeNotify.handler([overlapped]), 1);
    assert.equal(view.getBigUint64(overlapped, true), 0xc0000120n, 'STATUS_CANCELLED');
    assert.equal(view.getBigUint64(overlapped + 8, true), 0n);
    assert.equal(view.getUint32(overlapped + 16, true), 0x1234, 'the offset is not the event');
    assert.ok(signalled.includes(0x58), 'hEvent, 24 bytes in');
});
