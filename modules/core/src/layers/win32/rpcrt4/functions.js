/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * rpcrt4: UUIDs, and the runtime a MIDL `-Os` proxy/stub DLL calls
 * (`runtime.js`), which is how an interface that no type library describes
 * crosses to another process.
 */

import { GUID_SIZE, formatGuid, parseGuid } from '../../../system/guid.js';
import { createMidl } from './midl.js';
import { createRuntime } from './runtime.js';

/** The RPC statuses. */
const RPC_S_OK = 0;
const RPC_S_OUT_OF_MEMORY = 14;
const RPC_S_INVALID_STRING_UUID = 1705;

/** A UUID's string form is 36 characters, without braces. */
const UUID_STRING_LENGTH = 36;

/**
 * @typedef {Object} RpcHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {((api: string, detail: string) => void) | undefined} [divergence]
 * @property {(bytes: number) => number} allocate
 *           Where a string the library hands out lives, freed by RpcStringFree.
 * @property {(address: number) => void} free
 * @property {Omit<import('./runtime.js').RuntimeHost, 'guest' | 'allocate' | 'free'
 *     | 'divergence'>} [runtime]
 *           What the proxy/stub runtime needs besides memory: calls into the
 *           guest, raising on the calling thread, the registry and ole32's
 *           marshaler. Absent, a proxy/stub DLL's entry points are not bound.
 * @property {Omit<import('./midl.js').MidlHost, 'guest' | 'allocate' | 'free'
 *     | 'divergence'>} [midl]
 *           What serving and calling an interface of MIDL's generated stubs
 *           needs besides memory: the run's table to find a server by its
 *           endpoint in, calls into the guest and raising on the calling
 *           thread. Absent, those entry points are not bound.
 */

/**
 * @param {RpcHost} host
 */
