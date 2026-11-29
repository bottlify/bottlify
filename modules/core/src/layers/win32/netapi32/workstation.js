/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bufferPort } from '../../../system/port.js';
import { struct } from '../../../system/layout.js';

/**
 * netapi32's workstation information and the buffers it is handed in.
 *
 * NetWkstaGetInfo is how a program -- an installer's uninstaller, a runtime
 * checking the system -- learns the machine's name, its workgroup and the
 * version of Windows that really runs: the call answers the system's own
 * version, not the one a compatibility shim gives GetVersionEx. Its answer is
 * one buffer the call allocates, structure and strings together, which the
 * caller hands back with NetApiBufferFree. NetGetJoinInformation answers the
 * same workgroup, in a buffer of its own.
 */

const NERR_SUCCESS = 0;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_BAD_NETPATH = 53;
const ERROR_INVALID_LEVEL = 124;
const ERROR_NOT_ENOUGH_MEMORY = 8;
/** PLATFORM_ID_NT. */
const PLATFORM_ID_NT = 500;
/** The workgroup a machine not joined to a domain is in, as LsaQueryInformationPolicy says. */
const WORKGROUP = 'WORKGROUP';
/** NETSETUP_JOIN_STATUS: in a workgroup, not a domain. */
const NET_SETUP_WORKGROUP_NAME = 2;

/** WKSTA_INFO_100, and 101 and 102, each the one before with a field after. */
const WKSTA_100 = [['platform_id', 'u32'], ['computername', 'ptr'], ['langroup', 'ptr'],
    ['ver_major', 'u32'], ['ver_minor', 'u32']];
const WKSTA_INFO = new Map([[100, struct(/** @type {any} */ (WKSTA_100))],
    [101, struct(/** @type {any} */ ([...WKSTA_100, ['lanroot', 'ptr']]))],
    [102, struct(/** @type {any} */ ([...WKSTA_100, ['lanroot', 'ptr'], ['logged_on_users', 'u32']]))]]);

/**
 * @typedef {Object} WorkstationHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} allocate  guest memory, 0 when there is none
 * @property {(address: number) => void} release
 * @property {string} computerName
 * @property {{ major: number, minor: number }} version  the system's own
 */

/** @param {WorkstationHost} host */
export function createWorkstationFunctions(host){
    const { guest } = host;
    /** The buffers NetApiBufferAllocate and the Get calls handed out, by address, with their sizes. */
    const buffers = new Map();

    /** @param {number} bytes @returns {number} */
    const allocate = bytes=>{
        const at = host.allocate(Math.max(bytes, 1));
        if (at !== 0)
        {
            buffers.set(at, bytes);
        }
        return at;
    };

    /**
     * The name a server is given by, its leading backslashes taken off; empty
     * for none.
     *
     * @param {number} pointer
     */
    const serverName = pointer=>(pointer === 0 ? ''
        : guest.wstr(pointer, 512).replace(/^\\\\/, ''));

    return {
        /** NET_API_STATUS NetApiBufferAllocate(DWORD ByteCount, LPVOID *Buffer) */
        NetApiBufferAllocate: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([bytes, out])=>{
                if (!out)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const at = allocate(bytes >>> 0);
                guest.setPtr(out, at);
                return at === 0 ? ERROR_NOT_ENOUGH_MEMORY : NERR_SUCCESS;
            },
        },

        /** NET_API_STATUS NetApiBufferFree(LPVOID Buffer): NULL is nothing to free. */
        NetApiBufferFree: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([buffer])=>{
                const at = buffer;
                if (at !== 0 && buffers.delete(at))
                {
                    host.release(at);
                }
                return NERR_SUCCESS;
            },
        },

        /** NET_API_STATUS NetApiBufferSize(LPVOID Buffer, LPDWORD ByteCount) */
        NetApiBufferSize: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([buffer, out])=>{
                const size = buffers.get(buffer);
                if (size === undefined || !out)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                guest.set32(out, size);
                return NERR_SUCCESS;
            },
        },

        /**
         * NET_API_STATUS NetGetJoinInformation(LPCWSTR lpServer, LPWSTR *lpNameBuffer,
         *   PNETSETUP_JOIN_STATUS BufferType)
         *
         * This machine is joined to no domain: it is in its workgroup, whose
         * name comes back in a buffer the caller frees with NetApiBufferFree.
         * Another machine is not on any network here.
         */
        NetGetJoinInformation: {
            argBytes: 12,
            /** @param {number[]} args */
            handler: ([server, out, status])=>{
                if (!out || !status)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const name = serverName(server);
                if (name !== '' && name.toUpperCase() !== host.computerName.toUpperCase())
                {
                    return ERROR_BAD_NETPATH;
                }
                const size = (WORKGROUP.length + 1) * 2;
                const at = allocate(size);
                if (at === 0)
                {
                    guest.setPtr(out, 0);
                    return ERROR_NOT_ENOUGH_MEMORY;
                }
                guest.writeWide(at, WORKGROUP);
                guest.setPtr(out, at);
                guest.set32(status, NET_SETUP_WORKGROUP_NAME);
                return NERR_SUCCESS;
            },
        },

        /**
         * NET_API_STATUS NetWkstaGetInfo(LMSTR servername, DWORD level, LPBYTE *bufptr)
         *
         * Levels 100, 101 and 102 of this machine: WKSTA_INFO_100's platform,
         * name, workgroup and version, 101's LAN root (none) after them, 102's
         * count of users logged on (the one) after that; the strings follow the
         * structure in the same buffer. Another machine is not on any network
         * here. Level 502 asks for an administrator's view and is refused.
         */
        NetWkstaGetInfo: {
            argBytes: 12,
            /** @param {number[]} args */
            handler: ([server, level, out])=>{
                if (!out)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const name = serverName(server);
                if (name !== '' && name.toUpperCase() !== host.computerName.toUpperCase())
                {
                    return ERROR_BAD_NETPATH;
                }
                const info = WKSTA_INFO.get(level)?.at(guest.pointerSize);
                if (!info)
                {
                    return ERROR_INVALID_LEVEL;
                }
                const strings = [host.computerName, WORKGROUP, ...level >= 101 ? [''] : []];
                const head = info.SIZE;
                const size = head + strings.reduce((sum, text)=>sum + (text.length + 1) * 2, 0);
                const at = allocate(size);
                if (at === 0)
                {
                    guest.setPtr(out, 0);
                    return ERROR_NOT_ENOUGH_MEMORY;
                }
                let place = at + head;
                const [computer, group, root] = strings.map(text=>{
                    const here = place;
                    guest.writeWide(here, text);
                    place += (text.length + 1) * 2;
                    return here;
                });
                const record = new Uint8Array(head);
                const fields = bufferPort(record, guest.pointerSize);
                fields.set32(info.platform_id, PLATFORM_ID_NT);
                fields.setPtr(info.computername, computer);
                fields.setPtr(info.langroup, group);
                fields.set32(info.ver_major, host.version.major);
                fields.set32(info.ver_minor, host.version.minor);
                if (level >= 101)
                {
                    fields.setPtr(info.lanroot, root);
                }
                if (level === 102)
                {
                    fields.set32(info.logged_on_users, 1);
                }
                guest.setBytes(at, record);
                guest.setPtr(out, at);
                return NERR_SUCCESS;
            },
        },
    };
}
