/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { utf16z } from '../common/utf16.js';
import { signed } from '../../../system/signature.js';

/**
 * powrprof and pdh — the power-scheme library and the performance-counter
 * library, as a machine answers them that has one power scheme and publishes
 * no counters.
 *
 * A game imports both to raise the processor's scheme while it runs and to
 * show its own processor load; a library that does not load stops the
 * program before its first line. The scheme library reports scheme 0 active
 * and the processor's speed, and keeps no processor policy to read or write
 * -- the answer Windows since Vista gives for the XP-era policy calls. The
 * counter library opens a query and finds no object behind any counter path,
 * so a program that asks for a load learns there is none to read.
 */

const STATUS_SUCCESS = 0;
const STATUS_BUFFER_TOO_SMALL = 0xc0000023;
const STATUS_NOT_IMPLEMENTED = 0xc0000002;

const ERROR_SUCCESS = 0;
const ERROR_NOT_SUPPORTED = 50;

/** POWER_INFORMATION_LEVEL's ProcessorInformation. */
const PROCESSOR_INFORMATION = 11;
/** PROCESSOR_POWER_INFORMATION: six ULONGs. */
const PROCESSOR_POWER_INFORMATION_SIZE = 24;

const PDH_INVALID_ARGUMENT = 0xc0000bbd;
const PDH_INVALID_HANDLE = 0xc0000bbc;
const PDH_CSTATUS_NO_OBJECT = 0xc0000bb8;
const PDH_NO_DATA = 0x800007d5;

/**
 * @typedef {Object} PowerHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} setLastError
 * @property {number} processors  How many processors the process is told of.
 * @property {number} mhz  Their speed, as the registry's `~MHz` says it.
 * @property {(bytes: number) => number} [localAlloc]  LPTR memory the caller LocalFrees
 */

/** The Balanced scheme's GUID, {381b4222-f694-41f0-9685-ff5bb260df2e}, as its bytes. */
const BALANCED = Uint8Array.of(0x22, 0x42, 0x1b, 0x38, 0x94, 0xf6, 0xf0, 0x41,
    0x96, 0x85, 0xff, 0x5b, 0xb2, 0x60, 0xdf, 0x2e);
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_MORE_DATA = 234;
const ERROR_NO_MORE_ITEMS = 259;
/** POWER_DATA_ACCESSOR's enumerations: schemes, subgroups, settings. */
const ACCESS_SCHEME = 16;
const ACCESS_SUBGROUP = 17;
const ACCESS_INDIVIDUAL_SETTING = 18;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_NOT_ENOUGH_MEMORY = 8;
/** POWER_PLATFORM_ROLE's PlatformRoleDesktop. */
const PLATFORM_ROLE_DESKTOP = 1;

