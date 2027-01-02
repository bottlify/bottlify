/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * WinHTTP's requests: sent, answered and read over the one way out both HTTP libraries have
 * (`common/http-exchange.js`). Each step of one is one routine: on a synchronous session the
 * calling thread waits for it, called back in between; on an asynchronous one the call is over at
 * once, and a thread of the library's own waits and calls the program back in the same order.
 *
 * The transport answers a request whole, so a name that does not resolve and a server that refuses
 * are one failure, to connect, and the address told of a server is its name.
 */

import { OwnedBytes } from '../common/owned-bytes.js';
import {
    ADD_HEADER, ERROR_HTTP_CANNOT_CONNECT, ERROR_HTTP_HEADER_NOT_FOUND, QUERY_CUSTOM, QUERY_NUMBER,
    QUERY_OF_REQUEST, QUERY_SYSTEMTIME, REPLACE_HEADER, addHeaders, createHttpExchange, headerText,
    ledTo,
} from '../common/http-exchange.js';
import { asCaller } from '../after-wait.js';
import { roomDenied } from '../../../system/byte-range.js';
import { struct } from '../../../system/layout.js';
import { utf8 } from '../../../system/text.js';
import { createCookieJar } from '../wininet/cookies.js';
import { parseInternetTime } from '../wininet/time.js';
import { buildUrl } from '../wininet/url.js';

const ERROR_INVALID_HANDLE = 6;
const ERROR_NOT_ENOUGH_MEMORY = 8;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_WINHTTP_OPERATION_CANCELLED = 12017;
const ERROR_WINHTTP_INCORRECT_HANDLE_STATE = 12019;
const ERROR_WINHTTP_REDIRECT_FAILED = 12156;

/** WINHTTP_FLAG_ASYNC of a session, WINHTTP_FLAG_SECURE of a request. */
const FLAG_ASYNC = 0x10000000;
const FLAG_SECURE = 0x00800000;
/** WINHTTP_CALLBACK_STATUS_*, each a bit of what a callback asked to be told. */
export const STATUS = Object.freeze({ RESOLVING_NAME: 0x1, NAME_RESOLVED: 0x2, CONNECTING: 0x4,
    CONNECTED: 0x8, SENDING_REQUEST: 0x10, REQUEST_SENT: 0x20, RECEIVING_RESPONSE: 0x40,
    RESPONSE_RECEIVED: 0x80, HANDLE_CREATED: 0x400, HANDLE_CLOSING: 0x800, REDIRECT: 0x4000,
    HEADERS_AVAILABLE: 0x20000, DATA_AVAILABLE: 0x40000, READ_COMPLETE: 0x80000,
    WRITE_COMPLETE: 0x100000, REQUEST_ERROR: 0x200000, SENDREQUEST_COMPLETE: 0x400000 });
/** The call a WINHTTP_ASYNC_RESULT is of. */
const API = Object.freeze({ RECEIVE_RESPONSE: 1, QUERY_DATA_AVAILABLE: 2, READ_DATA: 3,
    WRITE_DATA: 4, SEND_REQUEST: 5 });
const WINHTTP_ASYNC_RESULT = struct([['dwResult', 'ptr'], ['dwError', 'u32']]);

/** WINHTTP_OPTION_*: the context, what is off (WINHTTP_DISABLE_*), which redirects are followed
 * and how many, and the times a request may take to connect, to be sent and to be answered. */
export const OPTION = Object.freeze({ CONTEXT: 45, DISABLED: 63, REDIRECTS: 88, MOST_REDIRECTS: 89,
    CONNECT_TIMEOUT: 3, SEND_TIMEOUT: 5, RESPONSE_TIMEOUT: 7 });
const DISABLE_COOKIES = 1;
const DISABLE_REDIRECTS = 2;
/** WINHTTP_OPTION_REDIRECT_POLICY_*: one from https to http is an answer under the second. */
const [REDIRECTS_NEVER, REDIRECTS_SECURE] = [0, 1];

/** WINHTTP_AUTH_SCHEME_*, as a server names each. */
const SCHEMES = Object.freeze({ basic: 1, ntlm: 2, passport1: 4, digest: 8, negotiate: 0x10 });
const AUTH_TARGET_SERVER = 0;
const UNAUTHORIZED = 401;

