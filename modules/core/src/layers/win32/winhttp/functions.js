/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * WinHTTP: the service-grade HTTP client, and the place Windows answers
 * "which proxy?" from.
 *
 * A browser that carries its own network stack still links this library for
 * the second question: it reads the user's proxy settings
 * (WinHttpGetIEProxyConfigForCurrentUser) and, when they say "detect", asks
 * the resolver. This machine has no proxy and no WPAD server: the settings
 * are a direct connection, detection fails as it does on a network without
 * one, and a script URL cannot be downloaded.
 *
 * Sessions, connections and requests are a tree of handles as in WinINet,
 * closed by WinHttpCloseHandle. A request is refused when sent: there is no
 * transport behind this library (WinINet's `http` is the one an embedder
 * supplies), so it fails as a request to an unreachable server does, never
 * with a made-up response.
 */

import { struct } from '../../../system/layout.js';
import { parseInternetTime } from '../wininet/time.js';
import { URL_COMPONENTS, crackUrl, createUrl } from '../wininet/url.js';

const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_WINHTTP_INVALID_URL = 12005;
const ERROR_WINHTTP_UNRECOGNIZED_SCHEME = 12006;
const ERROR_WINHTTP_INVALID_OPTION = 12009;
const ERROR_WINHTTP_INCORRECT_HANDLE_TYPE = 12018;
const ERROR_WINHTTP_INCORRECT_HANDLE_STATE = 12019;
const ERROR_WINHTTP_CANNOT_CONNECT = 12029;
const ERROR_WINHTTP_UNABLE_TO_DOWNLOAD_SCRIPT = 12167;
const ERROR_WINHTTP_AUTODETECTION_FAILED = 12180;

/** WINHTTP_ACCESS_TYPE_NO_PROXY: what WinHttpGetDefaultProxyConfiguration answers. */
const ACCESS_TYPE_NO_PROXY = 1;
/** WINHTTP_AUTOPROXY_OPTIONS.dwFlags: detect, or a script by URL. */
const AUTOPROXY_AUTO_DETECT = 0x1;
const AUTOPROXY_CONFIG_URL = 0x2;
/** WINHTTP_INVALID_STATUS_CALLBACK. */
const INVALID_STATUS_CALLBACK = 0xffffffff;

/** WINHTTP_CURRENT_USER_IE_PROXY_CONFIG and WINHTTP_PROXY_INFO as winhttp.h declares them. */
const IE_PROXY_CONFIG = struct([['fAutoDetect', 'u32'], ['lpszAutoConfigUrl', 'ptr'],
    ['lpszProxy', 'ptr'], ['lpszProxyBypass', 'ptr']]);
const PROXY_INFO = struct([['dwAccessType', 'u32'], ['lpszProxy', 'ptr'],
    ['lpszProxyBypass', 'ptr']]);
/** WinHTTP's own scheme numbers. */
const SCHEMES = Object.freeze({ http: 1, https: 2 });

/** The names an HTTP date gives the days of the week (SYSTEMTIME's 0 Sunday) and months. */
const HTTP_DAYS = Object.freeze(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);
const HTTP_MONTHS = Object.freeze(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep',
    'Oct', 'Nov', 'Dec']);

