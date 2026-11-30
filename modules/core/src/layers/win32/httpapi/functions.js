/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { struct } from '../../../system/layout.js';
import { utf16z } from '../common/utf16.js';

/**
 * httpapi - the HTTP Server API's configuration store, which a setup writes
 * its URL reservations into (the .NET Framework's ServiceModelReg reserves the
 * prefixes WCF listens on).
 *
 * A URL reservation (HttpServiceConfigUrlAclInfo) is kept where Windows keeps
 * it, under `HKLM\SYSTEM\CurrentControlSet\Services\HTTP\Parameters\UrlAclInfo`,
 * one value a prefix holding its security descriptor in SDDL, so a bottle
 * carries what its installation reserved. Nothing listens here, so a
 * reservation only answers queries. The other stores - the IP listen list,
 * the SSL certificates, the timeouts, the cache - are taken and kept nowhere,
 * said once each, and a query of them finds nothing.
 */

const NO_ERROR = 0;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_ALREADY_EXISTS = 183;
const ERROR_NO_MORE_ITEMS = 259;

/** HTTP_INITIALIZE_SERVER and HTTP_INITIALIZE_CONFIG: the only flags there are. */
const HTTP_INITIALIZE_ALL = 0x3;

/** HTTP_SERVICE_CONFIG_ID: the store a call names. */
const URL_ACL_INFO = 2;
const CONFIG_IDS = 7;

/** HTTP_SERVICE_CONFIG_QUERY_TYPE */
const QUERY_EXACT = 0;
const QUERY_NEXT = 1;
/** HTTP_SERVICE_CONFIG_URLACL_SET: the prefix and the descriptor's strings. */
const URLACL_SET = struct([['pUrlPrefix', 'ptr'], ['pStringSecurityDescriptor', 'ptr']]);
/** HTTP_SERVICE_CONFIG_URLACL_QUERY: how it is asked, the prefix, the place. */
const URLACL_QUERY = struct([['QueryDesc', 'u32'], ['pUrlPrefix', 'ptr'], ['dwToken', 'u32']]);

const HKEY_LOCAL_MACHINE = 0x80000002;
const URL_ACL_PATH = 'SYSTEM\\CurrentControlSet\\Services\\HTTP\\Parameters\\UrlAclInfo';
const REG_SZ = 1;

/** A string's length to read, in bytes; longer than any URL prefix or SDDL. */
const MAX_TEXT_BYTES = 0x10000;

/**
 * @typedef {Object} HttpapiHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {ReturnType<typeof import('../advapi32/registry-service.js').createRegistryService>} hive
 * @property {(api: string, detail: string) => void} [divergence]
 */

/** @param {Uint8Array} bytes */
const textOf = bytes=>{
    let text = '';
    for (let at = 0; at + 1 < bytes.length; at += 2)
    {
        const unit = bytes[at] | bytes[at + 1] << 8;
        if (unit === 0)
        {
            break;
        }
        text += String.fromCharCode(unit);
    }
    return text;
};

