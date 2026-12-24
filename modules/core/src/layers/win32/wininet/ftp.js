/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * FTP and Gopher: the services InternetConnect is asked for and cannot reach.
 *
 * Both connect when InternetConnect is called, unlike HTTP, which connects
 * when a request is sent; a server that cannot be reached therefore fails the
 * connect itself, and no FTP or Gopher session handle ever exists here. Every
 * call below takes one, so each answers what Windows answers for the handle
 * it was given: none at all, or one of ours that is not an FTP or Gopher
 * session -- the handle type is wrong. The same holds for a find handle,
 * which only those sessions make.
 */

import { createRefusals } from '../common/refusal.js';
import { namesOf, partsOf } from '../../../system/signature.js';

const ERROR_INVALID_HANDLE = 6;
const ERROR_INTERNET_UNRECOGNIZED_SCHEME = 12006;
const ERROR_INTERNET_INCORRECT_HANDLE_TYPE = 12018;

const NO_FTP = 'no FTP server is reachable, so no FTP session exists';
const NO_GOPHER = 'no Gopher server is reachable, so no Gopher session exists';

/**
 * The specs of functions whose signatures each name an A and a W, made one by one.
 *
 * @template T
 * @param {string[]} signatures @param {(sig: string) => T} make
 * @returns {Record<string, T>}
 */
const bothSpellings = (signatures, make)=>Object.fromEntries(signatures.flatMap(sig=>{
    const { name } = partsOf(sig);
    return namesOf(name).map(each=>[each, make(sig.replace(name, each))]);
}));

/**
 * @param {{ setLastError: (code: number) => void,
 *     divergence?: (api: string, detail: string) => void,
 *     isHandle: (handle: number) => boolean }} host
 *     `isHandle` answers whether a handle is one this library gave out.
 */
export function createFtpFunctions(host){
    const refuse = createRefusals(host);

    /**
     * The calls on a session that cannot exist: the handle is no handle, or the
     * wrong kind of one. Each answers FALSE or a null handle, which are both zero.
     *
     * @param {string} why @param {string[]} signatures  each for the A and the W
     */
    const onSession = (why, signatures)=>bothSpellings(signatures, sig=>{
        const refusal = refuse(sig, { why });
        return {
            ...refusal,
            /** @param {number[]} args */
            handler: ([handle])=>{
                refusal.handler();
                host.setLastError(host.isHandle(handle >>> 0)
                    ? ERROR_INTERNET_INCORRECT_HANDLE_TYPE : ERROR_INVALID_HANDLE);
                return 0;
            },
        };
    });

    return {
        ...onSession(NO_FTP, [
            'HINTERNET FtpFindFirstFileA/W(HINTERNET hConnect, LPCSTR lpszSearchFile, '
                + 'LPWIN32_FIND_DATAA lpFindFileData, DWORD dwFlags, DWORD_PTR dwContext)',
            'HINTERNET FtpOpenFileA/W(HINTERNET hConnect, LPCSTR lpszFileName, DWORD dwAccess, '
                + 'DWORD dwFlags, DWORD_PTR dwContext)',
            'BOOL FtpCreateDirectoryA/W(HINTERNET hConnect, LPCSTR lpszDirectory)',
            'BOOL FtpRemoveDirectoryA/W(HINTERNET hConnect, LPCSTR lpszDirectory)',
            'BOOL FtpSetCurrentDirectoryA/W(HINTERNET hConnect, LPCSTR lpszDirectory)',
            'BOOL FtpGetCurrentDirectoryA/W(HINTERNET hConnect, LPSTR lpszCurrentDirectory, '
                + 'LPDWORD lpdwCurrentDirectory)',
            'BOOL FtpDeleteFileA/W(HINTERNET hConnect, LPCSTR lpszFileName)',
            'BOOL FtpRenameFileA/W(HINTERNET hConnect, LPCSTR lpszExisting, LPCSTR lpszNew)',
            'BOOL FtpGetFileA/W(HINTERNET hConnect, LPCSTR lpszRemoteFile, LPCSTR lpszNewFile, '
                + 'BOOL fFailIfExists, DWORD dwFlagsAndAttributes, DWORD dwFlags, '
                + 'DWORD_PTR dwContext)',
            'BOOL FtpPutFileA/W(HINTERNET hConnect, LPCSTR lpszLocalFile, '
                + 'LPCSTR lpszNewRemoteFile, DWORD dwFlags, DWORD_PTR dwContext)',
            'BOOL FtpCommandA/W(HINTERNET hConnect, BOOL fExpectResponse, DWORD dwFlags, '
                + 'LPCSTR lpszCommand, DWORD_PTR dwContext, HINTERNET *phFtpCommand)',
            'BOOL InternetFindNextFileA/W(HINTERNET hFind, LPVOID lpvFindData)',
        ]),
        ...onSession(NO_GOPHER, [
            'HINTERNET GopherFindFirstFileA/W(HINTERNET hConnect, LPCSTR lpszLocator, '
                + 'LPCSTR lpszSearchString, LPGOPHER_FIND_DATAA lpFindData, DWORD dwFlags, '
                + 'DWORD_PTR dwContext)',
            'HINTERNET GopherOpenFileA/W(HINTERNET hConnect, LPCSTR lpszLocator, '
                + 'LPCSTR lpszView, DWORD dwFlags, DWORD_PTR dwContext)',
            'BOOL GopherGetAttributeA/W(HINTERNET hConnect, LPCSTR lpszLocator, '
                + 'LPCSTR lpszAttributeName, LPBYTE lpBuffer, DWORD dwBufferLength, '
                + 'LPDWORD lpdwCharactersReturned, GOPHER_ATTRIBUTE_ENUMERATOR lpfnEnumerator, '
                + 'DWORD_PTR dwContext)',
        ]),

        /**
         * Takes no handle, but a locator is the Gopher service's own text and
         * this library does not speak Gopher: the scheme is one it does not
         * recognise, as on a system whose WinInet has dropped the protocol.
         */
        ...bothSpellings(['BOOL GopherCreateLocatorA/W(LPCSTR lpszHost, '
            + 'INTERNET_PORT nServerPort, LPCSTR lpszDisplayString, LPCSTR lpszSelectorString, '
            + 'DWORD dwGopherType, LPSTR lpszLocator, LPDWORD lpdwBufferLength)'],
        sig=>refuse(sig, { lastError: ERROR_INTERNET_UNRECOGNIZED_SCHEME, why: NO_GOPHER })),
    };
}