/** @param {PowerHost} host */
export function createPowrprofFunctions(host){
    const { guest } = host;
    /** A policy call this machine has no policy for: FALSE, as Vista on answers it. */
    const noPolicy = (/** @type {number} */ argBytes)=>({
        argBytes,
        /** @type {(args: number[]) => number} */
        handler: ()=>{
            host.setLastError(ERROR_NOT_SUPPORTED);
            return 0;
        },
    });

    /**
     * Bytes into a caller's buffer of the size it says: no buffer asks the
     * size, one too small is ERROR_MORE_DATA, and the size taken is written.
     *
     * @param {Uint8Array} bytes @param {number} buffer @param {number} size
     */
    const answerBytes = (bytes, buffer, size)=>{
        const room = guest.u32(size);
        guest.set32(size, bytes.length);
        if (!buffer)
        {
            return ERROR_SUCCESS;
        }
        if (room < bytes.length)
        {
            return ERROR_MORE_DATA;
        }
        guest.setBytes(buffer, bytes);
        return ERROR_SUCCESS;
    };

    return {
        /** A desktop. */
        PowerDeterminePlatformRoleEx: {
            sig: 'POWER_PLATFORM_ROLE PowerDeterminePlatformRoleEx(ULONG Version)',
            handler: ()=>PLATFORM_ROLE_DESKTOP,
        },
        PowerDeterminePlatformRole: { argBytes: 0, handler: ()=>PLATFORM_ROLE_DESKTOP },

        /** Balanced, the one scheme, in a block the caller LocalFrees. */
        PowerGetActiveScheme: {
            sig: 'DWORD PowerGetActiveScheme(HKEY UserRootPowerKey, GUID **ActivePolicyGuid)',
            /** @param {number[]} args */
            handler: ([, out])=>{
                if (!out)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const block = host.localAlloc?.(16) ?? 0;
                if (block === 0)
                {
                    return ERROR_NOT_ENOUGH_MEMORY;
                }
                guest.setBytes(block, BALANCED);
                guest.setPtr(out, block);
                return ERROR_SUCCESS;
            },
        },

        /**
         * DWORD PowerReadACValue(HKEY, const GUID *Scheme, const GUID *SubGroup,
         *     const GUID *Setting, PULONG Type, LPBYTE Buffer, LPDWORD BufferSize),
         *     PowerReadDCValue alike
         *
         * The scheme keeps no settings to read: ERROR_FILE_NOT_FOUND, as for a
         * setting the scheme does not have.
         */
        PowerReadACValue: {
            sig: 'DWORD PowerReadACValue(HKEY, const GUID *Scheme, '
                + 'const GUID *SubGroup, const GUID *Setting, PULONG Type, '
                + 'LPBYTE Buffer, LPDWORD BufferSize)',
            handler: ()=>ERROR_FILE_NOT_FOUND,
        },
        PowerReadDCValue: { argBytes: 28, handler: ()=>ERROR_FILE_NOT_FOUND },

        /**
         * The schemes are Balanced alone; it has no subgroups or settings,
         * as PowerReadACValue finds none. No buffer asks the size; a buffer
         * too small is ERROR_MORE_DATA with the size written.
         */
        PowerEnumerate: {
            sig: 'DWORD PowerEnumerate(HKEY RootPowerKey, const GUID *SchemeGuid, '
                + 'const GUID *SubGroupOfPowerSettingsGuid, POWER_DATA_ACCESSOR AccessFlags, '
                + 'ULONG Index, UCHAR *Buffer, DWORD *BufferSize)',
            /** @param {number[]} args */
            handler: ([, , , access, index, buffer, size])=>{
                if (!size || ![ACCESS_SCHEME, ACCESS_SUBGROUP,
                    ACCESS_INDIVIDUAL_SETTING].includes(access))
                {
                    return ERROR_INVALID_PARAMETER;
                }
                if (access !== ACCESS_SCHEME || (index >>> 0) !== 0)
                {
                    return ERROR_NO_MORE_ITEMS;
                }
                return answerBytes(BALANCED, buffer, size);
            },
        },

        /**
         * "Balanced" for the scheme, as a wide string with its terminator;
         * any other scheme, and every subgroup and setting, is not there.
         */
        PowerReadFriendlyName: {
            sig: 'DWORD PowerReadFriendlyName(HKEY RootPowerKey, const GUID *SchemeGuid, '
                + 'const GUID *SubGroupOfPowerSettingsGuid, const GUID *PowerSettingGuid, '
                + 'PUCHAR Buffer, LPDWORD BufferSize)',
            /** @param {number[]} args */
            handler: ([, scheme, subgroup, setting, buffer, size])=>{
                if (!size || !scheme)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const named = guest.view(scheme, 16);
                if (subgroup !== 0 || setting !== 0
                    || !named.every((byte, at)=>byte === BALANCED[at]))
                {
                    return ERROR_FILE_NOT_FOUND;
                }
                return answerBytes(utf16z('Balanced'), buffer, size);
            },
        },

        /** Scheme 0, the only one. */
        GetActivePwrScheme: {
            sig: 'BOOLEAN GetActivePwrScheme(PUINT puiID)',
            /** @param {number[]} args */
            handler: ([id])=>{
                if (id !== 0)
                {
                    guest.set32(id, 0);
                }
                return 1;
            },
        },

        /** Scheme 0 is active already; any other is not one this machine has. */
        SetActivePwrScheme: {
            sig: 'BOOLEAN SetActivePwrScheme(UINT uiID, PGLOBAL_POWER_POLICY, PPOWER_POLICY)',
            /** @param {number[]} args */
            handler: ([id])=>{
                if ((id >>> 0) === 0)
                {
                    return 1;
                }
                host.setLastError(ERROR_NOT_SUPPORTED);
                return 0;
            },
        },

        ReadProcessorPwrScheme: signed(
            'BOOLEAN ReadProcessorPwrScheme(UINT, '
                + 'PMACHINE_PROCESSOR_POWER_POLICY)',
            noPolicy(8)),
        WriteProcessorPwrScheme: signed(
            'BOOLEAN WriteProcessorPwrScheme(UINT, '
                + 'PMACHINE_PROCESSOR_POWER_POLICY)',
            noPolicy(8)),
        ReadPwrScheme: signed('BOOLEAN ReadPwrScheme(UINT uiID, PPOWER_POLICY)', noPolicy(8)),
        WritePwrScheme: signed(
            'BOOLEAN WritePwrScheme(PUINT puiID, LPWSTR lpszName, '
                + 'LPWSTR lpszDescription, PPOWER_POLICY)',
            noPolicy(16)),
        DeletePwrScheme: signed('BOOLEAN DeletePwrScheme(UINT uiID)', noPolicy(4)),
        /** No XP-era policy to hand the callback. */
        EnumPwrSchemes: signed('BOOLEAN EnumPwrSchemes(PWRSCHEMESENUMPROC, LPARAM)', noPolicy(8)),
        /** No scheme here takes a write. */
        CanUserWritePwrScheme: { sig: 'BOOLEAN CanUserWritePwrScheme(void)', handler: ()=>0 },

        /** Balanced is active already; any other is not a scheme this machine has. */
        PowerSetActiveScheme: {
            sig: 'DWORD PowerSetActiveScheme(HKEY UserRootPowerKey, const GUID *SchemeGuid)',
            /** @param {number[]} args */
            handler: ([, scheme])=>{
                if (!scheme)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const asked = guest.view(scheme, 16);
                return asked.every((byte, at)=>byte === BALANCED[at]) ? ERROR_SUCCESS
                    : ERROR_FILE_NOT_FOUND;
            },
        },

        /**
         * ProcessorInformation: one PROCESSOR_POWER_INFORMATION a processor,
         * each at its full speed and never idle. Other levels are not answered.
         */
        CallNtPowerInformation: {
            sig: 'NTSTATUS CallNtPowerInformation(POWER_INFORMATION_LEVEL InformationLevel, '
                + 'PVOID InputBuffer, ULONG InputBufferLength, PVOID OutputBuffer, '
                + 'ULONG OutputBufferLength)',
            /** @param {number[]} args */
            handler: ([level, , , output, outputLength])=>{
                if (level !== PROCESSOR_INFORMATION)
                {
                    return STATUS_NOT_IMPLEMENTED;
                }
                const size = host.processors * PROCESSOR_POWER_INFORMATION_SIZE;
                if (!output || (outputLength >>> 0) < size)
                {
                    return STATUS_BUFFER_TOO_SMALL;
                }
                const bytes = new Uint8Array(size);
                const view = new DataView(bytes.buffer);
                for (let number = 0; number < host.processors; number++)
                {
                    const at = number * PROCESSOR_POWER_INFORMATION_SIZE;
                    view.setUint32(at, number, true);
                    view.setUint32(at + 4, host.mhz, true);
                    view.setUint32(at + 8, host.mhz, true);
                    view.setUint32(at + 12, host.mhz, true);
                }
                guest.setBytes(output, bytes);
                return STATUS_SUCCESS;
            },
        },
    };
}