/** @param {HttpapiHost} host */
export function createHttpapiFunctions(host){
    const { guest } = host;
    const SET = URLACL_SET.at(guest.pointerSize);
    const QUERY = URLACL_QUERY.at(guest.pointerSize);

    /** The stores this machine takes and keeps nowhere, each said once. */
    const said = new Set();
    /** @param {string} api @param {number} id */
    const keptNowhere = (api, id)=>{
        if (!said.has(id))
        {
            said.add(id);
            host.divergence?.(api, `HTTP service configuration ${id} is taken and kept nowhere`);
        }
    };

    /** The reservations' key, made when it is to be written. @param {boolean} make */
    const reservations = make=>{
        const root = /** @type {number} */ (host.hive.root(HKEY_LOCAL_MACHINE));
        return make ? host.hive.create(root, URL_ACL_PATH).key : host.hive.open(root, URL_ACL_PATH);
    };
    /** Every reservation, in the order it was made. */
    const reserved = ()=>{
        const key = reservations(false);
        return key === null ? [] : host.hive.values(key).map(value=>({ url: value.name,
            sddl: textOf(value.data) }));
    };
    /** @param {string} url */
    const find = url=>reserved().find(one=>one.url.toLowerCase() === url.toLowerCase()) ?? null;

    /** The prefix and descriptor a URL ACL call is given, or null for a bad record. */
    const urlAclSet = (/** @type {number} */ record, /** @type {number} */ length)=>{
        if (!record || length < SET.SIZE)
        {
            return null;
        }
        const url = guest.optionalText(guest.ptr(record + SET.pUrlPrefix), true, MAX_TEXT_BYTES);
        return url === null || url === '' ? null
            : { url, sddl: guest.optionalText(
                guest.ptr(record + SET.pStringSecurityDescriptor), true, MAX_TEXT_BYTES) };
    };

    return {
        /**
         * ULONG HttpInitialize(HTTPAPI_VERSION Version, ULONG Flags, PVOID pReserved)
         *
         * The version is two USHORTs passed by value: 1.0 or 2.0.
         */
        HttpInitialize: {
            argBytes: 12,
            /** @param {number[]} args */
            handler: ([version, flags, spare])=>{
                const major = version & 0xffff;
                if ((major !== 1 && major !== 2) || (version >>> 16) !== 0
                    || (flags & ~HTTP_INITIALIZE_ALL) !== 0 || flags === 0
                    || spare !== 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                return NO_ERROR;
            },
        },

        /** ULONG HttpTerminate(ULONG Flags, PVOID pReserved) */
        HttpTerminate: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([flags, spare])=>((flags & ~HTTP_INITIALIZE_ALL) !== 0 || flags === 0
                || spare !== 0 ? ERROR_INVALID_PARAMETER : NO_ERROR),
        },

        /**
         * ULONG HttpSetServiceConfiguration(HANDLE ServiceHandle,
         *   HTTP_SERVICE_CONFIG_ID ConfigId, PVOID pConfigInformation,
         *   ULONG ConfigInformationLength, LPOVERLAPPED pOverlapped)
         *
         * A URL reservation made: a prefix already reserved is ERROR_ALREADY_EXISTS.
         */
        HttpSetServiceConfiguration: {
            argBytes: 20,
            /** @param {number[]} args */
            handler: ([, id, record, length])=>{
                if ((id >>> 0) >= CONFIG_IDS || !record || (length >>> 0) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                if ((id >>> 0) !== URL_ACL_INFO)
                {
                    keptNowhere('HttpSetServiceConfiguration', id >>> 0);
                    return NO_ERROR;
                }
                const set = urlAclSet(record, length >>> 0);
                if (!set || !set.sddl)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                if (find(set.url))
                {
                    return ERROR_ALREADY_EXISTS;
                }
                host.hive.setValue(/** @type {number} */ (reservations(true)), set.url, REG_SZ,
                    utf16z(set.sddl));
                return NO_ERROR;
            },
        },

        /**
         * ULONG HttpDeleteServiceConfiguration(HANDLE, HTTP_SERVICE_CONFIG_ID,
         *   PVOID pConfigInformation, ULONG ConfigInformationLength, LPOVERLAPPED)
         *
         * A URL reservation taken off: one not made is ERROR_FILE_NOT_FOUND.
         */
        HttpDeleteServiceConfiguration: {
            argBytes: 20,
            /** @param {number[]} args */
            handler: ([, id, record, length])=>{
                if ((id >>> 0) >= CONFIG_IDS || !record || (length >>> 0) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                if ((id >>> 0) !== URL_ACL_INFO)
                {
                    keptNowhere('HttpDeleteServiceConfiguration', id >>> 0);
                    return ERROR_FILE_NOT_FOUND;
                }
                const set = urlAclSet(record, length >>> 0);
                if (!set)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const found = find(set.url);
                const key = reservations(false);
                if (!found || key === null)
                {
                    return ERROR_FILE_NOT_FOUND;
                }
                host.hive.deleteValue(key, found.url);
                return NO_ERROR;
            },
        },

        /**
         * ULONG HttpQueryServiceConfiguration(HANDLE, HTTP_SERVICE_CONFIG_ID,
         *   PVOID pInput, ULONG InputLength, PVOID pOutput, ULONG OutputLength,
         *   PULONG pReturnLength, LPOVERLAPPED)
         *
         * A URL reservation by its prefix (HttpServiceConfigQueryExact) or by
         * its place among them (HttpServiceConfigQueryNext, dwToken), written
         * as an HTTP_SERVICE_CONFIG_URLACL_SET with its two strings after it;
         * a buffer too small is ERROR_INSUFFICIENT_BUFFER with the size wanted.
         */
        HttpQueryServiceConfiguration: {
            argBytes: 32,
            /** @param {number[]} args */
            handler: ([, id, input, inputLength, output, outputLength, returned])=>{
                if ((id >>> 0) >= CONFIG_IDS || !input
                    || (inputLength >>> 0) < 4)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const type = guest.u32(input + QUERY.QueryDesc);
                if ((id >>> 0) !== URL_ACL_INFO)
                {
                    keptNowhere('HttpQueryServiceConfiguration', id >>> 0);
                    return type === QUERY_NEXT ? ERROR_NO_MORE_ITEMS : ERROR_FILE_NOT_FOUND;
                }
                if ((inputLength >>> 0) < QUERY.SIZE
                    || (type !== QUERY_EXACT && type !== QUERY_NEXT))
                {
                    return ERROR_INVALID_PARAMETER;
                }
                let found;
                if (type === QUERY_EXACT)
                {
                    const url = guest.optionalText(
                        guest.ptr(input + QUERY.pUrlPrefix), true, MAX_TEXT_BYTES);
                    if (!url)
                    {
                        return ERROR_INVALID_PARAMETER;
                    }
                    found = find(url);
                    if (!found)
                    {
                        return ERROR_FILE_NOT_FOUND;
                    }
                }
                else
                {
                    found = reserved()[guest.u32(input + QUERY.dwToken)];
                    if (!found)
                    {
                        return ERROR_NO_MORE_ITEMS;
                    }
                }
                const url = utf16z(found.url);
                const sddl = utf16z(found.sddl);
                const size = SET.SIZE + url.length + sddl.length;
                if (returned !== 0)
                {
                    guest.set32(returned, size);
                }
                if (!output || (outputLength >>> 0) < size)
                {
                    return ERROR_INSUFFICIENT_BUFFER;
                }
                const strings = output + SET.SIZE;
                guest.setPtr(output + SET.pUrlPrefix, strings);
                guest.setPtr(output + SET.pStringSecurityDescriptor, strings + url.length);
                guest.setBytes(strings, url);
                guest.setBytes(strings + url.length, sddl);
                return NO_ERROR;
            },
        },
    };
}
