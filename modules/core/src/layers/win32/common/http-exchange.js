/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A request and its response, for WinINet and WinHTTP alike: the headers a program gathers, the one
 * way out through the embedder's `http`, what came back, where it leads, and what is read of it.
 * The two share the numbers of their header queries, modifiers and errors; handles and callbacks
 * are each one's own. Without a transport a request fails as one to an unreachable server does,
 * never with a made-up response.
 */

import { liesIn } from '../../../system/buffer-now.js';
import { afterWait } from '../after-wait.js';

export const ERROR_HTTP_CANNOT_CONNECT = 12029;
const ERROR_HTTP_TIMEOUT = 12002;
export const ERROR_HTTP_HEADER_NOT_FOUND = 12150;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_HTTP_INVALID_HEADER = 12153;
const ERROR_HTTP_HEADER_ALREADY_EXISTS = 12155;

/** What a header query is of, in its low word, and how it is answered, past it. */
export const QUERY_CUSTOM = 0xffff;
export const QUERY_NUMBER = 0x20000000;
export const QUERY_SYSTEMTIME = 0x40000000;
export const QUERY_OF_REQUEST = 0x80000000;
const QUERY_VERSION = 18;
const QUERY_STATUS_CODE = 19;
const QUERY_STATUS_TEXT = 20;
const QUERY_RAW_HEADERS = 21;
const QUERY_RAW_HEADERS_CRLF = 22;
/** The header each of the others is of. */
const QUERY_HEADERS = new Map([
    [0, 'mime-version'], [1, 'content-type'], [2, 'content-transfer-encoding'],
    [3, 'content-id'], [4, 'content-description'], [5, 'content-length'],
    [6, 'content-language'], [7, 'allow'], [8, 'public'], [9, 'date'], [10, 'expires'],
    [11, 'last-modified'], [12, 'message-id'], [13, 'uri'], [14, 'derived-from'],
    [15, 'cost'], [16, 'link'], [17, 'pragma'], [23, 'connection'], [24, 'accept'],
    [25, 'accept-charset'], [26, 'accept-encoding'], [27, 'accept-language'],
    [28, 'authorization'], [29, 'content-encoding'], [30, 'forwarded'], [31, 'from'],
    [32, 'if-modified-since'], [33, 'location'], [34, 'orig-uri'], [35, 'referer'],
    [36, 'retry-after'], [37, 'server'], [38, 'title'], [39, 'user-agent'],
    [40, 'www-authenticate'], [41, 'proxy-authenticate'], [42, 'accept-ranges'],
    [43, 'set-cookie'], [44, 'cookie'], [46, 'refresh'], [47, 'content-disposition'],
    [48, 'age'], [49, 'cache-control'], [50, 'content-base'], [51, 'content-location'],
    [52, 'content-md5'], [53, 'content-range'], [54, 'etag'], [55, 'host'],
    [56, 'if-match'], [57, 'if-none-match'], [58, 'if-range'], [59, 'if-unmodified-since'],
    [60, 'max-forwards'], [61, 'proxy-authorization'], [62, 'range'],
    [63, 'transfer-encoding'], [64, 'upgrade'], [65, 'vary'], [66, 'via'], [67, 'warning'],
    [68, 'expect'], [69, 'proxy-connection'], [70, 'unless-modified-since'],
]);

/** HttpAddRequestHeaders' modifiers, and WinHttpAddRequestHeaders'. */
const ADD_IF_NEW = 0x10000000;
const COALESCE_WITH_COMMA = 0x40000000;
const COALESCE_WITH_SEMICOLON = 0x01000000;
export const ADD_HEADER = 0x20000000;
export const REPLACE_HEADER = 0x80000000;

/** The answers that lead elsewhere. */
const LEADS = new Set([301, 302, 303, 307, 308]);

/**
 * @typedef {Object} HttpResponse
 * @property {number} status
 * @property {string} [statusText]
 * @property {Record<string, string>} [headers]  Names are matched case-insensitively.
 * @property {Uint8Array} [body]
 */
/** What leaves: `body` is borrowed until the transport's promise settles.
 * @typedef {{ method: string, url: string, headers: Record<string, string>,
 *     body: Uint8Array | null }} HttpSending */