/** Where a request is: made, on its way, out or with its body still written, and its response
 * asked for and there. */
const STAGES = ['made', 'sending', 'sent', 'writing', 'receiving', 'received'];

/** The most QueryDataAvailable says there is: what WinHTTP has read ahead of the program. */
const READ_AHEAD = 0x2000;
const MAX_TEXT = 0x8000;
const SYSTEMTIME_BYTES = 16;

/**
 * @typedef {import('../common/http-exchange.js').HttpExchangeHost & {
 *     setLastError: (code: number) => void, now?: () => number,
 *     heap?: { allocate: (bytes: number) => number, free: (address: number) => unknown },
 *     callGuest?: (call: { entry: number, args: number[], thread: any }) => Promise<number>,
 *     serviceThread?: (name: string) => Runner
 * }} WinhttpHost
 *     `callGuest`, `serviceThread`: how a program's status callback is called, and the thread that
 *     calls it for an asynchronous session
 */
/** A thread of the library's own, which takes what it is handed in turn.
 * @typedef {{ run: (job: (thread: any) => Promise<void>) => void }} Runner */
/**
 * @typedef {{ kind: 'session' | 'connect' | 'request' | 'resolver', parent: number, self: number,
 *     callback: number, told: number, options: Map<number, number>, state: any, context?: number,
 *     runner?: Runner | null, closed: Promise<number>, close: (error: number) => void
 * }} WinhttpHandle
 *     `told`: what the callback is told of (WINHTTP_CALLBACK_FLAG_*); `context`: what it is given,
 *     where a request was sent with its own; `runner`: an asynchronous request's thread;
 *     `closed`: the error a wait ends with as the handle closes
 */
/**
 * @typedef {import('../common/http-exchange.js').HttpSending} HttpSending
 * @typedef {null | { text: string } | { dword: number } | { handle: number }
 *     | { at: number, length: number } | { api: number, error: number }} Info
 *     what a callback is given beside the status
 * @typedef {(status: number, info?: Info) => Promise<unknown>} Notify
 */

/** @param {number} ms  an option's, 0 and -1 for ever */
const endless = ms=>ms === 0 || ms === 0xffffffff;

/**
 * @param {WinhttpHost} host
 * @param {{ handles: Map<number, WinhttpHandle>,
 *     open: (kind: WinhttpHandle['kind'], parent: number, state?: any) => number,
 *     handleOf: (handle: number, kinds: string[]) => { found?: WinhttpHandle, error?: number },
 *     optionOf: (entry: WinhttpHandle, option: number) => number,
 *     answerText: (buffer: number, length: number, text: string) => number,
 *     fail: (code: number, value?: number) => number,
 *     diverge: (api: string, detail: string) => void }} tree
 */
