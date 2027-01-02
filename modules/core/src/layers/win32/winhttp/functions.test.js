/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { createDhcpFunctions, createWinhttpFunctions } from './functions.js';
import { argBytesOf } from '../../../system/signature.js';

function setup(){
    const memory = new Uint8Array(0x10000);
    const view = new DataView(memory.buffer);
    /** @type {number[]} */
    const errors = [];
    const fns = /** @type {Record<string, { sig: string, handler: (args: number[]) => any }>} */ (
        createWinhttpFunctions({
            guest: guestOver(memory),
            setLastError: code=>errors.push(code),
        }));
    /** @param {number} at @param {string} text */
    const wide = (at, text)=>{
        for (let i = 0; i < text.length; i++)
        {
            view.setUint16(at + i * 2, text.charCodeAt(i), true);
        }
        view.setUint16(at + text.length * 2, 0, true);
        return at;
    };
    /** @param {number} at @param {number} length */
    const readWide = (at, length)=>String.fromCharCode(...Array.from({ length },
        (_, i)=>view.getUint16(at + i * 2, true)));
    return { memory, view, errors, fns, wide, readWide };
}

test('WinHttpCheckPlatform says the platform runs WinHTTP', ()=>{
    const { fns } = setup();
    assert.equal(argBytesOf(fns.WinHttpCheckPlatform), 0);
    assert.equal(fns.WinHttpCheckPlatform.handler([]), 1);
});

test('the proxy settings are a direct connection', ()=>{
    const { memory, view, fns } = setup();
    memory.fill(0xcc, 0x100, 0x110);
    assert.equal(fns.WinHttpGetIEProxyConfigForCurrentUser.handler([0x100]), 1);
    assert.deepEqual([...memory.subarray(0x100, 0x110)], new Array(16).fill(0),
        'no detection, no script, no proxy, no bypass');
    memory.fill(0xcc, 0x200, 0x20c);
    assert.equal(fns.WinHttpGetDefaultProxyConfiguration.handler([0x200]), 1);
    assert.deepEqual([0, 4, 8].map(at=>view.getUint32(0x200 + at, true)), [1, 0, 0],
        'WINHTTP_ACCESS_TYPE_NO_PROXY');
});

test('a URL is cracked with WinHTTP\'s scheme numbers, into the URL or into buffers', ()=>{
    const { view, errors, fns, wide, readWide } = setup();
    const url = wide(0x1000, 'https://user:pw@example.test:8443/a/b.pac?x=1');
    const parts = 0x2000;
    view.setUint32(parts, 60, true);
    for (const at of [8, 20, 32, 40, 48, 56])
    {
        view.setUint32(parts + at, 1, true);
    }
    assert.equal(fns.WinHttpCrackUrl.handler([url, 0, 0, parts]), 1);
    assert.equal(view.getUint32(parts + 12, true), 2, 'INTERNET_SCHEME_HTTPS');
    assert.equal(view.getUint16(parts + 24, true), 8443);
    const part = (/** @type {number} */ pointer, /** @type {number} */ length)=>
        readWide(view.getUint32(parts + pointer, true), view.getUint32(parts + length, true));
    assert.deepEqual([part(4, 8), part(16, 20), part(28, 32), part(36, 40), part(44, 48),
        part(52, 56)],
    ['https', 'example.test', 'user', 'pw', '/a/b.pac', '?x=1']);

    // Asked again with only the host, now into a buffer of its own.
    for (const at of [4, 8, 28, 32, 36, 40, 44, 48, 52, 56])
    {
        view.setUint32(parts + at, 0, true);
    }
    view.setUint32(parts + 16, 0x3000, true);
    view.setUint32(parts + 20, 4, true);
    assert.equal(fns.WinHttpCrackUrl.handler([url, 0, 0, parts]), 0);
    assert.equal(errors.at(-1), 122, 'a host buffer too small');
    assert.equal(view.getUint32(parts + 20, true), 13, 'and the room it needs');
    view.setUint32(parts + 20, 64, true);
    assert.equal(fns.WinHttpCrackUrl.handler([url, 0, 0, parts]), 1);
    assert.equal(readWide(0x3000, 12), 'example.test');

    assert.equal(fns.WinHttpCrackUrl.handler([wide(0x1000, 'ftp://example.test/'), 0, 0, parts]),
        0);
    assert.equal(errors.at(-1), 12006, 'ERROR_WINHTTP_UNRECOGNIZED_SCHEME');
    view.setUint32(parts, 56, true);
    assert.equal(fns.WinHttpCrackUrl.handler([url, 0, 0, parts]), 0);
    assert.equal(errors.at(-1), 87);
});