/** @param {{ guest: import('../common/guest.js').Guest }} host */
export function createPdhFunctions(host){
    /** Queries open, each a handle. */
    const queries = new Set();
    let nextQuery = 0x5100;

    const openQuery = {
        argBytes: 12,
        /** @param {number[]} args */
        handler: ([, , out])=>{
            if (!out)
            {
                return PDH_INVALID_ARGUMENT;
            }
            const query = nextQuery;
            nextQuery += 4;
            queries.add(query);
            host.guest.setPtr(out, query);
            return ERROR_SUCCESS;
        },
    };

    /**
     * PDH_STATUS PdhAddCounter(PDH_HQUERY hQuery, LPCSTR szFullCounterPath,
     *     DWORD_PTR dwUserData, PDH_HCOUNTER *phCounter)
     *
     * No counter path names an object here.
     */
    const addCounter = {
        sig: 'PDH_STATUS PdhAddCounterA(PDH_HQUERY hQuery, LPCSTR szFullCounterPath, '
            + 'DWORD_PTR dwUserData, PDH_HCOUNTER *phCounter)',
        /** @param {number[]} args */
        handler: ([query])=>(queries.has(query >>> 0) ? PDH_CSTATUS_NO_OBJECT : PDH_INVALID_HANDLE),
    };

    return {
        PdhOpenQueryA: signed(
            'PDH_STATUS PdhOpenQueryA(LPCSTR szDataSource, '
                + 'DWORD_PTR dwUserData, PDH_HQUERY *phQuery)',
            openQuery),
        PdhOpenQueryW: signed(
            'PDH_STATUS PdhOpenQueryW(LPCSTR szDataSource, '
                + 'DWORD_PTR dwUserData, PDH_HQUERY *phQuery)',
            openQuery),
        PdhOpenQuery: signed(
            'PDH_STATUS PdhOpenQuery(LPCSTR szDataSource, '
                + 'DWORD_PTR dwUserData, PDH_HQUERY *phQuery)',
            openQuery),
        PdhAddCounterA: addCounter,
        PdhAddCounterW: addCounter,
        PdhAddEnglishCounterA: addCounter,
        PdhAddEnglishCounterW: addCounter,

        /** A query with no counters has none. */
        PdhCollectQueryData: {
            sig: 'PDH_STATUS PdhCollectQueryData(PDH_HQUERY hQuery)',
            /** @param {number[]} args */
            handler: ([query])=>(queries.has(query) ? PDH_NO_DATA
                : PDH_INVALID_HANDLE),
        },

        /** No counter was ever handed out, so no handle is one. */
        PdhGetFormattedCounterValue: {
            sig: 'PDH_STATUS PdhGetFormattedCounterValue(PDH_HCOUNTER hCounter, '
                + 'DWORD dwFormat, LPDWORD lpdwType, '
                + 'PPDH_FMT_COUNTERVALUE pValue)',
            handler: ()=>PDH_INVALID_HANDLE,
        },

        PdhCloseQuery: {
            sig: 'PDH_STATUS PdhCloseQuery(PDH_HQUERY hQuery)',
            /** @param {number[]} args */
            handler: ([query])=>(queries.delete(query) ? ERROR_SUCCESS
                : PDH_INVALID_HANDLE),
        },
    };
}