/** @typedef {(request: HttpSending) => Promise<HttpResponse>} HttpTransport */
/** What came back, its headers' names in lower case.
 * @typedef {{ status: number, statusText: string, headers: Record<string, string>,
 *     body: Uint8Array }} HttpReply */
/** @typedef {[string, string][]} HeaderList */
/** What is known of a request: what it is, and its reply once there is one, with the place its
 * body is read from and the upload that body lies in, where the transport answered with it.
 * @typedef {{ verb: string, objectName: string, headers: HeaderList, response: HttpReply | null,
 *     readOffset: number, responseFile?: import('./owned-bytes.js').OwnedBytes | null,
 *     [more: string]: any }} HttpMessage */

/** `timeoutMs`: how long it may take, 0 for ever; `closed`: the error it ends with where its handle
 * closes first; `settled`: the transport is done with the body, which may be after it was over.
 * @typedef {{ cookies: ReturnType<typeof import('../wininet/cookies.js').createCookieJar> | null,
 *     timeoutMs?: number, closed?: Promise<number>, settled?: () => void }} HttpTerms */

/**
 * @typedef {Object} HttpExchangeHost
 * @property {() => any} [callerThread]  With `answering`, the bridge's: `afterWait`'s.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {import('./guest.js').Guest} guest
 * @property {HttpTransport | null} [request]  Absent means offline.
 * @property {(api: string, detail: string, kind?: string) => void} [divergence]
 */

/** A "Name: value" block's headers, the last of a name. @param {string} text
 * @returns {Record<string, string>} */
export function parseHeaders(text){
    /** @type {Record<string, string>} */
    const headers = {};
    for (const line of text.split(/\r?\n/))
    {
        const colon = line.indexOf(':');
        const name = colon <= 0 ? '' : line.slice(0, colon).trim();
        if (name)
        {
            headers[name] = line.slice(colon + 1).trim();
        }
    }
    return headers;
}

/**
 * One or more "Name: value" lines, split at any run of CR and LF, each applied by the modifier.
 * REPLACE takes the first header of the name out and puts the new one at the end - or only takes
 * it out, for an empty value - and falls back to adding only with ADD; ADD_IF_NEW refuses a name
 * already there; COALESCE folds the value into the first of the name; ADD, and none, append.
 *
 * @param {HeaderList} list @param {string} text @param {number} modifiers
 * @returns {number} 0, or the error
 */
export function addHeaders(list, text, modifiers){
    const lines = text.split(/[\r\n]+/).filter(line=>line.trim() !== ''); // cold: a request
    if (lines.length === 0)
    {
        return ERROR_INVALID_PARAMETER;
    }
    for (const line of lines)
    {
        const colon = line.indexOf(':');
        if (colon <= 0)
        {
            return ERROR_HTTP_INVALID_HEADER;
        }
        const name = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        // cold: a request
        const found = list.findIndex(([held])=>held.toLowerCase() === name.toLowerCase());
        if ((modifiers & REPLACE_HEADER) !== 0)
        {
            if (found !== -1)
            {
                list.splice(found, 1);
            }
            else if ((modifiers & ADD_HEADER) === 0)
            {
                return ERROR_HTTP_HEADER_NOT_FOUND;
            }
            if (value !== '')
            {
                list.push([name, value]);
            }
            continue;
        }
        if (value === '')
        {
            return ERROR_INVALID_PARAMETER;
        }
        if ((modifiers & ADD_IF_NEW) !== 0 && found !== -1)
        {
            return ERROR_HTTP_HEADER_ALREADY_EXISTS;
        }
        const separator = (modifiers & COALESCE_WITH_COMMA) !== 0 ? ', '
            : (modifiers & COALESCE_WITH_SEMICOLON) !== 0 ? '; ' : null;
        if (separator !== null && found !== -1)
        {
            list[found][1] += separator + value;
            continue;
        }
        list.push([name, value]);
    }
    return 0;
}

/**
 * What a header query reads, or why it reads nothing. Of a request it is what will be sent; of a
 * response that is not there, `missing`.
 *
 * @param {HttpMessage} message @param {number} level
 * @param {number} index  which of a name's @param {() => string} custom  the name of a custom one
 * @param {number} missing @returns {string | number}  the text, or the error
 */
