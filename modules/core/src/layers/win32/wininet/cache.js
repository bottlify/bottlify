/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The URL cache: Temporary Internet Files, which on this machine is empty and
 * holds nothing.
 *
 * Every read answers what an empty cache answers on Windows -- no entry by
 * that URL, nothing to enumerate -- and every handle a cache call takes is one
 * no call here ever gave out. Writing is refused as a cache with no room for
 * anything: a downloaded file goes where its program writes it, and a cache
 * entry that pointed at it would be a second copy the program could reach only
 * through this API. A program that caches does so as a courtesy and carries
 * on when told no.
 */

import { createRefusals } from '../common/refusal.js';
import { signed } from '../../../system/signature.js';

const ERROR_FILE_NOT_FOUND = 2;
const ERROR_ACCESS_DENIED = 5;
const ERROR_INVALID_HANDLE = 6;
const ERROR_DISK_FULL = 112;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_NO_MORE_ITEMS = 259;

const EMPTY = 'the URL cache is empty';
const NO_ROOM = 'the URL cache takes no entries';

/**
 * @param {{ setLastError: (code: number) => void,
 *     divergence?: (api: string, detail: string) => void }} host
 */
export function createCacheFunctions(host){
    const refuse = createRefusals(host);

    /**
     * A lookup by URL: a null URL is a bad parameter, any other is not in an
     * empty cache.
     *
     * @param {string} name @param {number} argBytes
     */
    const lookup = (name, argBytes)=>{
        const refusal = refuse(name, { argBytes, answer: 0, lastError: ERROR_FILE_NOT_FOUND,
            why: EMPTY });
        return {
            argBytes,
            /** @param {number[]} args */
            handler: ([url])=>{
                if ((url >>> 0) === 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                return refusal.handler();
            },
        };
    };

    /**
     * GetUrlCacheEntryInfoEx(LPCTSTR lpszUrl, LPINTERNET_CACHE_ENTRY_INFO,
     *   LPDWORD lpcbCacheEntryInfo, LPTSTR lpszRedirectUrl,
     *   LPDWORD lpcbRedirectUrl, LPVOID lpReserved, DWORD dwFlags)
     *
     * The redirect URL is reserved: asking for it is a bad parameter before
     * the cache is even looked at.
     *
     * @param {string} name
     */
    const lookupEx = name=>{
        const missing = lookup(name, 28);
        return {
            argBytes: 28,
            /** @param {number[]} args */
            handler: args=>{
                if ((args[4] >>> 0) !== 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                return missing.handler(args);
            },
        };
    };

    /** @param {string} name @param {number} argBytes */
    const noHandle = (name, argBytes)=>refuse(name, { argBytes, answer: 0,
        lastError: ERROR_INVALID_HANDLE, why: EMPTY });

    /** @param {string} name */
    const findFirst = name=>refuse(name, { argBytes: 12, answer: 0,
        lastError: ERROR_NO_MORE_ITEMS, why: EMPTY });

    /**
     * CommitUrlCacheEntry(LPCTSTR lpszUrlName, LPCTSTR lpszLocalFileName,
     *   FILETIME ExpireTime, FILETIME LastModifiedTime, DWORD CacheEntryType,
     *   LPBYTE lpHeaderInfo, DWORD cchHeaderInfo, LPCTSTR lpszFileExtension,
     *   LPCTSTR lpszOriginalUrl)
     *
     * A local file named here can only be one CreateUrlCacheEntry handed out,
     * and it handed out none; an entry with no file has no room.
     *
     * @param {string} name
     */
    const commit = name=>{
        const notOurs = refuse(name, { argBytes: 44, answer: 0, lastError: ERROR_FILE_NOT_FOUND,
            why: NO_ROOM });
        const full = refuse(name, { argBytes: 44, answer: 0, lastError: ERROR_DISK_FULL,
            why: NO_ROOM });
        return {
            argBytes: 44,
            /** @param {number[]} args */
            handler: ([url, localFile])=>{
                if ((url >>> 0) === 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                return (localFile >>> 0) !== 0 ? notOurs.handler() : full.handler();
            },
        };
    };

    const deleteEntry = lookup('DeleteUrlCacheEntry', 4);

    return {
        GetUrlCacheEntryInfoA: signed(
            'BOOL GetUrlCacheEntryInfoA(LPCSTR, '
                + 'LPINTERNET_CACHE_ENTRY_INFOA, LPDWORD)',
            lookup('GetUrlCacheEntryInfoA', 12)),
        GetUrlCacheEntryInfoW: signed(
            'BOOL GetUrlCacheEntryInfoW(LPCSTR, '
                + 'LPINTERNET_CACHE_ENTRY_INFOA, LPDWORD)',
            lookup('GetUrlCacheEntryInfoW', 12)),
        GetUrlCacheEntryInfoExA: lookupEx('GetUrlCacheEntryInfoExA'),
        GetUrlCacheEntryInfoExW: lookupEx('GetUrlCacheEntryInfoExW'),

        /** Exported under both names */
        DeleteUrlCacheEntry: signed('BOOL DeleteUrlCacheEntry(LPCTSTR lpszUrlName)', deleteEntry),
        DeleteUrlCacheEntryA: signed('BOOL DeleteUrlCacheEntryA(LPCTSTR lpszUrlName)', deleteEntry),
        DeleteUrlCacheEntryW: signed(
            'BOOL DeleteUrlCacheEntryW(LPCTSTR lpszUrlName)',
            lookup('DeleteUrlCacheEntryW', 4)),

        RetrieveUrlCacheEntryStreamW: signed(
            'HANDLE RetrieveUrlCacheEntryStreamW(LPCWSTR lpszUrlName, '
                + 'LPINTERNET_CACHE_ENTRY_INFOW, LPDWORD, BOOL fRandomRead, DWORD)',
            lookup('RetrieveUrlCacheEntryStreamW', 20)),

        SetUrlCacheEntryInfoW: signed(
            'BOOL SetUrlCacheEntryInfoW(LPCWSTR, '
                + 'LPINTERNET_CACHE_ENTRY_INFOW, DWORD)',
            lookup('SetUrlCacheEntryInfoW', 12)),

        /**
         * The GROUPID is a LONGLONG,
         *   eight bytes on the stack.
         */
        SetUrlCacheEntryGroupW: signed(
            'BOOL SetUrlCacheEntryGroupW(LPCWSTR lpszUrlName, '
                + 'DWORD dwFlags, GROUPID GroupId, LPBYTE, DWORD, LPVOID)',
            lookup('SetUrlCacheEntryGroupW', 28)),

        /** Nothing to find. */
        FindFirstUrlCacheEntryA: signed(
            'HANDLE FindFirstUrlCacheEntry(LPCTSTR lpszUrlSearchPattern, '
                + 'LPINTERNET_CACHE_ENTRY_INFO, LPDWORD)',
            findFirst('FindFirstUrlCacheEntryA')),
        FindFirstUrlCacheEntryW: signed(
            'HANDLE FindFirstUrlCacheEntryW(LPCTSTR lpszUrlSearchPattern, '
                + 'LPINTERNET_CACHE_ENTRY_INFO, LPDWORD)',
            findFirst('FindFirstUrlCacheEntryW')),

        /** No find was opened */
        FindNextUrlCacheEntryA: signed(
            'BOOL FindNextUrlCacheEntry(HANDLE hEnumHandle, ...)',
            noHandle('FindNextUrlCacheEntryA', 12)),
        FindNextUrlCacheEntryW: noHandle('FindNextUrlCacheEntryW', 12),
        FindCloseUrlCache: signed(
            'BOOL FindCloseUrlCache(HANDLE hEnumHandle)',
            noHandle('FindCloseUrlCache', 4)),

        ReadUrlCacheEntryStream: signed(
            'BOOL ReadUrlCacheEntryStream(HANDLE hUrlCacheStream, '
                + 'DWORD dwLocation, LPVOID lpBuffer, LPDWORD lpdwLen, DWORD Reserved)',
            noHandle('ReadUrlCacheEntryStream', 20)),
        UnlockUrlCacheEntryStream: signed(
            'BOOL UnlockUrlCacheEntryStream(HANDLE hUrlCacheStream, '
                + 'DWORD Reserved)',
            noHandle('UnlockUrlCacheEntryStream', 8)),

        CreateUrlCacheEntryW: signed(
            'BOOL CreateUrlCacheEntryW(LPCWSTR lpszUrlName, '
                + 'DWORD dwExpectedFileSize, LPCWSTR lpszFileExtension, LPWSTR lpszFileName, '
                + 'DWORD dwReserved)',
            refuse('CreateUrlCacheEntryW', { argBytes: 20, answer: 0,
                lastError: ERROR_DISK_FULL, why: NO_ROOM })),

        CommitUrlCacheEntryA: commit('CommitUrlCacheEntryA'),
        CommitUrlCacheEntryW: commit('CommitUrlCacheEntryW'),

        /**
         * A container is a machine-wide registration, which is an
         * administrator's to make.
         */
        CreateUrlCacheContainerA: signed(
            'BOOL CreateUrlCacheContainerA(LPCSTR Name, '
                + 'LPCSTR lpCachePrefix, LPCSTR lpszCachePath, DWORD KBCacheLimit, '
                + 'DWORD dwContainerType, DWORD dwOptions, LPVOID, LPDWORD)',
            refuse('CreateUrlCacheContainerA', { argBytes: 32, answer: 0,
                lastError: ERROR_ACCESS_DENIED, why: NO_ROOM })),

        /** There is none by any name */
        DeleteUrlCacheContainerA: signed(
            'BOOL DeleteUrlCacheContainerA(LPCSTR Name, '
                + 'DWORD dwOptions)',
            refuse('DeleteUrlCacheContainerA', { argBytes: 8, answer: 0,
                lastError: ERROR_FILE_NOT_FOUND, why: EMPTY })),

        /**
         * Asked to make room in a cache that holds nothing, it has made all
         * the room there is.
         */
        FreeUrlCacheSpaceW: {
            sig: 'BOOL FreeUrlCacheSpaceW(LPCWSTR lpszCachePath, DWORD dwSize, '
                + 'DWORD dwFilter)',
            handler: ()=>1,
        },

        /**
         * DWORD RegisterUrlCacheNotification(HWND, UINT, GROUPID, DWORD, DWORD):
         * GROUPID is eight bytes. Registered, and never sent: the cache never
         * changes.
         */
        RegisterUrlCacheNotification: {
            sig: 'DWORD RegisterUrlCacheNotification(HWND, UINT, '
                + 'GROUPID, DWORD, DWORD)',
            argBytes: 24, handler: ()=>0,
        },
    };
}