/** URL_COMPONENTS' six strings, by where each pointer stands: its length is the next word. */
const PARTS = { scheme: 4, host: 16, user: 28, password: 36, path: 44, extra: 52 };
/** Its pieces given `rooms`, a buffer and how many characters it holds or a length alone, and what
 * cracking answers: the error, or each piece as its text and where in the URL it lies.
 * @param {ReturnType<typeof setup>} at @param {string} url @param {number} [flags]
 * @param {Record<string, [number, number]>} [rooms]
 * @returns {{ error?: number, scheme: number, port: number, lengths: Record<string, number>,
 *     at?: Record<string, (string | number)[] | null> }} */
const cracked = ({ view, errors, fns, wide, readWide }, url, flags = 0, rooms = undefined)=>{
    const [from, parts] = [0x1000, 0x2000];
    wide(from, url);
    for (let word = 0; word < 60; word += 4)
    {
        view.setUint32(parts + word, word === 0 ? 60 : 0, true);
    }
    for (const [name, where] of Object.entries(PARTS))
    {
        const [buffer, room] = rooms ? rooms[name] ?? [0, 0] : [0, 0xffffffff];
        view.setUint32(parts + where, buffer, true);
        view.setUint32(parts + where + 4, room, true);
    }
    errors.push(0xdead);
    const answer = fns.WinHttpCrackUrl.handler([from, 0, flags, parts]);
    const lengths = Object.fromEntries(Object.entries(PARTS).map(([name, where])=>
        [name, view.getUint32(parts + where + 4, true)]));
    const told = { error: errors.at(-1), scheme: view.getUint32(parts + 12, true),
        port: view.getUint16(parts + 24, true), lengths };
    return answer === 0 ? told : { ...told, at: Object.fromEntries(Object.entries(PARTS)
        .map(([name, where])=>{
            const pointer = view.getUint32(parts + where, true);
            return [name, pointer === 0 ? null : [readWide(pointer, lengths[name]),
                pointer >= 0x3000 ? 'buffer' : (pointer - from) / 2]];
        })) };
};

test('a URL\'s part that is not in it lies empty at its end, and a user who is not is none', ()=>{
    const at = setup();
    assert.deepEqual(cracked(at, 'http://me:pw@example.test/a'), { error: 0, scheme: 1, port: 80,
        lengths: { scheme: 4, host: 12, user: 2, password: 2, path: 2, extra: 0 },
        at: { scheme: ['http', 0], host: ['example.test', 13], user: ['me', 7],
            password: ['pw', 10], path: ['/a', 25], extra: ['', 27] } });
    const bare = cracked(at, 'https://example.test');
    assert.deepEqual([bare.port, bare.at], [443, { scheme: ['https', 0],
        host: ['example.test', 8], user: null, password: null, path: ['', 20], extra: ['', 20] }]);
    assert.deepEqual(cracked(at, 'http://a/b;c?').at?.extra, ['?', 12]);
});

test('a URL of no scheme WinHTTP knows is told from one that is no address', ()=>{
    const at = setup();
    for (const url of ['www.example.test', 'example', 'http', '', 'ftp://example.test/'])
    {
        assert.equal(cracked(at, url).error, 12006, `"${url}"`);
    }
    for (const url of ['HTTP:example.test', 'http:/example.test', 'http://', 'http:///a',
        'http://a:65536', 'http://a:b/'])
    {
        assert.equal(cracked(at, url).error, 12005, `"${url}"`);
    }
    assert.deepEqual(['a:0', 'a:', 'a:/', 'a:65535'].map(host=>cracked(at, `http://${host}`).port),
        [0, 80, 80, 65535]);
});