export function createRequests(host, { handles, open, handleOf, optionOf, answerText, fail,
    diverge })
{
    const { guest } = host;
    const http = createHttpExchange(host, 'WinHTTP');
    const RESULT = WINHTTP_ASYNC_RESULT.at(guest.pointerSize);
    /** The library's threads no asynchronous request is on: as many were made as there were
     * requests at once. @type {Runner[]} */
    const idle = [];
    const done = ()=>{
        host.setLastError(0);
        return 1;
    };
    /** @param {number} pointer @param {number} [units]  none or -1: to its end */
    const textAt = (pointer, units = 0xffffffff)=>(!pointer ? ''
        : units === 0xffffffff ? guest.wstr(pointer, MAX_TEXT * 2)
            : guest.text(pointer, true, units * 2, true));
    /** @param {WinhttpHandle} entry @returns {WinhttpHandle} */
    const sessionOf = entry=>{
        const parent = handles.get(entry.parent);
        return parent ? sessionOf(parent) : entry;
    };
    /** @param {WinhttpHandle} entry @param {number} status */
    const isTold = (entry, status)=>entry.callback !== 0 && (entry.told & status) !== 0;

    /**
     * The program's callback called on a thread, what it is given laid out for it.
     *
     * @param {any} thread @param {number} handle @param {WinhttpHandle} entry
     * @param {number} status @param {Info} info
     */
    const callBack = async(thread, handle, entry, status, info)=>{
        const context = entry.context ?? optionOf(entry, OPTION.CONTEXT);
        /** @param {number} at @param {number} length */
        const call = (at, length)=>host.callGuest?.({ entry: entry.callback, thread,
            args: [handle, context, status, at, length] });
        if (info === null || 'at' in info)
        {
            return await call(info?.at ?? 0, info?.length ?? 0);
        }
        const length = 'text' in info ? (info.text.length + 1) * 2 : 'dword' in info ? 4
            : 'handle' in info ? guest.pointerSize : RESULT.SIZE;
        const at = host.heap?.allocate(length) ?? 0;
        if (at === 0)
        {
            host.divergence?.('WinHTTP', 'no room to tell a callback what happened', 'loss');
            return undefined;
        }
        try
        {
            'text' in info ? guest.setText(at, info.text, true)
                : 'dword' in info ? guest.set32(at, info.dword)
                    : 'handle' in info ? guest.setPtr(at, info.handle) : guest.fill(at, 0, length);
            if ('api' in info)
            {
                guest.setPtr(at + RESULT.dwResult, info.api);
                guest.set32(at + RESULT.dwError, info.error);
            }
            return await call(at, length);
        }
        finally
        {
            host.heap?.free(at);
        }
    };
    /** Tells a handle's callback on a thread. @param {number} handle @param {WinhttpHandle} entry
     * @param {any} thread @returns {Notify} */
    const notifier = (handle, entry, thread)=>async(status, info = null)=>{
        isTold(entry, status) && await callBack(thread, handle, entry, status, info);
    };
    /**
     * Work of an asynchronous handle's, on the thread of the library's it has from its first until
     * it closes: one after another, so each tells its end before the next begins. That thread waits
     * for the server too, as one of the program's that is at a call.
     *
     * @param {WinhttpHandle} entry @param {(thread: any) => Promise<void>} job
     */
    const onIts = (entry, job)=>{
        entry.runner ??= idle.pop() ?? host.serviceThread?.('winhttp') ?? null;
        entry.runner?.run(job);
    };

    /**
     * A step of a request: `work` answers its error. On an asynchronous session the call is over
     * at once, and a failure is told like an end is.
     *
     * @param {number} handle @param {WinhttpHandle} entry @param {number} api
     * @param {(notify: Notify, isAsync: boolean) => Promise<number>} work
     * @returns {number | Promise<number>}
     */
    const step = (handle, entry, api, work)=>{
        if (!sessionOf(entry).state.isAsync)
        {
            const as = asCaller(host);
            return work(notifier(handle, entry, host.callerThread?.()), false)
                .then(error=>as(()=>(error === 0 ? done() : fail(error))));
        }
        onIts(entry, async thread=>{
            const notify = notifier(handle, entry, thread);
            const error = await work(notify, true);
            error !== 0 && await notify(STATUS.REQUEST_ERROR, { api, error });
        });
        return done();
    };

    /** A handle just made, told of on the caller's thread where anyone asked to be.
     * @param {number} handle @returns {number | Promise<number>} */
    const made = handle=>{
        const entry = /** @type {WinhttpHandle} */ (handles.get(handle));
        host.setLastError(0);
        return !isTold(entry, STATUS.HANDLE_CREATED) ? handle
            : notifier(handle, entry, host.callerThread?.())(STATUS.HANDLE_CREATED, { handle })
                .then(()=>handle);
    };

    /** A request's handle in one of `states`, or the error said. @param {number} handle
     * @param {string[]} states @returns {WinhttpHandle | null} */
    const requestIn = (handle, states)=>{
        const { found, error } = handleOf(handle, ['request']);
        const why = error ?? (states.includes(found?.state.stage) ? 0
            : ERROR_WINHTTP_INCORRECT_HANDLE_STATE);
        why !== 0 && fail(why);
        return why === 0 ? found ?? null : null;
    };

    /**
     * The request on its way out and its reply in, kept for the response to be asked for: 0, or
     * why there is none.
     *
     * @param {WinhttpHandle} entry @returns {Promise<number>}
     */
    const exchanged = entry=>{
        const { state } = entry;
        const { file, body } = state;
        const times = [OPTION.CONNECT_TIMEOUT, OPTION.SEND_TIMEOUT, OPTION.RESPONSE_TIMEOUT]
            .map(option=>optionOf(entry, option));
        const isJarred = (optionOf(entry, OPTION.DISABLED) & DISABLE_COOKIES) === 0;
        state.file = null;
        return Promise.resolve(http.ask(state.sending, {
            cookies: isJarred ? sessionOf(entry).state.cookies : null,
            timeoutMs: times.some(endless) ? 0 : times.reduce((sum, ms)=>sum + ms, 0),
            closed: entry.closed,
            settled: ()=>state.responseFile === file || file?.dispose(),
        }, (error, reply)=>{
            if (reply && handles.has(entry.self))
            {
                http.keep(state, reply, file, body);
            }
            return error;
        }));
    };
    /** @param {HttpSending} sending  the bytes of its head as they would go out */
    const headLength = ({ method, url, headers })=>Object.entries(headers).reduce(
        (sum, [name, value])=>sum + name.length + value.length + 4,
        `${method} ${new URL(url).pathname} HTTP/1.1\r\n\r\n`.length);

    /**
     * The way to a server and the request out to it, each step told as it is passed.
     *
     * @param {WinhttpHandle} entry @param {Notify} notify @param {boolean} isWhole  none of the
     *     body comes later
     */
    const sendOut = async(entry, notify, isWhole)=>{
        const { state } = entry;
        const { host: server, hostname } = new URL(state.sending.url);
        const known = sessionOf(entry).state.connected;
        const isNew = !known.has(server);
        if (isNew)
        {
            await notify(STATUS.RESOLVING_NAME, { text: hostname });
            await notify(STATUS.NAME_RESOLVED, { text: hostname });
            await notify(STATUS.CONNECTING, { text: hostname });
        }
        const error = isWhole ? await exchanged(entry) : 0;
        if (error !== 0)
        {
            return error;
        }
        isNew && await notify(STATUS.CONNECTED, { text: hostname });
        known.add(server);
        await notify(STATUS.SENDING_REQUEST);
        await notify(STATUS.REQUEST_SENT, { dword: headLength(state.sending)
            + (state.body?.length ?? 0) });
        return handles.has(entry.self) ? 0 : ERROR_WINHTTP_OPERATION_CANCELLED;
    };

    /** What is still to be read of a response leads on, where the program follows it.
     * @param {WinhttpHandle} entry @returns {HttpSending | null} */
    const followed = entry=>{
        const { sending, response } = entry.state;
        const policy = optionOf(entry, OPTION.REDIRECTS);
        const next = policy === REDIRECTS_NEVER
            || (optionOf(entry, OPTION.DISABLED) & DISABLE_REDIRECTS) !== 0
            ? null : ledTo(sending, response);
        return next && policy === REDIRECTS_SECURE && sending.url.startsWith('https:')
            && next.url.startsWith('http:') ? null : next;
    };

    /** Bytes of the program's put on the body. @param {any} state @param {number} address
     * @param {number} length @param {string} api @returns {number} the error */
    const append = (state, address, length, api)=>{
        try
        {
            state.file ??= new OwnedBytes(undefined, guest.run);
            state.file.append(guest, address, length, Infinity);
            return 0;
        }
        catch (e){
            if (!roomDenied(e))
            {
                throw e;
            }
            host.divergence?.(api, 'No room for the request body', 'loss');
            return ERROR_NOT_ENOUGH_MEMORY;
        }
    };
    /** The body as it is now is the request's. @param {any} state */
    const closeBody = state=>{
        state.body = state.file?.used ? state.file.result() : null;
        // The transport can still be reading it after the process is over.
        state.file?.detach();
        state.sending = { ...state.sending, body: state.body };
    };

    /** @param {number} handle */
    const drop = handle=>{
        const entry = /** @type {WinhttpHandle} */ (handles.get(handle));
        // What it has of its parent's, which goes next.
        entry.context ??= optionOf(entry, OPTION.CONTEXT);
        handles.delete(handle);
        entry.state.file?.dispose();
        entry.state.responseFile?.dispose();
        entry.close?.(ERROR_WINHTTP_OPERATION_CANCELLED);
        return entry;
    };

    /** What a request is for. @param {WinhttpHandle} entry */
    const urlOf = ({ parent, state })=>{
        const { host: server, port } = handles.get(parent)?.state ?? {};
        return state.sending?.url ?? buildUrl({ host: server, port, secure: state.secure,
            objectName: state.objectName });
    };

    const functions = {
        WinHttpOpen: {
            sig: 'HINTERNET WinHttpOpen(LPCWSTR pszAgentW, DWORD dwAccessType, '
                + 'LPCWSTR pszProxyW, LPCWSTR pszProxyBypassW, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([agent, , , , flags])=>open('session', 0, { agent: textAt(agent),
                isAsync: (flags & FLAG_ASYNC) !== 0, cookies: createCookieJar({ now: host.now }),
                connected: new Set() }),
        },

        /** With everything opened under it, each told of its end once its last step is over. */
        WinHttpCloseHandle: {
            sig: 'BOOL WinHttpCloseHandle(HINTERNET hInternet)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const entry = handles.get(handle);
                if (!entry)
                {
                    return fail(ERROR_INVALID_HANDLE);
                }
                const isAsync = sessionOf(entry).state.isAsync === true;
                const going = [handle];
                for (const one of going)
                {
                    going.push(...[...handles].filter(([, { parent }])=>parent === one)
                        .map(([child])=>child));
                }
                const gone = going.reverse().map(one=>/** @type {const} */ ([one, drop(one)]));
                /** @param {any} thread @param {number} one @param {WinhttpHandle} its */
                const ended = (thread, one, its)=>notifier(one, its, thread)(
                    STATUS.HANDLE_CLOSING, { handle: one });
                if (isAsync)
                {
                    // Each once its steps are over, and those above it after.
                    /** @type {Promise<unknown>} */
                    let last = Promise.resolve();
                    for (const [one, its] of gone)
                    {
                        if (its.runner || isTold(its, STATUS.HANDLE_CLOSING))
                        {
                            const before = last;
                            last = new Promise(resolve=>onIts(its, async thread=>{
                                await before;
                                await ended(thread, one, its);
                                its.runner && idle.push(its.runner);
                                resolve(undefined);
                            }));
                        }
                    }
                    return done();
                }
                const told = gone.filter(([, its])=>isTold(its, STATUS.HANDLE_CLOSING));
                if (told.length === 0)
                {
                    return done();
                }
                const thread = host.callerThread?.();
                const as = asCaller(host);
                return (async()=>{
                    for (const [one, its] of told)
                    {
                        await ended(thread, one, its);
                    }
                })().then(()=>as(done));
            },
        },

        WinHttpConnect: {
            sig: 'HINTERNET WinHttpConnect(HINTERNET hSession, LPCWSTR pswzServerName, '
                + 'INTERNET_PORT nServerPort, DWORD dwReserved)',
            /** @param {number[]} args */
            handler: ([session, server, port])=>{
                const { error } = handleOf(session, ['session']);
                return error || !server ? fail(error ?? ERROR_INVALID_PARAMETER)
                    : made(open('connect', session, { host: textAt(server),
                        port: port & 0xffff }));
            },
        },

        WinHttpOpenRequest: {
            sig: 'HINTERNET WinHttpOpenRequest(HINTERNET hConnect, LPCWSTR pwszVerb, '
                + 'LPCWSTR pwszObjectName, LPCWSTR pwszVersion, LPCWSTR pwszReferrer, '
                + 'LPCWSTR *ppwszAcceptTypes, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([connect, verb, object, , referrer, accepts, flags])=>{
                const { found, error } = handleOf(connect, ['connect']);
                if (!found)
                {
                    return fail(error ?? ERROR_INVALID_HANDLE);
                }
                /** @type {[string, string][]} */
                const headers = [];
                const taken = [];
                for (let at = accepts; at && guest.ptr(at) !== 0; at += guest.pointerSize)
                {
                    taken.push(textAt(guest.ptr(at)));
                }
                taken.length > 0 && headers.push(['Accept', taken.join(', ')]);
                referrer && headers.push(['Referer', textAt(referrer)]);
                const objectName = textAt(object) || '/';
                return made(open('request', connect, { verb: textAt(verb) || 'GET', headers,
                    objectName: objectName.startsWith('/') ? objectName : `/${objectName}`,
                    secure: (flags & FLAG_SECURE) !== 0, stage: 'made', response: null,
                    readOffset: 0, file: null, body: null, sending: null }));
            },
        },

        WinHttpAddRequestHeaders: {
            sig: 'BOOL WinHttpAddRequestHeaders(HINTERNET hRequest, LPCWSTR lpszHeaders, '
                + 'DWORD dwHeadersLength, DWORD dwModifiers)',
            /** @param {number[]} args */
            handler: ([request, headers, length, modifiers])=>{
                const { found, error } = handleOf(request, ['request']);
                const why = error ?? (!headers || length === 0 ? ERROR_INVALID_PARAMETER
                    : addHeaders(found?.state.headers, textAt(headers, length), modifiers));
                return why === 0 ? done() : fail(why);
            },
        },

        /**
         * The headers and what there is of the body; where dwTotalLength says there is more, the
         * request leaves as its response is asked for.
         */
        WinHttpSendRequest: {
            sig: 'BOOL WinHttpSendRequest(HINTERNET hRequest, LPCWSTR lpszHeaders, '
                + 'DWORD dwHeadersLength, LPVOID lpOptional, DWORD dwOptionalLength, '
                + 'DWORD dwTotalLength, DWORD_PTR dwContext)',
            /** @param {number[]} args */
            handler: ([handle, headers, headersLength, optional, length, total, context])=>{
                const { found: entry, error } = handleOf(handle, ['request']);
                if (!entry)
                {
                    return fail(error ?? ERROR_INVALID_HANDLE);
                }
                const { state } = entry;
                const wrong = !headers || headersLength === 0 ? 0 : addHeaders(state.headers,
                    textAt(headers, headersLength), (ADD_HEADER | REPLACE_HEADER) >>> 0);
                if (wrong !== 0)
                {
                    return fail(wrong);
                }
                if (!http.online())
                {
                    diverge('WinHttpSendRequest', 'the machine has no network: every request fails '
                        + 'to connect, at once');
                    return fail(ERROR_HTTP_CANNOT_CONNECT);
                }
                if (context)
                {
                    entry.context = context;
                }
                state.file?.dispose();
                state.file = null;
                http.keep(state, null);
                const short = optional && length
                    ? append(state, optional, length, 'WinHttpSendRequest') : 0;
                if (short !== 0)
                {
                    return fail(short);
                }
                const { agent } = sessionOf(entry).state;
                const has = (/** @type {string} */ wanted)=>state.headers.some(
                    (/** @type {[string, string]} */ [name])=>name.toLowerCase() === wanted);
                state.sending = null;
                state.sending = { method: state.verb, body: null, url: urlOf(entry),
                    headers: { ...agent && !has('user-agent') ? { 'User-Agent': agent } : {},
                        ...state.login && !has('authorization')
                            ? { Authorization: state.login } : {},
                        ...Object.fromEntries(state.headers) } };
                const isWhole = total <= length;
                isWhole && closeBody(state);
                state.stage = 'sending';
                return step(handle, entry, API.SEND_REQUEST, async(notify, isAsync)=>{
                    const failed = await sendOut(entry, notify, isWhole);
                    state.stage = failed !== 0 ? 'made' : isWhole ? 'sent' : 'writing';
                    failed === 0 && isAsync && await notify(STATUS.SENDREQUEST_COMPLETE);
                    return failed;
                });
            },
        },

        WinHttpWriteData: {
            sig: 'BOOL WinHttpWriteData(HINTERNET hRequest, LPCVOID lpBuffer, '
                + 'DWORD dwNumberOfBytesToWrite, LPDWORD lpdwNumberOfBytesWritten)',
            /** @param {number[]} args */
            handler: ([handle, buffer, length, written])=>{
                const entry = requestIn(handle, ['writing']);
                if (!entry)
                {
                    return 0;
                }
                const why = length === 0 ? 0 : !buffer ? ERROR_INVALID_PARAMETER
                    : append(entry.state, buffer, length, 'WinHttpWriteData');
                if (why !== 0)
                {
                    return fail(why);
                }
                written && guest.set32(written, length);
                return !sessionOf(entry).state.isAsync ? done()
                    : step(handle, entry, API.WRITE_DATA, async notify=>{
                        await notify(STATUS.WRITE_COMPLETE, { dword: length });
                        return 0;
                    });
            },
        },

        /** The response, past the redirects that are followed. */
        WinHttpReceiveResponse: {
            sig: 'BOOL WinHttpReceiveResponse(HINTERNET hRequest, LPVOID lpReserved)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const entry = requestIn(handle, ['sent', 'writing']);
                if (!entry)
                {
                    return 0;
                }
                const { state } = entry;
                const isLate = state.stage === 'writing';
                isLate && closeBody(state);
                state.stage = 'receiving';
                return step(handle, entry, API.RECEIVE_RESPONSE, async(notify, isAsync)=>{
                    let failed = isLate ? await exchanged(entry) : 0;
                    for (let hops = 0; failed === 0; hops++)
                    {
                        await notify(STATUS.RECEIVING_RESPONSE);
                        await notify(STATUS.RESPONSE_RECEIVED,
                            { dword: state.response.body.length });
                        const next = followed(entry);
                        if (next === null)
                        {
                            break;
                        }
                        if (hops >= optionOf(entry, OPTION.MOST_REDIRECTS))
                        {
                            failed = ERROR_WINHTTP_REDIRECT_FAILED;
                            break;
                        }
                        await notify(STATUS.REDIRECT, { text: next.url });
                        // A body asked for again is the one that was sent.
                        state.sending = { ...next, body: next.body && state.body };
                        failed = await sendOut(entry, notify, true);
                    }
                    state.stage = failed === 0 ? 'received' : 'made';
                    failed === 0 && isAsync && await notify(STATUS.HEADERS_AVAILABLE);
                    return failed;
                });
            },
        },

        WinHttpQueryHeaders: {
            sig: 'BOOL WinHttpQueryHeaders(HINTERNET hRequest, DWORD dwInfoLevel, '
                + 'LPCWSTR pwszName, LPVOID lpBuffer, LPDWORD lpdwBufferLength, LPDWORD lpdwIndex)',
            /** @param {number[]} args */
            handler: ([handle, level, name, buffer, length, index])=>{
                const entry = requestIn(handle, (level & QUERY_OF_REQUEST) !== 0 ? STAGES
                    : ['received']);
                if (!entry)
                {
                    return 0;
                }
                if (!length || (level & 0xffff) === QUERY_CUSTOM && !name)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const which = index ? guest.u32(index) : 0;
                const text = headerText(/** @type {any} */ (entry.state), level, which,
                    ()=>textAt(name), ERROR_WINHTTP_INCORRECT_HANDLE_STATE);
                if (typeof text === 'number')
                {
                    return fail(text);
                }
                const number = (level & QUERY_NUMBER) !== 0 ? Number.parseInt(text, 10) : 0;
                if (!Number.isFinite(number))
                {
                    return fail(ERROR_HTTP_HEADER_NOT_FOUND);
                }
                const time = (level & QUERY_SYSTEMTIME) !== 0 ? parseInternetTime(text) : null;
                const size = time ? SYSTEMTIME_BYTES : 4;
                if ((level & (QUERY_NUMBER | QUERY_SYSTEMTIME)) === 0)
                {
                    if (answerText(buffer, length, text) === 0)
                    {
                        return 0;
                    }
                }
                else
                {
                    const room = guest.u32(length);
                    guest.set32(length, size);
                    if (!buffer || room < size)
                    {
                        return fail(ERROR_INSUFFICIENT_BUFFER);
                    }
                    time ? [time.year, time.month, time.dayOfWeek, time.day, time.hour,
                        time.minute, time.second, 0].forEach((value, at)=>
                        guest.set16(buffer + at * 2, value)) : guest.set32(buffer, number);
                }
                index && guest.set32(index, which + 1);
                return done();
            },
        },

        WinHttpQueryDataAvailable: {
            sig: 'BOOL WinHttpQueryDataAvailable(HINTERNET hRequest, '
                + 'LPDWORD lpdwNumberOfBytesAvailable)',
            /** @param {number[]} args */
            handler: ([handle, out])=>{
                const entry = requestIn(handle, ['received']);
                if (!entry)
                {
                    return 0;
                }
                const ready = Math.min(READ_AHEAD, http.left(/** @type {any} */ (entry.state)));
                out && guest.set32(out, ready);
                return !sessionOf(entry).state.isAsync ? done()
                    : step(handle, entry, API.QUERY_DATA_AVAILABLE, async notify=>{
                        await notify(STATUS.DATA_AVAILABLE, { dword: ready });
                        return 0;
                    });
            },
        },

        WinHttpReadData: {
            sig: 'BOOL WinHttpReadData(HINTERNET hRequest, LPVOID lpBuffer, '
                + 'DWORD dwNumberOfBytesToRead, LPDWORD lpdwNumberOfBytesRead)',
            /** @param {number[]} args */
            handler: ([handle, buffer, length, out])=>{
                const entry = requestIn(handle, ['received']);
                if (!entry)
                {
                    return 0;
                }
                const read = http.read(/** @type {any} */ (entry.state), buffer, length);
                out && guest.set32(out, read);
                return !sessionOf(entry).state.isAsync ? done()
                    : step(handle, entry, API.READ_DATA, async notify=>{
                        await notify(STATUS.READ_COMPLETE, { at: buffer, length: read });
                        return 0;
                    });
            },
        },

        /** A basic name and password, which go out with the request from then on; the schemes
         * that answer a server's challenge have nobody to. */
        WinHttpSetCredentials: {
            sig: 'BOOL WinHttpSetCredentials(HINTERNET hRequest, DWORD AuthTargets, '
                + 'DWORD AuthScheme, LPCWSTR pwszUserName, LPCWSTR pwszPassword, '
                + 'LPVOID pAuthParams)',
            /** @param {number[]} args */
            handler: ([handle, target, scheme, user, password])=>{
                const { found, error } = handleOf(handle, ['request']);
                if (!found)
                {
                    return fail(error ?? ERROR_INVALID_HANDLE);
                }
                if (scheme !== SCHEMES.basic || target !== AUTH_TARGET_SERVER)
                {
                    diverge('WinHttpSetCredentials', 'only a basic login to a server is sent');
                    return done();
                }
                const bytes = utf8.encode(`${textAt(user)}:${textAt(password)}`);
                found.state.login = `Basic ${btoa(String.fromCharCode(...bytes))}`;
                return done();
            },
        },

        WinHttpQueryAuthSchemes: {
            sig: 'BOOL WinHttpQueryAuthSchemes(HINTERNET hRequest, LPDWORD lpdwSupportedSchemes, '
                + 'LPDWORD lpdwFirstScheme, LPDWORD pdwAuthTarget)',
            /** @param {number[]} args */
            handler: ([handle, supported, first, target])=>{
                const entry = requestIn(handle, ['received']);
                if (!entry)
                {
                    return 0;
                }
                if (!supported || !first || !target)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const { status, headers } = entry.state.response;
                const names = [...(status === UNAUTHORIZED ? headers['www-authenticate'] ?? '' : '')
                    .matchAll(/(?:^|,)\s*([a-z0-9]+)(?=\s|,|$)/gi)].map(([, name])=>
                    /** @type {Record<string, number>} */ (SCHEMES)[name.toLowerCase()] ?? 0)
                    .filter(Boolean);
                if (names.length === 0)
                {
                    return fail(ERROR_WINHTTP_INCORRECT_HANDLE_STATE);
                }
                guest.set32(supported, names.reduce((all, one)=>all | one, 0));
                guest.set32(first, names[0]);
                guest.set32(target, AUTH_TARGET_SERVER);
                return done();
            },
        },
    };
    return { functions, urlOf };
}