export function createRpcFunctions(host){
    const { guest } = host;
    const report = host.divergence ?? (()=>{});

    /**
     * UuidFromString once the string is read; NULL is the nil UUID.
     * @param {string | null} spelled @param {number} out
     */
    const uuidFromString = (spelled, out)=>{
        if (spelled === null)
        {
            guest.fill(out, 0, GUID_SIZE);
            return RPC_S_OK;
        }
        const bytes = spelled.length === UUID_STRING_LENGTH ? parseGuid(`{${spelled}}`) : null;
        if (bytes === null)
        {
            return RPC_S_INVALID_STRING_UUID;
        }
        guest.setBytes(out, bytes);
        return RPC_S_OK;
    };

    /**
     * UuidFromString in either width: read no further than a UUID reaches,
     * so a longer one (COM's, braces and all) is not one.
     * @param {number} text @param {number} out @param {boolean} wide
     */
    const uuidFromText = (text, out, wide)=>{
        if (text === 0)
        {
            return uuidFromString(null, out);
        }
        let spelled;
        try
        {
            spelled = guest.text(text, wide, (UUID_STRING_LENGTH + 1) * (wide ? 2 : 1));
        }
        catch {
            return RPC_S_INVALID_STRING_UUID;
        }
        return uuidFromString(spelled, out);
    };

    /**
     * UuidToString's work in either width; the string's pointer is written
     * whole into the RPC_CSTR or RPC_WSTR out.
     * @param {number} uuid @param {number} out @param {boolean} wide
     */
    const uuidToString = (uuid, out, wide)=>{
        const spelled = uuid === 0 ? formatGuid(new Uint8Array(GUID_SIZE)) : guest.guid(uuid);
        const text = spelled.slice(1, -1).toLowerCase();
        const at = host.allocate((text.length + 1) * (wide ? 2 : 1));
        if (at === 0)
        {
            return RPC_S_OUT_OF_MEMORY;
        }
        guest.setText(at, text, wide);
        guest.setPtr(out, at);
        return RPC_S_OK;
    };

    /** @param {number} pointer */
    const stringFree = pointer=>{
        if (pointer === 0)
        {
            return RPC_S_OK;
        }
        const held = guest.ptr(pointer);
        if (held !== 0)
        {
            host.free(held);
        }
        guest.setPtr(pointer, 0);
        return RPC_S_OK;
    };

    // The proxy/stub runtime and MIDL's stubs lay a stub message, an RPC
    // message and a proxy out as a 32-bit process does, and read a stub's
    // arguments off a 32-bit stack; in a 64-bit process their entry points
    // are not bound, a missing import the loader names, until they are laid
    // out at the width.
    const narrow = guest.pointerSize === 4;
    /** @type {Partial<ReturnType<typeof createRuntime>>} */
    const runtime = narrow && host.runtime
        ? createRuntime({ ...host.runtime, guest, allocate: host.allocate, free: host.free,
            divergence: detail=>report('rpcrt4', detail) })
        : {};

    /** @type {Partial<ReturnType<typeof createMidl>>} */
    const midl = narrow && host.midl
        ? createMidl({ ...host.midl, guest, allocate: host.allocate, free: host.free,
            divergence: detail=>report('rpcrt4', detail) })
        : {};

    /** The time fields of the last sequential UUID, in 100 ns ticks. */
    let lastTicks = 0n;
    /** The clock sequence and node every sequential UUID of the process carries. */
    const sequenceAndNode = crypto.getRandomValues(new Uint8Array(8));

    return {
        ...runtime,
        ...midl,

        /**
         * RPC_STATUS UuidCreate(UUID *Uuid)
         *
         * A version 4 UUID, the same one CoCreateGuid makes: the two fields a
         * reader inspects say it is random rather than a clock and an
         * address. Data3 is little-endian, so its high byte is the eighth.
         */
        UuidCreate: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([out])=>{
                const bytes = new Uint8Array(GUID_SIZE);
                crypto.getRandomValues(bytes);
                bytes[7] = (bytes[7] & 0x0f) | 0x40;
                bytes[8] = (bytes[8] & 0x3f) | 0x80;
                guest.setBytes(out, bytes);
                return RPC_S_OK;
            },
        },

        /**
         * RPC_STATUS UuidCreateSequential(UUID *Uuid)
         *
         * A version 1 UUID: 100 ns ticks since 1582-10-15 in the time fields,
         * one clock sequence and node for the process -- the node an adapter
         * address the machine reports none of, random, its multicast bit set
         * as RFC 4122 asks of a node that is not an address. The time is later
         * at every call, as the generator RFC 4122 describes keeps it: a
         * program makes hundreds in a millisecond and keys its objects by the
         * time fields alone.
         */
        UuidCreateSequential: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([out])=>{
                const now = BigInt(Date.now()) * 10000n + 0x01b21dd213814000n;
                lastTicks = now > lastTicks ? now : lastTicks + 1n;
                const ticks = lastTicks;
                const bytes = new Uint8Array(GUID_SIZE);
                bytes.set(sequenceAndNode, 8);
                const view = new DataView(bytes.buffer);
                view.setUint32(0, Number(ticks & 0xffffffffn), true);
                view.setUint16(4, Number((ticks >> 32n) & 0xffffn), true);
                view.setUint16(6, Number((ticks >> 48n) & 0x0fffn) | 0x1000, true);
                bytes[8] = (bytes[8] & 0x3f) | 0x80;
                bytes[10] |= 0x01;
                guest.setBytes(out, bytes);
                return RPC_S_OK;
            },
        },

        /**
         * RPC_STATUS UuidFromStringA(RPC_CSTR StringUuid, UUID *Uuid)
         *
         * The string form has no braces, unlike the one COM speaks; a NULL
         * string is the nil UUID. One longer than a UUID's spelling -- COM's,
         * braces and all, which InstallShield hands it -- is not one:
         * RPC_S_INVALID_STRING_UUID, read no further than a UUID reaches.
         */
        UuidFromStringA: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([text, out])=>uuidFromText(text, out, false),
        },

        /** RPC_STATUS UuidFromStringW(RPC_WSTR StringUuid, UUID *Uuid) -- in UTF-16. */
        UuidFromStringW: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([text, out])=>uuidFromText(text, out, true),
        },

        /**
         * RPC_STATUS UuidToStringA(const UUID *Uuid, RPC_CSTR *StringUuid)
         *
         * The braceless spelling UuidFromStringA reads, in lower case, in a
         * string the library allocates; a NULL UUID is the nil one.
         */
        UuidToStringA: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([uuid, out])=>uuidToString(uuid, out, false),
        },

        /** RPC_STATUS UuidToStringW(const UUID *Uuid, RPC_WSTR *StringUuid) -- in UTF-16. */
        UuidToStringW: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([uuid, out])=>uuidToString(uuid, out, true),
        },

        /** RPC_STATUS RpcStringFreeA(RPC_CSTR *String) -- freed, and the pointer cleared. */
        RpcStringFreeA: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([pointer])=>stringFree(pointer),
        },

        /** RPC_STATUS RpcStringFreeW(RPC_WSTR *String) */
        RpcStringFreeW: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([pointer])=>stringFree(pointer),
        },
    };
}