test('every part with no room is told the room it needs, the rest their length', ()=>{
    const at = setup();
    const url = 'http://example.test/a?b';
    const short = cracked(at, url, 0, { scheme: [0x3000, 1], host: [0x3100, 1],
        path: [0x3200, 40], extra: [0, 1] });
    assert.deepEqual([short.error, short.lengths], [122,
        { scheme: 5, host: 13, user: 0, password: 0, path: 2, extra: 2 }]);
    const none = cracked(at, url, 0, { scheme: [0x3000, 0], user: [0, 9] });
    assert.deepEqual(none, { error: 87, scheme: 0, port: 0,
        lengths: { scheme: 0, host: 0, user: 9, password: 0, path: 0, extra: 0 } },
    'a buffer of no length is refused and nothing written');
});

test('a query nobody asked for is of the path', ()=>{
    const at = setup();
    const url = 'https://example.test/a?b=1';
    assert.deepEqual(cracked(at, url, 0, { path: [0x3200, 40] }).at?.path, ['/a?b=1', 'buffer']);
    assert.deepEqual(cracked(at, url, 0, { path: [0, 1] }).at?.path, ['/a?b=1', 20]);
    assert.deepEqual(cracked(at, url, 0, { path: [0, 1], extra: [0, 1] }).at?.path, ['/a', 20]);
});

test('a URL is cracked decoded or escaped into buffers alone', ()=>{
    const at = setup();
    const rooms = /** @type {Record<string, [number, number]>} */ ({ host: [0x3100, 40],
        path: [0x3200, 40], extra: [0x3300, 40] });
    const [ESCAPE, DECODE] = [0x80000000, 0x10000000];
    const url = 'http://ex.te st/a%20%3F%23b c%?d%5B%zz';
    const pieces = (/** @type {number} */ flags)=>{
        const { at: found } = cracked(at, url, flags, rooms);
        return ['host', 'path', 'extra'].map(name=>found?.[name]?.[0]);
    };
    assert.deepEqual(pieces(DECODE), ['ex.te st', '/a ?#b c%', '?d[%zz']);
    assert.deepEqual(pieces(ESCAPE | DECODE),
        ['ex.te st', '/a%20?%23b%20c%25', '?d%5B%25zz']);
    assert.equal(cracked(at, url, DECODE).error, 87, 'into the URL itself');
    assert.equal(cracked(at, url, ESCAPE).error, 87);
});

test('handles form a tree; a request is refused when sent, and closing the session closes it',
    ()=>{
        const { errors, fns, wide } = setup();
        const session = fns.WinHttpOpen.handler([0, 0, 0, 0, 0]);
        assert.notEqual(session, 0);
        assert.equal(fns.WinHttpSetTimeouts.handler([session, 1000, -1, 0, 0]), 1);
        assert.equal(fns.WinHttpSetTimeouts.handler([session, -2, 0, 0, 0]), 0);
        assert.equal(fns.WinHttpSetStatusCallback.handler([session, 0x401000, 0xffffffff, 0]), 0);
        assert.equal(fns.WinHttpSetStatusCallback.handler([session, 0, 0, 0]), 0x401000);
        assert.equal(fns.WinHttpSetStatusCallback.handler([0x1234, 0, 0, 0]), 0xffffffff);
        const connect = fns.WinHttpConnect.handler([session, wide(0x100, 'example.test'), 80, 0]);
        assert.equal(fns.WinHttpConnect.handler([connect, wide(0x100, 'x'), 80, 0]), 0);
        assert.equal(errors.at(-1), 12018, 'ERROR_WINHTTP_INCORRECT_HANDLE_TYPE');
        const request = fns.WinHttpOpenRequest.handler([connect, 0, 0, 0, 0, 0, 0]);
        assert.equal(fns.WinHttpAddRequestHeaders.handler([request, wide(0x200, 'A: b'),
            0xffffffff, 0]),
        1);
        assert.equal(fns.WinHttpSendRequest.handler([request, 0, 0, 0, 0, 0, 0]), 0);
        assert.equal(errors.at(-1), 12029, 'ERROR_WINHTTP_CANNOT_CONNECT');
        assert.equal(fns.WinHttpReceiveResponse.handler([request, 0]), 0);
        assert.equal(errors.at(-1), 12019, 'nothing was sent to answer');
        assert.equal(fns.WinHttpCloseHandle.handler([session]), 1);
        assert.equal(fns.WinHttpReadData.handler([request, 0x300, 4, 0x310]), 0);
        assert.equal(errors.at(-1), 6, 'the request went with its session');
        assert.equal(fns.WinHttpCloseHandle.handler([request]), 0);
    });