/** ICU_ESCAPE, and the characters it leaves of a path as they are. */
const ICU_ESCAPE = 0x80000000;
const NOT_KEPT = /[^!$&'()*+,\-./0-9:;=?@A-Z_a-z]/g;

/**
 * WINHTTP_OPTION_*: what an option is where nobody set it, `pointer` for one as wide as a pointer,
 * the kinds of handle it is of where not of all, and whether it is only ever set or only read.
 *
 * @type {Readonly<Record<number, { initial: number, pointer?: true, kinds?: string[],
 *     only?: 'set' | 'read' }>>}
 */
const OPTIONS = Object.freeze({
    2: { initial: 0 }, 3: { initial: 60000 }, 4: { initial: 5 }, 5: { initial: 30000 },
    6: { initial: 30000 }, 7: { initial: 90000 },          // the timeouts, and CONNECT_RETRIES
    31: { initial: 0, kinds: ['request'] },                // SECURITY_FLAGS
    45: { initial: 0, pointer: true },                     // CONTEXT_VALUE
    58: { initial: 0, only: 'set' },                       // CODEPAGE
    63: { initial: 0, kinds: ['request'], only: 'set' },   // DISABLE_FEATURE
    73: { initial: 0xffffffff }, 74: { initial: 0xffffffff }, // MAX_CONNS_PER_SERVER, _1_0_SERVER
    77: { initial: 1 },                                    // AUTOLOGON_POLICY
    79: { initial: 0, kinds: ['request'], only: 'set' },   // ENABLE_FEATURE
    80: { initial: 0 },                                    // WORKER_THREAD_COUNT
    84: { initial: 0, only: 'set' },                       // SECURE_PROTOCOLS
    88: { initial: 1 }, 89: { initial: 10 },               // REDIRECT_POLICY, its most
    91: { initial: 0x10000 }, 92: { initial: 0x100000 },   // MAX_RESPONSE_HEADER_SIZE, _DRAIN_SIZE
    118: { initial: 0, only: 'set' },                      // DECOMPRESSION
});
const OPTION_HANDLE_TYPE = 9;
const OPTION_PARENT_HANDLE = 21;
/** WinHttpSetTimeouts' four, in its order: resolve, connect, send, receive. */
const TIMEOUTS = Object.freeze([2, 3, 5, 6]);
/** WINHTTP_HANDLE_TYPE_*. */
const HANDLE_TYPES = Object.freeze({ session: 1, connect: 2, request: 3, resolver: 0 });

/** Where handles are numbered from: opaque and never a pointer. */
const HANDLE_BASE = 0x5e000000;

/** Characters a URL may run to, read terminated. */
const MAX_URL = 0x8000;

/**
 * @typedef {Object} WinhttpHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} setLastError
 * @property {(api: string, detail: string) => void} [divergence]
 */

/** @param {WinhttpHost} host */
export function createWinhttpFunctions(host){
    const { guest } = host;
    const URL = URL_COMPONENTS.at(guest.pointerSize);
    /** @param {number} code @param {number} [value] */
    const fail = (code, value = 0)=>{
        host.setLastError(code);
        return value;
    };
    /**
     * @typedef {{ kind: 'session' | 'connect' | 'request' | 'resolver', parent: number,
     *     callback: number, options: Map<number, number> }} WinhttpHandle
     */
    /** @type {Map<number, WinhttpHandle>} */
    const handles = new Map();
    let next = HANDLE_BASE;
    /** @param {WinhttpHandle['kind']} kind @param {number} parent */
    const open = (kind, parent)=>{
        const handle = next;
        next += 4;
        handles.set(handle, { kind, parent, callback: 0, options: new Map() });
        return handle;
    };
    /** A handle of one of `kinds`, or why not. @param {number} handle @param {string[]} kinds */
    const handleOf = (handle, kinds)=>{
        const found = handles.get(handle >>> 0);
        if (!found)
        {
            return { error: ERROR_INVALID_HANDLE };
        }
        return kinds.includes(found.kind) ? { found }
            : { error: ERROR_WINHTTP_INCORRECT_HANDLE_TYPE };
    };
    /** Closes a handle and everything opened under it. @param {number} handle */
    const close = handle=>{
        handles.delete(handle);
        for (const [child, entry] of [...handles])
        {
            if (entry.parent === handle)
            {
                close(child);
            }
        }
    };
    /** An option of a handle: its own, that of what it was opened under, or WinHTTP's.
     * @param {WinhttpHandle} entry @param {number} option @returns {number} */
    const optionOf = (entry, option)=>{
        const own = entry.options.get(option);
        const parent = handles.get(entry.parent);
        return own ?? (parent ? optionOf(parent, option) : OPTIONS[option].initial);
    };
    /** What a handle tells of itself and no one sets. @type {Readonly<Record<number,
     *     (entry: WinhttpHandle) => number>>} */
    const TOLD = { [OPTION_HANDLE_TYPE]: entry=>HANDLE_TYPES[entry.kind],
        [OPTION_PARENT_HANDLE]: entry=>entry.parent };
    /** Said once a call: a request goes nowhere. */
    const said = new Set();
    /** @param {string} api @param {string} detail */
    const diverge = (api, detail)=>{
        if (!said.has(api))
        {
            said.add(api);
            host.divergence?.(api, detail);
        }
    };

    /** A call on a request that has not been sent, which none here ever is. */
    const notSent = (/** @type {string} */ sig)=>({
        sig,
        /** @param {number[]} args */
        handler: ([handle])=>{
            const { error } = handleOf(handle, ['request']);
            return fail(error ?? ERROR_WINHTTP_INCORRECT_HANDLE_STATE);
        },
    });

    return {
        /**
         * fAutoDetect, then the script URL, the proxy and the bypass list,
         * each a GlobalAlloc'd string or NULL: a direct connection, all of
         * them empty.
         */
        WinHttpGetIEProxyConfigForCurrentUser: {
            sig: 'BOOL WinHttpGetIEProxyConfigForCurrentUs'
                + 'er( WINHTTP_CURRENT_USER_IE_PROXY_CONFIG *pProxyConfig)',
            /** @param {number[]} args */
            handler: ([config])=>{
                if (!config)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                guest.fill(config, 0, IE_PROXY_CONFIG.at(guest.pointerSize).SIZE);
                return 1;
            },
        },

        /** No proxy, nothing to bypass. */
        WinHttpGetDefaultProxyConfiguration: {
            sig: 'BOOL WinHttpGetDefaultProxyConfiguration(WINHTTP_PROXY_INFO *pProxyInfo)',
            /** @param {number[]} args */
            handler: ([info])=>{
                if (!info)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                guest.fill(info, 0, PROXY_INFO.at(guest.pointerSize).SIZE);
                guest.set32(info, ACCESS_TYPE_NO_PROXY);
                return 1;
            },
        },

        /** Whether this platform runs WinHTTP: every one since Windows 2000 does. */
        WinHttpCheckPlatform: {
            sig: 'BOOL WinHttpCheckPlatform(void)',
            handler: ()=>1,
        },

        WinHttpOpen: {
            sig: 'HINTERNET WinHttpOpen(LPCWSTR pszAgentW, DWORD dwAccessType, '
                + 'LPCWSTR pszProxyW, LPCWSTR pszProxyBypassW, DWORD dwFlags)',
            handler: ()=>open('session', 0),
        },

        WinHttpCloseHandle: {
            sig: 'BOOL WinHttpCloseHandle(HINTERNET hInternet)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                if (!handles.has(handle >>> 0))
                {
                    return fail(ERROR_INVALID_HANDLE);
                }
                close(handle >>> 0);
                return 1;
            },
        },

        /** Nothing is sent for them to end: kept to be asked for. -1 is forever, less is refused. */
        WinHttpSetTimeouts: {
            sig: 'BOOL WinHttpSetTimeouts(HINTERNET hInternet, int nResolveTimeout, '
                + 'int nConnectTimeout, int nSendTimeout, int nReceiveTimeout)',
            /** @param {number[]} args */
            handler: ([handle, ...timeouts])=>{
                if (timeouts.some(timeout=>(timeout | 0) < -1))
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const { error, found } = handleOf(handle, ['session', 'connect', 'request']);
                if (!found)
                {
                    return fail(error ?? ERROR_INVALID_HANDLE);
                }
                TIMEOUTS.forEach((option, at)=>found.options.set(option, timeouts[at] >>> 0));
                return 1;
            },
        },

        /**
         * Kept for the handle and what is opened under it. With no handle the option is the
         * process's: nothing is ever sent for one to change.
         */
        WinHttpSetOption: {
            sig: 'BOOL WinHttpSetOption(HINTERNET hInternet, DWORD dwOption, LPVOID lpBuffer, '
                + 'DWORD dwBufferLength)',
            /** @param {number[]} args */
            handler: ([handle, option, buffer, length])=>{
                if ((handle >>> 0) === 0)
                {
                    return 1;
                }
                const known = OPTIONS[option];
                const { error, found } = handleOf(handle, ['session', 'connect', 'request']);
                if (!found)
                {
                    return fail(error ?? ERROR_INVALID_HANDLE);
                }
                if (known === undefined)
                {
                    diverge('WinHttpSetOption', `option ${option} is not kept`);
                    return 1;
                }
                if (known.kinds && !known.kinds.includes(found.kind))
                {
                    return fail(ERROR_WINHTTP_INCORRECT_HANDLE_TYPE);
                }
                if (!buffer || length === 0)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                if (length !== (known.pointer ? guest.pointerSize : 4))
                {
                    return fail(ERROR_INSUFFICIENT_BUFFER);
                }
                found.options.set(option, known.pointer ? guest.ptr(buffer) : guest.u32(buffer));
                return 1;
            },
        },

        WinHttpQueryOption: {
            sig: 'BOOL WinHttpQueryOption(HINTERNET hInternet, DWORD dwOption, LPVOID lpBuffer, '
                + 'LPDWORD lpdwBufferLength)',
            /** @param {number[]} args */
            handler: ([handle, option, buffer, length])=>{
                if (!length)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const { error, found } = handleOf(handle, ['session', 'connect', 'request']);
                if (!found)
                {
                    return fail(error ?? ERROR_INVALID_HANDLE);
                }
                const told = TOLD[option];
                const known = OPTIONS[option];
                if (!told && !known)
                {
                    diverge('WinHttpQueryOption', `option ${option} is not known`);
                    return fail(ERROR_WINHTTP_INVALID_OPTION);
                }
                if (known?.only === 'set')
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                if (known?.kinds && !known.kinds.includes(found.kind))
                {
                    return fail(ERROR_WINHTTP_INCORRECT_HANDLE_TYPE);
                }
                const whole = known?.pointer || option === OPTION_PARENT_HANDLE;
                const size = whole ? guest.pointerSize : 4;
                const room = guest.u32(length);
                guest.set32(length, size);
                if (!buffer || room < size)
                {
                    return fail(ERROR_INSUFFICIENT_BUFFER);
                }
                const value = told ? told(found) : optionOf(found, option);
                whole ? guest.setPtr(buffer, value) : guest.set32(buffer, value);
                host.setLastError(0);
                return 1;
            },
        },

        /** Kept for a request that is never sent. */
        WinHttpSetCredentials: {
            sig: 'BOOL WinHttpSetCredentials(HINTERNET hRequest, DWORD AuthTargets, '
                + 'DWORD AuthScheme, LPCWSTR pwszUserName, LPCWSTR pwszPassword, '
                + 'LPVOID pAuthParams)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const { error } = handleOf(handle, ['request']);
                return error ? fail(error) : 1;
            },
        },

        WinHttpQueryDataAvailable: notSent('BOOL WinHttpQueryDataAvailable(HINTERNET hRequest, '
            + 'LPDWORD lpdwNumberOfBytesAvailable)'),

        WinHttpQueryAuthSchemes: notSent('BOOL WinHttpQueryAuthSchemes(HINTERNET hRequest, '
            + 'LPDWORD lpdwSupportedSchemes, LPDWORD lpdwFirstScheme, LPDWORD pdwAuthTarget)'),

        /** No network announces a configuration script: detection fails. */
        WinHttpDetectAutoProxyConfigUrl: {
            sig: 'BOOL WinHttpDetectAutoProxyConfigUrl(DWORD dwAutoDetectFlags, '
                + 'LPWSTR *ppwszAutoConfigUrl)',
            /** @param {number[]} args */
            handler: ([flags, out])=>{
                if ((flags >>> 0) === 0 || !out)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                guest.setPtr(out, 0);
                return fail(ERROR_WINHTTP_AUTODETECTION_FAILED);
            },
        },

        /**
         * The time as HTTP writes one (RFC 1123, "Sun, 06 Nov 1994 08:49:37 GMT"),
         * into a buffer of WINHTTP_TIME_FORMAT_BUFSIZE bytes.
         */
        WinHttpTimeFromSystemTime: {
            sig: 'BOOL WinHttpTimeFromSystemTime(const SYSTEMTIME *pst, LPWSTR pwszTime)',
            /** @param {number[]} args */
            handler: ([time, out])=>{
                if (!time || !out)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const timeField = (/** @type {number} */ at)=>guest.u16(time + at * 2);
                const two = (/** @type {number} */ value)=>String(value).padStart(2, '0');
                const date = `${HTTP_DAYS[timeField(2) % 7]}, ${two(timeField(3))}`
                    + ` ${HTTP_MONTHS[(timeField(1) + 11) % 12]}`
                    + ` ${String(timeField(0)).padStart(4, '0')}`;
                const clock = [4, 5, 6].map(at=>two(timeField(at))).join(':');
                const text = `${date} ${clock} GMT`;
                guest.setText(out, text, true);
                return 1;
            },
        },

        /** An HTTP date, or what a server writes for one, read as WinINet reads it. */
        WinHttpTimeToSystemTime: {
            sig: 'BOOL WinHttpTimeToSystemTime(LPCWSTR pwszTime, SYSTEMTIME *pst)',
            /** @param {number[]} args */
            handler: ([text, out])=>{
                if (!text || !out)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const time = parseInternetTime(guest.wstr(text, MAX_URL));
                [time.year, time.month, time.dayOfWeek, time.day, time.hour, time.minute,
                    time.second, 0].forEach((value, at)=>guest.set16(out + at * 2, value));
                host.setLastError(0);
                return 1;
            },
        },

        /**
         * The callback before, NULL the first time; WINHTTP_INVALID_STATUS_CALLBACK
         * for a handle that is none. Nothing happens here to call it for.
         */
        WinHttpSetStatusCallback: {
            sig: 'WINHTTP_STATUS_CALLBACK WinHttpSetStatusCallback(HINTERNET hInternet, '
                + 'WINHTTP_STATUS_CALLBACK lpfnInternetCallback, DWORD dwNotificationFlags, '
                + 'DWORD_PTR dwReserved)',
            /** @param {number[]} args */
            handler: ([handle, callback])=>{
                const entry = handles.get(handle >>> 0);
                if (!entry)
                {
                    return fail(ERROR_INVALID_HANDLE, INVALID_STATUS_CALLBACK);
                }
                const before = entry.callback;
                entry.callback = callback;
                return before;
            },
        },

        /**
         * WinINet's split, with WinHTTP's two schemes and their numbers
         * (INTERNET_SCHEME_HTTP 1, HTTPS 2). A component asked for with a
         * NULL pointer and a nonzero length is pointed into the URL; one with
         * a buffer is copied with its terminator.
         */
        WinHttpCrackUrl: {
            sig: 'BOOL WinHttpCrackUrl(LPCWSTR pwszUrl, DWORD dwUrlLength, DWORD dwFlags, '
                + 'LPURL_COMPONENTS lpUrlComponents)',
            /** @param {number[]} args */
            handler: ([url, length, , components])=>{
                if (!url || !components
                    || guest.u32(components) !== URL.SIZE)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const text = (length >>> 0) === 0 ? guest.wstr(url, MAX_URL * 2)
                    : guest.text(url, true, (length >>> 0) * 2, true);
                const cracked = crackUrl(text);
                if (!cracked)
                {
                    return fail(ERROR_WINHTTP_INVALID_URL);
                }
                const scheme = /** @type {Record<string, number>} */ (SCHEMES)[
                    cracked.scheme.text.toLowerCase()];
                if (scheme === undefined)
                {
                    return fail(ERROR_WINHTTP_UNRECOGNIZED_SCHEME);
                }
                const base = components;
                guest.set32(base + URL.nScheme, scheme);
                guest.set16(base + URL.nPort, cracked.port);
                for (const [part, pointerAt, lengthAt] of /** @type {const} */ ([
                    ['scheme', URL.lpszScheme, URL.dwSchemeLength],
                    ['host', URL.lpszHostName, URL.dwHostNameLength],
                    ['user', URL.lpszUserName, URL.dwUserNameLength],
                    ['password', URL.lpszPassword, URL.dwPasswordLength],
                    ['path', URL.lpszUrlPath, URL.dwUrlPathLength],
                    ['extra', URL.lpszExtraInfo, URL.dwExtraInfoLength]]))
                {
                    const value = cracked[part];
                    const pointer = guest.ptr(base + pointerAt);
                    const room = guest.u32(base + lengthAt);
                    if (pointer === 0)
                    {
                        if (room !== 0)
                        {
                            guest.setPtr(base + pointerAt,
                                value.text === '' ? 0 : url + value.at * 2);
                            guest.set32(base + lengthAt, value.text.length);
                        }
                        continue;
                    }
                    if (room <= value.text.length)
                    {
                        guest.set32(base + lengthAt, value.text.length + 1);
                        return fail(ERROR_INSUFFICIENT_BUFFER);
                    }
                    guest.setText(pointer, value.text, true);
                    guest.set32(base + lengthAt, value.text.length);
                }
                return 1;
            },
        },

        /**
         * WinINet's assembly, where a port of zero is written too and a scheme nobody named is
         * http. The length is told with the end in it where there is no room for the URL.
         */
        WinHttpCreateUrl: {
            sig: 'BOOL WinHttpCreateUrl(LPURL_COMPONENTS lpUrlComponents, DWORD dwFlags, '
                + 'LPWSTR pwszUrl, LPDWORD pdwUrlLength)',
            /** @param {number[]} args */
            handler: ([components, flags, out, length])=>{
                if (!components || !length || guest.u32(components) !== URL.SIZE)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                /** @param {number} pointerAt @param {number} lengthAt */
                const part = (pointerAt, lengthAt)=>{
                    const pointer = guest.ptr(components + pointerAt);
                    return pointer === 0 ? null
                        : guest.text(pointer, true, guest.u32(components + lengthAt) * 2, true);
                };
                const escaped = (flags & ICU_ESCAPE) !== 0;
                const pieces = {
                    scheme: part(URL.lpszScheme, URL.dwSchemeLength)
                        ?? (guest.u32(components + URL.nScheme) === SCHEMES.https ? 'https'
                            : 'http'),
                    nScheme: 0,
                    host: part(URL.lpszHostName, URL.dwHostNameLength),
                    port: guest.u16(components + URL.nPort),
                    user: part(URL.lpszUserName, URL.dwUserNameLength),
                    password: part(URL.lpszPassword, URL.dwPasswordLength),
                    path: part(URL.lpszUrlPath, URL.dwUrlPathLength),
                    extra: part(URL.lpszExtraInfo, URL.dwExtraInfoLength),
                };
                /** @param {string} char */
                const escape = char=>
                    `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`;
                const url = createUrl(pieces,
                    escaped ? text=>text.replace(NOT_KEPT, escape) : undefined);
                // A character past a byte has no escape.
                if (url === null || escaped && /[^\0-\xff]/.test(`${pieces.path}${pieces.extra}`))
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                if (guest.u32(length) < url.length + 1)
                {
                    guest.set32(length, url.length + 1);
                    return fail(ERROR_INSUFFICIENT_BUFFER);
                }
                if (!out)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                guest.setText(out, url, true);
                guest.set32(length, url.length);
                host.setLastError(0);
                return 1;
            },
        },

        WinHttpConnect: {
            sig: 'HINTERNET WinHttpConnect(HINTERNET hSession, LPCWSTR pswzServerName, '
                + 'INTERNET_PORT nServerPort, DWORD dwReserved)',
            /** @param {number[]} args */
            handler: ([session, server])=>{
                const { error } = handleOf(session, ['session']);
                if (error)
                {
                    return fail(error);
                }
                if (!server)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                return open('connect', session >>> 0);
            },
        },

        WinHttpOpenRequest: {
            sig: 'HINTERNET WinHttpOpenRequest(HINTERNET hConnect, LPCWSTR pwszVerb, '
                + 'LPCWSTR pwszObjectName, LPCWSTR pwszVersion, LPCWSTR pwszReferrer, '
                + 'LPCWSTR *ppwszAcceptTypes, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([connect])=>{
                const { error } = handleOf(connect, ['connect']);
                return error ? fail(error) : open('request', connect >>> 0);
            },
        },

        WinHttpAddRequestHeaders: {
            sig: 'BOOL WinHttpAddRequestHeaders(HINTERNET hRequest, LPCWSTR lpszHeaders, '
                + 'DWORD dwHeadersLength, DWORD dwModifiers)',
            /** @param {number[]} args */
            handler: ([request, headers])=>{
                const { error } = handleOf(request, ['request']);
                if (error)
                {
                    return fail(error);
                }
                return !headers ? fail(ERROR_INVALID_PARAMETER) : 1;
            },
        },

        /**
         * There is nothing behind this library to send through: the server
         * cannot be reached, said at once even on an asynchronous session.
         */
        WinHttpSendRequest: {
            sig: 'BOOL WinHttpSendRequest(HINTERNET hRequest, LPCWSTR lpszHeaders, '
                + 'DWORD dwHeadersLength, LPVOID lpOptional, DWORD dwOptionalLength, '
                + 'DWORD dwTotalLength, DWORD_PTR dwContext)',
            /** @param {number[]} args */
            handler: ([request])=>{
                const { error } = handleOf(request, ['request']);
                if (error)
                {
                    return fail(error);
                }
                diverge('WinHttpSendRequest', 'WinHTTP has no transport: every request fails '
                    + 'to connect, at once');
                return fail(ERROR_WINHTTP_CANNOT_CONNECT);
            },
        },

        WinHttpReceiveResponse: notSent('BOOL WinHttpReceiveResponse(HINTERNET hRequest, '
            + 'LPVOID lpReserved)'),
        WinHttpQueryHeaders: notSent('BOOL WinHttpQueryHeaders(HINTERNET hRequest, '
            + 'DWORD dwInfoLevel, LPCWSTR pwszName, LPVOID lpBuffer, LPDWORD lpdwBufferLength, '
            + 'LPDWORD lpdwIndex)'),
        WinHttpReadData: notSent('BOOL WinHttpReadData(HINTERNET hRequest, LPVOID lpBuffer, '
            + 'DWORD dwNumberOfBytesToRead, LPDWORD lpdwNumberOfBytesRead)'),
        WinHttpWriteData: notSent('BOOL WinHttpWriteData(HINTERNET hRequest, LPCVOID lpBuffer, '
            + 'DWORD dwNumberOfBytesToWrite, LPDWORD lpdwNumberOfBytesWritten)'),

        /** Detection finds no WPAD server; a script by URL cannot be fetched. */
        WinHttpGetProxyForUrl: {
            sig: 'BOOL WinHttpGetProxyForUrl(HINTERNET hSession, LPCWSTR lpcwszUrl, '
                + 'WINHTTP_AUTOPROXY_OPTIONS *pAutoProxyOptions, WINHTTP_PROXY_INFO *pProxyInfo)',
            /** @param {number[]} args */
            handler: ([session, url, options, info])=>{
                const { error } = handleOf(session, ['session']);
                if (error)
                {
                    return fail(error);
                }
                if (!url || !options
                    || !info)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const flags = guest.u32(options);
                if ((flags & (AUTOPROXY_AUTO_DETECT | AUTOPROXY_CONFIG_URL)) === 0)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                return fail((flags & AUTOPROXY_CONFIG_URL) !== 0
                    ? ERROR_WINHTTP_UNABLE_TO_DOWNLOAD_SCRIPT : ERROR_WINHTTP_AUTODETECTION_FAILED);
            },
        },

        WinHttpCreateProxyResolver: {
            sig: 'DWORD WinHttpCreateProxyResolver(HINTERNET hSession, HINTERNET *phResolver)',
            noRoom: 8,
            /** @param {number[]} args */
            handler: ([session, out])=>{
                const { error } = handleOf(session, ['session']);
                if (error)
                {
                    return error;
                }
                if (!out)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                guest.setPtr(out, open('resolver', session >>> 0));
                return 0;
            },
        },

        /**
         * Answered at once rather than through the callback: there is no
         * WPAD server and no script to fetch.
         */
        WinHttpGetProxyForUrlEx: {
            sig: 'DWORD WinHttpGetProxyForUrlEx(HINTERNET hResolver, PCWSTR pcwszUrl, '
                + 'WINHTTP_AUTOPROXY_OPTIONS *pAutoProxyOptions, DWORD_PTR pContext)',
            noRoom: 8,
            /** @param {number[]} args */
            handler: ([resolver, url, options])=>{
                const { error } = handleOf(resolver, ['resolver']);
                if (error)
                {
                    return error;
                }
                if (!url || !options)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                return (guest.u32(options) & AUTOPROXY_CONFIG_URL) !== 0
                    ? ERROR_WINHTTP_UNABLE_TO_DOWNLOAD_SCRIPT : ERROR_WINHTTP_AUTODETECTION_FAILED;
            },
        },

        WinHttpGetProxyResult: {
            sig: 'DWORD WinHttpGetProxyResult(HINTERNET hResolver, '
                + 'WINHTTP_PROXY_RESULT *pProxyResult)',
            noRoom: 8,
            /** @param {number[]} args */
            handler: ([resolver])=>handleOf(resolver, ['resolver']).error
                ?? ERROR_WINHTTP_INCORRECT_HANDLE_STATE,
        },

        WinHttpFreeProxyResult: {
            sig: 'VOID WinHttpFreeProxyResult(WINHTTP_PROXY_RESULT *pProxyResult)',
            handler: ()=>0,
        },
    };
}

