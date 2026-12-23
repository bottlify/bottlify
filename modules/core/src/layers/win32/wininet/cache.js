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
     * @param {string} sig
     */
    const lookup = sig=>{
        const refusal = refuse(sig, { lastError: ERROR_FILE_NOT_FOUND, why: EMPTY });
        return {
            ...refusal,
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
     * GetUrlCacheEntryInfoEx. The redirect URL is reserved: asking for it is a
     * bad parameter before the cache is even looked at.
     *
     * @param {string} sig
     */
    const lookupEx = sig=>{
        const missing = lookup(sig);
        return {
            ...missing,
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

    /** @param {string} sig */
    const noHandle = sig=>refuse(sig, { lastError: ERROR_INVALID_HANDLE, why: EMPTY });

    /** @param {string} sig */
    const findFirst = sig=>refuse(sig, { lastError: ERROR_NO_MORE_ITEMS, why: EMPTY });

    /**
     * CommitUrlCacheEntry. A local file named here can only be one
     * CreateUrlCacheEntry handed out, and it handed out none; an entry with no
     * file has no room.
     *
     * @param {string} sig
     */
    const commit = sig=>{
        const notOurs = refuse(sig, { lastError: ERROR_FILE_NOT_FOUND, why: NO_ROOM });
        const full = refuse(sig, { lastError: ERROR_DISK_FULL, why: NO_ROOM });
        return {
            ...full,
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

    return {
        GetUrlCacheEntryInfoA: lookup('BOOL GetUrlCacheEntryInfoA(LPCSTR lpszUrlName, '
            + 'LPINTERNET_CACHE_ENTRY_INFOA lpCacheEntryInfo, LPDWORD lpcbCacheEntryInfo)'),
        GetUrlCacheEntryInfoW: lookup('BOOL GetUrlCacheEntryInfoW(LPCWSTR lpszUrlName, '
            + 'LPINTERNET_CACHE_ENTRY_INFOW lpCacheEntryInfo, LPDWORD lpcbCacheEntryInfo)'),
        GetUrlCacheEntryInfoExA: lookupEx('BOOL GetUrlCacheEntryInfoExA(LPCSTR lpszUrl, '
            + 'LPINTERNET_CACHE_ENTRY_INFOA lpCacheEntryInfo, LPDWORD lpcbCacheEntryInfo, '
            + 'LPSTR lpszRedirectUrl, LPDWORD lpcbRedirectUrl, LPVOID lpReserved, DWORD dwFlags)'),
        GetUrlCacheEntryInfoExW: lookupEx('BOOL GetUrlCacheEntryInfoExW(LPCWSTR lpszUrl, '
            + 'LPINTERNET_CACHE_ENTRY_INFOW lpCacheEntryInfo, LPDWORD lpcbCacheEntryInfo, '
            + 'LPWSTR lpszRedirectUrl, LPDWORD lpcbRedirectUrl, LPVOID lpReserved, DWORD dwFlags)'),

        DeleteUrlCacheEntry: lookup('BOOL DeleteUrlCacheEntry(LPCSTR lpszUrlName)'),
        DeleteUrlCacheEntryA: lookup('BOOL DeleteUrlCacheEntryA(LPCSTR lpszUrlName)'),
        DeleteUrlCacheEntryW: lookup('BOOL DeleteUrlCacheEntryW(LPCWSTR lpszUrlName)'),

        RetrieveUrlCacheEntryStreamW: lookup(
            'HANDLE RetrieveUrlCacheEntryStreamW(LPCWSTR lpszUrlName, '
            + 'LPINTERNET_CACHE_ENTRY_INFOW lpCacheEntryInfo, LPDWORD lpcbCacheEntryInfo, '
            + 'BOOL fRandomRead, DWORD dwReserved)'),

        SetUrlCacheEntryInfoW: lookup('BOOL SetUrlCacheEntryInfoW(LPCWSTR lpszUrlName, '
            + 'LPINTERNET_CACHE_ENTRY_INFOW lpCacheEntryInfo, DWORD dwFieldControl)'),

        SetUrlCacheEntryGroupW: lookup('BOOL SetUrlCacheEntryGroupW(LPCWSTR lpszUrlName, '
            + 'DWORD dwFlags, GROUPID GroupId, LPBYTE pbGroupAttributes, '
            + 'DWORD cbGroupAttributes, LPVOID lpReserved)'),

        /** Nothing to find. */
        FindFirstUrlCacheEntryA: findFirst(
            'HANDLE FindFirstUrlCacheEntryA(LPCSTR lpszUrlSearchPattern, '
            + 'LPINTERNET_CACHE_ENTRY_INFOA lpFirstCacheEntryInfo, LPDWORD lpcbCacheEntryInfo)'),
        FindFirstUrlCacheEntryW: findFirst(
            'HANDLE FindFirstUrlCacheEntryW(LPCWSTR lpszUrlSearchPattern, '
            + 'LPINTERNET_CACHE_ENTRY_INFOW lpFirstCacheEntryInfo, LPDWORD lpcbCacheEntryInfo)'),

        /** No find was opened */
        FindNextUrlCacheEntryA: noHandle('BOOL FindNextUrlCacheEntryA(HANDLE hEnumHandle, '
            + 'LPINTERNET_CACHE_ENTRY_INFOA lpNextCacheEntryInfo, LPDWORD lpcbCacheEntryInfo)'),
        FindNextUrlCacheEntryW: noHandle('BOOL FindNextUrlCacheEntryW(HANDLE hEnumHandle, '
            + 'LPINTERNET_CACHE_ENTRY_INFOW lpNextCacheEntryInfo, LPDWORD lpcbCacheEntryInfo)'),
        FindCloseUrlCache: noHandle('BOOL FindCloseUrlCache(HANDLE hEnumHandle)'),

        ReadUrlCacheEntryStream: noHandle('BOOL ReadUrlCacheEntryStream(HANDLE hUrlCacheStream, '
            + 'DWORD dwLocation, LPVOID lpBuffer, LPDWORD lpdwLen, DWORD Reserved)'),
        UnlockUrlCacheEntryStream: noHandle(
            'BOOL UnlockUrlCacheEntryStream(HANDLE hUrlCacheStream, DWORD Reserved)'),

        CreateUrlCacheEntryW: refuse('BOOL CreateUrlCacheEntryW(LPCWSTR lpszUrlName, '
            + 'DWORD dwExpectedFileSize, LPCWSTR lpszFileExtension, LPWSTR lpszFileName, '
            + 'DWORD dwReserved)', { lastError: ERROR_DISK_FULL, why: NO_ROOM }),

        CommitUrlCacheEntryA: commit('BOOL CommitUrlCacheEntryA(LPCSTR lpszUrlName, '
            + 'LPCSTR lpszLocalFileName, FILETIME ExpireTime, FILETIME LastModifiedTime, '
            + 'DWORD CacheEntryType, LPBYTE lpHeaderInfo, DWORD cchHeaderInfo, '
            + 'LPCSTR lpszFileExtension, LPCSTR lpszOriginalUrl)'),
        CommitUrlCacheEntryW: commit('BOOL CommitUrlCacheEntryW(LPCWSTR lpszUrlName, '
            + 'LPCWSTR lpszLocalFileName, FILETIME ExpireTime, FILETIME LastModifiedTime, '
            + 'DWORD CacheEntryType, LPWSTR lpszHeaderInfo, DWORD cchHeaderInfo, '
            + 'LPCWSTR lpszFileExtension, LPCWSTR lpszOriginalUrl)'),

        /**
         * A container is a machine-wide registration, which is an
         * administrator's to make.
         */
        CreateUrlCacheContainerA: refuse('BOOL CreateUrlCacheContainerA(LPCSTR Name, '
            + 'LPCSTR lpCachePrefix, LPCSTR lpszCachePath, DWORD KBCacheLimit, '
            + 'DWORD dwContainerType, DWORD dwOptions, LPVOID pvBuffer, LPDWORD cbBuffer)',
        { lastError: ERROR_ACCESS_DENIED, why: NO_ROOM }),

        /** There is none by any name */
        DeleteUrlCacheContainerA: refuse(
            'BOOL DeleteUrlCacheContainerA(LPCSTR Name, DWORD dwOptions)',
            { lastError: ERROR_FILE_NOT_FOUND, why: EMPTY }),

        /**
         * Asked to make room in a cache that holds nothing, it has made all
         * the room there is.
         */
        FreeUrlCacheSpaceW: {
            sig: 'BOOL FreeUrlCacheSpaceW(LPCWSTR lpszCachePath, DWORD dwSize, '
                + 'DWORD dwFilter)',
            handler: ()=>1,
        },

        /** Registered, and never sent: the cache never changes. */
        RegisterUrlCacheNotification: {
            sig: 'DWORD RegisterUrlCacheNotification(HWND hWnd, UINT uMsg, GROUPID gid, '
                + 'DWORD dwOpsFilter, DWORD dwReserved)',
            handler: ()=>0,
        },
    };
}