test('proxy detection finds no WPAD server, and a script cannot be fetched', ()=>{
    const { view, errors, fns, wide } = setup();
    const session = fns.WinHttpOpen.handler([0, 0, 0, 0, 0]);
    const url = wide(0x100, 'http://example.test/');
    view.setUint32(0x400, 1, true);
    assert.equal(fns.WinHttpGetProxyForUrl.handler([session, url, 0x400, 0x500]), 0);
    assert.equal(errors.at(-1), 12180, 'ERROR_WINHTTP_AUTODETECTION_FAILED');
    view.setUint32(0x400, 2, true);
    assert.equal(fns.WinHttpGetProxyForUrl.handler([session, url, 0x400, 0x500]), 0);
    assert.equal(errors.at(-1), 12167, 'ERROR_WINHTTP_UNABLE_TO_DOWNLOAD_SCRIPT');
    assert.equal(fns.WinHttpCreateProxyResolver.handler([session, 0x600]), 0);
    const resolver = view.getUint32(0x600, true);
    view.setUint32(0x400, 1, true);
    assert.equal(fns.WinHttpGetProxyForUrlEx.handler([resolver, url, 0x400, 0]), 12180);
    assert.equal(fns.WinHttpGetProxyResult.handler([resolver, 0x700]), 12019);
    assert.equal(fns.WinHttpCreateProxyResolver.handler([0x9999, 0x600]), 6);
});

test('the DHCP client answers version 2 and holds no lease to ask about', ()=>{
    const memory = new Uint8Array(16);
    const fns = createDhcpFunctions({ guest: guestOver(memory) });
    assert.equal(fns.DhcpCApiInitialize.handler([4]), 0);
    assert.equal(memory[4], 2);
    assert.equal(fns.DhcpRequestParams.handler(), 1168, 'ERROR_NOT_FOUND');
    assert.equal(argBytesOf(fns.DhcpRequestParams), 44);
});

test('past 4 GiB WinHTTP writes its pointer outs and URL_COMPONENTS whole', ()=>{
    const origin = 2 ** 32 + 0x100000;
    const memory = new Uint8Array(0x1000);
    const guest = guestOver(memory, 8, [], 0, origin);
    const fns = createWinhttpFunctions({ guest, setLastError: ()=>undefined });
    const [config, out, url, components] = [0x100, 0x200, 0x300, 0x400].map(at=>origin + at);
    memory.fill(0xaa);
    assert.equal(fns.WinHttpGetIEProxyConfigForCurrentUser.handler([config]), 1);
    assert.deepEqual([guest.u32(config), guest.ptr(config + 8), guest.ptr(config + 16),
        guest.ptr(config + 24)], [0, 0, 0, 0]);
    memory.fill(0xaa);
    assert.equal(fns.WinHttpGetDefaultProxyConfiguration.handler([config]), 1);
    assert.deepEqual([guest.u32(config), guest.ptr(config + 8), guest.ptr(config + 16)],
        [1, 0, 0]);
    assert.equal(fns.WinHttpDetectAutoProxyConfigUrl.handler([1, out]), 0);
    assert.equal(guest.ptr(out), 0);
    const session = fns.WinHttpOpen.handler([0, 0, 0, 0, 0]);
    memory.fill(0xaa);
    assert.equal(fns.WinHttpCreateProxyResolver.handler([session, out]), 0);
    assert.equal(guest.u32(out + 4), 0, 'the HINTERNET out whole');

    // URL_COMPONENTS at 8 bytes: 104 of them, the host pointed into the URL.
    guest.writeWide(url, 'http://example.com/a');
    memory.fill(0, 0x400, 0x400 + 104);
    guest.set32(components, 104);
    guest.set32(components + 32, 1);
    assert.equal(fns.WinHttpCrackUrl.handler([url, 0, 0, components]), 1);
    assert.equal(guest.u32(components + 20), 1, 'nScheme');
    assert.equal(guest.ptr(components + 24), url + 7 * 2, 'lpszHostName');
    assert.equal(guest.u32(components + 32), 11);
    assert.equal(guest.u16(components + 36), 80, 'nPort');
});