export function headerText(message, level, index, custom, missing){
    const query = level & 0xffff;
    const nameOf = ()=>(query === QUERY_CUSTOM ? custom().toLowerCase() : QUERY_HEADERS.get(query));
    if ((level & QUERY_OF_REQUEST) !== 0)
    {
        if (query === QUERY_RAW_HEADERS_CRLF || query === QUERY_RAW_HEADERS)
        {
            const lines = [`${message.verb} ${message.objectName} HTTP/1.1`,
                ...message.headers.map(([name, value])=>`${name}: ${value}`)]; // cold: a request
            return query === QUERY_RAW_HEADERS ? `${lines.join('\0')}\0`
                : `${lines.join('\r\n')}\r\n\r\n`;
        }
        const name = nameOf();
        // cold: a request
        const matching = message.headers.filter(([held])=>held.toLowerCase() === name);
        return matching[index]?.[1] ?? ERROR_HTTP_HEADER_NOT_FOUND;
    }
    const { response } = message;
    if (!response)
    {
        return missing;
    }
    switch (query)
    {
        case QUERY_STATUS_CODE: return String(response.status);
        case QUERY_STATUS_TEXT: return response.statusText;
        case QUERY_VERSION: return 'HTTP/1.1';
        case QUERY_RAW_HEADERS:
        case QUERY_RAW_HEADERS_CRLF: {
            // cold: a request
            const raw = Object.entries(response.headers).map(([name, value])=>`${name}: ${value}`);
            // NUL between headers and two at the end, or CR LF.
            return query === QUERY_RAW_HEADERS ? `${raw.join('\0')}\0`
                : `${raw.join('\r\n')}\r\n\r\n`;
        }
        default: {
            // The transport hands over one value per name: there is never a second.
            const name = nameOf();
            return (name === undefined || index > 0 ? undefined : response.headers[name])
                ?? ERROR_HTTP_HEADER_NOT_FOUND;
        }
    }
}

/**
 * Where a reply leads, as the request to make next; null for one that is the answer. A 303, and a
 * 301 or 302 to what was posted, ask for it with no body.
 *
 * @param {HttpSending} sent @param {HttpReply} reply @returns {HttpSending | null}
 */
export function ledTo(sent, reply){
    const { location } = reply.headers;
    if (!LEADS.has(reply.status) || !location || !URL.canParse(location, sent.url))
    {
        return null;
    }
    const url = new URL(location, sent.url).href;
    const again = reply.status >= 307 || (reply.status !== 303 && sent.method !== 'POST')
        || sent.method === 'HEAD';
    return again ? { ...sent, url } : { method: 'GET', url, body: null, // cold: a request
        headers: Object.fromEntries(Object.entries(sent.headers)
            .filter(([name])=>!/^content-(type|length)$/i.test(name))) }; // cold: a request
}

/** @param {Record<string, string>} headers */
// cold: a request
const hasCookie = headers=>Object.keys(headers).some(name=>name.toLowerCase() === 'cookie');