/**
 * dhcpcsvc: the DHCP client's API, which a browser asks for the WPAD option.
 * The address here is the run's, not a lease: there is no DHCP server, and a
 * parameter request names an adapter the client does not hold a lease on.
 *
 * @param {Pick<WinhttpHost, 'guest'>} host
 */
export function createDhcpFunctions(host){
    const ERROR_NOT_FOUND = 1168;
    return {
        /** Version 2 of the API */
        DhcpCApiInitialize: {
            sig: 'DWORD DhcpCApiInitialize(LPDWORD Version)',
            /** @param {number[]} args */
            handler: ([version])=>{
                if (version)
                {
                    host.guest.set32(version, 2);
                }
                return 0;
            },
        },
        DhcpCApiCleanup: { sig: 'VOID DhcpCApiCleanup(void)', handler: ()=>0 },
        /** The two PARAMS_ARRAYs are passed by value, two DWORDs each. */
        DhcpRequestParams: {
            sig: 'DWORD DhcpRequestParams(DWORD Flags, LPVOID Reserved, '
                + 'LPWSTR AdapterName, LPDHCPCAPI_CLASSID ClassId, '
                + 'DHCPCAPI_PARAMS_ARRAY SendParams, '
                + 'DHCPCAPI_PARAMS_ARRAY RecdParams, LPBYTE Buffer, '
                + 'LPDWORD pSize, LPWSTR RequestIdStr)',
            argBytes: 44, handler: ()=>ERROR_NOT_FOUND,
        },
    };
}