/** @param {ReturnType<typeof setup>} at @returns {{ session: number, connect: number,
 *     request: number }} */
const opened = ({ fns, wide })=>{
    const session = fns.WinHttpOpen.handler([0, 0, 0, 0, 0]);
    const connect = fns.WinHttpConnect.handler([session, wide(0x300, 'example.test'), 80, 0]);
    const request = fns.WinHttpOpenRequest.handler([connect, 0, 0, 0, 0, 0, 0]);
    return { session, connect, request };
};
const [VALUE, SIZE] = [0x400, 0x410];
/** WINHTTP_OPTION_*. */
const [CONNECT_TIMEOUT, HANDLE_TYPE, PARENT_HANDLE, CONTEXT_VALUE, DISABLE_FEATURE, REDIRECT_POLICY]
    = [3, 9, 21, 45, 63, 88];

test('an option of a handle is the one set on it, its parent\'s, or WinHTTP\'s own', ()=>{
    const at = setup();
    const { fns, view, errors } = at;
    const { session, connect, request } = opened(at);
    const asked = (/** @type {number} */ handle, /** @type {number} */ option)=>{
        view.setUint32(SIZE, 5, true);
        return fns.WinHttpQueryOption.handler([handle, option, VALUE, SIZE]) === 1
            ? view.getUint32(VALUE, true) : -/** @type {number} */ (errors.at(-1));
    };
    /** @param {number} handle @param {number} option @param {number} value */
    const set = (handle, option, value)=>{
        view.setUint32(VALUE, value, true);
        return fns.WinHttpSetOption.handler([handle, option, VALUE, 4]);
    };
    assert.deepEqual([CONNECT_TIMEOUT, REDIRECT_POLICY].map(option=>asked(request, option)),
        [60000, 1]);
    assert.equal(view.getUint32(SIZE, true), 4, 'the size is the answer\'s');
    assert.equal(fns.WinHttpSetTimeouts.handler([session, 1, 2, 3, 4]), 1);
    assert.deepEqual([2, 3, 5, 6].map(option=>asked(request, option)), [1, 2, 3, 4]);
    assert.equal(set(connect, CONNECT_TIMEOUT, 7), 1);
    assert.deepEqual([session, connect, request].map(handle=>asked(handle, CONNECT_TIMEOUT)),
        [2, 7, 7]);
    assert.deepEqual([session, connect, request].map(handle=>asked(handle, HANDLE_TYPE)),
        [1, 2, 3]);
    assert.equal(asked(request, PARENT_HANDLE), connect);
    assert.equal(set(request, CONTEXT_VALUE, 0x1234), 1);
    assert.equal(asked(request, CONTEXT_VALUE), 0x1234);

    assert.equal(asked(request, DISABLE_FEATURE), -87, 'set, and not to be read');
    assert.equal(set(session, DISABLE_FEATURE, 1), 0);
    assert.equal(errors.at(-1), 12018, 'a request\'s alone');
    assert.equal(set(request, DISABLE_FEATURE, 1), 1);
    assert.equal(asked(session, 0x7777), -12009, 'no such option');
    assert.equal(asked(0x1234, CONNECT_TIMEOUT), -6);
});