/** @param {HttpExchangeHost} host @param {string} library  as its losses are said */
export function createHttpExchange(host, library){
    const { guest } = host;
    const andThen = afterWait(host);
    /** @param {(error: number, reply: null) => any} done @param {any} why */
    const lost = (done, why)=>{
        host.divergence?.(library, `HTTP transport failed to deliver the request: ${
            why?.message ?? why}`, 'loss');
        return done(ERROR_HTTP_CANNOT_CONNECT, null);
    };
    /** What goes out, the jar's cookies with it unless it carries its own.
     * @param {HttpSending} sending @param {HttpTerms['cookies']} cookies @returns {HttpSending} */
    const withCookies = (sending, cookies)=>{
        const jar = cookies?.get(sending.url);
        return !jar || !('text' in jar) || hasCookie(sending.headers) ? sending
            : { ...sending, headers: { ...sending.headers, Cookie: jar.text } }; // cold: a request
    };
    /**
     * The reply to what is on its way. cold: each is a wait for a server.
     *
     * @param {Promise<HttpResponse>} delivery @param {string} url @param {HttpTerms} how
     * @param {(error: number, reply: HttpReply | null) => any} done
     */
    const arriving = (delivery, url, { cookies, timeoutMs, closed, settled }, done)=>{
        const reply = timeoutMs || closed ? within(delivery, timeoutMs ?? 0, closed) : delivery;
        const answer = andThen(reply, response=>{ // cold: a request
            if (typeof response === 'number')
            {
                return done(response, null);
            }
            /** @type {Record<string, string>} */
            const received = {};
            for (const [name, value] of Object.entries(response.headers ?? {}))
            {
                received[name.toLowerCase()] = value;
            }
            // Several cookies arrive folded into one value; a comma that starts the next
            // "name=" separates them, and the one inside an expiry date does not.
            for (const one of cookies && received['set-cookie']
                ? received['set-cookie'].split(/,(?=\s*[^;,=\s]+=)/) : [])
            {
                cookies?.set(url, null, one);
            }
            return done(0, { status: response.status >>> 0,
                statusText: response.statusText ?? '', headers: received,
                body: response.body ?? new Uint8Array(0) });
        }, e=>lost(done, e)); // cold: a request
        settled && void Promise.allSettled([delivery, answer]).then(settled);
        return answer;
    };
    return {
        /** Whether anything here can reach a server at all. */
        online: ()=>Boolean(host.request),
        /**
         * One request out and its reply in, which `done` is told: 0 and the reply, or the error.
         * The jar's cookies go with it unless it carries its own, and those that come are kept.
         *
         * @param {HttpSending} sending @param {HttpTerms} how
         * @param {(error: number, reply: HttpReply | null) => any} done
         */
        ask(sending, how, done){
            if (!host.request)
            {
                how.settled?.();
                return done(ERROR_HTTP_CANNOT_CONNECT, null);
            }
            let delivery;
            try
            {
                delivery = host.request(withCookies(sending, how.cookies));
            }
            catch (e){
                how.settled?.();
                return lost(done, e);
            }
            return arriving(delivery, sending.url, how, done);
        },
        /**
         * A reply is its request's from now on, read from its start. One that lies in the upload
         * it answers, as a transport that echoes may have it, owns that until it is let go of.
         *
         * @param {HttpMessage} message @param {HttpReply | null} reply
         * @param {import('./owned-bytes.js').OwnedBytes} [file]  the upload
         * @param {Uint8Array | null} [body]  its bytes, as they were sent
         */
        keep(message, reply, file, body){
            message.responseFile?.dispose();
            message.responseFile = file?.run && body && reply && liesIn(reply.body, body.buffer)
                && reply.body.byteOffset < body.byteOffset + body.length
                && body.byteOffset < reply.body.byteOffset + reply.body.length ? file : null;
            message.responseFile?.attach();
            message.response = reply;
            message.readOffset = 0;
        },
        /** How much of the body is not read yet. @param {HttpMessage} message */
        left: ({ response, readOffset })=>
            Math.max(0, (response?.body.length ?? 0) - readOffset),
        /**
         * Out of the body, its place moved on: how many bytes there were.
         *
         * @param {HttpMessage} message @param {number} buffer @param {number} capacity
         */
        read(message, buffer, capacity){
            const from = message.readOffset;
            const taken = Math.min(capacity, this.left(message));
            if (taken > 0 && buffer !== 0)
            {
                // cold: a request
                guest.setBytes(buffer, /** @type {HttpReply} */ (message.response).body
                    .subarray(from, from + taken));
                message.readOffset = from + taken;
            }
            return taken;
        },
    };
}

/**
 * A reply, or the error that came before it: too long a wait, or the handle closed.
 *
 * @template T @param {Promise<T>} delivery @param {number} ms @param {Promise<number>} [closed]
 * @returns {Promise<T | number>}
 */
const within = (delivery, ms, closed)=>{
    const ends = closed ? [delivery, closed] : [delivery];
    return ms > 0 ? untilLate(ends, ms) : Promise.race(ends);
};
/** @param {Promise<any>[]} ends @param {number} ms */
const untilLate = (ends, ms)=>{
    /** @type {any} */
    let timer = null;
    ends.push(new Promise(resolve=>{
        timer = setTimeout(resolve, ms, ERROR_HTTP_TIMEOUT);
    }));
    return Promise.race(ends).finally(()=>clearTimeout(timer)); // cold: a request
};