test('an option asked for with no room says how much, and set with the wrong size is refused', ()=>{
    const at = setup();
    const { fns, view, errors } = at;
    const { session } = opened(at);
    for (const [buffer, room] of [[0, 0xdead], [VALUE, 3]])
    {
        view.setUint32(SIZE, room, true);
        assert.equal(fns.WinHttpQueryOption.handler([session, REDIRECT_POLICY, buffer, SIZE]), 0);
        assert.deepEqual([errors.at(-1), view.getUint32(SIZE, true)], [122, 4]);
    }
    assert.equal(fns.WinHttpQueryOption.handler([session, REDIRECT_POLICY, 0, 0]), 0);
    assert.equal(errors.at(-1), 87);
    for (const [buffer, size, error] of [[0, 4, 87], [VALUE, 3, 122], [VALUE, 5, 122]])
    {
        assert.equal(fns.WinHttpSetOption.handler([session, REDIRECT_POLICY, buffer, size]), 0);
        assert.equal(errors.at(-1), error);
    }
});

test('WinHttpCreateUrl puts back together what WinHttpCrackUrl takes apart', ()=>{
    const { view, errors, fns, wide, readWide } = setup();
    const [parts, out] = [0x2000, 0x3000];
    /** @param {Record<number, string | null>} said  Each string by where its pointer stands.
     * @param {number} port @param {number} [flags] @param {number} [room] */
    const made = (said, port, flags = 0, room = 256)=>{
        for (let word = 0; word < 60; word += 4)
        {
            view.setUint32(parts + word, 0, true);
        }
        view.setUint32(parts, 60, true);
        view.setUint16(parts + 24, port, true);
        Object.entries(said).forEach(([where, text], index)=>{
            if (text !== null)
            {
                view.setUint32(parts + Number(where), wide(0x1000 + index * 0x80, text), true);
                view.setUint32(parts + Number(where) + 4, text.length, true);
            }
        });
        view.setUint32(SIZE, room, true);
        return fns.WinHttpCreateUrl.handler([parts, flags, out, SIZE]) === 1
            ? readWide(out, view.getUint32(SIZE, true)) : -/** @type {number} */ (errors.at(-1));
    };
    const [scheme, host, user, password, path, extra] = [4, 16, 28, 36, 44, 52];
    const whole = { [scheme]: 'http', [host]: 'example.test', [user]: 'me', [password]: 'pw',
        [path]: '/a', [extra]: '?b' };
    assert.equal(made(whole, 80), 'http://me:pw@example.test/a?b');
    assert.equal(made({ ...whole, [scheme]: null }, 0), 'http://me:pw@example.test:0/a?b');
    assert.equal(made({ ...whole, [scheme]: 'ftp' }, 80), 'ftp://me:pw@example.test:80/a?b');
    assert.equal(made({ ...whole, [user]: null, [password]: null }, 42),
        'http://example.test:42/a?b');
    assert.equal(made({ ...whole, [user]: null }, 80), -87, 'a password of nobody');
    assert.equal(made({ [path]: '\r ~', [extra]: ' !"#$%<=>[\\]^`{|}' }, 0, 0x80000000),
        'http://%0D%20%7E%20!%22%23$%25%3C=%3E%5B%5C%5D%5E%60%7B%7C%7D');
    assert.equal(made({ [path]: '/\ufb00' }, 0, 0x80000000), -87);
    assert.equal(made({ [path]: '/\ufb00' }, 0), 'http:///\ufb00');
    assert.equal(made(whole, 80, 0, 2), -122);
    assert.equal(view.getUint32(SIZE, true), 30, 'the end counted');
});

test('WinHttpTimeToSystemTime reads what WinHttpTimeFromSystemTime writes', ()=>{
    const { view, errors, fns, wide } = setup();
    for (const text of ['Mon, 28 Jul 2008 10:05:52 GMT\n', ' mon 28 jul 2008 10 05 52\n'])
    {
        assert.equal(fns.WinHttpTimeToSystemTime.handler([wide(0x1000, text), 0x2000]), 1);
        assert.deepEqual(Array.from({ length: 8 }, (_, i)=>view.getUint16(0x2000 + i * 2, true)),
            [2008, 7, 1, 28, 10, 5, 52, 0]);
    }
    assert.equal(fns.WinHttpTimeToSystemTime.handler([0, 0x2000]), 0);
    assert.equal(errors.at(-1), 87);
});
